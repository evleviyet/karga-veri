// Karga anlık deprem bildirimi — Cloudflare Workers (ücretsiz plan, Cron Trigger).
//
// Dakikada bir AFAD'ın son depremlerine bakar (AFAD yanıt vermezse EMSC'ye). Yeni bir deprem varsa Firebase
// Cloud Messaging (FCM HTTP v1) ile ilgili illerin konusuna ("il-6") tek bir
// veri mesajı gönderir; büyük depremde (M5+) tüm Türkiye'ye ("tr"). Mesajda
// depremin kendisi vardır: uzaklığı ve kullanıcının hassasiyet ayarını telefon
// kendisi hesaplar. Kullanıcının konumu sunucuya hiç gelmez; telefon yalnızca
// bulunduğu ilin konusuna abonedir.
//
// Kullanıcı sayısı ne olursa olsun yük aynıdır: dakikada bir AFAD isteği,
// deprem başına birkaç FCM isteği. Görülen depremler KV'de tutulur ve KV'ye
// yalnızca yeni deprem çıkınca yazılır (ücretsiz plan: günde 1000 yazma); ayrıca
// zamanlayıcı sağlığı en çok 10 dakikada bir (GET /health).
//
// Güvenlik: Firebase servis hesabı anahtarı yalnızca Cloudflare'de şifreli
// secret (FCM_SA) olarak durur; depoda ve uygulamada yoktur. HTTP'de yalnızca
// GET /health vardır (zaman damgası, sır yok); workers.dev adresi kapalıdır.
//
// Ücretli plana geçince yalnızca LIMITS değişir.
import { ILLER } from './iller.js';

export const LIMITS = {
  // Ücretsiz plan: çalışma başına 50 dış istek; AFAD + jeton + gönderimler.
  maxSends: 40,
};

export const AFAD = 'https://servisnet.afad.gov.tr/apigateway/deprem/apiv2/event/filter';
export const EMSC = 'https://www.seismicportal.eu/fdsnws/event/1/query';
// Hissedilen depremde AFAD çöküyor (03.12 Tosya M5.5: 15:04–15:20 yanıt yok, bildirim 20 dk
// gecikti): bu kadar beklenir, sonra EMSC okunur.
const WAIT_MS = 8000;
// AFAD ve EMSC aynı depremi farklı kimlikle, birkaç saniye ve km farkla verir: tek deprem say.
const SAME_S = 90, SAME_KM = 60;
export const MIN_MAG = 3.0; // en hassas ayarın en küçüğü (uygulama: quakeTierLevels)
export const ALL_MAG = 5.0; // bu büyüklükten itibaren tüm Türkiye'ye gider
const FRESH_MIN = 30; // bundan eski deprem anlık haber sayılmaz (geç eklenen kayıtlar)
const KEEP_H = 48;

// Uygulamadaki üç hassasiyet ayarının (büyüklük, uzaklık km) basamakları.
const TIERS = [
  [3.0, 50], [4.0, 200], [5.0, 600],
  [3.5, 60], [4.5, 250], [5.5, 700],
  [4.5, 120], [5.5, 450], [6.5, 1200],
];

/** Bu büyüklükteki depremin herhangi bir ayarda haber olabileceği en uzak mesafe. */
export function reach(mag) {
  return Math.max(0, ...TIERS.filter(([m]) => mag >= m).map(([, km]) => km));
}

export function km(a, b, c, d) {
  const r = 6371, rad = (x) => (x * Math.PI) / 180;
  const h = Math.sin(rad(c - a) / 2) ** 2 + Math.cos(rad(a)) * Math.cos(rad(c)) * Math.sin(rad(d - b) / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(h));
}

/** Depremin gideceği konular: M5+ "tr", değilse etki alanına giren iller. */
export function topicsFor(q) {
  if (q.mag >= ALL_MAG) return ['tr'];
  const r = reach(q.mag);
  return ILLER.filter(([, lat, lon, rad]) => km(q.lat, q.lon, lat, lon) <= r + rad).map(([p]) => `il-${p}`);
}

