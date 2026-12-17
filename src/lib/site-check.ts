import { Platform } from 'react-native';
import { isEn, tr } from './i18n';

/**
 * Checking a site from outside the server: from this phone, and from
 * check-host.net nodes in several countries (their free public API).
 */

export type PhoneCheck = {
  ok: boolean;
  status?: number;
  ms: number;
  error?: string;
  keywordFound?: boolean;
};

export async function checkFromPhone(url: string, keyword?: string): Promise<PhoneCheck> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 15_000);
  const start = Date.now();
  try {
    const r = await fetch(url, {
      method: 'GET',
      signal: ctl.signal,
      headers: { 'cache-control': 'no-cache' },
    });
    const body = keyword ? await r.text() : null;
    const ms = Date.now() - start;
    const keywordFound = keyword ? body!.includes(keyword) : undefined;
    return {
      ok: r.status < 400 && keywordFound !== false,
      status: r.status,
      ms,
      keywordFound,
    };
  } catch (e) {
    const ms = Date.now() - start;
    const msg = e instanceof Error ? e.message : String(e);
    return {
      ok: false,
      ms,
      error: ctl.signal.aborted
        ? tr('не ответил за 15 с', 'no response in 15 s')
        : /network|fetch/i.test(msg)
          ? Platform.OS === 'ios' && url.startsWith('http://')
            ? tr(
                'не открылся (iOS не пускает приложения на http без шифрования — проверьте https-адрес)',
                'didn’t open (iOS blocks apps from unencrypted http — try the https address)',
              )
            : tr('нет соединения', 'no connection')
          : msg,
    };
  } finally {
    clearTimeout(t);
  }
}

export type WorldNode = {
  node: string;
  country: string;
  city: string;
  /** null = still checking. */
  result: {
    ok: boolean;
    seconds: number;
    message: string;
    code: string | null;
    ip: string | null;
  } | null;
};

const API = 'https://check-host.net';

type StartReply = { ok: number; request_id: string; nodes: Record<string, string[]> };
type ResultReply = Record<string, [number, number, string, string | null, string | null][] | null>;

export async function startWorldCheck(url: string, maxNodes = 8) {
  const r = await fetch(`${API}/check-http?host=${encodeURIComponent(url)}&max_nodes=${maxNodes}`, {
    headers: { accept: 'application/json' },
  });
  if (!r.ok)
    throw new Error(tr(`check-host.net ответил ${r.status}`, `check-host.net replied ${r.status}`));
  const d = (await r.json()) as StartReply;
  if (!d.ok || !d.request_id)
    throw new Error(tr('check-host.net не принял проверку', 'check-host.net rejected the check'));
  const nodes: WorldNode[] = Object.entries(d.nodes).map(([node, info]) => ({
    node,
    country: info[1] ?? info[0] ?? '',
    city: info[2] ?? '',
    result: null,
  }));
  return { id: d.request_id, nodes };
}

export async function worldResults(requestId: string, nodes: WorldNode[]): Promise<WorldNode[]> {
  const r = await fetch(`${API}/check-result/${encodeURIComponent(requestId)}`, {
    headers: { accept: 'application/json' },
  });
  if (!r.ok) return nodes;
  const d = (await r.json()) as ResultReply;
  return nodes.map((n) => {
    const row = d[n.node]?.[0];
    if (!row) return n;
    return {
      ...n,
      result: { ok: row[0] === 1, seconds: row[1], message: row[2], code: row[3], ip: row[4] },
    };
  });
}

const COUNTRY_RU: Record<string, string> = {
  Germany: 'Германия',
  Russia: 'Россия',
  USA: 'США',
  'United States': 'США',
  France: 'Франция',
  Netherlands: 'Нидерланды',
  Finland: 'Финляндия',
  'United Kingdom': 'Великобритания',
  UK: 'Великобритания',
  Poland: 'Польша',
  Ukraine: 'Украина',
  Kazakhstan: 'Казахстан',
  Turkey: 'Турция',
  Japan: 'Япония',
  Singapore: 'Сингапур',
  India: 'Индия',
  Brazil: 'Бразилия',
  Italy: 'Италия',
  Spain: 'Испания',
  Switzerland: 'Швейцария',
  Sweden: 'Швеция',
  Czechia: 'Чехия',
  'Czech Republic': 'Чехия',
  Israel: 'Израиль',
  Iran: 'Иран',
  'Hong Kong': 'Гонконг',
  Lithuania: 'Литва',
  Latvia: 'Латвия',
  Moldova: 'Молдова',
  Serbia: 'Сербия',
  Bulgaria: 'Болгария',
  Romania: 'Румыния',
  Austria: 'Австрия',
  Portugal: 'Португалия',
  Hungary: 'Венгрия',
  'United Arab Emirates': 'ОАЭ',
  UAE: 'ОАЭ',
};

export const countryRu = (c: string) => (isEn ? c : (COUNTRY_RU[c] ?? c));
