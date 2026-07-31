# Queen Bee Creations

Handmade-goods shop — `queenbeecreations.shop`.

## Structure

```
public/            everything served to the browser
  index.html         storefront (CSS/JS inline)
  halloween.html     seasonal collection pages
  christmas.html     …fall, thanksgiving, winter
  success.html       post-payment thank-you
  cancel.html        abandoned-checkout landing
  catalog.json       product catalog — the price source of truth
  cart.js            cart + checkout handoff
  img/               product photos, logo, icons
worker.js          Cloudflare Worker: POST /api/checkout
wrangler.jsonc     Cloudflare config
server.js          static-only preview server (no /api/checkout)
```

Only `public/` is published. Worker source, configs, and `.dev.vars` sit outside
it and are unreachable from the web.

## Selling model

Multi-item cart → **Stripe Checkout**, with flat-rate shipping charged once per
order. Products are *not* created in the Stripe dashboard; `catalog.json` is the
catalog and the Worker sends line items to Stripe per order.

**The security rule:** the browser cart holds product IDs and quantities only.
`worker.js` looks up every price in `catalog.json` server-side. A tampered cart
cannot change what Stripe charges — the client price is never read.

To change a price, edit `catalog.json`. Its `price_cents` drives the charge; the
`$…` in the HTML card is display text, so keep the two in sync.

Products with `"price_cents": null` are not purchasable — their cards keep the
original "Order ▸" Facebook link instead of an Add to Cart button, and the
Worker refuses them if one is forced into a request.

Flat shipping lives in two places that must match: `SHIPPING_CENTS` in
`worker.js` (what Stripe charges) and `SHIPPING_CENTS` in `public/cart.js`
(what the drawer displays).

## Local development

```bash
npx wrangler dev          # http://localhost:8787 — full site + /api/checkout
node server.js            # http://localhost:3000 — static only, no checkout
```

`wrangler dev` reads the Stripe test secret from `.dev.vars` (gitignored):

```
STRIPE_SECRET_KEY=sk_test_…
```

Test cards: `4242 4242 4242 4242`, any future expiry, any CVC.
Declined card: `4000 0000 0000 0002`.

## Deploy

```bash
npx wrangler secret put STRIPE_SECRET_KEY   # once per key change; never commit it
npx wrangler deploy
```

Cloudflare serves `public/` and runs `worker.js` for `/api/checkout`.

Note: `server.js`, `Procfile`, and `railway.json` are leftovers from the Railway
setup. Railway cannot serve `/api/checkout` (that logic is Worker-only), so
Cloudflare is the deploy target. `server.js` is still handy for previewing
static changes.

## Live checklist

- [ ] `STRIPE_SECRET_KEY` set as a Worker secret (live key, `sk_live_…`)
- [ ] Stripe account activated for live charges
- [ ] Prices filled in for the 11 `null` products, or left on Facebook
- [ ] `SHIPPING_CENTS` reflects real shipping cost
- [ ] One real test purchase completed end to end
