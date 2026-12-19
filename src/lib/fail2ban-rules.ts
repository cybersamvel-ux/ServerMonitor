/**
 * Rules of fail2ban: what is protected, after how many failures and for how long an address
 * is banned. Read from fail2ban itself (`-d` prints the configuration it has put together from
 * all its files) and written to a file of our own that is read last, so the files of the
 * distribution and of the user stay as they are and still can't override what is set here.
 */
import { logged } from './action-log';
import { runShell, shq } from './agent';
import { EFFECTIVE_COMMAND, parseEffective } from './fail2ban';
import { tr } from './i18n';
import type { Server } from './servers';

const FILE = '/etc/fail2ban/jail.d/zz-servermonitor.local';
const HEAD = '# Managed by ServerMonitor: read last, wins over the other files.';

export type JailRule = {
  maxretry: number;
  /** Seconds. */
  findtime: number;
  /** Seconds, -1 = forever. */
  bantime: number;
  /** Every next ban of the same address is longer. */
  increment: boolean;
  /** The longest ban with `increment`, seconds; unset = no limit. */
  maxtime?: number;
};

export type JailInfo = JailRule & {
  name: string;
  /** Numbers of the running jail. */
  banned: number;
  total: number;
  running: boolean;
  /** Its numbers were set in the app. */
  ours: boolean;
};

export type Offer = { name: string; log: string };

export type OwnFile = Record<string, Record<string, string>>;

export type Fail2banRules = {
  installed: boolean;
  active: boolean;
  /** fail2ban can't read its own configuration. */
  error?: string;
  jails: JailInfo[];
  /** Ready-made jails whose log is on this server, not turned on yet. */
  offers: Offer[];
};

// ---------- ready-made jails ----------

type Preset = {
  title: string;
  hint: string;
  logs: string[];
  /** Reads the log of visitors: behind a CDN their addresses are the CDN's. */
  web?: boolean;
  rule?: Partial<JailRule>;
};

export const PRESETS: Record<string, Preset> = {
  sshd: {
    title: tr('Вход по SSH', 'SSH login'),
    hint: tr('Неверные пароли и имена', 'Wrong passwords and names'),
    logs: [],
  },
  recidive: {
    title: tr('Повторные нарушители', 'Repeat offenders'),
    hint: tr(
      'Кого банили несколько раз, закрывает доступ ко всему серверу',
      'Whoever was banned several times loses the whole server',
    ),
    logs: ['/var/log/fail2ban.log'],
    rule: { maxretry: 3, findtime: 86400, bantime: 604800 },
  },
  'nginx-http-auth': {
    title: tr('nginx: страницы с паролем', 'nginx: password pages'),
    hint: tr('Неверные пароли на закрытых страницах', 'Wrong passwords on protected pages'),
    logs: ['/var/log/nginx/error.log'],
    web: true,
  },
  'nginx-botsearch': {
    title: tr('nginx: поиск уязвимостей', 'nginx: vulnerability scans'),
    hint: tr('Запросы к чужим админкам и скриптам', 'Requests for admin pages and scripts'),
    logs: ['/var/log/nginx/access.log'],
    web: true,
  },
  'nginx-bad-request': {
    title: tr('nginx: неправильные запросы', 'nginx: malformed requests'),
    hint: tr('Мусорные запросы ботов', 'Junk requests from bots'),
    logs: ['/var/log/nginx/access.log'],
    web: true,
  },
  'apache-auth': {
    title: tr('Apache: страницы с паролем', 'Apache: password pages'),
    hint: tr('Неверные пароли на закрытых страницах', 'Wrong passwords on protected pages'),
    logs: ['/var/log/apache2/error.log', '/var/log/httpd/error_log'],
    web: true,
  },
  'apache-botsearch': {
    title: tr('Apache: поиск уязвимостей', 'Apache: vulnerability scans'),
    hint: tr('Запросы к чужим админкам и скриптам', 'Requests for admin pages and scripts'),
    logs: ['/var/log/apache2/error.log', '/var/log/httpd/error_log'],
    web: true,
  },
  'postfix-sasl': {
    title: tr('Почта: отправка', 'Mail: sending'),
    hint: tr('Подбор пароля к Postfix', 'Password guessing on Postfix'),
    logs: ['/var/log/mail.log', '/var/log/maillog'],
  },
  dovecot: {
    title: tr('Почта: ящики', 'Mail: mailboxes'),
    hint: tr('Подбор пароля к Dovecot', 'Password guessing on Dovecot'),
    logs: ['/var/log/mail.log', '/var/log/maillog'],
  },
  vsftpd: {
    title: 'FTP: vsftpd',
    hint: tr('Неверные пароли FTP', 'Wrong FTP passwords'),
    logs: ['/var/log/vsftpd.log'],
  },
  proftpd: {
    title: 'FTP: ProFTPD',
    hint: tr('Неверные пароли FTP', 'Wrong FTP passwords'),
    logs: ['/var/log/proftpd/proftpd.log'],
  },
};

