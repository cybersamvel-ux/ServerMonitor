/**
 * Website checks run by the agent (0.2.8+): it fetches each URL once a
 * minute from the server and alerts through the "site_down" rule.
 */
import { base64Encode, runAgent } from './agent';
import type { Server } from './servers';
import { tr } from './i18n';

export const SITES_MIN_AGENT = '0.2.8';

export type Site = { id: string; url: string; keyword?: string };

export type SiteResult = {
  ok: boolean;
  status?: number;
  ms: number;
  error?: string;
  checkedAt: number;
  since: number;
  /** Response time per check over the last 24 h; -1 = failed. */
  history?: number[];
};

export type SiteView = Site & { name: string; result?: SiteResult };

/** Adds https:// when the scheme is missing; null if it isn't a usable address. */
export function normalizeUrl(input: string): string | null {
  let s = input.trim();
  if (!s) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!u.hostname || /\s/.test(s)) return null;
    // A bare host gets no trailing slash, the agent shows host + path.
    return u.pathname === '/' && !u.search && !s.endsWith('/') ? s : u.toString();
  } catch {
    return null;
  }
}

export function newSiteId() {
  return `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
}

export async function saveSites(server: Server, sites: Site[]) {
  await runAgent(server, ['sites', 'set', base64Encode(JSON.stringify({ sites }))], {
    root: true,
  });
}

/** One check right now, from the server; nothing is saved. */
export function checkSiteNow(server: Server, site: Pick<Site, 'url' | 'keyword'>) {
  return runAgent<SiteResult>(
    server,
    ['sites', 'check', base64Encode(JSON.stringify({ url: site.url, keyword: site.keyword }))],
    { root: true },
  );
}

/** Share of successful checks in the history (24 h), or null without data. */
export function uptime(r: SiteResult | undefined) {
  const h = r?.history;
  if (!h?.length) return null;
  return (h.filter((v) => v >= 0).length / h.length) * 100;
}

/** Median response time of successful checks. */
export function typicalMs(r: SiteResult | undefined) {
  const ok = (r?.history ?? []).filter((v) => v >= 0).sort((a, b) => a - b);
  return ok.length ? ok[Math.floor(ok.length / 2)] : null;
}

export function uptimeText(p: number) {
  if (p >= 99.95) return '100%';
  return `${p >= 99 ? p.toFixed(2) : p.toFixed(1)}%`.replace('.', ',');
}

/** «5 мин», «3 ч», «2 д». */
export function durationText(ms: number) {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 1) return tr('меньше минуты', 'under a minute');
  if (m < 60) return tr(`${m} мин`, `${m} min`);
  const h = Math.floor(m / 60);
  if (h < 48) return tr(`${h} ч`, `${h} h`);
  return tr(`${Math.floor(h / 24)} д`, `${Math.floor(h / 24)} d`);
}
