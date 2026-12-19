// node --test quakepush/worker.test.mjs   (Node 18+; ek paket gerekmez)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import worker, { run, topicsFor, conditions, reach, raised, health, STALE_MS } from './worker.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const SA = JSON.stringify({
  project_id: 'test-proje',
  client_email: 'x@test-proje.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
});

function kv(initial) {
  const store = new Map(initial ? [['seen', JSON.stringify(initial)]] : []);
  let writes = 0;
  return {
    get: async (k) => store.get(k) ?? null,
    put: async (k, v) => { writes++; store.set(k, v); },
    delete: async (k) => { writes++; store.delete(k); },
    get writes() { return writes; },
    read: (k = 'seen') => JSON.parse(store.get(k)),
  };
}

const now = new Date('2026-11-03T12:00:00Z');
const afad = (id, mag, lat, lon, date) => ({ eventID: id, magnitude: String(mag), latitude: String(lat), longitude: String(lon), depth: '7', location: 'Yer', date });

function stub(quakes) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).startsWith('https://servisnet.afad.gov.tr')) return new Response(JSON.stringify(quakes), { status: 200 });
    if (String(url) === 'https://oauth2.googleapis.com/token') return new Response('{"access_token":"tok","expires_in":3600}', { status: 200 });
    return new Response('{}', { status: 200 });
  };
  return calls;
}

test('etki alanı: büyüklüğe göre en uzak ayar', () => {
  assert.equal(reach(2.9), 0);
  assert.equal(reach(3.2), 50);
  assert.equal(reach(4.6), 250);
  assert.equal(reach(6.6), 1200);
});

test('küçük deprem yalnız yakın illere, M5+ tüm Türkiye', () => {
  // Eskişehir merkezi yakınında M3.2: Eskişehir var, Van yok
  const t = topicsFor({ mag: 3.2, lat: 39.78, lon: 30.52 });
  assert.ok(t.includes('il-26'));
  assert.ok(!t.includes('il-65'));
  assert.deepEqual(topicsFor({ mag: 5.1, lat: 39.78, lon: 30.52 }), ['tr']);
  const c = conditions(['il-1', 'il-2', 'il-3', 'il-4', 'il-5', 'il-6']);
  assert.equal(c.length, 2);
  assert.equal(c[1], "'il-6' in topics");
});

test('ilk çalışma bildirim göndermez, listeyi görüldü sayar, anahtarı kuru dener', async () => {
  const calls = stub([afad('1', 4.2, 39.78, 30.52, '2026-11-03T11:55:00')]);
  const SEEN = kv(null);
  const r = await run({ SEEN, FCM_SA: SA }, now);
  assert.equal(r.first, true);
  assert.equal(r.check, 200);
  const tok = calls.find((c) => c.url === 'https://oauth2.googleapis.com/token');
  const jwt = decodeURIComponent(tok.init.body.split('assertion=')[1]);
  assert.equal(jwt.split('.').length, 3);
  const fcm = calls.filter((c) => c.url.includes('fcm.googleapis.com'));
  assert.equal(fcm.length, 1);
  assert.equal(JSON.parse(fcm[0].init.body).validate_only, true);
  assert.ok('1' in SEEN.read());
});

test('yeni deprem yoksa KV\'ye yazılmaz, FCM\'ye gidilmez', async () => {
  const calls = stub([afad('1', 4.2, 39.78, 30.52, '2026-11-03T11:55:00')]);
  const SEEN = kv({ 1: now.getTime() });
  const r = await run({ SEEN, FCM_SA: SA }, now);
  assert.equal(r.sent, 0);
  assert.equal(SEEN.writes, 0);
  assert.equal(calls.length, 1);
});

test('yeni deprem: ilgili konulara veri mesajı (jeton yeniden kullanılır)', async () => {
  const calls = stub([
    afad('2', 3.4, 39.78, 30.52, '2026-11-03T11:58:00'),
    afad('3', 4.0, 38.0, 30.0, '2026-11-03T09:00:00'), // 3 saat önce: anlık değil
  ]);
  const SEEN = kv({ 1: now.getTime() });
  const r = await run({ SEEN, FCM_SA: SA }, now);
  assert.ok(r.sent >= 1);
  const sends = calls.filter((c) => c.url.includes('fcm.googleapis.com/v1/projects/test-proje/messages:send'));
  assert.equal(sends.length, r.sent);
  const m = JSON.parse(sends[0].init.body).message;
  assert.equal(m.data.id, '2');
  assert.equal(m.data.time, '2026-11-03T11:58:00Z');
  assert.equal(m.android.priority, 'HIGH');
  assert.ok(sends.some((c) => /'il-26'/.test(JSON.parse(c.init.body).message.condition ?? '')));
  assert.equal(sends[0].init.headers.Authorization, 'Bearer tok');
  // eski deprem de görüldü sayılır ama gönderilmez
  assert.ok('3' in SEEN.read());
  assert.equal(SEEN.writes, 1);
});

