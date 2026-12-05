// Creates a Clover Hosted Checkout session for a pickup order from /order.
// The browser sends item keys and quantities only; prices come from src/data/menu.js here.
//
// Netlify environment variables (Site configuration > Environment variables):
//   CLOVER_MERCHANT_ID    optional; defaults to Polka Deli's merchant ID below
//   CLOVER_PRIVATE_TOKEN  Ecommerce API private token (Settings > Ecommerce > Ecommerce API Tokens)
//   CLOVER_ENV            "production" (default) or "sandbox" for testing
// Without the private token, the function runs in TEST MODE: no payment; the order page emails
// the order to the store (Netlify Forms, marked TEST) and shows the thank-you page.
import { getStore } from '@netlify/blobs';
import { orderItems, cents, TAX_MD } from '../../src/data/orderItems.js';
import { formatOrder } from '../lib/order-email.mjs';
import { features } from '../../src/data/features.js';

const byKey = Object.fromEntries(orderItems.map((i) => [i.key, i]));
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
// Next order number: one running number that never resets, starting at #01 (KK 2026-11-07):
// #01, #02 … #99, #100 …
// Numbers are given when checkout starts, so an abandoned checkout skips a number.
async function nextOrderNumber() {
  const store = getStore('orders');
  const last = await store.get('_order-number', { type: 'json' }).catch(() => null);
  const n = (Number(last?.n) || 0) + 1;
  await store.setJSON('_order-number', { n });
  return String(n).padStart(2, '0');
}
const clean = (s, max = 200) => String(s ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);

// Today's date at the store (Eastern time), as YYYY-MM-DD.
const storeDay = (offsetDays = 0) => {
  const d = new Date(Date.now() + offsetDays * 864e5);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(d);
};

