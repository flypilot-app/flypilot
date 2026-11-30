#!/usr/bin/env node
/*
  FlyPilot fiyat zamanlayıcısı (GitHub Actions; PC kapalıyken de çalışır).
    node .github/scripts/pricing-scheduler.mjs run    → 15 dakikada bir: kampanya kodlarını aç / kapat, elle kanal hatırlatması, rozet, status.json
    node .github/scripts/pricing-scheduler.mjs watch  → günde bir: fiyat bekçisi (kanalın gerçek fiyatı = pricing.json mı?)
  Kurallar programdaki Core/Pricing/PricingRules.cs ve Studio'daki Sales/Scheduling/CampaignScheduler.cs ile aynıdır:
    kod başlangıçtan 10 dk önce açılır, bitişte kapanır; yalnız bu zamanlayıcının açtığı kodlar kapatılır.
  Hata ve hatırlatmalar GitHub Issue olarak açılır (etiket flypilot-bot) → GitHub e-postayla bildirir. Aynı başlık açıksa yorum eklenir.
  Gizli anahtarlar: GUMROAD_ACCESS_TOKEN (Settings › Secrets › Actions), GITHUB_TOKEN (otomatik).
*/
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const LEAD_MINUTES = 10;
export const HEARTBEAT_HOURS = 6;
const SYMBOL = { EUR: '€', USD: '$', GBP: '£', TRY: '₺' };

// ---- pricing.json kuralları (PricingRules.cs ile aynı) ----

export const live = (c) => (c.status || 'planned') === 'planned';
const active = (ch) => (ch.status || 'active') === 'active';
export const tname = (d) => (d && (d.tr || d.en || Object.values(d)[0])) || '';

export function fmt(v, cur) {
  const s = SYMBOL[(cur || '').toUpperCase()] || `${cur} `;
  return s + (Math.floor(v) === v ? String(v) : v.toFixed(2));
}

export function mainChannel(doc) {
  const list = doc.channels || [];
  return list.find((c) => c.id === doc.main_channel && active(c)) || list.find(active) || null;
}

export function mainProduct(doc) {
  const p = doc.products || [];
  return p.find((x) => x.main) || p[0] || null;
}

export function campaignChannels(doc, c) {
  const all = !c.channels || c.channels.length === 0 || c.channels.includes('*');
  return (doc.channels || []).filter((ch) => active(ch) && ch.products && ch.products[c.product] && (all || c.channels.includes(ch.id)));
}

export function channelListPrice(doc, ch, productId) {
  const cp = ch.products && ch.products[productId];
  if (!cp) return null;
  if (cp.price != null) return cp.price;
  const p = (doc.products || []).find((x) => x.id === productId);
  return p ? p.list_price : null;
}

export const campaignPrice = (c, channelId) =>
  c.channel_prices && c.channel_prices[channelId] != null ? c.channel_prices[channelId] : c.price;

export function shouldBeOpen(c, now) {
  return live(c) && now >= new Date(new Date(c.start_utc).getTime() - LEAD_MINUTES * 60000) && now < new Date(c.end_utc);
}

export function activeCampaign(doc, productId, now, channelId) {
  const list = (doc.campaigns || []).filter((c) => c.product === productId && live(c)
    && new Date(c.start_utc) <= now && now < new Date(c.end_utc)
    && (!channelId || campaignChannels(doc, c).some((ch) => ch.id === channelId)));
  list.sort((a, b) => a.price - b.price);
  return list[0] || null;
}

export function badgeMessage(doc, now) {
  const p = mainProduct(doc);
  if (!p) return '';
  const main = mainChannel(doc);
  const list = main ? channelListPrice(doc, main, p.id) ?? p.list_price : p.list_price;
  const c = activeCampaign(doc, p.id, now, main && main.id);
  if (!c) return fmt(list, doc.currency || 'EUR');
  const price = main ? campaignPrice(c, main.id) : c.price;
  const pct = p.list_price > 0 && price < p.list_price ? Math.round(((p.list_price - price) / p.list_price) * 100) : 0;
  return fmt(price, doc.currency || 'EUR') + (pct > 0 ? ` · −${pct}%` : '');
}

// ---- plan: ne yapılacak ----

const isAuto = (ch) => ch.type === 'gumroad' && ch.caps && ch.caps.codes === 'auto';

