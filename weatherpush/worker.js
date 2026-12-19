// Karga hava uyandırması — Cloudflare Workers (ücretsiz plan, dakikada bir Cron Trigger).
//
// Telefonun kendi zamanlayıcısını Xiaomi gibi telefonlar saatlerce erteliyor
// (19.11: sabah özeti ~5 saat geç). Bu Worker telefonu Firebase'in yüksek
// öncelikli veri mesajıyla uyandırır; bildirimi telefon kendi tam konumuna göre
// yine kendisi hesaplar ve gösterir. Kullanıcının konumu sunucuya gelmez:
// telefon yalnızca ~40 km'lik ızgara karesinin konusuna ("g-10-18") ve sabah
// saatinin konusuna ("hi-0700" hafta içi, "hs-0900" hafta sonu) abonedir.
//
// Her dakika:
//  1. Saati gelen sabah konusuna (20:00'de "aksam", 22:30'da "gece") "uyan" mesajı.
//  2. Sıradaki LIMITS.cellsPerRun karenin MET Norway tahminine bakılır; 45
//     dakika içinde yağış başlayacaksa o kareye "uyan" mesajı. 632 kare ~26
//     dakikada bir taranır (MET tahmini 30 dakikada bir yeniliyor).
// Yağış durumu tutulmaz: yağış başlamadan önceki 45 dakikaya düşen her taramada
// (bir ya da iki kez) gönderilir. KV'de yalnız zamanlayıcı sağlığı durur (GET /health).
//
// Yük kullanıcı sayısından bağımsızdır. Ücretsiz plan: çalışma başına 50 dış
// istek ve 10 ms işlemci (25 MET cevabı ~3,3 ms ölçüldü, 19.11).
import { CELLS } from './cells.js';
import { send, track, health } from '../quakepush/worker.js';

export const LIMITS = {
  cellsPerRun: 25, // 25 MET + 1 jeton + 1 sabah + en çok 5 yağış gönderimi < 50
};
export const RUNS_PER_TURN = Math.ceil(CELLS.length / LIMITS.cellsPerRun);
export const MET = 'https://api.met.no/weatherapi/locationforecast/2.0/compact';
// MET kuralı: uygulamayı ve iletişim adresini söyleyen User-Agent.
const UA = 'karga-weatherpush/1.0 kargauygulama@gmail.com';
export const WET_MM = 0.2; // saatlik yağış bundan azsa "yağış yok"
// Telefon "yakında yağmur" bildirimini 5–45 dk kala verir (alert_engine _nowcast):
// bu pencereye düşen her taramada uyandırılır (tur ~26 dk: bir ya da iki kez).
const LEAD_MIN = 45;
const TR_OFFSET_H = 3; // Türkiye yaz saati uygulamıyor

/** Türkiye saatine göre o dakikanın uyandırma konuları. */
export function slotTopics(now) {
  const tr = new Date(now.getTime() + TR_OFFSET_H * 3600e3);
  const hh = String(tr.getUTCHours()).padStart(2, '0');
  const mm = String(tr.getUTCMinutes()).padStart(2, '0');
  const weekend = tr.getUTCDay() === 0 || tr.getUTCDay() === 6;
  return [
    { topic: `${weekend ? 'hs' : 'hi'}-${hh}${mm}`, what: 'morning' },
    ...(hh === '20' && mm === '00' ? [{ topic: 'aksam', what: 'evening' }] : []),
    // 22:30: gece (23–07) yağış bekleniyorsa yatmadan önce haber (gece hava susar).
    ...(hh === '22' && mm === '30' ? [{ topic: 'gece', what: 'night' }] : []),
  ];
}

/** Bu dakika taranacak kareler: dakika sırasına göre dönen dilim. */
export function cellsFor(now) {
  const k = Math.floor(now.getTime() / 60e3) % RUNS_PER_TURN;
  return CELLS.slice(k * LIMITS.cellsPerRun, (k + 1) * LIMITS.cellsPerRun);
}