export const jailTitle = (name: string) => PRESETS[name]?.title ?? name;

/** The log of Postfix is there without Postfix too. */
const NEEDS: Record<string, string> = { 'postfix-sasl': 'postfix', dovecot: 'dovecot' };

const OFFERS = Object.entries(PRESETS)
  .filter(([, p]) => p.logs.length)
  .map(([name, p]) => {
    const need = NEEDS[name] ? `command -v ${NEEDS[name]} >/dev/null 2>&1 && ` : '';
    return `${need}grep -q '^\\[${name}\\]' /etc/fail2ban/jail.conf 2>/dev/null && for l in ${p.logs.join(' ')}; do [ -f $l ] && { echo "offer ${name} $l"; break; }; done`;
  })
  .join('\n');

// ---------- reading ----------

export const RULES_COMMAND = `export LC_ALL=C
if ! command -v fail2ban-client >/dev/null 2>&1; then echo none=1; echo __F2B_OK__; exit 0; fi
fail2ban-client ping >/dev/null 2>&1 && echo active=1
if c=$(fail2ban-client -d 2>&1); then
  printf '%s\\n' "$c" | grep -E "^\\['(add|set)', '[^']+', '[^']+'(, (-?[0-9]+|'[^']*'|True|False|None))?\\]$"
else printf '%s\\n' "$c" | grep -E 'ERROR|CRITICAL' | tail -2 | sed 's/^/error /'; fi
for j in $(fail2ban-client status 2>/dev/null | sed -n 's/.*Jail list:[[:space:]]*//p' | tr ',' ' '); do
  fail2ban-client status "$j" 2>/dev/null | awk -v j="$j" '/Currently banned:/ { c = $NF } /Total banned:/ { t = $NF } END { print "stat", j, c + 0, t + 0 }'
done
[ -f ${FILE} ] && sed 's/^/own /' ${FILE}
${OFFERS}
echo __F2B_OK__`;

const UNITS: Record<string, number> = {
  s: 1,
  m: 60,
  h: 3600,
  d: 86400,
  w: 604800,
  mo: 2592000,
  y: 31536000,
};

/** "10m", "1h 30m", "3600", "-1" → seconds; null when it can't be told. */
export function toSeconds(v: string): number | null {
  const s = v.trim().toLowerCase();
  if (/^-\d+$/.test(s)) return -1;
  if (/^\d+$/.test(s)) return Number(s);
  if (!/^(\d+\s*(mo|[smhdwy])\s*)+$/.test(s)) return null;
  return [...s.matchAll(/(\d+)\s*(mo|[smhdwy])/g)].reduce(
    (a, m) => a + Number(m[1]) * UNITS[m[2]],
    0,
  );
}

