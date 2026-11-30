import { safeErr } from '@ams/shared';
import { createCloudflareRuntime } from '@ams/runtime/cloudflare';
import type { CloudflareEnv, CloudflareRuntime } from '@ams/runtime/cloudflare';
import { createApp } from './app.js';
import { createCfCreativeValidator } from './lib/cf-creative-validate.js';
import { mountFinanceRoutes } from './finance-mount.js';
import { sweepAutoApprove } from './lib/auto-approve.js';
import { createMediaImporter } from './lib/media-import.js';
import { sweepMultipart, sweepStaleUploads } from './lib/transfers.js';
import { pruneOutboxAll, sweepOutbox } from './outbox.js';
import type { FinancePort } from './ports.js';
import { opsTick } from './ops/index.js';
import { streamRecheckTick } from './lib/video-link.js';
import { billingDailyTick, billingFrequentTick } from './billing/jobs.js';
import { runCronPlan } from './cron.js';

// Kieu toi thieu cua Workers (tranh keo @cloudflare/workers-types vao goi api).
interface ScheduledEvent { cron: string; scheduledTime?: number }
interface ExecCtx { waitUntil(p: Promise<unknown>): void }
type WorkerEnv = Record<string, unknown>;

interface Ready {
  rt: CloudflareRuntime;
  media: ReturnType<typeof createCfCreativeValidator>;
  importer: ReturnType<typeof createMediaImporter>;
  app: ReturnType<typeof createApp>;
  finance: () => Promise<FinancePort>;
}
let cached: Ready | null = null;

function build(env: WorkerEnv): Ready {
  // Ten binding trong wrangler.toml -> ten ma runtime mong doi
  const cf = { ...env, DB: env['DB_CORE'], BUCKET: env['MEDIA'], QUEUE: env['JOBS_QUEUE'] } as unknown as CloudflareEnv;
  const rt = createCloudflareRuntime(cf);
  let port: FinancePort | null = null;
  const app = createApp(rt, { mountFinance: (a, r) => (port = mountFinanceRoutes(a, r)) });
  // ffmpeg/ClamAV khong chay duoc trong Worker: kiem tra creative bang allow-list (docs/CLOUDFLARE-MEDIA-LIMITS.md), KHONG phai quet virus.
  const media = createCfCreativeValidator(rt);
  media.subscribe(); // chu de 'media.uploaded' (outbox -> JOBS_QUEUE -> queue())
  // Nhap tu Drive/Dropbox/URL: chu de 'media.import' (outbox -> JOBS_QUEUE -> queue()), tai ve R2 bang multipart (can goi Workers Paid cho tep lon: xem docs/CLOUDFLARE-MEDIA-LIMITS.md)
  const finance = async () => port as FinancePort;
  const importer = createMediaImporter(rt, { finance });
  importer.subscribe();
  return { rt, app, media, importer, finance };
}
/** Goi cron cua Worker edge-gateway qua service binding (RPC WorkerEntrypoint). Thieu binding (local/test) thi bo qua. */
async function callGatewayCron(env: WorkerEnv): Promise<void> {
  const b = env['GATEWAY_CRON'] as { runCron?: () => Promise<unknown> } | undefined;
  if (b && typeof b.runCron === 'function') await b.runCron();
}
const ready = (env: WorkerEnv): Ready => (cached ??= build(env));

export default {
  async fetch(req: Request, env: WorkerEnv, ctx: ExecCtx): Promise<Response> {
    void ctx;
    const url = new URL(req.url);
    // Worker nhan URL co tien to /api (route ams.anio.vn/api/*): bo di truoc khi vao Hono.
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      url.pathname = url.pathname.slice(4) || '/';
      req = new Request(url, req);
    }
    return ready(env).app.fetch(req, env);
  },
  /**
   * MOT cron duy nhat, moi 5 phut (xem cron.ts): Workers Free chi cho 5 cron trigger/tai khoan.
   * Cron cua Worker edge-gateway (het han lenh, don bo dem, thong ke presence) duoc goi qua service binding GATEWAY_CRON (RPC), khong con cron rieng.
   */
  async scheduled(event: ScheduledEvent, env: WorkerEnv, ctx: ExecCtx): Promise<void> {
    const r = ready(env);
    const nowMs = typeof event.scheduledTime === 'number' ? event.scheduledTime : Date.now();
    const lastKey = 'cron:daily:last';
    const safe = (p: Promise<unknown>) => p.then(() => undefined, () => undefined);
    await runCronPlan(nowMs, {
      getLastDaily: () => r.rt.kv.get(lastKey),
      setLastDaily: (day) => r.rt.kv.set(lastKey, day, 3 * 86_400),
      core: async () => {
        await Promise.all([
          // outbox: moi tick (thu lai viec dang do; duong chinh la xu ly ngay sau commit trong request). Mot Queue consumer co the goi sweepOutbox y het.
          sweepOutbox(r.rt, r.finance).catch((e) => console.error('[api] outbox loi:', safeErr(e))),
          safe(sweepAutoApprove(r.rt)), // tep noi bo co quyen duyet, da qua quet
          safe(r.media.sweep(5)), // creative con 'pending' (mat tin nhan)
          safe(r.importer.sweep()), // nhap tu lien ket bi ket/loi tam thoi -> dat lai viec
          safe(sweepMultipart(r.rt)), // phien tai tung phan het han (> 3 gio) -> huy tren R2
          safe(sweepStaleUploads(r.rt)), // tep 'uploading' qua 1 gio -> 'can chinh sua'
          safe(streamRecheckTick(r.rt, { limit: 8 })), // video dan link: kiem tra lai toi da 1 lan/gio/creative, co SSRF guard
          safe(r.rt.kv.purgeExpiredCounters()), // don bo dem D1 het han
          safe(callGatewayCron(env)), // het han lenh thiet bi, don bo dem, thong ke presence (Worker edge-gateway)
        ]);
      },
      tenMin: async () => {
        await Promise.all([
          safe(pruneOutboxAll(r.rt)),
          safe(opsTick(r.rt, { prune: false })), // p3-ops: kiem tra canh bao
          safe(billingFrequentTick(r.rt)), // p4: thu lai hoa don dien tu
          (async () => { const fin = await r.finance(); if (fin.scheduled) await fin.scheduled(r.rt, '*/10 * * * *'); })().catch((e) => console.error('[api] finance 10 phut loi:', safeErr(e))),
        ]);
      },
      daily: async () => {
        await Promise.all([
          safe(opsTick(r.rt, { prune: true })), // don dep nhat ky
          safe(billingDailyTick(r.rt)), // nhac no, hoa don dieu chinh, luu giu du lieu
          (async () => { const fin = await r.finance(); if (fin.scheduled) await fin.scheduled(r.rt, '15 2 * * *'); })().catch((e) => console.error('[api] finance hang ngay loi:', safeErr(e))),
        ]);
      },
    });
    void ctx;
  },
  async queue(batch: unknown, env: WorkerEnv): Promise<void> {
    const r = ready(env);
    await (r.rt.queue as unknown as { handleBatch(b: unknown): Promise<void> }).handleBatch(batch);
  },
};
