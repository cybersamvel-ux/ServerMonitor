import { pl, tr } from './i18n';

export type ContainerKind =
  'running' | 'unhealthy' | 'paused' | 'restarting' | 'failed' | 'stopped' | 'created';

/** "About an hour", "3 days", "Less than a second" → Russian. */
function duration(en: string) {
  const s = en.trim().toLowerCase();
  if (s.startsWith('less than')) return tr('меньше секунды', 'less than a second');
  if (s === 'about a minute') return tr('около минуты', 'about a minute');
  if (s === 'about an hour') return tr('около часа', 'about an hour');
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
  return `${n} ${pl(n, one, few, many, m[2], `${m[2]}s`)}`;
}

/** Docker's state + status ("Up 10 days (healthy)", "Exited (1) 2 hours ago") → kind and Russian text. */
export function describeContainer(
  state: string,
  status: string,
  /** What the agent (0.4.1+) says; it also knows the restart policy. */
  crashed?: boolean,
): { kind: ContainerKind; label: string; detail: string } {
  const st = status.trim();
  const up = st.match(/^Up (.+?)(?: \((healthy|unhealthy|health: starting|Paused)\))?$/i);
  if (state === 'paused' || /\(Paused\)/i.test(st)) {
    return {
      kind: 'paused',
      label: tr('пауза', 'paused'),
      detail: up ? tr(`запущен ${duration(up[1])} назад`, `started ${duration(up[1])} ago`) : '',
    };
  }
  if (state === 'running' && up) {
    const health = up[2]?.toLowerCase();
    if (health === 'unhealthy') {
      return {
        kind: 'unhealthy',
        label: tr('нездоров', 'unhealthy'),
        detail: tr(
          `работает ${duration(up[1])}, проверка не проходит`,
          `up ${duration(up[1])}, health check failing`,
        ),
      };
    }
    return {
      kind: 'running',
      label: tr('работает', 'running'),
      detail: `${tr(`работает ${duration(up[1])}`, `up ${duration(up[1])}`)}${health === 'healthy' ? tr(' · проверка ОК', ' · health OK') : health ? tr(' · проверка идёт', ' · health check running') : ''}`,
    };
  }
  if (state === 'restarting' || /^Restarting/i.test(st)) {
    const r = st.match(/^Restarting \((-?\d+)\)/i);
    return {
      kind: 'restarting',
      label: tr('перезапуск', 'restarting'),
      detail:
        r && r[1] === '0'
          ? tr('отработал и запускается снова', 'finished, starting again')
          : r
            ? tr(
                `падает с кодом ${r[1]} и перезапускается`,
                `crashes with code ${r[1]} and restarts`,
              )
            : tr('перезапускается', 'restarting'),
    };
  }
  const ex = st.match(/^Exited \((-?\d+)\) (.+) ago$/i);
  if (ex) {
    const code = Number(ex[1]);
    const clean = [0, 130, 137, 143].includes(code);
    return crashed === false || (crashed === undefined && clean)
      ? {
          kind: 'stopped',
          label: tr('остановлен', 'stopped'),
          detail: tr(`остановлен ${duration(ex[2])} назад`, `stopped ${duration(ex[2])} ago`),
        }
      : {
          kind: 'failed',
          label: tr('упал', 'crashed'),
          detail: tr(
            `упал ${duration(ex[2])} назад · код выхода ${code}`,
            `crashed ${duration(ex[2])} ago · exit code ${code}`,
          ),
        };
  }
  if (state === 'created' || /^Created/i.test(st)) {
    return {
      kind: 'created',
      label: tr('создан', 'created'),
      detail: tr('ещё не запускался', 'never started'),
    };
  }
  if (state === 'running') return { kind: 'running', label: tr('работает', 'running'), detail: st };
  return { kind: 'stopped', label: tr('остановлен', 'stopped'), detail: st };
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
