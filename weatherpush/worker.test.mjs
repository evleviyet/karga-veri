// node --test weatherpush/worker.test.mjs   (Node 18+; ek paket gerekmez)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import worker, { run, slotTopics, cellsFor, rainStart, dueNow, RUNS_PER_TURN, LIMITS } from './worker.js';
import { cellOf } from './grid.js';
import { CELLS } from './cells.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const SA = JSON.stringify({
  project_id: 'test-proje',
  client_email: 'x@test-proje.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
});

// MET compact biçimi: saatlik yağış listesi (mm), ilki şimdiki saat.
function met(start, mm) {
  return {
    properties: {
      timeseries: mm.map((v, i) => ({
        time: new Date(start.getTime() + i * 3600e3).toISOString(),
        data: { next_1_hours: { details: { precipitation_amount: v } } },
      })),
    },
  };
}

test('ızgara: uygulamayla aynı kare (Ankara g-10-18) ve kare listesinde', () => {
  assert.equal(cellOf(39.9208, 32.8541), 'g-10-18'); // test/weather_wake_test.dart ile aynı
  assert.ok(CELLS.some(([t]) => t === 'g-10-18'));
  assert.equal(new Set(CELLS.map(([t]) => t)).size, CELLS.length);
});

test('tur: her kare turda tam bir kez taranır, tur 30 dakikadan kısa', () => {
  assert.ok(RUNS_PER_TURN <= 30, `${RUNS_PER_TURN} dk`);
  const seen = new Map();
  const t0 = Date.UTC(2026, 10, 19, 0, 0);
  for (let m = 0; m < RUNS_PER_TURN; m++) {
    for (const [t] of cellsFor(new Date(t0 + m * 60e3))) seen.set(t, (seen.get(t) ?? 0) + 1);
  }
  assert.equal(seen.size, CELLS.length);
  assert.ok([...seen.values()].every((n) => n === 1));
  assert.ok(cellsFor(new Date(t0)).length <= LIMITS.cellsPerRun);
});

test('sabah konusu Türkiye saatiyle; hafta sonu ayrı; 20:00 akşam', () => {
  // 19.11.2026 Perşembe 04:00 UTC = 07:00 TR
  assert.deepEqual(slotTopics(new Date('2026-11-19T04:00:00Z')), [{ topic: 'hi-0700', what: 'morning' }]);
  // 21.11.2026 Cumartesi 06:30 UTC = 09:30 TR
  assert.deepEqual(slotTopics(new Date('2026-11-21T06:30:00Z')), [{ topic: 'hs-0930', what: 'morning' }]);
  // 17:00 UTC = 20:00 TR
  assert.deepEqual(slotTopics(new Date('2026-11-19T17:00:00Z')).map((s) => s.topic), ['hi-2000', 'aksam']);
  // 19:30 UTC = 22:30 TR: gece yağışı haberi
  assert.deepEqual(slotTopics(new Date('2026-11-19T19:30:00Z'))[1], { topic: 'gece', what: 'night' });
  // gece yarısını geçen saat: 21:15 UTC Cuma = 00:15 Cumartesi TR
  assert.equal(slotTopics(new Date('2026-11-20T21:15:00Z'))[0].topic, 'hs-0015');
});

test('yağış başlangıcı: sürüyorsa ya da 3 saatte yoksa null', () => {
  const h = new Date('2026-11-19T10:00:00Z');
  assert.equal(rainStart(met(h, [0, 0, 1.2, 0])).toISOString(), '2026-11-19T12:00:00.000Z');
  assert.equal(rainStart(met(h, [0.5, 1, 1])), null, 'zaten yağıyor');
  assert.equal(rainStart(met(h, [0, 0.1, 0, 0, 3])), null, '3 saatte yok / çok az');
  assert.equal(rainStart({}), null);
});

test('aynı yağış için en çok iki kez, en az bir kez ve telefonun 5–45 dk penceresinde', () => {
  const start = new Date('2026-11-19T12:00:00Z');
  for (let off = 0; off < RUNS_PER_TURN; off++) {
    const hits = [];
    // 3 saat boyunca karenin her taranışı (turda bir), farklı tur başlangıçları
    for (let t = start.getTime() - 3 * 3600e3 + off * 60e3; t < start.getTime(); t += RUNS_PER_TURN * 60e3) {
      if (dueNow(start, new Date(t))) hits.push((start.getTime() - t) / 60e3);
    }
    assert.ok(hits.length >= 1 && hits.length <= 2, `${off}: ${hits}`);
    assert.ok(hits.every((m) => m > 0 && m <= 45));
  }
  assert.equal(dueNow(null, start), false);
});

