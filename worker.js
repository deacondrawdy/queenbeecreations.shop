// Cloudflare Worker: Stripe Checkout for Queen Bee Creations.
//
// Static assets are served before this runs (see wrangler.jsonc), so the only
// request that reaches here is POST /api/checkout.
//
// SECURITY: the browser sends product IDs and quantities only. Prices come from
// catalog.json on this side of the wire. Never trust a price from the client.

import CATALOG from './public/catalog.json';

// Flat shipping, charged once per order. Change this one number to reprice.
const SHIPPING_CENTS = 895;
const SHIPPING_LABEL = 'Standard shipping';

const MAX_QTY_PER_ITEM = 10;
const MAX_LINE_ITEMS = 20;

const BY_ID = new Map(CATALOG.map((p) => [p.id, p]));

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

    let cart;
    try {
      cart = (await request.json()).items;
    } catch {
      return json({ error: 'Malformed request.' }, 400);
    }
    if (!Array.isArray(cart) || cart.length === 0) {
      return json({ error: 'Your cart is empty.' }, 400);
    }
    if (cart.length > MAX_LINE_ITEMS) {
      return json({ error: 'Too many items in one order.' }, 400);
    }

    const origin = url.origin;
    const line_items = [];

    for (const entry of cart) {
      const product = BY_ID.get(entry?.id);
      if (!product) {
        return json({ error: 'That item is no longer available.' }, 400);
      }
      if (product.price_cents === null) {
        return json(
          { error: `"${product.name}" is not priced for online checkout yet.` },
          400
        );
      }

      const qty = Math.floor(Number(entry.qty));
      if (!Number.isFinite(qty) || qty < 1 || qty > MAX_QTY_PER_ITEM) {
        return json({ error: 'Invalid quantity.' }, 400);
      }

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
      shipping_options: {
        0: {
          shipping_rate_data: {
            type: 'fixed_amount',
            display_name: SHIPPING_LABEL,
            fixed_amount: { amount: SHIPPING_CENTS, currency: 'usd' },
          },
        },
      },
      phone_number_collection: { enabled: true },
    };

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
