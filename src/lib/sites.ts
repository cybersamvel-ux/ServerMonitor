/**
 * Website checks run by the agent (0.2.8+): it fetches each URL once a
 * minute from the server and alerts through the "site_down" rule.
 */
import { base64Encode, runAgent } from './agent';
import type { Server } from './servers';
import { isEn, tr } from './i18n';

export const SITES_MIN_AGENT = '0.2.8';
/** The agent takes no more. */
export const MAX_SITES = 50;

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

/**
 * Changes the list as it is on the server now: what another phone or the web server screen
 * has added meanwhile stays.
 */
export async function changeSites(server: Server, change: (now: Site[]) => Site[]) {
  const { sites } = await runAgent<{ sites: SiteView[] }>(server, ['sites', 'list']);
  const plain = sites.map(({ id, url, keyword }): Site => ({
    id,
    url,
    ...(keyword ? { keyword } : {}),
  }));
  await saveSites(server, change(plain));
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

/** Rounded down: «100%» only when nothing has failed. */
export function uptimeText(p: number) {
  const k = p >= 99 ? 100 : 10;
  return `${String(Math.floor(p * k + 1e-9) / k).replace('.', isEn ? '.' : ',')}%`;
}

/** The newer of the agent's last check and one made by hand. */
export function latestResult(site: SiteView, byHand?: SiteResult) {
  const r = site.result;
  return byHand && (!r || byHand.checkedAt > r.checkedAt) ? byHand : r;
}

/** The agent checks every minute: five without one mean it has stopped. */
export const isStale = (r: SiteResult | undefined, now: number) =>
  !!r && now - r.checkedAt > 5 * 60_000;

/** Share of failed checks in each of the last 24 hours, oldest first; null = no checks. */
export function failedShare(r: SiteResult): (number | null)[] {
  const h = r.history ?? [];
  return Array.from({ length: 24 }, (_, i) => {
    const end = h.length - (23 - i) * 60;
    const part = h.slice(Math.max(0, end - 60), Math.max(0, end));
    return part.length ? part.filter((v) => v < 0).length / part.length : null;
  });
}

/** Response times of successful checks for a chart of at most `n` points. */
export function responseLine(r: SiteResult | undefined, n: number): number[] {
  const ok = (r?.history ?? []).filter((v) => v >= 0);
  const per = Math.max(1, Math.ceil(ok.length / n));
  const out: number[] = [];
  for (let i = 0; i < ok.length; i += per) {
    const part = ok.slice(i, i + per);
    out.push(Math.round(part.reduce((a, v) => a + v, 0) / part.length));
  }
  return out;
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
