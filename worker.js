// Cloudflare Worker: Stripe Checkout for Queen Bee Creations.
//
// Static assets are served before this runs (see wrangler.jsonc), so only the
// API routes reach here:
//   POST /api/checkout  start a Stripe Checkout session
//   GET  /api/stock     list of sold one-of-a-kind product ids
//   POST /api/confirm   mark a paid session's one-of-a-kind pieces as sold
//   POST /api/founder   check a Founder discount code
//   POST /api/shipping  quote shipping for a cart to a ZIP code
//
// SECURITY: the browser sends product IDs and quantities only. Prices come from
// catalog.json on this side of the wire. Never trust a price from the client.

import CATALOG from './public/catalog.json';

// ---------------- shipping ----------------
// With a SHIPPO_API_KEY secret set, shipping is live USPS/UPS rates quoted by
// Shippo to the customer's ZIP. Without one (or if Shippo is down), it falls
// back to this flat rate so checkout never breaks.
const FLAT_SHIPPING_CENTS = 895;
const FLAT_SHIPPING_LABEL = 'Standard shipping';

const SHIP_FROM = { name: 'Queen Bee Creations', city: 'Tucson', state: 'AZ', zip: '85736', country: 'US' };
const CARRIERS = ['USPS', 'UPS'];
const MAX_RATE_OPTIONS = 3;
const HANDLING_CENTS = 0; // added to every live rate (box, tape, fill), if wanted
const PACKING_OZ = 8; // box + padding weight per order

// Per-product size comes from catalog.json "ship": {"oz": 20, "in": [10, 8, 6]}.
// These defaults are ESTIMATES used until real weights are filled in.
const DEFAULT_PARCEL = {
  'beespoke-laser': { oz: 12, in: [12, 12, 3] },
  default: { oz: 32, in: [12, 10, 8] },
};
const parcelOf = (p) => p.ship || DEFAULT_PARCEL[p.page] || DEFAULT_PARCEL.default;

// Everything goes in one box: as long and wide as the biggest item, and tall
// enough to hold the combined volume (with 20% slack for padding).
function buildParcel(lines) {
  let oz = PACKING_OZ, vol = 0, L = 0, W = 0;
  for (const { product, qty } of lines) {
    const p = parcelOf(product);
    const [l, w, h] = [...p.in].sort((a, b) => b - a);
    oz += p.oz * qty;
    vol += l * w * h * qty;
    L = Math.max(L, l);
    W = Math.max(W, w);
  }
  const H = Math.max(1, Math.ceil((vol * 1.2) / (L * W)));
  return {
    length: String(L), width: String(W), height: String(H), distance_unit: 'in',
    weight: String(oz), mass_unit: 'oz',
  };
}

const isZip = (z) => typeof z === 'string' && /^\d{5}$/.test(z);

