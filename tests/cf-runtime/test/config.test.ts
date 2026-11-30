// Cau hinh wrangler (moi truong production, ID gia): ten binding, consumer hang doi, cron, route gw-ams.anio.vn, co tuong thich.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { unstable_getMiniflareWorkerOptions } from 'wrangler';
import { ROOT } from '../src/global-setup.js';

const load = (w: string) => unstable_getMiniflareWorkerOptions(join(ROOT, `infra/cloudflare/${w}/wrangler.generated.toml`), 'production').workerOptions as any;
const raw = (w: string) => readFileSync(join(ROOT, `infra/cloudflare/${w}/wrangler.generated.toml`), 'utf8');

describe('wrangler production', () => {
  it('edge-gateway: binding, consumer ams-ingest, DO PresenceShard, domain gw-ams.anio.vn (moi duong /v1/*), khong cron', () => {
    const o = load('edge-gateway');
    expect(o.compatibilityFlags).toContain('nodejs_compat');
    expect(o.compatibilityDate >= '2025-09-01').toBe(true);
    expect(Object.keys(o.d1Databases)).toEqual(expect.arrayContaining(['DB_CORE']));
    expect(Object.keys(o.kvNamespaces)).toEqual(['KV']);
    expect(Object.keys(o.r2Buckets)).toEqual(['MEDIA']);
    expect(o.queueProducers.INGEST_QUEUE.queueName).toBe('ams-ingest-production');
    expect(o.queueConsumers['ams-ingest-production']).toMatchObject({ maxBatchSize: 100, maxRetries: 5, deadLetterQueue: 'ams-ingest-dlq-production' });
    expect(o.durableObjects.PRESENCE).toMatchObject({ className: 'PresenceShard', useSQLite: true });
    expect(o.zone).toBe('gw-ams.anio.vn');
    const t = raw('edge-gateway');
    expect(t).toMatch(/pattern = "gw-ams\.anio\.vn"[^\n]*custom_domain = true/); // ca ten mien => gom /v1/viewer/*, /v1/wallet, /v1/withdraw...
    expect(t).not.toMatch(/^crons\s*=/m); // gateway khong co cron rieng (Workers Free); api goi qua service binding
    expect(o.bindings.ENVIRONMENT).toBe('production');
  });
  it('api: binding DB_CORE/KV/MEDIA/JOBS_QUEUE, consumer ams-jobs, route ams.anio.vn/api/*, 1 cron + service binding gateway', () => {
    const o = load('api');
    for (const k of ['DB_CORE', 'DB_FINANCE', 'DB_AUDIT']) expect(o.d1Databases).toHaveProperty(k);
    expect(Object.keys(o.r2Buckets).sort()).toEqual(['AUDIT_ARCHIVE', 'MEDIA', 'REPORTS']);
    expect(o.queueProducers.JOBS_QUEUE.queueName).toBe('ams-jobs-production');
    expect(o.queueConsumers['ams-jobs-production']).toMatchObject({ deadLetterQueue: 'ams-jobs-dlq-production' });
    expect(o.bindings.R2_BUCKET_NAME).toBe('ams-media-production');
    expect(o.durableObjects.PRESENCE).toMatchObject({ className: 'PresenceShard', scriptName: 'ams-edge-gateway-production' });
    const t = raw('api');
    expect(t).toContain('ams.anio.vn/api/*');
    expect(t).toMatch(/crons = \["\*\/5 \* \* \* \*"\]/);
    expect(o.serviceBindings.GATEWAY_CRON).toMatchObject({ name: 'ams-edge-gateway-production', entrypoint: 'CronEntrypoint' });
  });
  it('Workers Free: tong cron trigger cua 3 Worker <= 1 moi moi truong (gioi han 5/tai khoan, code 10072)', () => {
    for (const env of ['staging', 'production']) {
      let n = 0;
      for (const w of ['api', 'edge-gateway', 'web-admin']) {
        const src = readFileSync(join(ROOT, `infra/cloudflare/${w}/wrangler.toml`), 'utf8');
        const sec = src.split(/^\[env\./m).filter((x) => x.startsWith(`${env}.triggers]`) || x.startsWith(`${env}]`) || x.startsWith(`${env}.`));
        for (const m of sec.join('\n').matchAll(/^crons\s*=\s*\[([^\]]*)\]/gm)) n += (m[1]!.match(/"/g) ?? []).length / 2;
      }
      expect(n, env).toBeLessThanOrEqual(1);
    }
  });
});
