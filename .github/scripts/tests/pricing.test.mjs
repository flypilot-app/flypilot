// node --test .github/scripts/tests   (bulutta ve GitHub'da çalışır; dış paket yok)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { plan, runOnce, watchOnce, badgeMessage, shouldBeOpen } from '../pricing-scheduler.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const example = () => JSON.parse(fs.readFileSync(path.join(here, 'pricing_example.json'), 'utf8'));
const D = (s) => new Date(s);

function fakeGumroad() {
  const calls = [];
  return {
    calls,
    async open(ref, code, amountOff, maxUses) { calls.push(['open', ref, code, amountOff, maxUses]); return { id: 'id-' + code }; },
    async close(ref, id, code) { calls.push(['close', ref, id, code]); },
    async price(ref) { calls.push(['price', ref]); return { price: 19.99, currency: 'EUR' }; },
  };
}
const notes = [];
const notify = async (title, body) => { notes.push({ title, body }); };

test('code opens 10 minutes before start, closes at end', async () => {
  const doc = example();
  const g = fakeGumroad();
  assert.equal(plan(doc, null, D('2026-12-10T16:49:00Z')).filter((a) => a.kind === 'open').length, 0);
  const r1 = await runOnce({ doc, status: null, now: D('2026-12-10T16:51:00Z'), gumroad: g, notify });
  assert.deepEqual(g.calls[0], ['open', 'pmHVwnqZ_rDJVdmJXts-FQ==', 'XMAS1199', 13, null]);
  const st = r1.status.codes.find((c) => c.campaign === 'xmas-2026' && c.channel === 'gumroad');
  assert.equal(st.state, 'open');
  assert.equal(st.code_id, 'id-XMAS1199');
  assert.ok(r1.write);

  // aynı anda tekrar çalışınca yeniden açmaz
  const r2 = await runOnce({ doc, status: r1.status, now: D('2026-12-10T17:06:00Z'), gumroad: g, notify });
  assert.equal(g.calls.filter((c) => c[0] === 'open').length, 1);

  // bitişte kapanır, ardından gelen hafta sonu kampanyası açılır (arka arkaya)
  const r3 = await runOnce({ doc, status: r2.status, now: D('2026-12-12T17:01:00Z'), gumroad: g, notify });
  assert.ok(g.calls.some((c) => c[0] === 'close' && c[2] === 'id-XMAS1199'));
  assert.ok(g.calls.some((c) => c[0] === 'open' && c[2] === 'WEEKEND1799' && c[3] === 7));
  assert.equal(r3.status.codes.find((c) => c.campaign === 'xmas-2026' && c.channel === 'gumroad').state, 'closed');
});

test('manual channels get one reminder issue at start and end', async () => {
  const doc = example();
  notes.length = 0;
  const r1 = await runOnce({ doc, status: null, now: D('2026-12-10T17:00:00Z'), gumroad: fakeGumroad(), notify });
  const shopier = notes.filter((n) => n.title.includes('Shopier'));
  assert.equal(shopier.length, 1);
  assert.match(shopier[0].body, /XMAS1199/);
  assert.match(shopier[0].body, /₺449/);
  // Payhip sürücüsü yok → elle
  assert.ok(notes.some((n) => n.title.includes('Payhip')));
  notes.length = 0;
  const r2 = await runOnce({ doc, status: r1.status, now: D('2026-12-11T00:00:00Z'), gumroad: fakeGumroad(), notify });
  assert.equal(notes.length, 0);
  await runOnce({ doc, status: r2.status, now: D('2026-12-12T17:05:00Z'), gumroad: fakeGumroad(), notify });
  assert.ok(notes.some((n) => n.title.includes('Shopier') && n.title.includes('bitti')));
});

test('deleted or drafted campaign closes the open code', async () => {
  const doc = example();
  const g = fakeGumroad();
  const r1 = await runOnce({ doc, status: null, now: D('2026-12-10T17:00:00Z'), gumroad: g, notify });
  doc.campaigns = doc.campaigns.filter((c) => c.id !== 'xmas-2026');
  await runOnce({ doc, status: r1.status, now: D('2026-12-10T18:00:00Z'), gumroad: g, notify });
  assert.ok(g.calls.some((c) => c[0] === 'close' && c[3] === 'XMAS1199'));
});

