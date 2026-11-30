import { describe, expect, it } from 'vitest';
import { CRON_EXPR, planCron, runCronPlan, type CronTasks } from '../src/cron.js';

const at = (iso: string) => Date.parse(iso);

describe('bo dieu phoi cron (mot cron */5 cho Workers Free)', () => {
  it('mot cron duy nhat, 5 phut', () => {
    expect(CRON_EXPR).toBe('*/5 * * * *');
  });

  it('moi tick chay core; nhom 10 phut chi o phut chia het cho 10', () => {
    expect(planCron(at('2026-11-30T10:00:00Z'), '2026-11-30')).toMatchObject({ core: true, tenMin: true, daily: false });
    expect(planCron(at('2026-11-30T10:05:00Z'), '2026-11-30')).toMatchObject({ tenMin: false, daily: false });
    expect(planCron(at('2026-11-30T10:10:00Z'), '2026-11-30').tenMin).toBe(true);
    expect(planCron(at('2026-11-30T10:55:00Z'), '2026-11-30').tenMin).toBe(false);
    // du moi gio co dung 6 tick 10 phut + 6 tick 5 phut le
    let n = 0;
    for (let m = 0; m < 60; m += 5) if (planCron(at(`2026-11-30T10:${String(m).padStart(2, '0')}:00Z`), null).tenMin) n++;
    expect(n).toBe(6);
  });

  it('job hang ngay: truoc 02:15 UTC khong chay, tu 02:15 chay dung mot lan moi ngay', () => {
    expect(planCron(at('2026-11-30T02:10:00Z'), '2026-11-29').daily).toBe(false);
    expect(planCron(at('2026-11-30T02:15:00Z'), '2026-11-29').daily).toBe(true);
    expect(planCron(at('2026-11-30T02:15:00Z'), '2026-11-30').daily).toBe(false); // da chay hom nay
    expect(planCron(at('2026-12-01T02:15:00Z'), '2026-11-30').daily).toBe(true); // ngay moi
  });

  it('catch-up: tick 02:15 bi lo thi tick sau trong ngay van chay job hang ngay', () => {
    const p = planCron(at('2026-11-30T03:40:00Z'), '2026-11-29');
    expect(p.daily).toBe(true);
    expect(p.day).toBe('2026-11-30');
  });

  it('khong bo sot tac vu dinh ky nao so voi 3 cron cu trong 24 gio', () => {
    let last: string | null = null;
    let core = 0, ten = 0, daily = 0;
    for (let t = at('2026-11-30T00:00:00Z'); t < at('2026-12-01T00:00:00Z'); t += 5 * 60_000) {
      const p = planCron(t, last);
      core++;
      if (p.tenMin) ten++;
      if (p.daily) { daily++; last = p.day; }
    }
    expect(core).toBe(288);
    expect(ten).toBe(144); // cu: 144 lan */10
    expect(daily).toBe(1); // cu: 1 lan 02:15
  });

  it('runCronPlan: chay dung nhom, ghi khoa ngay truoc khi chay daily, loi mot nhom khong chan nhom khac', async () => {
    const ran: string[] = [];
    let stored: string | null = null;
    const t: CronTasks = {
      getLastDaily: async () => stored,
      setLastDaily: async (d) => { stored = d; ran.push('set:' + d); },
      core: async () => { ran.push('core'); },
      tenMin: async () => { ran.push('tenMin'); throw new Error('no'); },
      daily: async () => { ran.push('daily'); },
    };
    const r1 = await runCronPlan(at('2026-11-30T02:20:00Z'), t); // 02:20 = phut chia het 10 + daily den han
    expect(r1.ran.sort()).toEqual(['core', 'daily', 'tenMin']);
    expect(ran).toContain('daily'); // tenMin nem loi nhung daily van chay
    expect(stored).toBe('2026-11-30');
    ran.length = 0;
    const r2 = await runCronPlan(at('2026-11-30T02:25:00Z'), t);
    expect(r2.ran).toEqual(['core']);
  });
});
