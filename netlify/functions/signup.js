const Stripe = require('stripe');
const { createClient } = require('@supabase/supabase-js');

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json'
};

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers: CORS, body: '' };
  }

  // Stripe webhook events arrive with this header
  if (event.headers['stripe-signature']) {
    return handleWebhook(event);
  }

  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  return handleSignup(event);
};

async function handleSignup(event) {
  let body;
  try {
    body = JSON.parse(event.body);
  } catch {
    return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'Invalid JSON' }) };
  }

  const { ownerName, businessName, email, phone } = body;
  if (!ownerName?.trim() || !businessName?.trim() || !email?.trim() || !phone?.trim()) {
    return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'All fields are required' }) };
  }

  const siteUrl = process.env.SITE_URL || 'https://textboss-app.netlify.app';

  try {
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      mode: 'subscription',
      customer_email: email.trim(),
      line_items: [{ price: process.env.TEXTBOSS_PRICE_ID, quantity: 1 }],
      metadata: {
        owner_name: ownerName.trim(),
        business_name: businessName.trim(),
        owner_phone: phone.trim()
      },
      subscription_data: {
        metadata: {
          owner_name: ownerName.trim(),
          business_name: businessName.trim(),
          owner_phone: phone.trim()
        }
      },
      success_url: `${siteUrl}/?subscribed=true&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${siteUrl}/`
    });

    return { statusCode: 200, headers: CORS, body: JSON.stringify({ url: session.url }) };
  } catch (err) {
    console.error('Stripe error:', err.message);
    return { statusCode: 500, headers: CORS, body: JSON.stringify({ error: 'Subscription setup failed. Please try again.' }) };
  }
}

async function handleWebhook(event) {
  let stripeEvent;
  try {
    stripeEvent = stripe.webhooks.constructEvent(
      event.body,
      event.headers['stripe-signature'],
      process.env.STRIPE_WEBHOOK_SECRET_TEXTBOSS
    );
  } catch (err) {
    console.error('Webhook signature failed:', err.message);
    return { statusCode: 400, body: `Webhook Error: ${err.message}` };
  }

  const { type, data } = stripeEvent;

  if (type === 'customer.subscription.created') {
    const sub = data.object;
    const meta = sub.metadata || {};

    const { error } = await supabase.from('textboss_customers').insert({
      owner_name: meta.owner_name || 'Unknown',
      owner_email: await getCustomerEmail(sub.customer),
      business_name: meta.business_name || 'Unknown Business',
      owner_phone: meta.owner_phone || '',
      stripe_customer_id: sub.customer,
      stripe_subscription_id: sub.id,
      subscription_status: sub.status,
      active: true
    });

    if (error) console.error('Insert customer error:', error);
    else console.log(`New TextBoss customer: ${meta.business_name}`);
  }

  if (type === 'customer.subscription.deleted') {
    const sub = data.object;
    await supabase.from('textboss_customers')
      .update({ subscription_status: 'canceled', active: false })
      .eq('stripe_subscription_id', sub.id);
    console.log(`TextBoss subscription canceled: ${sub.id}`);
  }

  if (type === 'invoice.payment_failed') {
    const inv = data.object;
    await supabase.from('textboss_customers')
      .update({ subscription_status: 'past_due' })
      .eq('stripe_customer_id', inv.customer);
    console.log(`Payment failed for customer: ${inv.customer}`);
  }

  return { statusCode: 200, body: JSON.stringify({ received: true }) };
}

async function getCustomerEmail(customerId) {
  try {
    const customer = await stripe.customers.retrieve(customerId);
    return customer.email || '';
  } catch {
    return '';
  }
}