test('çalışma: sabah mesajı, yağış başlayacak karelere tek koşullu mesaj', async () => {
  const now = new Date('2026-11-19T04:00:00Z'); // 07:00 TR
  const cells = cellsFor(now);
  const wetSet = new Set(cells.slice(0, 2).map(([t]) => t));
  const calls = [];
  globalThis.fetch = async (url, init) => {
    url = String(url);
    if (url.startsWith('https://oauth2')) return new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }));
    if (url.startsWith('https://fcm')) {
      calls.push(JSON.parse(init.body).message);
      return new Response('{}');
    }
    assert.match(init.headers['User-Agent'], /karga/);
    const u = new URL(url);
    const cell = cells.find(([, la, lo]) => String(la) === u.searchParams.get('lat') && String(lo) === u.searchParams.get('lon'));
    // ıslak kareler: 07:00 TR'den 30 dk sonra yağış
    const hour = new Date('2026-11-19T03:30:00Z');
    return new Response(JSON.stringify(met(hour, wetSet.has(cell[0]) ? [0, 2, 2] : [0, 0, 0])));
  };
  const r = await run({ FCM_SA: SA }, now);
  assert.equal(r.failed, 0);
  assert.deepEqual(r.rain.sort(), [...wetSet].sort());
  assert.deepEqual(calls[0].data, { type: 'wake', what: 'morning' });
  assert.equal(calls[0].topic, 'hi-0700');
  assert.equal(calls[0].android.priority, 'HIGH');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].data.what, 'rain');
  for (const t of wetSet) assert.ok(calls[1].condition.includes(`'${t}' in topics`));
});

test('akşam ve gece uyandırması NORMAL öncelik (sessiz biten HIGH ceza getirir)', async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    url = String(url);
    if (url.startsWith('https://oauth2')) return new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }));
    if (url.startsWith('https://fcm')) {
      calls.push(JSON.parse(init.body).message);
      return new Response('{}');
    }
    return new Response(JSON.stringify(met(new Date('2026-11-19T19:00:00Z'), [0, 0, 0])));
  };
  await run({ FCM_SA: SA }, new Date('2026-11-19T19:30:00Z')); // 22:30 TR
  const night = calls.find((m) => m.data?.what === 'night');
  assert.ok(night);
  assert.equal(night.android.priority, 'NORMAL');
});

test('anahtar yoksa hiçbir şey gönderilmez', async () => {
  globalThis.fetch = async () => assert.fail('istek atılmamalı');
  assert.deepEqual(await run({}, new Date()), { sent: 0, noSecret: true });
});

// Zamanlayıcı sağlığı (GET /health): MET tümüyle okunamazsa çalışma hatalı sayılır.
test('sağlık: başarılı tur kaydedilir, MET tümüyle düşerse hata; /health', async () => {
  const store = new Map();
  let writes = 0;
  const HEALTH = { get: async (k) => store.get(k) ?? null, put: async (k, v) => { writes++; store.set(k, v); } };
  const env = { FCM_SA: SA, HEALTH };
  const tick = async (t) => {
    let p;
    await worker.scheduled({ scheduledTime: t }, env, { waitUntil: (x) => { p = x; } });
    return p.then(() => true, () => false);
  };
  let metUp = true;
  globalThis.fetch = async (url) => {
    url = String(url);
    if (url.startsWith('https://oauth2')) return new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }));
    if (url.startsWith('https://fcm')) return new Response('{}');
    if (!metUp) throw new Error('MET yok');
    return new Response(JSON.stringify(met(new Date(), [0, 0, 0])));
  };
  const t0 = Date.now();
  assert.equal(await tick(t0), true);
  assert.equal((await worker.fetch(new Request('https://x/health'), env)).status, 200);
  metUp = false;
  assert.equal(await tick(t0 + 60e3), false);
  assert.equal(JSON.parse(store.get('health-weather')).fail, t0 + 60e3);
  assert.equal(writes, 2);
});