/** 5400 → "1 ч 30 мин". */
export function periodText(sec: number): string {
  if (sec < 0) return tr('навсегда', 'forever');
  if (sec === 604800) return tr('неделю', 'a week');
  const parts: string[] = [];
  let left = sec;
  for (const [n, ru, en] of [
    [86400, 'д', 'd'],
    [3600, 'ч', 'h'],
    [60, 'мин', 'min'],
    [1, 'с', 's'],
  ] as const) {
    const k = Math.floor(left / n);
    if (k) parts.push(`${k} ${tr(ru, en)}`);
    left -= k * n;
  }
  return parts.slice(0, 2).join(' ') || tr('0 с', '0 s');
}

export function parseOwnFile(text: string): OwnFile {
  const res: OwnFile = {};
  let cur: Record<string, string> | null = null;
  for (const line of text.split('\n')) {
    const sec = line.match(/^\s*\[([^\]]+)\]\s*$/);
    if (sec) cur = res[sec[1]] ??= {};
    const kv = line.match(/^\s*([\w.]+)\s*=\s*(.*?)\s*$/);
    if (kv && cur) cur[kv[1]] = kv[2];
  }
  return res;
}

export function ownFileText(f: OwnFile): string {
  return [
    HEAD,
    ...Object.entries(f)
      .filter(([, kv]) => Object.keys(kv).length)
      .flatMap(([name, kv]) => [
        '',
        `[${name}]`,
        ...Object.entries(kv).map(([k, v]) => `${k} = ${v}`),
      ]),
    '',
  ].join('\n');
}

const ownLines = (out: string) =>
  parseOwnFile([...out.matchAll(/^own (.*)$/gm)].map((m) => m[1]).join('\n'));

export function parseRules(r: { stdout: string }): Fail2banRules {
  const out = r.stdout.replace(/\r/g, '');
  if (!out.includes('__F2B_OK__'))
    throw new Error(tr('Сервер не вернул настройки', 'The server returned no settings'));
  const set = new Map<string, Record<string, string>>();
  for (const m of out.matchAll(/^\['(add|set)', '([^']+)', '([^']+)'(?:, '?(.*?)'?)?\]$/gm)) {
    if (m[1] === 'add') set.set(m[2], {});
    else if (m[4] != null && set.has(m[2])) set.get(m[2])![m[3]] = m[4];
  }
  const stat = new Map(
    [...out.matchAll(/^stat (\S+) (\d+) (\d+)$/gm)].map((m) => [
      m[1],
      [Number(m[2]), Number(m[3])],
    ]),
  );
  const own = ownLines(out);
  const jails = [...set].map(([name, kv]): JailInfo => {
    const sec = (k: string, def: number) => toSeconds(kv[k] ?? '') ?? def;
    return {
      name,
      maxretry: Number(kv.maxretry) || 5,
      findtime: sec('findtime', 600),
      bantime: sec('bantime', 600),
      increment: /^(true|1|yes|on)$/i.test(kv['bantime.increment'] ?? ''),
      maxtime: toSeconds(kv['bantime.maxtime'] ?? '') ?? undefined,
      banned: stat.get(name)?.[0] ?? 0,
      total: stat.get(name)?.[1] ?? 0,
      running: stat.has(name),
      ours: RULE_KEYS.some((k) => own[name]?.[k] != null),
    };
  });
  return {
    installed: !/^none=1$/m.test(out),
    active: /^active=1$/m.test(out),
    error: out.match(/^error (.*)$/m)?.[1].replace(/^.*?(ERROR|CRITICAL)\s*/, ''),
    jails: jails.sort(
      (a, b) =>
        Number(b.name === 'sshd') - Number(a.name === 'sshd') || a.name.localeCompare(b.name),
    ),
    offers: [...out.matchAll(/^offer (\S+) (\S+)$/gm)]
      .map((m) => ({ name: m[1], log: m[2] }))
      .filter((o) => !set.has(o.name)),
  };
}