/** Kampanya × kanal için yapılacaklar: open / close / manual_open / manual_close. */
export function plan(doc, status, now) {
  const actions = [];
  const codes = (status && status.codes) || [];
  const find = (cid, chid) => codes.find((s) => s.campaign === cid && s.channel === chid);
  for (const c of (doc.campaigns || []).filter(live)) {
    for (const ch of campaignChannels(doc, c)) {
      const st = find(c.id, ch.id);
      const open = shouldBeOpen(c, now);
      const ended = now >= new Date(c.end_utc);
      const cp = ch.products[c.product];
      if (isAuto(ch)) {
        if (open && (!st || st.state !== 'open')) {
          const list = channelListPrice(doc, ch, c.product);
          actions.push({ kind: 'open', campaign: c, channel: ch, ref: cp.ref, code: c.code,
            amountOff: Math.round((list - campaignPrice(c, ch.id)) * 100) / 100, maxUses: c.max_uses ?? null });
        } else if (ended && st && st.state === 'open') {
          actions.push({ kind: 'close', campaign: c, channel: ch, ref: cp.ref, code: st.code, codeId: st.code_id });
        }
      } else if (open && !st) {
        actions.push({ kind: 'manual_open', campaign: c, channel: ch });
      } else if (ended && st && st.state === 'manual_due' && (now - new Date(c.end_utc)) < 7 * 86400000) {
        actions.push({ kind: 'manual_close', campaign: c, channel: ch });
      }
    }
  }
  // kampanya silindi / taslağa alındı / kanaldan çıkarıldı / süre değişti ama kod hâlâ açık → kapat
  for (const st of codes.filter((s) => s.state === 'open')) {
    if (actions.some((a) => a.kind === 'close' && a.campaign.id === st.campaign && a.channel.id === st.channel)) continue;
    const c = (doc.campaigns || []).find((x) => x.id === st.campaign);
    const ch = (doc.channels || []).find((x) => x.id === st.channel);
    const stillOpen = c && ch && shouldBeOpen(c, now) && campaignChannels(doc, c).some((x) => x.id === ch.id) && c.code === st.code;
    if (!stillOpen && ch) {
      const product = c ? c.product : st.product;
      const ref = (ch.products && product && ch.products[product] && ch.products[product].ref) || st.ref;
      if (ref) actions.push({ kind: 'close', campaign: c || { id: st.campaign, name: { tr: st.campaign } }, channel: ch, ref, code: st.code, codeId: st.code_id });
    }
  }
  return actions;
}

// ---- Gumroad ----

export function gumroadClient(token, fetchImpl = fetch) {
  const api = 'https://api.gumroad.com/v2/';
  async function call(method, p, form) {
    const r = await fetchImpl(api + p, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
      body: form ? new URLSearchParams(form).toString() : undefined,
    });
    let body = {};
    try { body = await r.json(); } catch { /* boş */ }
    if (!r.ok || body.success !== true) {
      const err = new Error(`Gumroad ${method} ${p.split('?')[0]}: ${body.message || 'http ' + r.status}`);
      err.status = r.status;
      throw err;
    }
    return body;
  }
  const esc = encodeURIComponent;
  return {
    async open(ref, code, amountOff, maxUses) {
      const form = { name: code, amount_off: String(Math.round(amountOff * 100)), offer_type: 'cents' };
      if (maxUses > 0) form.max_purchase_count = String(maxUses);
      try {
        const b = await call('POST', `products/${esc(ref)}/offer_codes`, form);
        return { id: (b.offer_code && b.offer_code.id) || '' };
      } catch (e) {
        // aynı adlı kod zaten varsa (önceki çalışma yarım kaldıysa) onu kullan
        const list = await call('GET', `products/${esc(ref)}/offer_codes`);
        const found = (list.offer_codes || []).find((o) => (o.name || '').toUpperCase() === code.toUpperCase());
        if (found) return { id: found.id, reused: true };
        throw e;
      }
    },
    async close(ref, id, code) {
      let codeId = id;
      if (!codeId) {
        const list = await call('GET', `products/${esc(ref)}/offer_codes`);
        const found = (list.offer_codes || []).find((o) => (o.name || '').toUpperCase() === (code || '').toUpperCase());
        if (!found) return;
        codeId = found.id;
      }
      try {
        await call('DELETE', `products/${esc(ref)}/offer_codes/${esc(codeId)}`);
      } catch (e) {
        if (e.status !== 404) throw e;
      }
    },
    async price(ref) {
      const b = await call('GET', `products/${esc(ref)}`);
      return { price: (b.product.price || 0) / 100, currency: (b.product.currency || '').toUpperCase() };
    },
  };
}

// ---- GitHub Issue (e-posta bildirimi) ----

