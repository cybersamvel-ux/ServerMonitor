/** A cron schedule as the form asks for it: how often, at what time, on which days. */
export type CronPlan = {
  mode: 'minutes' | 'hourly' | 'daily' | 'weekly' | 'monthly' | 'boot' | 'own';
  /** minutes: every N. */
  every: number;
  hour: string;
  minute: string;
  /** weekly: 0 = Sunday. */
  days: number[];
  /** monthly: day of the month. */
  day: string;
  /** own: the five fields as typed. */
  raw: string;
};

export const NEW_PLAN: CronPlan = {
  mode: 'daily',
  every: 5,
  hour: '3',
  minute: '00',
  days: [1],
  day: '1',
  raw: '0 3 * * *',
};

/** The steps the form offers; every one divides an hour evenly. */
export const EVERY = [1, 5, 10, 15, 30];

const int = (s: string, min: number, max: number) => {
  const n = /^\d{1,2}$/.test(s.trim()) ? Number(s) : NaN;
  return n >= min && n <= max ? n : null;
};

/** The schedule for the crontab, or null while something is missing or out of range. */
export function planToCron(p: CronPlan): string | null {
  const m = int(p.minute, 0, 59);
  const h = int(p.hour, 0, 23);
  switch (p.mode) {
    case 'minutes':
      return p.every === 1 ? '* * * * *' : `*/${p.every} * * * *`;
    case 'hourly':
      return m == null ? null : `${m} * * * *`;
    case 'daily':
      return m == null || h == null ? null : `${m} ${h} * * *`;
    case 'weekly':
      return m == null || h == null || !p.days.length
        ? null
        : `${m} ${h} * * ${[...p.days].sort((a, b) => a - b).join(',')}`;
    case 'monthly': {
      const d = int(p.day, 1, 31);
      return m == null || h == null || d == null ? null : `${m} ${h} ${d} * *`;
    }
    case 'boot':
      return '@reboot';
    case 'own':
      return p.raw.trim().replace(/\s+/g, ' ');
  }
}

/** Reads an existing schedule into the form; what it has no fields for stays as text. */
export function cronToPlan(schedule: string): CronPlan {
  const raw = schedule.trim().replace(/\s+/g, ' ');
  const p: CronPlan = { ...NEW_PLAN, raw };
  if (raw === '@reboot') return { ...p, mode: 'boot' };
  const f = raw.split(' ');
  const own: CronPlan = { ...p, mode: 'own' };
  if (f.length !== 5 || f[3] !== '*') return own;
  const [mi, h, dom, , dow] = f;
  if (h === '*' && dom === '*' && dow === '*') {
    const every = mi === '*' ? 1 : Number(mi.match(/^\*\/(\d+)$/)?.[1]);
    if (EVERY.includes(every)) return { ...p, mode: 'minutes', every };
    return int(mi, 0, 59) == null ? own : { ...p, mode: 'hourly', minute: mi.padStart(2, '0') };
  }
  if (int(mi, 0, 59) == null || int(h, 0, 23) == null) return own;
  const at = { hour: String(Number(h)), minute: mi.padStart(2, '0') };
  if (dom === '*' && dow === '*') return { ...p, ...at, mode: 'daily' };
  if (dow === '*' && int(dom, 1, 31) != null)
    return { ...p, ...at, mode: 'monthly', day: String(Number(dom)) };
  if (dom === '*' && /^[0-7](-[0-7]|(,[0-7])*)$/.test(dow)) {
    const r = dow.match(/^(\d)-(\d)$/);
    const days = r
      ? Array.from({ length: Math.max(0, Number(r[2]) - Number(r[1]) + 1) }, (_, i) => +r[1] + i)
      : dow.split(',').map(Number);
    if (days.length)
      return { ...p, ...at, mode: 'weekly', days: [...new Set(days.map((d) => d % 7))] };
  }
  return own;
}