test('anahtar yokken KV\'ye dokunulmaz', async () => {
  stub([afad('9', 4.2, 39.78, 30.52, '2026-11-03T11:58:00')]);
  const SEEN = kv({ 1: now.getTime() });
  const r = await run({ SEEN }, now);
  assert.equal(r.noSecret, true);
  assert.equal(SEEN.writes, 0);
});

// 03.12 Tosya M5.5: AFAD depremden hemen sonra yanıt vermedi, bildirim 20 dk gecikti;
// AFAD dönünce aynı deprem telefona EMSC'den ikinci kez geldi.
const emsc = (unid, mag, lat, lon, time) => ({ id: unid, properties: { unid, mag, lat, lon, depth: 10, flynn_region: 'CENTRAL TURKEY', time } });

function stubDown(emscList, afadList = null) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    calls.push({ url: u, init });
    if (u.startsWith('https://servisnet.afad.gov.tr')) {
      if (!afadList) throw new Error('Connection reset by peer');
      return new Response(JSON.stringify(afadList), { status: 200 });
    }
    if (u.startsWith('https://www.seismicportal.eu')) return new Response(JSON.stringify({ features: emscList }), { status: 200 });
    if (u === 'https://oauth2.googleapis.com/token') return new Response('{"access_token":"tok","expires_in":3600}', { status: 200 });
    return new Response('{}', { status: 200 });
  };
  return calls;
}

test('AFAD çökünce EMSC\'den gönderilir', async () => {
  const calls = stubDown([emsc('abc', 5.3, 40.88, 34.34, '2026-11-03T11:58:42.32Z')]);
  const SEEN = kv({ 1: now.getTime() });
  const r = await run({ SEEN, FCM_SA: SA }, now);
  assert.equal(r.sent, 1);
  const m = JSON.parse(calls.find((c) => c.url.includes('messages:send')).init.body).message;
  assert.equal(m.topic, 'tr', 'M5+ tüm Türkiye');
  assert.equal(m.data.id, 'EMSC_abc');
  assert.equal(m.data.time, '2026-11-03T11:58:42Z');
});

test('AFAD dönünce aynı deprem (başka kimlik, yakın zaman/yer) tekrar gönderilmez', async () => {
  stubDown([emsc('abc', 5.3, 40.88, 34.34, '2026-11-03T11:58:42Z')]);
  const SEEN = kv({ 1: now.getTime() });
  await run({ SEEN, FCM_SA: SA }, now);
  const later = new Date(now.getTime() + 5 * 60e3);
  const calls = stubDown([], [
    afad('20261203', 5.5, 40.95, 34.2, '2026-11-03T11:58:40'), // aynı deprem, AFAD kimliği
    afad('20261204', 3.6, 39.78, 30.52, '2026-11-03T12:03:00'), // başka deprem
  ]);
  const r = await run({ SEEN, FCM_SA: SA }, later);
  const ids = calls.filter((c) => c.url.includes('messages:send')).map((c) => JSON.parse(c.init.body).message.data.id);
  assert.ok(!ids.includes('20261203'));
  assert.ok(ids.includes('20261204'));
  assert.ok(r.sent >= 1);
});

test('AFAD ve EMSC ikisi de yoksa hata verir (sessizce "deprem yok" demez)', async () => {
  globalThis.fetch = async () => { throw new Error('ağ yok'); };
  await assert.rejects(run({ SEEN: kv({ 1: now.getTime() }), FCM_SA: SA }, now));
});

// AFAD büyüklüğü sonradan düzeltir (3.9 → 4.4): eşik geçilirse aynı kimlikle bir kez daha gider.
const sentIds = (calls) => calls.filter((c) => c.url.includes('messages:send')).map((c) => JSON.parse(c.init.body).message.data);

test('düzeltme: yalnız yeni bir ayar basamağı geçilince', () => {
  const v = (mag) => [0, 0, 0, 0, mag];
  assert.equal(raised(v(3.9), 4.4), true);
  assert.equal(raised(v(4.9), 5.0), true, 'M5: tüm Türkiye');
  assert.equal(raised(v(4.0), 4.3), false, 'basamak geçilmedi');
  assert.equal(raised(v(4.4), 3.9), false, 'aşağı düzeltme');
  assert.equal(raised([0, 0, 0, 0], 6), false, 'büyüklüksüz eski kayıt');
  assert.equal(raised(12345, 6), false, 'yalnız görülme sayılı eski kayıt');
});