/** FCM koşulu en çok 5 konu alır: konuları beşerli koşullara böler. */
export function conditions(topics) {
  const out = [];
  for (let i = 0; i < topics.length; i += 5) {
    out.push(topics.slice(i, i + 5).map((t) => `'${t}' in topics`).join(' || '));
  }
  return out;
}

/** EMSC (FDSN GeoJSON) -> AFAD kaydıyla aynı biçim. */
export function parseEmsc(j) {
  if (!Array.isArray(j?.features)) throw new Error('EMSC: liste gelmedi');
  return j.features
    .map(({ id, properties: p = {} }) => ({
      id: `EMSC_${p.unid ?? id}`,
      mag: Number(p.mag),
      lat: Number(p.lat),
      lon: Number(p.lon),
      depth: String(p.depth ?? ''),
      place: String(p.flynn_region ?? ''),
      time: `${String(p.time ?? '').slice(0, 19)}Z`,
    }))
    .filter((q) => Number.isFinite(q.mag) && Number.isFinite(q.lat) && Number.isFinite(q.lon) && !Number.isNaN(Date.parse(q.time)));
}

/** Son depremler: önce AFAD; yanıt vermezse ya da hata verirse EMSC (Türkiye ve çevresi). */
async function latest(start, end) {
  const headers = { 'User-Agent': 'karga-quakepush' };
  try {
    const res = await fetch(`${AFAD}?start=${utc(start)}&end=${utc(end)}&minmag=${MIN_MAG}&orderby=timedesc&limit=100`,
      { headers, signal: AbortSignal.timeout(WAIT_MS) });
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    return parseAfad(await res.json());
  } catch (e) {
    console.log(`AFAD okunamadı (${e.message}); EMSC deneniyor`);
    const res = await fetch(`${EMSC}?format=json&minlat=34&maxlat=43&minlon=24&maxlon=46&minmag=${MIN_MAG}&start=${utc(start)}&limit=100`,
      { headers, signal: AbortSignal.timeout(WAIT_MS) });
    if (res.status !== 200) throw new Error(`AFAD ve EMSC okunamadı (EMSC HTTP ${res.status})`);
    return parseEmsc(await res.json());
  }
}

/**
 * Görüldü kaydı: [görülme, depremin zamanı, enlem, boylam] ve gönderildiyse 5. öğe gönderilen
 * büyüklük (eski kayıtlar yalnız görülme sayısı ya da büyüklüksüz dörtlü).
 */
const entry = (q, now) => [now.getTime(), Date.parse(q.time), q.lat, q.lon];
const seenAt = (v) => (Array.isArray(v) ? v[0] : v);

/** Başka kaynaktan (başka kimlikle) daha önce görülmüş aynı deprem mi? */
export function sameAsSeen(q, seen) {
  const t = Date.parse(q.time);
  return Object.values(seen).some(
    (v) => Array.isArray(v) && Math.abs(t - v[1]) <= SAME_S * 1e3 && km(q.lat, q.lon, v[2], v[3]) <= SAME_KM,
  );
}

/**
 * AFAD büyüklüğü dakikalar sonra düzeltir (3.9 → 4.4): yeni büyüklük kayıttakinin geçmediği bir
 * ayar basamağını geçtiyse deprem aynı kimlikle yeniden gönderilir (telefon eşiği yeni geçen
 * kullanıcıya bildirir, önceden bildirdiğine tekrarlamaz). Büyüklüksüz kayıt yeniden gönderilmez.
 */
export function raised(v, mag) {
  return Array.isArray(v) && Number.isFinite(v[4]) && TIERS.some(([m]) => v[4] < m && mag >= m);
}

export function parseAfad(list) {
  if (!Array.isArray(list)) throw new Error('AFAD: liste gelmedi');
  return list
    .map((e) => ({
      id: String(e.eventID),
      mag: Number(e.magnitude),
      lat: Number(e.latitude),
      lon: Number(e.longitude),
      depth: String(e.depth ?? ''),
      place: String(e.location ?? ''),
      time: `${e.date}Z`, // AFAD saati UTC, saat dilimi eksiz
    }))
    .filter((q) => q.id && Number.isFinite(q.mag) && Number.isFinite(q.lat) && Number.isFinite(q.lon));
}