/** "5 ошибок за 10 мин: бан на 1 ч". */
export function ruleSummary(r: JailRule): string {
  const ban =
    r.bantime < 0
      ? tr('бан навсегда', 'banned forever')
      : tr(`бан на ${periodText(r.bantime)}`, `banned for ${periodText(r.bantime)}`);
  const more =
    r.increment && r.bantime > 0
      ? r.maxtime
        ? tr(
            `, каждый следующий дольше, до ${periodText(r.maxtime)}`,
            `, longer each time, up to ${periodText(r.maxtime)}`,
          )
        : tr(', каждый следующий дольше', ', longer each time')
      : '';
  return `${tr(`Ошибок: ${r.maxretry}`, `Failures: ${r.maxretry}`)} ${tr(`за ${periodText(r.findtime)}`, `in ${periodText(r.findtime)}`)}, ${ban}${more}`;
}

// ---------- writing ----------

const RULE_KEYS = ['maxretry', 'findtime', 'bantime', 'bantime.increment', 'bantime.maxtime'];

/** Throws when the numbers make no sense. */
export function checkRule(r: JailRule) {
  if (!Number.isInteger(r.maxretry) || r.maxretry < 1 || r.maxretry > 1000)
    throw new Error(tr('Ошибок: число от 1 до 1000', 'Failures: a number from 1 to 1000'));
  if (!(r.findtime >= 60 && r.findtime <= 31536000))
    throw new Error(
      tr(
        'За какое время: от минуты до года, например 30m, 2h или 1d',
        'Period: from a minute to a year, e.g. 30m, 2h or 1d',
      ),
    );
  if (r.bantime !== -1 && !(r.bantime >= 60 && r.bantime <= 315360000))
    throw new Error(
      tr(
        'Срок бана: не меньше минуты, например 30m, 12h или 3d',
        'Ban: at least a minute, e.g. 30m, 12h or 3d',
      ),
    );
}

export function withRule(own: OwnFile, jail: string, r: JailRule): OwnFile {
  const increment = r.increment && r.bantime > 0;
  const kv: Record<string, string> = {
    ...own[jail],
    maxretry: String(r.maxretry),
    findtime: String(r.findtime),
    bantime: String(r.bantime),
    'bantime.increment': String(increment),
  };
  if (increment && r.maxtime) kv['bantime.maxtime'] = String(Math.max(r.maxtime, r.bantime));
  else delete kv['bantime.maxtime'];
  return { ...own, [jail]: kv };
}

export function withoutRule(own: OwnFile, jail: string): OwnFile {
  const kv = Object.fromEntries(
    Object.entries(own[jail] ?? {}).filter(([k]) => !RULE_KEYS.includes(k)),
  );
  return { ...own, [jail]: kv };
}

/** `ignore` = the exceptions of sshd: on some servers they are set for it alone. */
export function withOffer(
  own: OwnFile,
  o: Offer,
  increment: boolean,
  ignore: string[] = [],
): OwnFile {
  // Debian reads the journal by default; these write to files.
  const base: OwnFile = {
    ...own,
    ...(ignore.length ? { DEFAULT: { ...own.DEFAULT, ignoreip: ignore.join(' ') } } : {}),
    [o.name]: { ...own[o.name], enabled: 'true', backend: 'auto', logpath: o.log },
  };
  const rule = PRESETS[o.name]?.rule;
  return withRule(base, o.name, {
    maxretry: 5,
    findtime: 600,
    bantime: 3600,
    increment,
    maxtime: increment ? 604800 : undefined,
    ...rule,
  });
}

export const withoutJail = (own: OwnFile, jail: string): OwnFile => ({
  ...own,
  [jail]: { enabled: 'false' },
});

/**
 * Writes the file, has fail2ban check it and reloads; the previous file comes back when
 * fail2ban rejects it or the jail doesn't start. Bans in force survive a reload.
 */
