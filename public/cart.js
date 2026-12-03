/* Queen Bee Creations — cart + Stripe Checkout handoff.
 *
 * Self-contained: injects its own styles and markup so each page only needs
 *   <script src="/cart.js" defer></script>
 *
 * The cart stores product IDs and quantities in localStorage. Prices here are
 * for DISPLAY ONLY — worker.js recomputes every total from catalog.json before
 * charging, so a tampered cart can't change what Stripe collects.
 */
(function () {
  'use strict';

  var KEY = 'qbc.cart.v1';
  var ZIP_KEY = 'qbc.zip.v1';

  // Shipping comes from /api/shipping: either a flat rate, or live USPS/UPS
  // rates for the ZIP entered here. Display only; worker.js re-quotes at checkout.
  // ship.sig records which cart+ZIP the current quote is for.
  var ship = { mode: null, options: null, error: '', sig: null, fallback: false };
  function getZip() { try { return localStorage.getItem(ZIP_KEY) || ''; } catch (e) { return ''; } }
  function setZip(z) { try { z ? localStorage.setItem(ZIP_KEY, z) : localStorage.removeItem(ZIP_KEY); } catch (e) {} }

  var EMAIL = 'queendebeecreations@gmail.com';
  var FOUNDER_KEY = 'qbc.founder.v1';

  // Founders discount: 20% at $50+ merchandise, 15% under. Display only;
  // worker.js verifies the code and applies the real discount in Stripe.
  function founderPct(subtotalCents) { return subtotalCents >= 5000 ? 20 : 15; }
  function getFounder() { try { return localStorage.getItem(FOUNDER_KEY) || ''; } catch (e) { return ''; } }
  function setFounder(code) {
    try { code ? localStorage.setItem(FOUNDER_KEY, code) : localStorage.removeItem(FOUNDER_KEY); } catch (e) {}
  }

  var catalog = null;
  var byId = {};
  var sold = {}; // product id -> true, from /api/stock
  var open = false;

  // Seasonal collection pieces are one-of-a-kind (one in stock). BeeSpoke
  // laser kits are cut to order, and items marked "restockable": true in
  // catalog.json never sell out. Keep in sync with isOneOff() in worker.js.
  function isOneOff(p) { return p && p.page !== 'beespoke-laser' && !p.restockable; }
  function maxQty(id) { return isOneOff(byId[id]) ? 1 : 25; }

  function customOrderHref(name) {
    return 'mailto:' + EMAIL +
      '?subject=' + encodeURIComponent('Custom order: ' + name) +
      '&body=' + encodeURIComponent('Hi Debee! I saw "' + name + '" sold out. Could you make me one like it?\n\n');
  }

  /* ---------------- state ---------------- */

  function load() {
    try {
      var raw = JSON.parse(localStorage.getItem(KEY));
      if (!Array.isArray(raw)) return [];
      return raw
        .filter(function (i) { return i && typeof i.id === 'string'; })
        .map(function (i) {
          return { id: i.id, qty: Math.min(25, Math.max(1, parseInt(i.qty, 10) || 1)) };
        });
    } catch (e) {
      return [];
    }
  }

  function save(items) {
    try {
      localStorage.setItem(KEY, JSON.stringify(items));
    } catch (e) { /* private browsing — cart just won't persist */ }
    render();
  }

  function count() {
    return load().reduce(function (n, i) { return n + i.qty; }, 0);
  }

  function add(id) {
    var items = load();
    var found = items.filter(function (i) { return i.id === id; })[0];
    if (found) {
      if (found.qty >= maxQty(id)) return false;
      found.qty += 1;
    } else {
      items.push({ id: id, qty: 1 });
    }
    save(items);
    return true;
  }

  function setQty(id, qty) {
    var items = load()
      .map(function (i) { return i.id === id ? { id: id, qty: qty } : i; })
      .filter(function (i) { return i.qty > 0; });
    save(items);
  }

  var money = function (cents) {
    return '$' + (cents / 100).toFixed(2);
  };

  /* ---------------- styles ---------------- */

  var CSS = [
    '.qbc-fab{position:fixed;right:20px;bottom:20px;z-index:900;display:none;align-items:center;gap:10px;',
      'background:#C2861A;color:#fff;border:none;cursor:pointer;font:800 15.5px/1 inherit;font-family:inherit;',
      'padding:15px 22px;border-radius:999px;box-shadow:0 10px 28px rgba(194,134,26,.42);',
      'transition:transform .15s ease,background .15s ease}',
    '.qbc-fab.on{display:inline-flex}',
    '.qbc-fab:hover{transform:translateY(-2px);background:#E0A92C}',
    '.qbc-fab .n{background:rgba(255,255,255,.24);border-radius:999px;padding:2px 9px;font-size:13.5px}',
    '.qbc-fab.bump{animation:qbc-bump .42s ease}',
    '@keyframes qbc-bump{0%{transform:none}35%{transform:scale(1.13)}100%{transform:none}}',

    '.qbc-scrim{position:fixed;inset:0;z-index:950;background:rgba(36,27,16,.5);opacity:0;pointer-events:none;',
      'transition:opacity .22s ease;backdrop-filter:blur(2px)}',
    '.qbc-scrim.on{opacity:1;pointer-events:auto}',

    '.qbc-panel{position:fixed;top:0;right:0;bottom:0;z-index:960;width:min(420px,100%);display:flex;flex-direction:column;',
      'background:#FFFDF8;box-shadow:-18px 0 48px rgba(36,27,16,.22);transform:translateX(100%);',
      'transition:transform .26s cubic-bezier(.4,0,.2,1)}',
    '.qbc-panel.on{transform:none}',

    '.qbc-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:22px 24px;',
      'border-bottom:1px solid rgba(51,39,26,.13);flex:0 0 auto}',
    '.qbc-head h2{margin:0;font-family:"Playfair Display",Georgia,serif;font-weight:800;font-size:22px;color:#241B10}',
    '.qbc-x{background:none;border:none;cursor:pointer;font-size:26px;line-height:1;color:#6E5C44;padding:4px 8px}',
    '.qbc-x:hover{color:#C2861A}',

    '.qbc-body{flex:1 1 auto;overflow-y:auto;padding:8px 24px}',
    '.qbc-empty{padding:56px 8px;text-align:center;color:#6E5C44;font-size:15.5px}',

    '.qbc-item{display:flex;gap:14px;padding:18px 0;border-bottom:1px solid rgba(51,39,26,.1)}',
    '.qbc-item img{width:72px;height:72px;object-fit:cover;border-radius:10px;flex:0 0 auto;background:#F4E4BE}',
    '.qbc-item .in{flex:1 1 auto;min-width:0}',
    '.qbc-item .nm{font-weight:700;font-size:14.5px;color:#241B10;line-height:1.35}',
    '.qbc-item .pr{color:#6E5C44;font-size:13.5px;margin-top:3px}',

    '.qbc-qty{display:inline-flex;align-items:center;gap:2px;margin-top:9px;border:1px solid rgba(51,39,26,.2);border-radius:999px}',
    '.qbc-qty button{width:28px;height:28px;background:none;border:none;cursor:pointer;color:#33271A;font-size:16px;line-height:1;border-radius:999px}',
    '.qbc-qty button:hover{background:#F4E4BE;color:#C2861A}',
    '.qbc-qty span{min-width:22px;text-align:center;font-weight:700;font-size:14px;color:#241B10}',

    '.qbc-foot{flex:0 0 auto;padding:20px 24px 24px;border-top:1px solid rgba(51,39,26,.13);background:#FBF5E9}',
    '.qbc-line{display:flex;justify-content:space-between;font-size:14.5px;color:#6E5C44;margin-bottom:7px}',
    '.qbc-line.tot{font-weight:800;font-size:18px;color:#241B10;margin:12px 0 16px;',
      'padding-top:12px;border-top:1px solid rgba(51,39,26,.13)}',
    '.qbc-go{width:100%;display:flex;align-items:center;justify-content:center;gap:9px;background:#C2861A;color:#fff;',
      'border:none;cursor:pointer;font:800 16px/1 inherit;font-family:inherit;padding:16px;border-radius:999px;',
      'box-shadow:0 8px 22px rgba(194,134,26,.28);transition:background .15s ease}',
    '.qbc-go:hover:not(:disabled){background:#E0A92C}',
    '.qbc-go:disabled{opacity:.6;cursor:progress}',
    '.qbc-note{margin:12px 0 0;text-align:center;font-size:12.5px;color:#6E5C44;line-height:1.5}',
    '.qbc-err{margin:0 0 12px;padding:11px 13px;border-radius:9px;background:#FBEAEA;color:#8A2B2B;',
      'font-size:13.5px;line-height:1.45;display:none}',
    '.qbc-err.on{display:block}',
    '.qbc-fc{display:flex;gap:8px;margin:0 0 14px}',
    '.qbc-fc input{flex:1 1 auto;min-width:0;padding:10px 13px;border:1px solid rgba(51,39,26,.25);border-radius:999px;',
      'font:600 14px/1.2 inherit;font-family:inherit;text-transform:uppercase;background:#fff;color:#241B10}',
    '.qbc-fc button{flex:0 0 auto;padding:10px 16px;border:1px solid #C2861A;border-radius:999px;background:none;',
      'color:#C2861A;font:800 13.5px/1 inherit;font-family:inherit;cursor:pointer}',
    '.qbc-fc button:hover{background:#C2861A;color:#fff}',
    '.qbc-fmsg{margin:-6px 0 12px;font-size:12.5px;color:#8A2B2B}',
    '.qbc-line.disc{color:#2E6B34;font-weight:700}',
    '.qbc-line.disc button{background:none;border:none;color:#6E5C44;cursor:pointer;font-size:12px;text-decoration:underline;padding:0 0 0 6px;font-family:inherit}',
    '.qbc-line button.qbc-zchg{background:none;border:none;color:#6E5C44;cursor:pointer;font-size:12px;text-decoration:underline;padding:0 0 0 6px;font-family:inherit}',
    '.qbc-hint{margin:-2px 0 8px;font-size:12.5px;color:#2E6B34}',

    // Add-to-cart is a <button> reusing the .buy pill styling; buttons don't
    // inherit font-family and ship a default border.
    '.card button.buy{border:none;cursor:pointer;font-family:inherit;line-height:1}',
    '.card a.buy.qbc-sold{background:#6E5C44;text-align:center;line-height:1.25}',
    '.card a.buy.qbc-sold:hover{background:#C2861A}',
    '.card.qbc-is-sold .ph img{filter:grayscale(.55);opacity:.8}',
    '.card.qbc-is-sold .price{text-decoration:line-through;opacity:.6}',
    '.qbc-qty button:disabled{opacity:.3;cursor:default;background:none}',

    '@media (prefers-reduced-motion:reduce){.qbc-panel,.qbc-scrim,.qbc-fab{transition:none}',
      '.qbc-fab.bump{animation:none}}',
  ].join('');

  /* ---------------- markup ---------------- */

  var fab, scrim, panel, body, foot, errBox;

  function build() {
    var style = document.createElement('style');
    style.textContent = CSS;
    document.head.appendChild(style);

    fab = document.createElement('button');
    fab.className = 'qbc-fab';
    fab.type = 'button';
    fab.innerHTML = 'Cart <span class="n">0</span>';
    fab.addEventListener('click', function () { toggle(true); });

    scrim = document.createElement('div');
    scrim.className = 'qbc-scrim';
    scrim.addEventListener('click', function () { toggle(false); });

    panel = document.createElement('aside');
    panel.className = 'qbc-panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Shopping cart');
    panel.setAttribute('aria-modal', 'true');
    panel.innerHTML =
      '<div class="qbc-head"><h2>Your Cart</h2>' +
      '<button class="qbc-x" type="button" aria-label="Close cart">&times;</button></div>' +
      '<div class="qbc-body"></div>' +
      '<div class="qbc-foot"></div>';

    panel.querySelector('.qbc-x').addEventListener('click', function () { toggle(false); });

    body = panel.querySelector('.qbc-body');
    foot = panel.querySelector('.qbc-foot');

    document.body.appendChild(fab);
    document.body.appendChild(scrim);
    document.body.appendChild(panel);

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && open) toggle(false);
    });
  }

  function toggle(want) {
    open = want;
    scrim.classList.toggle('on', open);
    panel.classList.toggle('on', open);
    document.documentElement.style.overflow = open ? 'hidden' : '';
    if (open) panel.querySelector('.qbc-x').focus();
  }

  /* ---------------- render ---------------- */

  function render() {
    if (!fab) return;

    var items = load();
    if (catalog) {
      // Drop sold pieces and clamp one-of-a-kind quantities to 1.
      var cleaned = items
        .filter(function (i) { return byId[i.id] && !sold[i.id]; })
        .map(function (i) { return { id: i.id, qty: Math.min(i.qty, maxQty(i.id)) }; });
      if (JSON.stringify(cleaned) !== JSON.stringify(items)) {
        items = cleaned;
        try { localStorage.setItem(KEY, JSON.stringify(items)); } catch (e) {}
      }
    }
    var n = items.reduce(function (a, i) { return a + i.qty; }, 0);

    fab.querySelector('.n').textContent = n;
    fab.classList.toggle('on', n > 0);
    if (n === 0 && open) toggle(false);

    if (!catalog) return;

    if (!items.length) {
      body.innerHTML = '<p class="qbc-empty">Your cart is empty.</p>';
      foot.innerHTML = '';
      return;
    }

    var subtotal = 0;
    body.innerHTML = '';

    items.forEach(function (i) {
      var p = byId[i.id];
      if (!p || p.price_cents === null) return;
      subtotal += p.price_cents * i.qty;

      var row = document.createElement('div');
      row.className = 'qbc-item';
      row.innerHTML =
        '<img src="' + p.image + '" alt="" loading="lazy" />' +
        '<div class="in"><div class="nm"></div>' +
        '<div class="pr">' + money(p.price_cents) + ' each</div>' +
        '<div class="qbc-qty">' +
        '<button type="button" data-d="-1" aria-label="Remove one">&minus;</button>' +
        '<span>' + i.qty + '</span>' +
        '<button type="button" data-d="1" aria-label="Add one"' +
        (i.qty >= maxQty(i.id) ? ' disabled title="One of a kind, only one available"' : '') +
        '>+</button>' +
        '</div></div>';

      // textContent, not innerHTML — product names contain quotes and dashes.
      row.querySelector('.nm').textContent = p.name;

      row.querySelectorAll('[data-d]').forEach(function (b) {
        b.addEventListener('click', function () {
          setQty(i.id, i.qty + parseInt(b.getAttribute('data-d'), 10));
        });
      });

      body.appendChild(row);
    });

    var code = getFounder();
    var pct = code ? founderPct(subtotal) : 0;
    var discount = Math.round(subtotal * pct / 100);

    var founderHtml = code
      ? '<div class="qbc-line disc"><span>Founder discount (' + pct + '%)' +
          '<button type="button" class="qbc-frm">remove</button></span><span>&minus;' + money(discount) + '</span></div>' +
        (pct < 20 ? '<p class="qbc-hint">Add ' + money(5000 - subtotal) + ' more to get 20% off.</p>' : '')
      : '<div class="qbc-fc qbc-founder"><input type="text" placeholder="Founder code" aria-label="Founder code" autocomplete="off" />' +
          '<button type="button" class="qbc-fapply">Apply</button></div><p class="qbc-fmsg" hidden></p>';

    var zip = getZip();
    var sig = JSON.stringify(items) + '|' + zip;
    if (ship.sig !== sig) refreshShipping(items, zip, sig);

    var quoted = ship.sig === sig && ship.options && ship.options.length;
    var shipCents = quoted ? ship.options[0].cents : null;
    var needZip = ship.mode === 'live' && !zip;
    var shipHtml;
    if (ship.mode === 'flat' && quoted) {
      shipHtml = '<div class="qbc-line"><span>Shipping (flat)</span><span>' + money(shipCents) + '</span></div>';
    } else if (needZip || (ship.mode === 'live' && ship.error)) {
      shipHtml =
        '<div class="qbc-fc qbc-zip"><input type="text" inputmode="numeric" maxlength="5" placeholder="Shipping ZIP code"' +
          ' aria-label="Shipping ZIP code" autocomplete="postal-code" value="' + (zip || '') + '" />' +
          '<button type="button" class="qbc-zapply">Get Rates</button></div>' +
        (ship.error ? '<p class="qbc-fmsg">' + ship.error + '</p>' : '') +
        '<div class="qbc-line"><span>Shipping</span><span>Enter ZIP</span></div>';
    } else if (ship.mode === 'live' && quoted) {
      shipHtml =
        '<div class="qbc-line"><span>Shipping to ' + zip +
          '<button type="button" class="qbc-zchg">change</button></span><span>' +
          (ship.options.length > 1 && !ship.fallback ? 'from ' : '') + money(shipCents) + '</span></div>' +
        (ship.options.length > 1 && !ship.fallback
          ? '<p class="qbc-hint">Choose ' + ship.options.map(function (o) { return o.label; }).join(', ') +
            ' at checkout.</p>'
          : '');
    } else {
      shipHtml = '<div class="qbc-line"><span>Shipping</span><span>Calculating…</span></div>';
    }

    foot.innerHTML =
      '<p class="qbc-err"></p>' +
      (code ? '' : founderHtml) +
      '<div class="qbc-line"><span>Subtotal</span><span>' + money(subtotal) + '</span></div>' +
      (code ? founderHtml : '') +
      shipHtml +
      '<div class="qbc-line tot"><span>' + (shipCents === null ? 'Total before shipping' : 'Total') +
        '</span><span>' + money(subtotal - discount + (shipCents || 0)) + '</span></div>' +
      '<button class="qbc-go" type="button"' + (shipCents === null ? ' disabled' : '') + '>Checkout &#9656;</button>' +
      '<p class="qbc-note">Secure payment by Stripe. Every piece is handmade to order.</p>';

    errBox = foot.querySelector('.qbc-err');
    foot.querySelector('.qbc-go').addEventListener('click', checkout);
    wireFounder();
    wireZip();
  }

  function refreshShipping(items, zip, sig) {
    ship.sig = sig;
    ship.options = null;
    ship.error = '';
    fetch('/api/shipping', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: items, zip: zip || undefined }),
    })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (ship.sig !== sig) return; // cart changed while this was in flight
        ship.mode = d.mode || 'flat';
        ship.options = d.options || null;
        ship.fallback = !!d.fallback;
        ship.error = d.error || '';
        render();
      })
      .catch(function () {
        if (ship.sig !== sig) return;
        ship.error = 'Could not get shipping rates. Please try again.';
        if (!ship.mode) ship.mode = 'live';
        render(); // shows the ZIP box with the error; Get Rates retries
      });
  }

  function wireZip() {
    var chg = foot.querySelector('.qbc-zchg');
    if (chg) chg.addEventListener('click', function () { setZip(''); render(); });

    var input = foot.querySelector('.qbc-zip input');
    if (!input) return;
    function apply() {
      var z = input.value.replace(/\D/g, '');
      if (z.length !== 5) {
        ship.error = 'Enter a 5-digit ZIP code.';
        render();
        return;
      }
      setZip(z);
      ship.sig = null; // force a fresh quote, even for the same ZIP
      render();
    }
    foot.querySelector('.qbc-zapply').addEventListener('click', apply);
    input.addEventListener('keydown', function (e) { if (e.key === 'Enter') apply(); });
  }

  function wireFounder() {
    var rm = foot.querySelector('.qbc-frm');
    if (rm) rm.addEventListener('click', function () { setFounder(''); render(); });

    var input = foot.querySelector('.qbc-founder input');
    if (!input) return;
    var btn = foot.querySelector('.qbc-fapply');
    var msg = foot.querySelector('.qbc-fmsg');

    function apply() {
      var val = input.value.trim();
      if (!val) return;
      btn.disabled = true;
      btn.textContent = '…';
      fetch('/api/founder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: val }),
      })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          if (d.valid) { setFounder(d.code); render(); return; }
          throw new Error();
        })
        .catch(function () {
          msg.textContent = "That code isn't recognized.";
          msg.hidden = false;
          btn.disabled = false;
          btn.textContent = 'Apply';
        });
    }
    btn.addEventListener('click', apply);
    input.addEventListener('keydown', function (e) { if (e.key === 'Enter') apply(); });
  }

  function fail(msg) {
    if (!errBox) return;
    errBox.textContent = msg;
    errBox.classList.add('on');
  }

  /* ---------------- checkout ---------------- */

  function checkout(e) {
    var btn = e.currentTarget;
    var items = load();
    if (!items.length) return;

    btn.disabled = true;
    btn.textContent = 'Starting checkout…';
    if (errBox) errBox.classList.remove('on');

    fetch('/api/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: items, founder_code: getFounder() || undefined, zip: getZip() || undefined }),
    })
      .then(function (r) {
        return r.json().then(function (d) { return { ok: r.ok, d: d }; });
      })
      .then(function (res) {
        if (!res.ok || !res.d.url) {
          // A revoked or mistyped code: drop it so the next try goes through.
          if (/Founder code/.test(res.d.error || '')) { setFounder(''); render(); }
          throw new Error(res.d.error || 'Checkout failed.');
        }
        window.location.href = res.d.url; // Stripe-hosted checkout
      })
      .catch(function (err) {
        fail(err.message || 'Something went wrong. Please try again.');
        btn.disabled = false;
        btn.innerHTML = 'Checkout &#9656;';
      });
  }

  /* ---------------- wire up ---------------- */

  function bindButtons() {
    document.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-add-to-cart]');
      if (!btn) return;
      e.preventDefault();

      var id = btn.getAttribute('data-add-to-cart');
      if (!byId[id] || sold[id]) return; // not loaded yet, unknown, or sold

      var added = add(id);

      var was = btn.innerHTML;
      btn.textContent = added ? 'Added ✓' : 'In Cart ✓';
      setTimeout(function () { btn.innerHTML = was; }, 1100);

      // Deliberately do NOT open the drawer here. Its scrim covers the grid,
      // so auto-opening would force close/add/close/add when building a
      // multi-item order. Pulse the badge instead; they open it when ready.
      fab.classList.remove('bump');
      void fab.offsetWidth; // restart the animation
      fab.classList.add('bump');
    });
  }

  // Swap Add to Cart for a custom-order email link on sold pieces.
  function markSold() {
    Object.keys(sold).forEach(function (id) {
      var p = byId[id];
      if (!p) return;
      document.querySelectorAll('[data-add-to-cart="' + id + '"]').forEach(function (btn) {
        var a = document.createElement('a');
        a.className = 'buy qbc-sold';
        a.href = customOrderHref(p.name);
        a.textContent = 'Out of Stock · Place Custom Order';
        btn.replaceWith(a);
        var card = a.closest('.card');
        if (card) card.classList.add('qbc-is-sold');
      });
    });
  }

  function start() {
    build();
    bindButtons();
    render();

    var stock = fetch('/api/stock', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : { sold: [] }; })
      .catch(function () { return { sold: [] }; });

    fetch('/catalog.json')
      .then(function (r) { return r.json(); })
      .then(function (list) {
        return stock.then(function (st) {
          (st.sold || []).forEach(function (id) { sold[id] = true; });
          catalog = list;
          list.forEach(function (p) { byId[p.id] = p; });
          markSold();
          render();
        });
      })
      .catch(function () {
        fail('Could not load product prices.');
      });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
