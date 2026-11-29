/**
 * When a Flow runs, in words people pick from instead of cron: the repeats offered, the cron each
 * one is, and the "once, a bit later" choices. Kept free of React so it is tested on its own.
 */

export type Repeat = 'hourly' | 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'custom';

export interface RepeatRule {
  every: Repeat;
  /** HH:MM, 24-hour, in the schedule's time zone. For hourly only the minutes count. */
  time: string;
  /** 0 = Sunday … 6 = Saturday, for weekly. */
  weekday: number;
  /** 1–28, for monthly (every month has these days). */
  day: number;
  /** The expression itself, for custom. */
  cron: string;
}

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export const REPEATS: { value: Repeat; label: string }[] = [
  { value: 'hourly', label: 'Every hour' },
  { value: 'daily', label: 'Every day' },
  { value: 'weekdays', label: 'Every weekday (Monday to Friday)' },
  { value: 'weekly', label: 'Every week' },
  { value: 'monthly', label: 'Every month' },
  { value: 'custom', label: 'Custom (cron)' },
];

export const DEFAULT_RULE: RepeatRule = { every: 'weekdays', time: '09:00', weekday: 1, day: 1, cron: '0 9 * * 1-5' };

function hm(time: string): [number, number] {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  const h = m ? Number(m[1]) : NaN;
  const min = m ? Number(m[2]) : NaN;
  if (!(h >= 0 && h <= 23 && min >= 0 && min <= 59)) throw new Error('Pick a time like 09:00.');
  return [h, min];
}

/** The 5-field cron expression for a rule. Throws with a sentence a person can act on. */
export function cronOf(rule: RepeatRule): string {
  if (rule.every === 'custom') return rule.cron.trim();
  const [h, m] = hm(rule.time);
  switch (rule.every) {
    case 'hourly':
      return `${m} * * * *`;
    case 'daily':
      return `${m} ${h} * * *`;
    case 'weekdays':
      return `${m} ${h} * * 1-5`;
    case 'weekly':
      if (!(rule.weekday >= 0 && rule.weekday <= 6)) throw new Error('Pick a day of the week.');
      return `${m} ${h} * * ${rule.weekday}`;
    case 'monthly':
      if (!(Number.isInteger(rule.day) && rule.day >= 1 && rule.day <= 28)) throw new Error('Pick a day from 1 to 28.');
      return `${m} ${h} ${rule.day} * *`;
  }
}

const pad = (n: number) => String(n).padStart(2, '0');
const ordinal = (n: number) => `${n}${n % 10 === 1 && n !== 11 ? 'st' : n % 10 === 2 && n !== 12 ? 'nd' : n % 10 === 3 && n !== 13 ? 'rd' : 'th'}`;

/** A cron expression in words, when it is one of the repeats offered; otherwise null. */
export function describeCron(cron: string | null): string | null {
  if (!cron) return null;
  const f = cron.trim().split(/\s+/);
  if (f.length !== 5 || !/^\d+$/.test(f[0]!)) return null;
  const [min, hour, dom, mon, dow] = f as [string, string, string, string, string];
  const m = Number(min);
  if (m > 59) return null;
  if (hour === '*' && dom === '*' && mon === '*' && dow === '*') return `Every hour at :${pad(m)}`;
  if (!/^\d+$/.test(hour) || Number(hour) > 23 || mon !== '*') return null;
  const at = `${pad(Number(hour))}:${pad(m)}`;
  if (dom === '*' && dow === '*') return `Every day at ${at}`;
  if (dom === '*' && dow === '1-5') return `Every weekday at ${at}`;
  if (dom === '*' && /^[0-6]$/.test(dow)) return `Every ${WEEKDAYS[Number(dow)]} at ${at}`;
  if (/^\d+$/.test(dom) && Number(dom) >= 1 && Number(dom) <= 31 && dow === '*') return `On the ${ordinal(Number(dom))} of every month at ${at}`;
  return null;
}

/** "Once, a bit later": a few moments from now, each with a label. */
export function laterChoices(now: Date): { label: string; at: Date }[] {
  const at = (days: number, hour: number) => {
    const d = new Date(now);
    d.setDate(d.getDate() + days);
    d.setHours(hour, 0, 0, 0);
    return d;
  };
  const inHours = (h: number) => {
    const d = new Date(now.getTime() + h * 3_600_000);
    d.setSeconds(0, 0);
    return d;
  };
  const out = [
    { label: 'In 1 hour', at: inHours(1) },
    { label: 'In 3 hours', at: inHours(3) },
  ];
  const tonight = at(0, 21);
  if (tonight.getTime() - now.getTime() > 3 * 3_600_000) out.push({ label: 'Tonight at 21:00', at: tonight });
  out.push({ label: 'Tomorrow at 09:00', at: at(1, 9) });
  const toMonday = ((8 - now.getDay()) % 7) || 7;
  out.push({ label: 'Next Monday at 09:00', at: at(toMonday, 9) });
  return out;
}

/** The value a datetime-local input shows for a moment, in the browser's time zone. */
export function toLocalInput(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** The browser's own time zone, for schedules people make from it. */
export function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}
