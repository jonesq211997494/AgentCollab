import type { AutomationSchedule } from './workbench';

function cronField(expr: string, min: number, max: number): Set<number> | undefined {
  const values = new Set<number>();
  for (const part of expr.split(',')) {
    const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!match) return;
    const [lo, hi] = match[1].split('-').map(Number);
    const start = match[1] === '*' ? min : lo;
    const end = match[1] === '*' ? max : hi ?? (match[2] ? max : lo);
    const step = Number(match[2] ?? 1);
    if (!Number.isSafeInteger(step) || step < 1 || start < min || end > max || start > end) return;
    for (let n = start; n <= end; n += step) values.add(n);
  }
  return values;
}

/** Wall-clock schedules use local time. Restricted cron day-of-month and weekday fields are ORed. */
export function computeNextRun(schedule: AutomationSchedule, fromMs = Date.now()): number | undefined {
  if (!Number.isFinite(new Date(fromMs).getTime())) return;
  if (schedule.kind === 'interval') {
    const interval = schedule.intervalMin ?? 0;
    const next = fromMs + interval * 60_000;
    return Number.isSafeInteger(interval) && interval >= 1 && Number.isFinite(new Date(next).getTime()) ? next : undefined;
  }
  const day = new Date(fromMs);
  if (schedule.kind === 'daily' || schedule.kind === 'weekly') {
    const time = /^(\d\d):(\d\d)$/.exec(schedule.time ?? '');
    if (!time || +time[1] > 23 || +time[2] > 59) return;
    const weekly = schedule.kind === 'weekly', weekday = schedule.weekday ?? -1;
    if (weekly && (!Number.isInteger(weekday) || weekday < 0 || weekday > 6)) return;
    if (weekly) day.setDate(day.getDate() + (weekday - day.getDay() + 7) % 7);
    day.setHours(+time[1], +time[2], 0, 0);
    if (+day <= fromMs) day.setDate(day.getDate() + (weekly ? 7 : 1));
    return Number.isFinite(+day) && +day > fromMs ? +day : undefined;
  }
  if (schedule.kind !== 'cron') return;
  const fields = (schedule.cron ?? '').trim().split(/\s+/);
  if (fields.length !== 5) return;
  const [mins, hours, dom, months, dow] = fields.map((f, i) => cronField(f, [0, 0, 1, 1, 0][i], [59, 23, 31, 12, 7][i]));
  if (!mins || !hours || !dom || !months || !dow) return;
  if (dow.has(7)) dow.add(0);
  const sortedHours = [...hours].sort((a, b) => a - b), sortedMinutes = [...mins].sort((a, b) => a - b);
  day.setHours(0, 0, 0, 0);
  // Eight years covers a leap-day schedule across a non-leap century; skip entire nonmatching days.
  for (let i = 0; i <= 8 * 366; i++, day.setDate(day.getDate() + 1)) {
    if (!months.has(day.getMonth() + 1)) continue;
    const d = dom.has(day.getDate()), w = dow.has(day.getDay());
    if (!(fields[2].startsWith('*') || fields[4].startsWith('*') ? d && w : d || w)) continue;
    for (const h of sortedHours) for (const m of sortedMinutes) {
      const next = new Date(day); next.setHours(h, m, 0, 0);
      if (+next > fromMs && next.getHours() === h) return +next;
    }
  }
}

/** 与调度器共用同一算法，不提交或启动任何任务。 */
export function upcomingRuns(schedule: AutomationSchedule, from = Date.now()): number[] {
  const result: number[] = [];
  while (result.length < 3) {
    const next = computeNextRun(schedule, from);
    if (next === undefined || next <= from) break;
    result.push(next);
    from = next;
  }
  return result;
}
