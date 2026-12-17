import { plural } from './format';

export type ContainerKind =
  'running' | 'unhealthy' | 'paused' | 'restarting' | 'failed' | 'stopped' | 'created';

/** "About an hour", "3 days", "Less than a second" → Russian. */
function duration(en: string) {
  const s = en.trim().toLowerCase();
  if (s.startsWith('less than')) return 'меньше секунды';
  if (s === 'about a minute') return 'около минуты';
  if (s === 'about an hour') return 'около часа';
  const m = s.match(/^(\d+)\s+(second|minute|hour|day|week|month|year)s?$/);
  if (!m) return en;
  const n = Number(m[1]);
  const forms: Record<string, [string, string, string]> = {
    second: ['секунду', 'секунды', 'секунд'],
    minute: ['минуту', 'минуты', 'минут'],
    hour: ['час', 'часа', 'часов'],
    day: ['день', 'дня', 'дней'],
    week: ['неделю', 'недели', 'недель'],
    month: ['месяц', 'месяца', 'месяцев'],
    year: ['год', 'года', 'лет'],
  };
  const [one, few, many] = forms[m[2]];
  return `${n} ${plural(n, one, few, many)}`;
}

/** Docker's state + status ("Up 10 days (healthy)", "Exited (1) 2 hours ago") → kind and Russian text. */
export function describeContainer(
  state: string,
  status: string,
): { kind: ContainerKind; label: string; detail: string } {
  const st = status.trim();
  const up = st.match(/^Up (.+?)(?: \((healthy|unhealthy|health: starting|Paused)\))?$/i);
  if (state === 'paused' || /\(Paused\)/i.test(st)) {
    return { kind: 'paused', label: 'пауза', detail: up ? `запущен ${duration(up[1])} назад` : '' };
  }
  if (state === 'running' && up) {
    const health = up[2]?.toLowerCase();
    if (health === 'unhealthy') {
      return {
        kind: 'unhealthy',
        label: 'нездоров',
        detail: `работает ${duration(up[1])}, проверка не проходит`,
      };
    }
    return {
      kind: 'running',
      label: 'работает',
      detail: `работает ${duration(up[1])}${health === 'healthy' ? ' · проверка ОК' : health ? ' · проверка идёт' : ''}`,
    };
  }
  if (state === 'restarting' || /^Restarting/i.test(st)) {
    const r = st.match(/^Restarting \((-?\d+)\)/i);
    return {
      kind: 'restarting',
      label: 'перезапуск',
      detail: r ? `падает с кодом ${r[1]} и перезапускается` : 'перезапускается',
    };
  }
  const ex = st.match(/^Exited \((-?\d+)\) (.+) ago$/i);
  if (ex) {
    const code = Number(ex[1]);
    return code === 0 || code === 143 || code === 137
      ? { kind: 'stopped', label: 'остановлен', detail: `остановлен ${duration(ex[2])} назад` }
      : {
          kind: 'failed',
          label: 'упал',
          detail: `упал ${duration(ex[2])} назад · код выхода ${code}`,
        };
  }
  if (state === 'created' || /^Created/i.test(st)) {
    return { kind: 'created', label: 'создан', detail: 'ещё не запускался' };
  }
  if (state === 'running') return { kind: 'running', label: 'работает', detail: st };
  return { kind: 'stopped', label: 'остановлен', detail: st };
}

export type PortMapping = {
  host?: string;
  hostPort?: string;
  port: string;
  proto: string;
  public: boolean;
};

/** "0.0.0.0:80->80/tcp, :::80->80/tcp, 127.0.0.1:3001->3001/tcp, 5432/tcp" → unique mappings. */
export function parsePorts(ports: string): PortMapping[] {
  const out: PortMapping[] = [];
  const seen = new Set<string>();
  for (const raw of ports
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)) {
    const m = raw.match(/^(?:(.*):(\d+(?:-\d+)?)->)?(\d+(?:-\d+)?)\/(\w+)$/);
    if (!m) continue;
    const [, hostRaw, hostPort, port, proto] = m;
    const host = hostRaw?.replace(/^\[|\]$/g, '');
    const isAny = host === '0.0.0.0' || host === '::' || host === '' || host === ':';
    const key = `${isAny ? '*' : host}|${hostPort}|${port}|${proto}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      host: hostPort ? (isAny ? undefined : host) : undefined,
      hostPort,
      port,
      proto,
      public: !!hostPort && isAny,
    });
  }
  return out;
}