const utc = (d) => d.toISOString().split('.')[0];

export default {
  async scheduled(controller, env, ctx) {
    const now = new Date(controller.scheduledTime ?? Date.now());
    ctx.waitUntil(track(env.SEEN, 'health', now, async () => {
      const r = await run(env, now);
      // Anahtarsız ya da FCM'nin reddettiği çalışma da sağlıksız: deprem sessizce kaybolur.
      if (r.noSecret || r.failed) throw new Error(`gönderim yapılamadı: ${JSON.stringify(r)}`);
      return r;
    }));
  },
  async fetch(req, env) {
    if (new URL(req.url).pathname !== '/health') return new Response('Not found', { status: 404 });
    return health(env.SEEN, 'health');
  },
};

export async function run(env, now) {
  const start = new Date(now.getTime() - 2 * 3600e3);
  const quakes = await latest(start, new Date(now.getTime() + 3600e3));
  // Anahtar girilmeden KV'ye dokunulmaz: yeni depremler "görüldü" sayılıp
  // kaybolmasın (AFAD yine okunur ki erişim günlükte görülsün).
  if (!env.FCM_SA) {
    console.log(`FCM_SA yok; AFAD ${quakes.length} kayıt`);
    return { sent: 0, noSecret: true };
  }

  // Elle deneme: KV'de "test" anahtarı varsa o mesaj bir kez gönderilir ve silinir
  // (npx wrangler kv key put test '<mesaj JSON>' --binding SEEN --remote).
  const test = await env.SEEN.get('test');
  if (test) {
    await env.SEEN.delete('test');
    console.log(`Deneme mesajı: HTTP ${await send(env, JSON.parse(test))}`);
  }

  const raw = await env.SEEN.get('seen');
  const seen = raw ? JSON.parse(raw) : null;
  // İlk çalışma: o anki listeyi görüldü say, eski depremleri bildirme. Anahtar
  // FCM'nin kuru çalıştırmasıyla (validate_only: kimseye gitmez) denenir.
  if (!seen) {
    await env.SEEN.put('seen', JSON.stringify(Object.fromEntries(quakes.map((q) => [q.id, entry(q, now)]))));
    const check = await send(env, { topic: 'tr', data: { type: 'check' } }, true);
    console.log(`İlk çalışma; FCM denemesi HTTP ${check}`);
    return { sent: 0, first: true, check };
  }
  // Başka kaynaktan gelen kopyanın büyüklük farkı düzeltme sayılmaz (kimlik farklı: telefonda ikinci bildirim olur).
  const fresh = quakes.filter(
    (q) => (q.id in seen ? raised(seen[q.id], q.mag) : !sameAsSeen(q, seen)) && now.getTime() - Date.parse(q.time) <= FRESH_MIN * 60e3,
  );
  // Yeni deprem yoksa KV'ye yazılmaz.
  if (fresh.length === 0) return { sent: 0 };

  // Önce gönder, sonra "görüldü" yaz: FCM/ağ hatasında deprem sonraki turda yeniden
  // denenir (uygulama aynı kimliği iki kez göstermez).
  let sent = 0;
  const failed = new Set();
  for (const q of fresh.sort((a, b) => b.mag - a.mag)) {
    const topics = topicsFor(q);
    const targets = topics.length === 1 ? [{ topic: topics[0] }] : conditions(topics).map((c) => ({ condition: c }));
    for (const t of targets) {
      if (sent >= LIMITS.maxSends) break;
      const msg = {
        ...t,
        data: {
          type: 'quake',
          id: q.id,
          mag: String(q.mag),
          lat: String(q.lat),
          lon: String(q.lon),
          depth: q.depth,
          place: q.place,
          time: q.time,
        },
        android: { priority: 'HIGH', ttl: `${FRESH_MIN * 60}s` },
      };
      let status = 0;
      for (let attempt = 0; attempt < 2 && status !== 200; attempt++) {
        try {
          status = await send(env, msg);
        } catch (e) {
          console.error(`FCM gönderilemedi: ${e}`);
        }
        if (status !== 0 && status !== 429 && status < 500) break; // 4xx tekrar denenmez
      }
      if (status !== 200) failed.add(q.id);
      sent++;
    }
  }

  for (const q of quakes) if (!failed.has(q.id)) seen[q.id] ??= entry(q, now);
  // Büyüklük yalnız bu kimlikle gönderilen depreme yazılır: kopya ve eski kayıt düzeltmeyle gönderilmez.
  for (const q of fresh) if (!failed.has(q.id)) seen[q.id][4] = q.mag;
  for (const [id, v] of Object.entries(seen)) if (now.getTime() - seenAt(v) > KEEP_H * 3600e3) delete seen[id];
  await env.SEEN.put('seen', JSON.stringify(seen));
  return { sent, failed: failed.size };
}