// Returns up to MAX_RATE_OPTIONS cheapest rates: [{ cents, label, days }].
async function quoteShipping(env, lines, zip) {
  const res = await fetch('https://api.goshippo.com/shipments/', {
    method: 'POST',
    headers: { Authorization: `ShippoToken ${env.SHIPPO_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      address_from: SHIP_FROM,
      address_to: { zip, country: 'US' },
      parcels: [buildParcel(lines)],
      async: false,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Shippo ${res.status}: ${JSON.stringify(data).slice(0, 300)}`);

  const seen = new Set();
  const rates = (data.rates || [])
    .filter((r) => r.currency === 'USD' && CARRIERS.includes(r.provider))
    .map((r) => ({
      cents: Math.round(parseFloat(r.amount) * 100) + HANDLING_CENTS,
      label: `${r.provider} ${r.servicelevel?.name || ''}`.trim(),
      days: Number.isInteger(r.estimated_days) ? r.estimated_days : null,
    }))
    .sort((a, b) => a.cents - b.cents)
    .filter((r) => r.cents > 0 && !seen.has(r.label) && seen.add(r.label))
    .slice(0, MAX_RATE_OPTIONS);
  if (!rates.length) throw new Error('Shippo returned no usable rates');
  return rates;
}

const flatRate = () => [{ cents: FLAT_SHIPPING_CENTS, label: FLAT_SHIPPING_LABEL, days: null }];

const MAX_QTY_PER_ITEM = 25;
const MAX_LINE_ITEMS = 20;

const BY_ID = new Map(CATALOG.map((p) => [p.id, p]));

// Seasonal collection pieces are one-of-a-kind: once bought, they're gone.
// BeeSpoke laser kits are cut to order, so they never sell out, and so does any
// catalog item marked "restockable": true (e.g. Who Hash, sold by the piece).
// Keep in sync with isOneOff() in public/cart.js.
const isOneOff = (p) => p.page !== 'beespoke-laser' && !p.restockable;
const soldKey = (id) => `sold:${id}`;

async function soldIds(env) {
  const ids = [];
  let cursor;
  do {
    const page = await env.STOCK.list({ prefix: 'sold:', cursor });
    for (const k of page.keys) ids.push(k.name.slice(5));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return ids;
}

// Validates a cart from the browser against the catalog and stock.
async function readCart(env, cart) {
  if (!Array.isArray(cart) || cart.length === 0) return { error: 'Your cart is empty.' };
  if (cart.length > MAX_LINE_ITEMS) return { error: 'Too many items in one order.' };
  const lines = [];
  for (const entry of cart) {
    const product = BY_ID.get(entry?.id);
    if (!product) return { error: 'That item is no longer available.' };
    if (product.price_cents === null) {
      return { error: `"${product.name}" is not priced for online checkout yet.` };
    }
    const qty = Math.floor(Number(entry.qty));
    const maxQty = isOneOff(product) ? 1 : MAX_QTY_PER_ITEM;
    if (!Number.isFinite(qty) || qty < 1 || qty > maxQty) {
      return { error: `Invalid quantity for "${product.name}".` };
    }
    if (isOneOff(product) && (await env.STOCK.get(soldKey(product.id)))) {
      return {
        error: `Sorry, "${product.name}" just sold. Remove it from your cart, or message me about a custom one.`,
        status: 409,
      };
    }
    lines.push({ product, qty });
  }
  return { lines };
}

// Founders discount. Codes live in the STOCK KV namespace as
// "founder:<CODE>" = who it belongs to (kept out of the public repo).
// Merchandise subtotal >= $50 gets 20% off, under $50 gets 15% off.
// Shipping is never discounted. Keep in sync with founderPct() in cart.js.
const FOUNDER_THRESHOLD_CENTS = 5000;
const founderPct = (subtotalCents) => (subtotalCents >= FOUNDER_THRESHOLD_CENTS ? 20 : 15);
const normCode = (c) => (typeof c === 'string' ? c.toUpperCase().replace(/[^A-Z0-9-]/g, '') : '');

async function founderFor(env, code) {
  const c = normCode(code);
  if (!c || c.length > 40) return null;
  const who = await env.STOCK.get(`founder:${c}`);
  return who ? { code: c, who } : null;
}

// Stripe Checkout applies discounts through coupons. Create the two founder
// coupons the first time they're needed instead of requiring dashboard setup.
async function ensureCoupon(env, pct) {
  const id = `QBC_FOUNDER_${pct}`;
  const auth = { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` };
  const got = await fetch(`https://api.stripe.com/v1/coupons/${id}`, { headers: auth });
  if (got.ok) return id;
  const made = await fetch('https://api.stripe.com/v1/coupons', {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: formEncode({ id, percent_off: pct, duration: 'once', name: `Founder ${pct}% off` }).toString(),
  });
  if (!made.ok) {
    const err = await made.json().catch(() => ({}));
    // Two checkouts racing to create it is fine.
    if (err?.error?.code !== 'resource_already_exists') {
      throw new Error(`coupon create failed: ${err?.error?.message || made.status}`);
    }
  }
  return id;
}

// Looks the session up at Stripe (never trusts the browser), and if it's paid,
// marks every one-of-a-kind piece in it as sold. Safe to call repeatedly.
async function confirmSession(env, sessionId) {
  const res = await fetch(
    `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}` +
      '?expand[]=line_items.data.price.product',
    { headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` } }
  );
  if (!res.ok) return { ok: false, status: res.status };
  const session = await res.json();
  if (session.payment_status !== 'paid') return { ok: false, status: 409 };

  const sold = [];
  for (const li of session.line_items?.data || []) {
    const id = li.price?.product?.metadata?.product_id;
    const product = BY_ID.get(id);
    if (product && isOneOff(product)) {
      await env.STOCK.put(soldKey(id), session.id);
      sold.push(id);
    }
  }
  return { ok: true, sold };
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });

// Stripe's REST API takes form-encoded bodies with bracketed nested keys.
function formEncode(obj, prefix = '', out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') formEncode(v, key, out);
    else out.append(key, String(v));
  }
  return out;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Real files are served before this runs. "/" isn't a file, so map it to
    // the storefront (see html_handling in wrangler.jsonc).
    if (url.pathname === '/') {
      return env.ASSETS.fetch(new URL('/index.html', url));
    }

    if (url.pathname === '/api/stock' && request.method === 'GET') {
      return json({ sold: await soldIds(env) });
    }

    if (url.pathname === '/api/confirm' && request.method === 'POST') {
      if (!env.STRIPE_SECRET_KEY) return json({ error: 'Not configured.' }, 503);
      let sessionId;
      try {
        sessionId = (await request.json()).session_id;
      } catch {
        return json({ error: 'Malformed request.' }, 400);
      }
      if (typeof sessionId !== 'string' || !/^cs_[A-Za-z0-9_]{10,200}$/.test(sessionId)) {
        return json({ error: 'Invalid session.' }, 400);
      }
      const result = await confirmSession(env, sessionId);
      if (!result.ok) return json({ error: 'Could not confirm order.' }, result.status === 409 ? 409 : 400);
      return json({ sold: result.sold });
    }

    if (url.pathname === '/api/founder' && request.method === 'POST') {
      let code;
      try {
        code = (await request.json()).code;
      } catch {
        return json({ error: 'Malformed request.' }, 400);
      }
      const f = await founderFor(env, code);
      return f ? json({ valid: true, code: f.code }) : json({ valid: false }, 404);
    }

    if (url.pathname === '/api/shipping' && request.method === 'POST') {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: 'Malformed request.' }, 400);
      }
      if (!env.SHIPPO_API_KEY) return json({ mode: 'flat', options: flatRate() });
      if (!body.zip) return json({ mode: 'live' });
      if (!isZip(body.zip)) return json({ mode: 'live', error: 'Enter a 5-digit ZIP code.' }, 400);
      const { lines, error, status } = await readCart(env, body.items);
      if (error) return json({ mode: 'live', error }, status || 400);
      try {
        return json({ mode: 'live', zip: body.zip, options: await quoteShipping(env, lines, body.zip) });
      } catch (err) {
        console.error('Shipping quote failed', err);
        return json({ mode: 'live', zip: body.zip, options: flatRate(), fallback: true });
      }
    }

    if (url.pathname !== '/api/checkout') {
      return json({ error: 'Not found' }, 404);
    }
    if (request.method !== 'POST') {
      return json({ error: 'Method not allowed' }, 405);
    }
    if (!env.STRIPE_SECRET_KEY) {
      console.error('STRIPE_SECRET_KEY is not set');
      return json({ error: 'Checkout is not configured yet.' }, 503);
    }

    let cart, founderCode, shipZip;
    try {
      const body = await request.json();
      cart = body.items;
      founderCode = body.founder_code;
      shipZip = body.zip;
    } catch {
      return json({ error: 'Malformed request.' }, 400);
    }

    let founder = null;
    if (founderCode) {
      founder = await founderFor(env, founderCode);
      if (!founder) {
        return json({ error: "That Founder code isn't valid. Remove it or check the spelling." }, 400);
      }
    }
    const checked = await readCart(env, cart);
    if (checked.error) return json({ error: checked.error }, checked.status || 400);

    // Shipping: re-quote here rather than trusting anything the browser sent.
    let shipRates = flatRate();
    if (env.SHIPPO_API_KEY) {
      if (!isZip(shipZip)) {
        return json({ error: 'Enter your 5-digit shipping ZIP code in the cart first.' }, 400);
      }
      try {
        shipRates = await quoteShipping(env, checked.lines, shipZip);
      } catch (err) {
        console.error('Shipping quote failed at checkout, using flat rate', err);
      }
    }

    const origin = url.origin;
    const line_items = [];
    let subtotal = 0;

    for (const { product, qty } of checked.lines) {
      subtotal += product.price_cents * qty;
      line_items.push({
        quantity: qty,
        price_data: {
          currency: 'usd',
          unit_amount: product.price_cents, // server-side price. authoritative.
          product_data: {
            name: product.name,
            description: product.desc || undefined,
            // Stripe needs absolute URLs; the catalog stores site-root paths.
            images: product.image ? { 0: new URL(product.image, origin).href } : undefined,
            metadata: { product_id: product.id },
          },
        },
      });
    }

    const payload = {
      mode: 'payment',
      line_items: Object.fromEntries(line_items.map((li, i) => [i, li])),
      success_url: `${origin}/success.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/cancel.html`,
      shipping_address_collection: { allowed_countries: { 0: 'US' } },
      shipping_options: Object.fromEntries(
        shipRates.map((r, i) => [
          i,
          {
            shipping_rate_data: {
              type: 'fixed_amount',
              display_name: r.label,
              fixed_amount: { amount: r.cents, currency: 'usd' },
              delivery_estimate: r.days
                ? {
                    minimum: { unit: 'business_day', value: r.days },
                    maximum: { unit: 'business_day', value: r.days + 2 },
                  }
                : undefined,
            },
          },
        ])
      ),
      phone_number_collection: { enabled: true },
      // Rates were quoted to this ZIP. If the address typed at Stripe has a
      // different ZIP, compare the two before buying the label.
      metadata: env.SHIPPO_API_KEY ? { quoted_ship_zip: shipZip } : {},
    };

    if (founder) {
      const pct = founderPct(subtotal);
      try {
        payload.discounts = { 0: { coupon: await ensureCoupon(env, pct) } };
      } catch (err) {
        console.error('Founder coupon error', err);
        return json({ error: 'Could not apply the Founder discount. Please try again.' }, 502);
      }
      Object.assign(payload.metadata, { founder_code: founder.code, founder: founder.who, founder_pct: pct });
    }

    let res;
    try {
      res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: formEncode(payload).toString(),
      });
    } catch (err) {
      console.error('Stripe request failed', err);
      return json({ error: 'Could not reach the payment processor.' }, 502);
    }

    const session = await res.json();

    if (!res.ok || !session.url) {
      // Stripe's raw message can leak config detail; log it, show a generic one.
      console.error('Stripe error', res.status, session?.error?.message);
      return json({ error: 'Could not start checkout. Please try again.' }, 502);
    }

    return json({ url: session.url });
  },
};