export default async (req, context) => {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  let body;
  try { body = await req.json(); } catch { return json({ error: 'Bad request' }, 400); }

  const lang = body.lang === 'pl' ? 'pl' : 'en';
  const type = body.type === 'platters' ? 'platters' : 'deli';
  if (features.orderingPaused && type === 'deli') return json({ error: 'Ordering is temporarily not available.' }, 503);

  // Items: check every key, quantity and filling against the menu.
  const lines = [];
  for (const it of Array.isArray(body.items) ? body.items.slice(0, 40) : []) {
    const item = byKey[it.key];
    const qty = Math.floor(Number(it.qty));
    if (!item || item.type !== type || !(qty >= 1 && qty <= 50)) return json({ error: 'items' }, 400);
    let name = item.name;
    // Pierogi filling, or fresh/smoked kielbasa: must be one of the item's choices
    if (item.choices) {
      if (!item.choices.includes(it.filling)) return json({ error: 'filling' }, 400);
      name += ` (${it.filling})`;
    }
    // Ingredients to leave out: only ones the menu allows
    const remove = Array.isArray(it.remove) ? [...new Set(it.remove)] : [];
    if (remove.some((x) => !(item.removable || []).includes(x))) return json({ error: 'items' }, 400);
    // Paid extras (fried pierogi): only ones the menu offers, each adds its price
    const extras = Array.isArray(it.extras) ? [...new Set(it.extras)] : [];
    const offered = item.extras || [];
    if (extras.some((x) => !offered.some((o) => o.name === x))) return json({ error: 'items' }, 400);
    let price = cents(item.price);
    // title + details: for the customer's email (details shown grey and indented under the item).
    // name: everything on one line, for Clover, the ticket and the store's email.
    const title = name;
    const details = [];
    for (const x of extras) { price += cents(offered.find((o) => o.name === x).price); name += ` (${x.toLowerCase()})`; details.push(x.charAt(0).toUpperCase() + x.slice(1)); }
    if (remove.length) { name += ` (without: ${remove.join(', ')})`; details.push(...remove.map((r) => `No ${r.replace(/^(?!Russian|Polish)./, (c) => c.toLowerCase())}`)); }
    lines.push({ name, title, details, qty, price });
  }
  if (!lines.length) return json({ error: 'items' }, 400);

  // Pickup: Silver Spring only. Platters need 24 hours notice (earliest pickup tomorrow).
  const date = clean(body.date, 10);
  const time = clean(body.time, 5);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) return json({ error: 'pickup' }, 400);
  if (date < storeDay(type === 'platters' ? 1 : 0) || date > storeDay(type === 'platters' ? 60 : 1)) return json({ error: 'pickup' }, 400); // deli: today or tomorrow only
  // Same-day pick-up must be at least 30 minutes after the order is placed (store time).
  if (date === storeDay(0)) {
    const [h, m] = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date()).split(':').map(Number);
    const [ph, pm] = time.split(':').map(Number);
    if (ph * 60 + pm < h * 60 + m + 30) return json({ error: 'pickup-time' }, 400);
  }

  const customer = { name: clean(body.name, 80), phone: clean(body.phone, 30), email: clean(body.email, 120) };
  if (!customer.name || !customer.phone || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(customer.email)) return json({ error: 'details' }, 400);
  const notes = clean(body.notes, 500);

  const subtotal = lines.reduce((t, l) => t + l.qty * l.price, 0);
  const tax = Math.round(subtotal * TAX_MD);
  const order = { type, date, time, customer, notes, lines, subtotal, tax, total: subtotal + tax, lang, created: new Date().toISOString() };

  let site = new URL(req.url).origin; // the address this request came to (staging or live)
  // Clover only accepts https return addresses. If this request came in over plain http
  // (e.g. a new domain before its certificate is ready), send customers back via the Netlify address.
  if (site.startsWith('http://') && !/localhost|127\.0\.0\.1/.test(site)) site = 'https://polkadeli.netlify.app';
  const thanks = `${site}${lang === 'pl' ? '/pl' : ''}/thanks`;
  const merchant = process.env.CLOVER_MERCHANT_ID || 'XESF2ZXD2SF94'; // Polka Deli's Clover merchant ID (not secret)
  const token = (process.env.CLOVER_PRIVATE_TOKEN || '').trim();

  // TEST MODE: no Clover keys yet. The page emails the order itself (marked not paid)
  // and shows the thank-you page.
  if (!merchant || !token) return json({ test: true, href: `${thanks}?order=test`, total: order.total });

  try { order.number = await nextOrderNumber(); } catch (err) { console.error('Order number failed', err); }
  const no = order.number ? `#${order.number} ` : '';
  const host = process.env.CLOVER_ENV === 'sandbox' ? 'https://apisandbox.dev.clover.com' : 'https://api.clover.com';
  const [firstName, ...rest] = customer.name.split(/\s+/);
  const pickupNote = `${no}Pick-up ${date} ${time}, ${customer.name}, ${customer.phone}${notes ? `. Note: ${notes}` : ''}`;
  const createCheckout = (bearer) => fetch(`${host}/invoicingcheckoutservice/v1/checkouts`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${bearer}`,
      'X-Clover-Merchant-Id': merchant,
    },
    body: JSON.stringify({
      customer: { firstName, lastName: rest.join(' ') || undefined, email: customer.email, phoneNumber: customer.phone.replace(/\D/g, '') },
      shoppingCart: {
        // Tax goes on as its own line (same total) rather than Clover taxRates, which need a matching
        // tax rate set up in the Clover account.
        lineItems: [
          ...lines.map((l, i) => ({
            name: l.name,
            price: l.price,
            unitQty: l.qty,
            // Pickup details ride on the first item so they show on the Clover receipt.
            note: i === 0 ? clean(pickupNote, 250) : undefined,
          })),
          ...(tax > 0 ? [{ name: `MD sales tax ${+(TAX_MD * 100).toFixed(2)}%`, price: tax, unitQty: 1 }] : []),
        ],
      },
      redirectUrls: { success: `${thanks}?order=paid&date=${date}&time=${time}${order.number ? `&no=${order.number}` : ''}`, failure: `${site}${lang === 'pl' ? '/pl' : ''}/order${type === 'platters' ? '/platters' : ''}?payment=failed` },
    }),
  });
  let res = await createCheckout(token);
  // If the ecommerce token is refused, try the merchant API token (the key that worked before).
  const apiToken = (process.env.CLOVER_API_TOKEN || '').trim();
  if (res.status === 401 && apiToken && apiToken !== token) {
    console.warn('Clover refused CLOVER_PRIVATE_TOKEN; retrying with CLOVER_API_TOKEN');
    res = await createCheckout(apiToken);
  }
  if (!res.ok) {
    // Pass Clover's status and message to the page so the failure can be read without Netlify logs.
    const detail = (await res.text().catch(() => '')).slice(0, 300);
    console.error('Clover checkout failed', res.status, detail);
    // Shape of the saved token (never the token itself): Clover ecommerce tokens are 36-character UUIDs.
    const tokenShape = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(token) ? 'uuid' : `${token.length} chars, not a uuid`;
    return json({ error: 'payment', clover: res.status, detail, tokenShape }, 502);
  }
  const session = await res.json();

  // Keep the order until Clover confirms payment (see clover-webhook.mjs), then email it.
  try {
    await getStore('orders').setJSON(session.checkoutSessionId, { ...order, status: 'awaiting payment' });
  } catch (err) {
    console.error('Could not save order', err); // payment still goes ahead; Clover has the items
  }
  console.log('Checkout created', session.checkoutSessionId, formatOrder(order).split('\n')[0]);
  return json({ href: session.href });
};

export const config = { path: '/api/checkout' };
