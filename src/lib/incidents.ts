/**
 * The alert log as a person reads it: a problem with its beginning and end is one entry,
 * not two events.
 */
import { eventMessage, type AlertEvent } from './alerts';
import { duration, eventRuleName } from './history';
import { isEn, locale, tr } from './i18n';

export type Incident = {
  key: string;
  /**
   * active: still going on; over: has ended; info: a one-off event (a login);
   * off: its rule was turned off or deleted before the end, so the end is unknown.
   */
  kind: 'active' | 'over' | 'info' | 'off';
  /** What to show: the event that began it (the one that ended it when the start is lost). */
  event: AlertEvent;
  /** Ms; no start when that record is gone from the log. */
  start?: number;
  end?: number;
};

/**
 * `on` = ids of the enabled rules, null when unknown. Entries finished before `clearedAt`
 * are left out; what is still going on stays. Newest first.
 */
export function incidentsOf(
  events: AlertEvent[],
  on: Set<string> | null,
  clearedAt = 0,
): Incident[] {
  const open = new Map<string, Incident>();
  const all: Incident[] = [];
  for (const e of [...events].sort((a, b) => a.ts - b.ts)) {
    const what = `${e.ruleId}|${e.subject ?? ''}`;
    const was = open.get(what);
    if (e.state === 'info') all.push({ key: e.id, kind: 'info', event: e, start: e.ts });
    else if (e.state === 'firing') {
      // Reported again without an end in between: the same problem, with newer words.
      if (was) was.event = e;
      else {
        const it: Incident = {
          key: e.id,
          kind: !on || on.has(e.ruleId) ? 'active' : 'off',
          event: e,
          start: e.ts,
        };
        open.set(what, it);
        all.push(it);
      }
    } else if (was) {
      was.kind = 'over';
      was.end = e.ts;
      open.delete(what);
    } else all.push({ key: e.id, kind: 'over', event: e, end: e.ts });
  }
  return all
    .filter((x) => x.kind === 'active' || (x.end ?? x.event.ts) > clearedAt)
    .sort((a, b) => at(b) - at(a));
}

/** The moment an entry stands at in the list. */
export const at = (x: Incident) => x.start ?? x.end ?? x.event.ts;

/** Title and text; agents before 0.4.2 send no headline, then the text is the title. */
export function incidentTexts(x: Incident): { title: string; text?: string } {
  const message = eventMessage(x.event);
  if (x.event.title) return { title: eventRuleName(x.event), text: message };
  return { title: message };
}

const clock = (ts: number) =>
  new Date(ts).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
const dayOf = (ts: number) => new Date(ts).toDateString();

/** «11:29 – 11:30, длилось 1 мин» / «с 11:29, уже 15 мин» / «11:29». */
export function incidentTime(x: Incident, now: number) {
  /** With the date when it isn't the day the entry is listed under. */
  const stamp = (ts: number, day: number) =>
    dayOf(ts) === dayOf(day)
      ? clock(ts)
      : `${new Date(ts).toLocaleDateString(locale, { day: 'numeric', month: 'short' })}, ${clock(ts)}`;
  if (x.kind === 'active' && x.start) {
    const long = lasted(now - x.start);
    return tr(
      `с ${stamp(x.start, now)}, уже ${long}`,
      `since ${stamp(x.start, now)}, ${long} so far`,
    );
  }
  if (x.start && x.end) {
    const long = lasted(x.end - x.start);
    return tr(
      `${clock(x.start)} – ${stamp(x.end, x.start)}, длилось ${long}`,
      `${clock(x.start)} – ${stamp(x.end, x.start)}, lasted ${long}`,
    );
  }
  if (x.kind === 'over') return tr(`прошло в ${clock(at(x))}`, `over at ${clock(at(x))}`);
  if (x.kind === 'off')
    return tr(`${clock(at(x))}, правило потом выключили`, `${clock(at(x))}, the rule was then off`);
  return clock(at(x));
}

const lasted = (ms: number) =>
  ms < 60_000 ? tr('меньше минуты', 'under a minute') : duration(ms / 1000);

export function dayLabel(ts: number, now: number) {
  const d = new Date(ts);
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (dayOf(ts) === dayOf(now)) return tr('Сегодня', 'Today');
  if (dayOf(ts) === yesterday.toDateString()) return tr('Вчера', 'Yesterday');
  return d.toLocaleDateString(isEn ? 'en-US' : 'ru-RU', {
    day: 'numeric',
    month: 'long',
    ...(d.getFullYear() !== new Date(now).getFullYear() ? { year: 'numeric' } : {}),
  });
}

/** Neighbours of one day together. */
export function byDay(list: Incident[], now: number) {
  const days: { label: string; items: Incident[] }[] = [];
  for (const x of list) {
    const label = dayLabel(at(x), now);
    const last = days[days.length - 1];
    if (last?.label === label) last.items.push(x);
    else days.push({ label, items: [x] });
  }
  return days;
}