/**
 * MET cevabından yağışın başlayacağı saat (yağış şimdiden sürüyorsa ya da
 * önümüzdeki 3 saatte yoksa null).
 */
export function rainStart(json) {
  const ts = json?.properties?.timeseries;
  if (!Array.isArray(ts) || ts.length < 2) return null;
  const wet = (s) => (s?.data?.next_1_hours?.details?.precipitation_amount ?? 0) >= WET_MM;
  if (wet(ts[0])) return null;
  for (const s of ts.slice(1, 4)) if (wet(s)) return new Date(s.time);
  return null;
}

/**
 * Yağışa en çok LEAD_MIN kala uyandırılır. MET saatlik olduğu için yağış o saatin
 * içinde geç de başlayabilir; ikinci tarama onu yakalar. Telefon aynı yağmuru
 * bir kez bildirir ve 20 dk içinde ikinci uyandırmayı yok sayar.
 */
export function dueNow(start, now) {
  if (!start) return false;
  const left = (start.getTime() - now.getTime()) / 60e3;
  return left > 0 && left <= LEAD_MIN;
}

/** FCM koşulu en çok 5 konu alır. */
function conditions(topics) {
  const out = [];
  for (let i = 0; i < topics.length; i += 5) {
    out.push(topics.slice(i, i + 5).map((t) => `'${t}' in topics`).join(' || '));
  }
  return out;
}

// FCM, bildirim göstermeyen HIGH mesajları gönderen uygulamanın önceliğini düşürür (deprem
// gecikir). Sabah özeti ve "yağmur başlıyor" çoğunlukla bildirim gösterir: HIGH; akşam ve gece
// kontrolü çoğu gün sessiz biter: NORMAL (Doze'da birkaç dakika gecikebilir, yeter).
const wake = (target, what, ttlMin) => ({
  ...target,
  data: { type: 'wake', what },
  android: { priority: what === 'morning' || what === 'rain' ? 'HIGH' : 'NORMAL', ttl: `${ttlMin * 60}s` },
});

export default {
  async scheduled(controller, env, ctx) {
    const now = new Date(controller.scheduledTime ?? Date.now());
    ctx.waitUntil(track(env.HEALTH, 'health-weather', now, async () => {
      const r = await run(env, now);
      if (r.noSecret || r.failed === cellsFor(now).length) throw new Error(`uyandırma çalışmadı: ${JSON.stringify(r)}`);
      return r;
    }));
  },
  async fetch(req, env) {
    if (new URL(req.url).pathname !== '/health') return new Response('Not found', { status: 404 });
    return health(env.HEALTH, 'health-weather');
  },
};

export async function run(env, now) {
  if (!env.FCM_SA) {
    console.log('FCM_SA yok; gönderim yapılmadı');
    return { sent: 0, noSecret: true };
  }
  let sent = 0;
  for (const s of slotTopics(now)) {
    // Sabah uyandırması hata verse de yağmur kontrolü sürsün.
    try {
      await send(env, wake({ topic: s.topic }, s.what, 30));
      sent++;
    } catch (e) {
      console.error(`uyandırma gönderilemedi: ${e}`);
    }
  }

  const cells = cellsFor(now);
  const due = [];
  let failed = 0;
  await Promise.all(cells.map(async ([topic, lat, lon]) => {
    try {
      const r = await fetch(`${MET}?lat=${lat}&lon=${lon}`, { headers: { 'User-Agent': UA } });
      if (r.status !== 200) throw new Error(`MET HTTP ${r.status}`);
      if (dueNow(rainStart(await r.json()), now)) due.push(topic);
    } catch (e) {
      failed++;
    }
  }));
  if (failed) console.error(`MET: ${failed}/${cells.length} kare okunamadı`);
  for (const c of conditions(due.sort())) {
    await send(env, wake({ condition: c }, 'rain', LEAD_MIN));
    sent++;
  }
  return { sent, rain: due, failed };
}
