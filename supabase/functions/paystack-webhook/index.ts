import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { crypto } from "https://deno.land/std@0.168.0/crypto/mod.ts"

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

serve(async (req) => {
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    if (req.method !== 'POST') {
      return new Response('Method not allowed', { status: 405 })
    }

    // Get Paystack signature secret from environment
    const PAYSTACK_SIGNATURE = Deno.env.get('PAYSTACK_SIGNATURE')
    if (!PAYSTACK_SIGNATURE) {
      console.error('PAYSTACK_SIGNATURE not set')
      return new Response(JSON.stringify({ error: 'Server configuration error' }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    // Get raw body for signature verification
    const bodyText = await req.text()
    const signature = req.headers.get('x-paystack-signature')

    if (!signature) {
      console.error('Missing Paystack signature')
      return new Response(JSON.stringify({ error: 'Missing signature' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    // Verify webhook signature using HMAC-SHA512 (Paystack's method)
    const encoder = new TextEncoder()
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(PAYSTACK_SIGNATURE),
      { name: 'HMAC', hash: 'SHA-512' },
      false,
      ['sign']
    )
    const expectedSignature = await crypto.subtle.sign(
      'HMAC',
      key,
      encoder.encode(bodyText)
    )
    const expectedSignatureHex = Array.from(new Uint8Array(expectedSignature))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('')

    if (signature !== expectedSignatureHex) {
      console.error('Invalid webhook signature')
      console.error('Expected:', expectedSignatureHex)
      console.error('Received:', signature)
      return new Response(JSON.stringify({ error: 'Invalid signature' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    const event = JSON.parse(bodyText)
    console.log('Paystack webhook received:', event.event)

    // Handle successful payment event
    if (event.event === 'charge.success') {
      const data = event.data
      const reference = data.reference
      const amount = data.amount
      const currency = data.currency
      const customerEmail = data.customer.email
      const metadata = data.metadata || {}
      const productId = metadata.custom_fields?.find((f: any) => f.variable_name === 'product_id')?.value
      const productName = metadata.custom_fields?.find((f: any) => f.variable_name === 'product_name')?.value

      if (!productId || !productName) {
        console.error('Missing product metadata in webhook')
        return new Response(JSON.stringify({ error: 'Missing product metadata' }), { 
          status: 400,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        })
      }

      // Initialize Supabase client
      const supabaseUrl = Deno.env.get('SUPABASE_URL')!
      const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
      const supabase = createClient(supabaseUrl, supabaseServiceKey)

      // Find user by email
      const { data: { users }, error: userError } = await supabase.auth.admin.listUsers()
      if (userError) {
        console.error('Error listing users:', userError)
      }

      const user = users?.find((u: any) => u.email === customerEmail)
      if (!user) {
        console.error('User not found for email:', customerEmail)
        return new Response(JSON.stringify({ error: 'User not found' }), { 
          status: 404,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        })
      }

      const userId = user.id

      // Verify transaction with Paystack (independent verification)
      const PAYSTACK_SECRET_KEY = Deno.env.get('PAYSTACK_SECRET_KEY')
      if (!PAYSTACK_SECRET_KEY) {
        console.error('PAYSTACK_SECRET_KEY not set')
        return new Response(JSON.stringify({ error: 'Server configuration error' }), {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        })
      }

      const verifyResponse = await fetch(`https://api.paystack.co/transaction/verify/${reference}`, {
        method: 'GET',
        headers: {
          'Authorization': `Bearer ${PAYSTACK_SECRET_KEY}`,
          'Content-Type': 'application/json'
        }
      })

      const verifyData = await verifyResponse.json()

      if (!verifyData.status || verifyData.data.status !== 'success') {
        console.error('Paystack verification failed:', verifyData)
        return new Response(JSON.stringify({ error: 'Payment verification failed' }), { 
          status: 400,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        })
      }

      // Verify amount and currency match
      if (verifyData.data.amount !== amount || verifyData.data.currency !== currency) {
        console.error('Amount or currency mismatch')
        return new Response(JSON.stringify({ error: 'Transaction verification failed' }), { 
          status: 400,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        })
      }

      // Record payment in Supabase
      const { data: payment, error: paymentError } = await supabase
        .from('payments')
        .insert({
          user_id: userId,
          reference: reference,
          amount_kes: amount / 100, // Paystack sends amount in smallest currency unit
          channel: verifyData.data.channel || 'card',
          status: 'success'
        })
        .select()
        .single()

      if (paymentError) {
        console.error('Error recording payment:', paymentError)
        return new Response(JSON.stringify({ error: 'Failed to record payment' }), { 
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        })
      }

      // Grant product access
      const { error: purchaseError } = await supabase
        .from('product_purchases')
        .insert({
          user_id: userId,
          product_id: productId,
          product_name: productName,
          payment_id: payment.id,
          access_granted: true
        })

      if (purchaseError) {
        console.error('Error granting product access:', purchaseError)
        return new Response(JSON.stringify({ error: 'Failed to grant access' }), { 
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        })
      }

      // Get product details
      const { data: product, error: productError } = await supabase
        .from('products')
        .select('*')
        .eq('id', productId)
        .single()

      if (productError || !product) {
        console.error('Product not found:', productError)
        return new Response(JSON.stringify({ error: 'Product not found' }), { 
          status: 404,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        })
      }

      // Generate signed URL for the file
      const filePath = product.file_path || `${productId}.pdf`
      const { data: signedUrlData, error: signedUrlError } = await supabase
        .storage
        .from('digital-products')
        .createSignedUrl(filePath, 86400) // 24 hours expiry

      if (signedUrlError) {
        console.error('Error creating signed URL:', signedUrlError)
        return new Response(JSON.stringify({ error: 'Failed to generate download link' }), { 
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        })
      }

      // Send email via Resend
      const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY')
      const RESEND_FROM_EMAIL = Deno.env.get('RESEND_FROM_EMAIL') || 'noreply@ljmarketingkenya.co.ke'

      const emailResponse = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${RESEND_API_KEY}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          from: RESEND_FROM_EMAIL,
          to: customerEmail,
          subject: `Your Purchase: ${productName}`,
          html: `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
              <div style="background: #0b1f3a; padding: 30px; text-align: center; border-radius: 10px 10px 0 0;">
                <h1 style="color: #c9a84c; margin: 0;">L&J Marketing Kenya</h1>
                <p style="color: #fafaf8; margin: 10px 0 0;">Your Digital Product Delivery</p>
              </div>
              <div style="background: #f5f5f5; padding: 30px; border-radius: 0 0 10px 10px;">
                <h2 style="color: #0b1f3a; margin-top: 0;">Thank you for your purchase!</h2>
                <p style="color: #333; line-height: 1.6;">
                  Your payment has been successfully processed. Here are your product details:
                </p>
                <div style="background: white; padding: 20px; border-radius: 8px; margin: 20px 0;">
                  <h3 style="color: #0b1f3a; margin-top: 0;">${productName}</h3>
                  <p style="color: #666; font-size: 14px;">Purchase Date: ${new Date().toLocaleDateString('en-KE')}</p>
                  <p style="color: #666; font-size: 14px;">Reference: ${reference}</p>
                </div>
                <p style="color: #333; line-height: 1.6;">
                  Click the button below to download your product. This link is valid for 24 hours.
                </p>
                <div style="text-align: center; margin: 30px 0;">
                  <a href="${signedUrlData.signedUrl}" 
                     style="background: #c9a84c; color: #0b1f3a; text-decoration: none; padding: 15px 30px; border-radius: 8px; font-weight: bold; display: inline-block;">
                    Download Your Product
                  </a>
                </div>
                <p style="color: #666; font-size: 12px; text-align: center;">
                  If you have any issues, please contact us via WhatsApp: 0740 788 160
                </p>
              </div>
              <div style="text-align: center; margin-top: 20px; color: #999; font-size: 12px;">
                <p>L&J Marketing Kenya · KMA Centre, Upperhill, Nairobi</p>
              </div>
            </div>
          `
        })
      })

      if (!emailResponse.ok) {
        const errorData = await emailResponse.json()
        console.error('Email send error:', errorData)
        // Don't fail the webhook if email fails - payment was successful
      }

      console.log('Payment processed successfully for reference:', reference)
    }

    return new Response(JSON.stringify({ received: true }), { 
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })

  } catch (error) {
    console.error('Webhook error:', error)
    return new Response(JSON.stringify({ error: error.message }), { 
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })
  }
})