export function issueNotifier(token, repo, fetchImpl = fetch) {
  const api = `https://api.github.com/repos/${repo}/`;
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'flypilot-scheduler', 'X-GitHub-Api-Version': '2022-11-28' };
  return async function notify(title, body) {
    const r = await fetchImpl(`${api}issues?labels=flypilot-bot&state=open&per_page=100`, { headers });
    const open = r.ok ? await r.json() : [];
    const same = Array.isArray(open) ? open.find((i) => i.title === title) : null;
    if (same) {
      await fetchImpl(`${api}issues/${same.number}/comments`, { method: 'POST', headers, body: JSON.stringify({ body }) });
    } else {
      await fetchImpl(`${api}issues`, { method: 'POST', headers, body: JSON.stringify({ title, body, labels: ['flypilot-bot'] }) });
    }
  };
}

// ---- çalıştırma ----

const tr = (d) => new Date(d).toLocaleString('tr-TR', { timeZone: 'Europe/Istanbul', dateStyle: 'short', timeStyle: 'short' });
const iso = (d) => new Date(Math.floor(d.getTime() / 1000) * 1000).toISOString().replace('.000Z', 'Z');

/** 15 dakikalık iş. Yeni status döner; dosyaya yazmaz. */
export async function runOnce({ doc, status, now, gumroad, notify }) {
  const next = JSON.parse(JSON.stringify(status || {}));
  next.codes = next.codes || [];
  next.errors = next.errors || [];
  next.price_check = next.price_check || [];
  const set = (c, ch, patch) => {
    const i = next.codes.findIndex((s) => s.campaign === c.id && s.channel === ch.id);
    const row = { campaign: c.id, channel: ch.id, product: c.product, ...((i >= 0 && next.codes[i]) || {}), ...patch, changed_utc: iso(now) };
    if (i >= 0) next.codes[i] = row; else next.codes.push(row);
  };
  const actions = plan(doc, status, now);
  for (const a of actions) {
    const name = tname(a.campaign.name) || a.campaign.id;
    try {
      if (a.kind === 'open') {
        if (!gumroad) throw new Error('GUMROAD_ACCESS_TOKEN tanımlı değil (Settings › Secrets › Actions).');
        if (!(a.amountOff > 0)) throw new Error('indirim tutarı 0 ya da negatif (kanal fiyatı kampanya fiyatından düşük).');
        const r = await gumroad.open(a.ref, a.code, a.amountOff, a.maxUses);
        set(a.campaign, a.channel, { code: a.code, state: 'open', code_id: r.id || '', ref: a.ref, message: r.reused ? 'var olan kod kullanıldı' : '' });
      } else if (a.kind === 'close') {
        if (!gumroad) throw new Error('GUMROAD_ACCESS_TOKEN tanımlı değil.');
        await gumroad.close(a.ref, a.codeId, a.code);
        set(a.campaign, a.channel, { state: 'closed', message: '' });
      } else if (a.kind === 'manual_open') {
        const price = fmt(campaignPrice(a.campaign, a.channel.id), a.channel.currency || doc.currency);
        await notify(`Elle yap: ${a.channel.name} · ${name} başladı`,
          `**${a.channel.name}** kanalında elle yapılacak:\n\n- \`${a.campaign.code}\` kodunu aç ya da fiyatı **${price}** yap` +
          (a.campaign.max_uses ? ` (en çok ${a.campaign.max_uses} adet)` : '') +
          `\n- Bitiş: ${tr(a.campaign.end_utc)} (Türkiye saati)\n\nYapınca FlyPilot Studio'da işaretle ve bu kaydı kapat.`);
        set(a.campaign, a.channel, { code: a.campaign.code, state: 'manual_due', phase: 'open' });
      } else if (a.kind === 'manual_close') {
        const list = channelListPrice(doc, a.channel, a.campaign.product);
        await notify(`Elle yap: ${a.channel.name} · ${name} bitti`,
          `**${a.channel.name}** kanalında elle yapılacak:\n\n- \`${a.campaign.code}\` kodunu kapat` +
          (list != null ? ` ya da fiyatı **${fmt(list, a.channel.currency || doc.currency)}**'e geri al` : '') + '.');
        set(a.campaign, a.channel, { state: 'manual_due', phase: 'close' });
      }
    } catch (e) {
      const msg = String(e && e.message ? e.message : e);
      const prev = next.codes.find((s) => s.campaign === a.campaign.id && s.channel === a.channel.id);
      const repeated = prev && prev.message === msg;
      if (repeated) continue; // aynı hata: sessizce yeniden denenir (her 15 dk e-posta / commit olmasın)
      set(a.campaign, a.channel, { code: a.code || a.campaign.code, state: a.kind === 'close' ? 'open' : 'failed', message: msg });
      next.errors.push({ utc: iso(now), text: `${a.channel.name} · ${name} · ${a.kind}: ${msg}` });
      try {
        await notify(`Kampanya hatası: ${a.channel.name} · ${name}`,
          `Zamanlayıcı **${a.kind === 'close' ? 'kodu kapatamadı' : 'kodu açamadı'}** (${tr(now)}):\n\n> ${msg}\n\n` +
          `15 dakikada bir yeniden denenir. Anahtar geçersizse Studio › Ayarlar'daki adımlarla Secrets'taki GUMROAD_ACCESS_TOKEN'ı yenile.`);
      } catch { /* bildirim de olmazsa günlükte kalır */ }
    }
  }
  // bitmiş kampanyaların 60 günden eski satırları ve 50'den fazla hata atılır
  const keepAfter = now.getTime() - 60 * 86400000;
  next.codes = next.codes.filter((s) => s.state === 'open' || new Date(s.changed_utc || 0).getTime() >= keepAfter);
  next.errors = next.errors.slice(-50);
  next.badge = { ...(doc.badge || {}), message: badgeMessage(doc, now) };
  const changed = JSON.stringify(stripTimes(next)) !== JSON.stringify(stripTimes(status || {}));
  const beatOld = !status || !status.heartbeat_utc || now - new Date(status.heartbeat_utc) >= HEARTBEAT_HOURS * 3600000;
  if (changed || beatOld) {
    next.generated_utc = iso(now);
    next.heartbeat_utc = iso(now);
  }
  return { status: next, write: changed || beatOld, actions };
}