test('büyüklüğü yukarı düzeltilen deprem bir kez daha gönderilir, küçük düzeltme gönderilmez', async () => {
  const at = (m) => new Date(now.getTime() + m * 60e3);
  const SEEN = kv({ 1: now.getTime() });
  let calls = stub([afad('7', 3.9, 39.78, 30.52, '2026-11-03T11:58:00')]);
  await run({ SEEN, FCM_SA: SA }, now);
  assert.ok(sentIds(calls).every((d) => d.mag === '3.9'));
  assert.equal(SEEN.read()['7'][4], 3.9);

  calls = stub([afad('7', 4.4, 39.78, 30.52, '2026-11-03T11:58:00')]);
  const r = await run({ SEEN, FCM_SA: SA }, at(3));
  assert.ok(r.sent >= 1);
  const d = sentIds(calls);
  assert.ok(d.length >= 1 && d.every((x) => x.id === '7' && x.mag === '4.4'));
  assert.equal(SEEN.read()['7'][4], 4.4);

  // aynı büyüklük yeniden: gönderilmez, KV'ye yazılmaz; 4.4 → 4.3 → 4.4 de gönderilmez
  for (const [mag, m] of [[4.4, 4], [4.3, 5], [4.4, 6]]) {
    const w = SEEN.writes;
    calls = stub([afad('7', mag, 39.78, 30.52, '2026-11-03T11:58:00')]);
    assert.equal((await run({ SEEN, FCM_SA: SA }, at(m))).sent, 0);
    assert.equal(SEEN.writes, w);
  }
});

test('düzeltme gönderimi başarısızsa sonraki turda yeniden denenir', async () => {
  const SEEN = kv({ 7: [now.getTime(), Date.parse('2026-11-03T11:58:00Z'), 39.78, 30.52, 3.9] });
  stub([afad('7', 4.4, 39.78, 30.52, '2026-11-03T11:58:00')]);
  const ok = globalThis.fetch;
  globalThis.fetch = async (url, init) => (String(url).includes('messages:send') ? new Response('{}', { status: 500 }) : ok(url, init));
  assert.ok((await run({ SEEN, FCM_SA: SA }, now)).failed >= 1);
  assert.equal(SEEN.read()['7'][4], 3.9);
  const calls = stub([afad('7', 4.4, 39.78, 30.52, '2026-11-03T11:58:00')]);
  await run({ SEEN, FCM_SA: SA }, new Date(now.getTime() + 60e3));
  assert.ok(sentIds(calls).some((d) => d.id === '7' && d.mag === '4.4'));
  assert.equal(SEEN.read()['7'][4], 4.4);
});

test('eski KV biçimi (büyüklüksüz) okunur, düzeltme gönderilmez', async () => {
  const SEEN = kv({ 1: now.getTime(), 7: [now.getTime(), Date.parse('2026-11-03T11:58:00Z'), 39.78, 30.52] });
  const calls = stub([afad('7', 5.2, 39.78, 30.52, '2026-11-03T11:58:00')]);
  assert.equal((await run({ SEEN, FCM_SA: SA }, now)).sent, 0);
  assert.equal(sentIds(calls).length, 0);
  assert.equal(SEEN.writes, 0);
});

// Zamanlayıcı sağlığı: GET /health; kullanıcıya bildirim gitmez.
async function tick(env, t) {
  let p;
  await worker.scheduled({ scheduledTime: t }, env, { waitUntil: (x) => { p = x; } });
  return p.then(() => true, () => false);
}

test('sağlık: başarı en çok 10 dakikada bir yazılır, hata dizisi bir kez; eskiyince 503', async () => {
  stub([]);
  const SEEN = kv({ 1: now.getTime() });
  const env = { SEEN, FCM_SA: SA };
  const t0 = Date.now();
  assert.equal(await tick(env, t0), true);
  assert.equal(SEEN.writes, 1);
  assert.equal(await tick(env, t0 + 60e3), true);
  assert.equal(SEEN.writes, 1, 'her dakika yazılmaz');

  const res = await worker.fetch(new Request('https://x/health'), env);
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.lastSuccess, new Date(t0).toISOString());
  assert.equal(j.failingSince, null);
  assert.equal((await worker.fetch(new Request('https://x/'), env)).status, 404);

  globalThis.fetch = async () => { throw new Error('ağ yok'); };
  assert.equal(await tick(env, t0 + 2 * 60e3), false);
  assert.equal(await tick(env, t0 + 3 * 60e3), false);
  assert.equal(SEEN.writes, 2, 'hata dizisinde yalnız ilk hata yazılır');
  assert.deepEqual(SEEN.read('health'), { ok: t0, fail: t0 + 2 * 60e3 });

  const late = await health(SEEN, 'health', new Date(t0 + STALE_MS + 1));
  assert.equal(late.status, 503);
  assert.equal((await late.json()).stale, true);

  stub([]);
  assert.equal(await tick(env, t0 + 4 * 60e3), true);
  assert.deepEqual(SEEN.read('health'), { ok: t0 + 4 * 60e3, fail: 0 });
});

test('sağlık: hiç çalışmadıysa 503; FCM reddi de hata sayılır', async () => {
  const SEEN = kv({ 1: now.getTime() });
  assert.equal((await health(SEEN, 'health')).status, 503);
  stub([afad('8', 4.2, 39.78, 30.52, new Date(Date.now() - 60e3).toISOString().slice(0, 19))]);
  const ok = globalThis.fetch;
  globalThis.fetch = async (url, init) => (String(url).includes('messages:send') ? new Response('{}', { status: 401 }) : ok(url, init));
  assert.equal(await tick({ SEEN, FCM_SA: SA }, Date.now()), false);
  assert.ok(SEEN.read('health').fail > 0);
});
