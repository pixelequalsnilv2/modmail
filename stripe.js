// stripe.js
// one-time checkout payments. this talks to stripe's api directly so the bot needs no extra package.
// needs STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET in .env. without both, purchases stay switched off.

const crypto = require('crypto');

const API = 'https://api.stripe.com/v1';
const API_VERSION = '2024-06-20';
const DAY = 86400;
const SIGNATURE_TOLERANCE = 300;

// prices are in pence and cents. change them here, the website reads them from the api.
const PLANS = {
  '7d': { name: '7 days', seconds: 7 * DAY, gbp: 299, usd: 400 },
  '30d': { name: '30 days', seconds: 30 * DAY, gbp: 699, usd: 934 },
  '3m': { name: '3 months', seconds: 90 * DAY, gbp: 1599, usd: 2137 },
  lifetime: { name: 'lifetime', seconds: null, gbp: 3099, usd: 4143 },
};
const CURRENCIES = ['gbp', 'usd'];

const planFor = (id) => (Object.hasOwn(PLANS, String(id)) ? PLANS[id] : null);
const secretKey = () => (process.env.STRIPE_SECRET_KEY || '').trim();
const webhookSecret = () => (process.env.STRIPE_WEBHOOK_SECRET || '').trim();
const enabled = () => Boolean(secretKey() && webhookSecret());

// stripe takes nested values as form fields like line_items[0][quantity]=1
function encode(value, prefix = '', out = new URLSearchParams()) {
  if (Array.isArray(value)) value.forEach((v, i) => encode(v, `${prefix}[${i}]`, out));
  else if (value && typeof value === 'object') Object.entries(value).forEach(([k, v]) => encode(v, prefix ? `${prefix}[${k}]` : k, out));
  else if (value !== undefined && value !== null) out.append(prefix, String(value));
  return out;
}

async function request(method, path, params, idempotencyKey) {
  const isGet = method === 'GET';
  const query = isGet && params ? `?${encode(params)}` : '';
  const res = await fetch(`${API}${path}${query}`, {
    method,
    headers: {
      Authorization: `Bearer ${secretKey()}`,
      'Stripe-Version': API_VERSION,
      ...(isGet ? {} : { 'Content-Type': 'application/x-www-form-urlencoded' }),
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    body: isGet ? undefined : encode(params).toString(),
    signal: AbortSignal.timeout(20000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error?.message || `stripe ${res.status}`), { code: data.error?.code });
  return data;
}

function createSession({ orderId, plan, currency, description, successUrl, cancelUrl, metadata }) {
  return request(
    'POST',
    '/checkout/sessions',
    {
      mode: 'payment',
      client_reference_id: orderId,
      success_url: successUrl,
      cancel_url: cancelUrl,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency,
            unit_amount: plan[currency],
            product_data: { name: `modmail ${plan.name}`, description },
          },
        },
      ],
      metadata: { orderid: orderId },
      payment_intent_data: { metadata: { orderid: orderId, ...metadata } },
    },
    `session-${orderId}`
  );
}

const getSession = (id) => request('GET', `/checkout/sessions/${encodeURIComponent(id)}`, { expand: ['payment_intent.latest_charge'] });

const getDispute = (id) => request('GET', `/disputes/${encodeURIComponent(id)}`, { expand: ['charge', 'payment_intent'] });
const getEarlyFraudWarnings = (chargeId) => request('GET', '/radar/early_fraud_warnings', { charge: chargeId, limit: 10 });
const getPaymentIntent = (id) => request('GET', `/payment_intents/${encodeURIComponent(id)}`);

// refunding the same order twice is safe, stripe treats the second as the first
async function refund(paymentIntent, orderId) {
  try {
    await request('POST', '/refunds', { payment_intent: paymentIntent, metadata: { orderid: orderId } }, `refund-${orderId}`);
  } catch (err) {
    if (err.code !== 'charge_already_refunded') throw err;
  }
}

// throws unless the event really came from stripe. rawBody must be the untouched request bytes.
function verifyWebhook(rawBody, header) {
  const parts = String(header || '').split(',').map((p) => p.trim().split('='));
  const timestamp = parts.find(([k]) => k === 't')?.[1];
  const signatures = parts.filter(([k]) => k === 'v1').map(([, v]) => v);
  if (!/^\d+$/.test(timestamp || '') || signatures.length === 0) throw new Error('bad signature header');
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > SIGNATURE_TOLERANCE) throw new Error('signature too old');

  const expected = crypto.createHmac('sha256', webhookSecret()).update(`${timestamp}.`).update(rawBody).digest();
  const matches = signatures.some((s) => {
    const given = Buffer.from(s, 'hex');
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  });
  if (!matches) throw new Error('signature does not match');
  return JSON.parse(rawBody.toString('utf8'));
}

module.exports = { PLANS, CURRENCIES, planFor, enabled, encode, createSession, getSession, getDispute, getEarlyFraudWarnings, getPaymentIntent, refund, verifyWebhook };