export function writeRulesCommand(
  own: OwnFile,
  jail?: string,
  file = FILE,
  client = 'fail2ban-client',
) {
  const want = jail && own[jail]?.enabled !== 'false' ? jail : '';
  return [
    'export LC_ALL=C',
    `F=${file}; C=${shq(client)}; J=${shq(want)}`,
    'mkdir -p "$(dirname $F)"',
    'rm -f $F.prev; if [ -f $F ]; then cp -p $F $F.prev || exit 1; fi',
    'back() { if [ -f $F.prev ]; then mv -f $F.prev $F; else rm -f $F; fi; }',
    `printf '%s' ${shq(ownFileText(own))} > $F || { back; exit 1; }`,
    'chmod 644 $F',
    'if ! e=$($C -d 2>&1 >/dev/null); then back; printf "%s\\n" "$e" | grep -E "ERROR|CRITICAL" | tail -2; exit 1; fi',
    'if $C ping >/dev/null 2>&1; then',
    '  e=$($C reload 2>&1); rc=$?; sleep 1',
    '  if [ $rc != 0 ] || ! $C ping >/dev/null 2>&1 || { [ -n "$J" ] && ! $C status "$J" >/dev/null 2>&1; }; then',
    '    back; $C reload >/dev/null 2>&1 || systemctl restart fail2ban 2>/dev/null || service fail2ban restart >/dev/null 2>&1',
    '    printf "%s\\n" "$e" | tail -2; exit 1',
    '  fi',
    'fi',
    'rm -f $F.prev; echo __SAVED__',
  ].join('\n');
}

/** Reads our file anew, changes it and applies. */
export async function changeRules(
  server: Server,
  change: (own: OwnFile) => OwnFile,
  jail?: string,
) {
  const r = await runShell(server, `cat ${FILE} 2>/dev/null; echo; echo __READ__`, { root: true });
  if (!r.stdout.includes('__READ__'))
    throw new Error(tr('Не удалось прочитать настройки', 'Couldn’t read the settings'));
  const w = await runShell(server, writeRulesCommand(change(parseOwnFile(r.stdout)), jail), {
    root: true,
  });
  if (!w.stdout.includes('__SAVED__')) {
    const why = `${w.stderr}\n${w.stdout}`
      .trim()
      .split('\n')
      .slice(-2)
      .join('\n')
      .replace(/^.*?(ERROR|CRITICAL)\s*/gm, '');
    throw new Error(
      `${tr('fail2ban не принял настройки, прежние возвращены.', 'fail2ban rejected the settings, the previous ones are back.')}${why ? `\n${why}` : ''}`,
    );
  }
}

export const saveRule = (server: Server, jail: string, r: JailRule) =>
  logged(server, `fail2ban, ${jailTitle(jail)}: ${ruleSummary(r)}`, async () => {
    checkRule(r);
    await changeRules(server, (own) => withRule(own, jail, r), jail);
  });

export const resetRule = (server: Server, jail: string) =>
  logged(
    server,
    tr(
      `fail2ban, ${jailTitle(jail)}: прежние правила`,
      `fail2ban, ${jailTitle(jail)}: previous rules`,
    ),
    () => changeRules(server, (own) => withoutRule(own, jail), jail),
  );

export const turnOnJail = (server: Server, o: Offer, increment: boolean) =>
  logged(
    server,
    tr(`fail2ban: включено «${jailTitle(o.name)}»`, `fail2ban: “${jailTitle(o.name)}” turned on`),
    async () => {
      const r = await runShell(server, `${EFFECTIVE_COMMAND}; true`, { root: true });
      const ignore = parseEffective(r.stdout).ignore;
      await changeRules(server, (own) => withOffer(own, o, increment, ignore), o.name);
    },
  );

export const turnOffJail = (server: Server, jail: string) =>
  logged(
    server,
    tr(`fail2ban: выключено «${jailTitle(jail)}»`, `fail2ban: “${jailTitle(jail)}” turned off`),
    () => changeRules(server, (own) => withoutJail(own, jail), jail),
  );
