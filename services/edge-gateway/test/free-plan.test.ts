// Toi uu goi Workers Free: ghi KV `hbnext:` co dieu kien (HBNEXT_REFRESH_S), khong ghi lai ban sao manifest theo etag khi etag khong doi.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { enqueueCommand } from '../src/commands.js';
import { TestDevice, harness, type Harness } from './helpers.js';

describe('HBNEXT_REFRESH_S (KV ghi toi da 1.000/ngay tren Free)', () => {
  let free: Harness;
  let legacy: Harness;
  beforeAll(async () => {
    free = await harness({ dialect: 'sqlite', env: { HB_MIN_GAP_S: '0', HBNEXT_REFRESH_S: '1800' } });
    legacy = await harness({ dialect: 'sqlite', env: { HB_MIN_GAP_S: '0' } });
  });
  afterAll(async () => { await free.close(); await legacy.close(); });
  const adv = (h: Harness, ms: number) => h.rt.clock.set(h.rt.clock.now().getTime() + ms);
  const stamp = async (h: Harness, id: string) => h.rt.kv.get(`hbnext:${id}`);

  it('mac dinh (0): ghi moi heartbeat nhu cu', async () => {
    const d = await TestDevice.create(legacy);
    await d.call('POST', '/v1/heartbeat', {});
    const a = await stamp(legacy, d.id);
    expect(a).toMatch(/^\d+:\d+$/);
    adv(legacy, 1000);
    await d.call('POST', '/v1/heartbeat', {});
    expect(await stamp(legacy, d.id)).not.toBe(a);
  });

  it('Free: thiet bi ranh chi ghi lan dau; lenh dang giao thi ghi lai moi nhip; qua nguong thi ghi lai', async () => {
    const d = await TestDevice.create(free);
    await d.call('POST', '/v1/heartbeat', {});
    const a = await stamp(free, d.id);
    expect(a).toMatch(/^\d+:\d+$/);
    adv(free, 60_000);
    await d.call('POST', '/v1/heartbeat', {});
    expect(await stamp(free, d.id)).toBe(a); // khong ghi lai
    await enqueueCommand(free.rt, d.id, { type: 'refresh_manifest' });
    adv(free, 60_000);
    await d.call('POST', '/v1/heartbeat', {});
    const b = await stamp(free, d.id);
    expect(b).not.toBe(a); // dang giao lenh: ghi
    adv(free, 1_900_000);
    await d.call('POST', '/v1/heartbeat', {});
    expect(await stamp(free, d.id)).not.toBe(b); // qua 30 phut: ghi
  });
});
