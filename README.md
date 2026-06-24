# Queen Bee Creations

Handmade-goods shop — `queenbeecreations.shop`.

## Structure
- `index.html` — single-file storefront (CSS/JS inline, images embedded).
- `server.js` — tiny Node static server (Railway/Heroku-style `PORT`).

## Selling model
Real card payments via embedded **Stripe buy buttons / payment links** (no full storefront backend). Products are created in Stripe; their buy buttons are embedded per product on the site.

## Local preview
```bash
node server.js   # http://localhost:3000
```

## Deploy
Push to `main` on GitHub → Railway auto-deploys → `queenbeecreations.shop` (Cloudflare DNS). Set a `PORT` variable on Railway and point the domain like the OffGrid Sensei setup.