test('failure is reported once and retried', async () => {
  const doc = example();
  notes.length = 0;
  const bad = { async open() { throw new Error('401 bad token'); }, async close() {}, async price() { return { price: 0 }; } };
  const r1 = await runOnce({ doc, status: null, now: D('2026-12-10T17:00:00Z'), gumroad: bad, notify });
  assert.equal(r1.status.codes.find((c) => c.channel === 'gumroad').state, 'failed');
  assert.equal(notes.filter((n) => n.title.startsWith('Kampanya hatası')).length, 1);
  const r2 = await runOnce({ doc, status: r1.status, now: D('2026-12-10T17:15:00Z'), gumroad: bad, notify });
  assert.equal(notes.filter((n) => n.title.startsWith('Kampanya hatası')).length, 1);
  assert.equal(r2.write, false);
  const g = fakeGumroad();
  const r3 = await runOnce({ doc, status: r2.status, now: D('2026-12-10T17:30:00Z'), gumroad: g, notify });
  assert.equal(r3.status.codes.find((c) => c.channel === 'gumroad').state, 'open');
});

test('badge and heartbeat', async () => {
  const doc = example();
  assert.equal(badgeMessage(doc, D('2026-12-01T00:00:00Z')), '€24.99');
  assert.equal(badgeMessage(doc, D('2026-12-11T00:00:00Z')), '€11.99 · −52%');
  const r = await runOnce({ doc, status: null, now: D('2026-12-01T00:00:00Z'), gumroad: fakeGumroad(), notify });
  assert.equal(r.status.badge.message, '€24.99');
  assert.ok(r.write);
  const quiet = await runOnce({ doc, status: r.status, now: D('2026-12-01T01:00:00Z'), gumroad: fakeGumroad(), notify });
  assert.equal(quiet.write, false);
  const beat = await runOnce({ doc, status: r.status, now: D('2026-12-01T06:00:00Z'), gumroad: fakeGumroad(), notify });
  assert.equal(beat.write, true);
  assert.ok(shouldBeOpen(doc.campaigns[0], D('2026-12-10T16:50:00Z')));
});

test('price watch flags mismatch', async () => {
  const doc = example();
  notes.length = 0;
  const r = await watchOnce({ doc, status: null, now: D('2026-12-01T05:17:00Z'), gumroad: fakeGumroad(), notify });
  const row = r.status.price_check.find((p) => p.channel === 'gumroad' && p.product === 'flypilot');
  assert.equal(row.ok, false);
  assert.equal(row.actual, 19.99);
  assert.ok(notes.some((n) => n.title.startsWith('Fiyat farkı')));
});

// ---- site (docs/pricing.js) aynı sonucu veriyor mu ----

function loadSite(doc, nowIso) {
  const ctx = {
    window: { FP_PRICING_PREVIEW: doc, FP_NOW_UTC: nowIso },
    document: { documentElement: { lang: 'en' }, querySelectorAll: () => [], querySelector: () => null },
    setTimeout: () => 0, clearTimeout: () => {}, Date, Math, JSON, encodeURIComponent, Object, Array, String,
  };
  vm.createContext(ctx);
  const src = fs.readFileSync(path.join(here, '..', '..', '..', 'docs', 'pricing.js'), 'utf8');
  vm.runInContext(src, ctx);
  return ctx.window.FlyPilotPricing;
}

test('site offer matches program rules', () => {
  const doc = example();
  doc.campaigns.find((c) => c.id === 'xmas-2026').reference_price = 24.99;
  doc.campaigns.find((c) => c.id === 'weekend-1212').reference_price = 11.99;
  const site = loadSite(doc, '2026-12-10T17:00:00Z');
  const o = site.offer(doc, D('2026-12-10T17:00:00Z'));
  assert.equal(o.price, 11.99);
  assert.equal(o.strike, 24.99);
  assert.equal(o.url, 'https://flypilot4.gumroad.com/l/flypilot/XMAS1199');
  const w = site.offer(doc, D('2026-12-12T17:00:00Z'));
  assert.equal(w.price, 17.99);
  assert.equal(w.strike, null); // 30 günde daha düşük fiyat vardı
  const none = site.offer(doc, D('2026-12-01T00:00:00Z'));
  assert.equal(none.price, 24.99);
  assert.equal(none.campaign, null);
  assert.deepEqual(site.others(doc, 'flypilot').map((c) => c.id), ['payhip', 'shopier']);
  assert.equal(site.fmt(899, 'TRY'), '₺899');
});

test('real docs/pricing.json is readable by site and scheduler', () => {
  const doc = JSON.parse(fs.readFileSync(path.join(here, '..', '..', '..', 'docs', 'pricing.json'), 'utf8'));
  const site = loadSite(doc, '2026-12-01T00:00:00Z');
  assert.equal(site.offer(doc, D('2026-12-01T00:00:00Z')).price, 24.99);
  assert.equal(badgeMessage(doc, D('2026-12-01T00:00:00Z')), '€24.99');
  assert.equal(plan(doc, null, D('2026-12-01T00:00:00Z')).length, 0);
});