// --- Zamanlayıcı sağlığı (GET /health) ---
// Ücretsiz KV günde 1000 yazma: her dakika değil, başarıda en çok BEAT_MS'de bir ve hata
// dizisinin yalnız ilk çalışmasında yazılır. Zamanlayıcı hiç çalışmasa da son başarı eskir.
const BEAT_MS = 10 * 60e3;
export const STALE_MS = 20 * 60e3;

const readHealth = async (kv, key) => {
  try {
    return JSON.parse(await kv.get(key)) ?? {};
  } catch {
    return {};
  }
};

/** Zamanlanmış işi çalıştırır ve sonucunu { ok: son başarı, fail: süren hata dizisinin başı } olarak kaydeder. */
export async function track(kv, key, now, job) {
  const h = await readHealth(kv, key);
  const t = now.getTime();
  let put = null;
  try {
    const r = await job();
    if (h.fail || !(t - h.ok < BEAT_MS)) put = { ok: t, fail: 0 };
    return r;
  } catch (e) {
    if (!h.fail) put = { ok: h.ok ?? 0, fail: t };
    throw e;
  } finally {
    // Sağlık kaydı yazılamasa da asıl iş etkilenmesin.
    if (put) await kv.put(key, JSON.stringify(put)).catch((e) => console.error(`sağlık yazılamadı: ${e}`));
  }
}

/** Son başarı STALE_MS'den eskiyse 503 (hiç çalışmadıysa da). */
export async function health(kv, key, now = new Date()) {
  const h = await readHealth(kv, key);
  const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
  const stale = !(now.getTime() - h.ok <= STALE_MS);
  return Response.json(
    { lastSuccess: iso(h.ok), failingSince: iso(h.fail), stale },
    { status: stale ? 503 : 200, headers: { 'Cache-Control': 'no-store' } },
  );
}

/** FCM HTTP v1 gönderimi; [validateOnly] kimseye göndermeden yalnızca dener. */
export async function send(env, message, validateOnly = false) {
  const token = await accessToken(env);
  const sa = JSON.parse(env.FCM_SA);
  const r = await fetch(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, ...(validateOnly ? { validate_only: true } : {}) }),
  });
  if (r.status !== 200) console.error(`FCM HTTP ${r.status} ${await r.text()}`);
  return r.status;
}

// --- Google OAuth (servis hesabı JWT, RS256) ---
let cached = null; // aynı isolate'ta jeton yeniden kullanılır

async function accessToken(env) {
  const nowS = Math.floor(Date.now() / 1000);
  if (cached && cached.exp - 60 > nowS) return cached.token;
  if (!env.FCM_SA) throw new Error('FCM_SA secret tanımlı değil');
  const sa = JSON.parse(env.FCM_SA);
  const b64 = (o) => btoa(typeof o === 'string' ? o : JSON.stringify(o)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  const head = b64({ alg: 'RS256', typ: 'JWT' });
  const claim = b64({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat: nowS,
    exp: nowS + 3600,
  });
  const pem = sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${head}.${claim}`)));
  const jwt = `${head}.${claim}.${b64(String.fromCharCode(...sig))}`;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${jwt}`,
  });
  if (res.status !== 200) throw new Error(`OAuth HTTP ${res.status}`);
  const j = await res.json();
  cached = { token: j.access_token, exp: nowS + (j.expires_in ?? 3600) };
  return cached.token;
}
