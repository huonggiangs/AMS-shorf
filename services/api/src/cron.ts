// Bo dieu phoi cron DUY NHAT cua Worker api (goi Workers Free: toi da 5 cron trigger/tai khoan, code 10072).
// Truoc day 3 cron (moi phut, */10, 02:15). Nay mot cron `*/5 * * * *`; tac vu nao chay luc nao do planCron quyet:
//   - core   : MOI tick (5 phut): outbox, quet media/tai len, importer, kiem tra lai video link, don bo dem kv_counters, cron gateway.
//   - tenMin : tick co phut chia het cho 10: opsTick, hoa don dien tu thu lai, finance 10 phut (chien dich den/het han, doi soat bu SePay).
//   - daily  : tick DAU TIEN tu 02:15 UTC moi ngay (co catch-up: neu tick 02:15 bi lo thi tick sau van chay, dung khoa ngay trong kv).
// Ham thuan (khong I/O) de test duoc.

export const CRON_EXPR = '*/5 * * * *';
export const CRON_PERIOD_MIN = 5;
/** Gio chay job hang ngay (UTC): 02:15. */
export const DAILY_AT_UTC = { hour: 2, minute: 15 } as const;

export interface CronPlan {
  core: true;
  tenMin: boolean;
  daily: boolean;
  /** Ngay UTC (YYYY-MM-DD) can ghi lai khi chay daily. */
  day: string;
}

export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * @param scheduledMs thoi diem DANH NGHIA cua tick (event.scheduledTime), khong phai gio chay that (cron co the tre).
 * @param lastDailyDay ngay UTC da chay job hang ngay lan cuoi (null = chua tung).
 */
export function planCron(scheduledMs: number, lastDailyDay: string | null): CronPlan {
  const d = new Date(scheduledMs);
  const day = utcDay(scheduledMs);
  const minuteOfDay = d.getUTCHours() * 60 + d.getUTCMinutes();
  const dailyDue = minuteOfDay >= DAILY_AT_UTC.hour * 60 + DAILY_AT_UTC.minute;
  return { core: true, tenMin: d.getUTCMinutes() % 10 < CRON_PERIOD_MIN, daily: dailyDue && lastDailyDay !== day, day };
}

export interface CronTasks {
  core(): Promise<void>;
  tenMin(): Promise<void>;
  daily(): Promise<void>;
  getLastDaily(): Promise<string | null>;
  setLastDaily(day: string): Promise<void>;
}

/** Chay ke hoach. Moi nhom la mot Promise rieng, loi cua nhom nay khong chan nhom khac; tra ve ten cac nhom da chay. */
export async function runCronPlan(scheduledMs: number, t: CronTasks): Promise<{ ran: string[]; plan: CronPlan }> {
  const plan = planCron(scheduledMs, await t.getLastDaily().catch(() => null));
  const jobs: Array<[string, () => Promise<void>]> = [['core', t.core]];
  if (plan.tenMin) jobs.push(['tenMin', t.tenMin]);
  if (plan.daily) {
    // ghi khoa TRUOC khi chay: loi giua chung khong lam job chay lai moi 5 phut (job hang ngay tu idempotent, cho lan sau ngay mai)
    await t.setLastDaily(plan.day).catch(() => undefined);
    jobs.push(['daily', t.daily]);
  }
  await Promise.all(jobs.map(async ([name, fn]) => { try { await fn(); } catch (e) { console.error(`[api] cron nhom "${name}" loi:`, e instanceof Error ? e.message : String(e)); } }));
  return { ran: jobs.map(([n]) => n), plan };
}