function stripTimes(s) {
  const { generated_utc, heartbeat_utc, ...rest } = s || {};
  return rest;
}

/** Günlük fiyat bekçisi. */
export async function watchOnce({ doc, status, now, gumroad, notify }) {
  const next = JSON.parse(JSON.stringify(status || {}));
  next.price_check = [];
  for (const ch of (doc.channels || []).filter((c) => active(c) && c.type === 'gumroad')) {
    for (const [pid, cp] of Object.entries(ch.products || {})) {
      if (!cp.ref) continue;
      const expected = channelListPrice(doc, ch, pid);
      let actual = null;
      let ok = false;
      try {
        if (!gumroad) throw new Error('GUMROAD_ACCESS_TOKEN tanımlı değil.');
        const r = await gumroad.price(cp.ref);
        actual = r.price;
        ok = Math.abs(r.price - expected) < 0.005 && (!r.currency || r.currency === (ch.currency || doc.currency));
      } catch (e) {
        next.errors = [...(next.errors || []), { utc: iso(now), text: `Fiyat bekçisi ${ch.name} · ${pid}: ${e.message}` }].slice(-50);
      }
      next.price_check.push({ channel: ch.id, product: pid, expected, actual, ok, checked_utc: iso(now) });
      if (actual != null && !ok) {
        await notify(`Fiyat farkı: ${ch.name} · ${pid}`,
          `${ch.name}'daki gerçek fiyat **${fmt(actual, ch.currency || doc.currency)}**, pricing.json'daki **${fmt(expected, ch.currency || doc.currency)}**.\n\n` +
          `Gumroad API ürün fiyatını değiştirmeye izin vermiyor: Gumroad'da elle düzelt (Studio › Pano › "Gumroad'da aç").`);
      }
    }
  }
  next.generated_utc = iso(now);
  return { status: next, write: true };
}

// ---- komut satırı ----

async function main() {
  const mode = process.argv[2] || 'run';
  const root = process.env.FP_ROOT || process.cwd();
  const pricingFile = path.join(root, 'docs', 'pricing.json');
  const statusFile = path.join(root, 'docs', 'status.json');
  const doc = JSON.parse(fs.readFileSync(pricingFile, 'utf8').replace(/^﻿/, ''));
  const status = fs.existsSync(statusFile) ? JSON.parse(fs.readFileSync(statusFile, 'utf8')) : null;
  const token = process.env.GUMROAD_ACCESS_TOKEN || '';
  const gumroad = token ? gumroadClient(token) : null;
  const notify = process.env.GITHUB_TOKEN && process.env.GITHUB_REPOSITORY
    ? issueNotifier(process.env.GITHUB_TOKEN, process.env.GITHUB_REPOSITORY)
    : async (title, body) => console.log(`[bildirim] ${title}\n${body}`);
  const now = process.env.FP_NOW ? new Date(process.env.FP_NOW) : new Date();
  const res = mode === 'watch'
    ? await watchOnce({ doc, status, now, gumroad, notify })
    : await runOnce({ doc, status, now, gumroad, notify });
  for (const a of res.actions || []) console.log(`${a.kind} ${a.channel.id} ${a.campaign.id} ${a.code || ''}`);
  if (res.write) {
    fs.writeFileSync(statusFile, JSON.stringify(res.status, null, 2) + '\n');
    console.log('status.json yazıldı');
  } else {
    console.log('değişiklik yok');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
