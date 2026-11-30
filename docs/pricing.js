/* FlyPilot site fiyat okuyucusu (pricing.json → fiyat kartı, düğmeler, geri sayım, diğer ödeme yolları, duyuru).
   Kurallar programdaki Core/Pricing/PricingRules.cs ile aynıdır. JSON okunamazsa HTML'deki sabit fiyat kalır.
   Önizleme: Studio sayfaya window.FP_PRICING_PREVIEW (taslak dosya) ve window.FP_NOW_UTC (gösterilecek an) koyar. */
(function () {
  'use strict';
  var SYMBOL = { EUR: '€', USD: '$', GBP: '£', TRY: '₺' };
  var LANG = (document.documentElement.lang || 'en').slice(0, 2);

  function now() { return window.FP_NOW_UTC ? new Date(window.FP_NOW_UTC) : new Date(); }
  function fmt(v, cur) {
    var s = SYMBOL[(cur || '').toUpperCase()] || ((cur || '') + ' ');
    return s + (Math.floor(v) === v ? String(v) : v.toFixed(2));
  }
  function tr(dict) { if (!dict) return ''; return dict[LANG] || dict.en || dict[Object.keys(dict)[0]] || ''; }
  function live(c) { return (c.status || 'planned') === 'planned'; }
  function channels(doc) { return doc.channels || []; }
  function mainChannel(doc) {
    var list = channels(doc);
    return list.filter(function (c) { return c.id === doc.main_channel && (c.status || 'active') === 'active'; })[0]
      || list.filter(function (c) { return (c.status || 'active') === 'active'; })[0] || null;
  }
  function mainProduct(doc) {
    var p = doc.products || [];
    return p.filter(function (x) { return x.main; })[0] || p[0] || null;
  }
  function campaignChannels(doc, c) {
    var all = !c.channels || c.channels.length === 0 || c.channels.indexOf('*') >= 0;
    return channels(doc).filter(function (ch) {
      return (ch.status || 'active') === 'active' && ch.products && ch.products[c.product] && (all || c.channels.indexOf(ch.id) >= 0);
    });
  }
  function activeCampaign(doc, productId, t, channelId) {
    var list = (doc.campaigns || []).filter(function (c) {
      return c.product === productId && live(c) && new Date(c.start_utc) <= t && t < new Date(c.end_utc)
        && (!channelId || campaignChannels(doc, c).some(function (ch) { return ch.id === channelId; }));
    });
    list.sort(function (a, b) { return a.price - b.price; });
    return list[0] || null;
  }
  function offerLink(type, url, code) {
    if (!url || !code) return url;
    return type === 'gumroad' ? url.replace(/\/+$/, '') + '/' + encodeURIComponent(code) : url;
  }
  /* PricingRules.Offer ile aynı */
  function offer(doc, t) {
    var p = mainProduct(doc); if (!p) return null;
    var main = mainChannel(doc);
    var cp = main && main.products ? main.products[p.id] : null;
    var price = cp && cp.price != null ? cp.price : p.list_price;
    var url = cp ? cp.url : '';
    var c = activeCampaign(doc, p.id, t, main ? main.id : null);
    if (!c) return { product: p, price: price, currency: doc.currency || 'EUR', url: url, campaign: null, strike: null };
    var cprice = c.channel_prices && main && c.channel_prices[main.id] != null ? c.channel_prices[main.id] : c.price;
    var strike = c.reference_price != null && c.reference_price > cprice ? c.reference_price : null;
    return { product: p, price: cprice, currency: doc.currency || 'EUR', url: offerLink(main.type, url, c.code), campaign: c, strike: strike };
  }
  function others(doc, productId) {
    var main = mainChannel(doc);
    return channels(doc).filter(function (c) {
      return (c.status || 'active') === 'active' && (!main || c.id !== main.id) && c.products && c.products[productId];
    });
  }
  function left(ms) {
    if (ms <= 0) return '0m';
    var m = Math.floor(ms / 60000), d = Math.floor(m / 1440), h = Math.floor(m / 60) % 24, mm = m % 60, s = Math.floor(ms / 1000) % 60;
    if (d > 0) return d + 'd ' + h + 'h ' + mm + 'm';
    if (h > 0) return h + 'h ' + mm + 'm ' + s + 's';
    return mm + 'm ' + s + 's';
  }
  function all(sel) { return Array.prototype.slice.call(document.querySelectorAll(sel)); }

  var doc = null, timer = null, lastKey = '';

  function render() {
    if (!doc) return;
    var t = now(), o = offer(doc, t);
    if (!o) return;
    var key = (o.campaign ? o.campaign.id : '-') + '|' + o.price;
    var c = o.campaign;
    all('[data-fp-price]').forEach(function (el) { el.textContent = fmt(o.price, o.currency); });
    all('[data-fp-old]').forEach(function (el) {
      if (o.strike != null) { el.textContent = fmt(o.strike, o.currency); el.hidden = false; } else { el.hidden = true; }
    });
    all('[data-fp-buy]').forEach(function (el) { if (o.url) el.href = o.url; });
    all('[data-fp-campaign]').forEach(function (el) { el.hidden = !c; });
    all('[data-fp-campaign-name]').forEach(function (el) { el.textContent = c ? tr(c.name) : ''; });
    all('[data-fp-countdown]').forEach(function (el) {
      var show = c && (!c.show || c.show.countdown !== false);
      el.hidden = !show;
      if (show) el.textContent = 'ends in ' + left(new Date(c.end_utc) - t);
    });
    if (key !== lastKey) {
      lastKey = key;
      var box = document.querySelector('[data-fp-other]');
      if (box) {
        var list = others(doc, o.product.id);
        box.hidden = list.length === 0;
        var links = box.querySelector('[data-fp-other-links]') || box;
        links.innerHTML = '';
        list.forEach(function (ch, i) {
          var cp = ch.products[o.product.id];
          var a = document.createElement('a');
          var camp = activeCampaign(doc, o.product.id, t, ch.id);
          a.href = offerLink(ch.type, cp.url || ch.store_url, camp ? camp.code : '');
          a.rel = 'noopener'; a.target = '_blank';
          var price = camp ? (camp.channel_prices && camp.channel_prices[ch.id] != null ? camp.channel_prices[ch.id] : camp.price)
                           : (cp.price != null ? cp.price : o.product.list_price);
          a.textContent = ch.name + ' · ' + fmt(price, ch.currency || doc.currency);
          if (i > 0) links.appendChild(document.createTextNode('  ·  '));
          links.appendChild(a);
        });
      }
      var bar = document.querySelector('[data-fp-announce]');
      if (bar) {
        var a = doc.announcement, on = a && a.enabled !== false && tr(a.text)
          && (!a.start_utc || new Date(a.start_utc) <= t) && (!a.end_utc || t < new Date(a.end_utc));
        if (!on && c && c.show && c.show.announcement) {
          a = { text: { en: tr(c.name) + ' — ' + fmt(o.price, o.currency) + (o.strike ? ' (was ' + fmt(o.strike, o.currency) + ')' : '') }, link: o.url };
          on = true;
        }
        bar.hidden = !on;
        if (on) {
          var link = bar.querySelector('a') || bar;
          link.textContent = tr(a.text);
          if (link.tagName === 'A' && a.link) link.href = a.link;
        }
      }
    }
    // geri sayım saniyede bir; kampanya yoksa bir sonraki değişime kadar dakikada bir
    clearTimeout(timer);
    timer = setTimeout(render, c ? 1000 : 60000);
  }

  function start(d) { doc = d; render(); }

  window.FlyPilotPricing = { offer: offer, others: others, fmt: fmt, activeCampaign: activeCampaign };

  if (window.FP_PRICING_PREVIEW) { start(window.FP_PRICING_PREVIEW); return; }
  fetch('pricing.json?t=' + Date.now(), { cache: 'no-store' })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (d) { if (d && d.schema <= 1) start(d); })
    .catch(function () { /* sabit HTML fiyatı kalır */ });

})();
