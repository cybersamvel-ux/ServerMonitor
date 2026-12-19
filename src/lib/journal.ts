/**
 * System logs: the systemd journal (JSON); without it the plain log files
 * each system keeps (/var/log/messages on Alpine, FreeBSD and RHEL without
 * journal, syslog/auth.log on Debian, the service's own log under
 * /var/log); on Windows the event logs.
 */
import { shq } from './agent';
import { tr } from './i18n';
import { parseLogs, stripAnsi, withKeys, type LogEntry, type LogLevel } from './log-parse';
import { psq } from './os-packages';
import { isWindows, psCommand, type ServerPlatform } from './platform';

export type JournalSource = 'all' | 'auth' | 'kernel' | 'docker' | 'agent' | 'unit';

export const SOURCES: { key: JournalSource; label: string }[] = [
  { key: 'all', label: tr('Всё', 'All') },
  { key: 'auth', label: tr('Входы и sudo', 'Logins & sudo') },
  { key: 'kernel', label: tr('Ядро', 'Kernel') },
  { key: 'docker', label: 'Docker' },
  { key: 'agent', label: tr('Агент', 'Agent') },
];

export type JournalEntry = LogEntry & {
  source?: string;
  /** journald's own time in microseconds: pages are cut by it. */
  us?: string;
};

const FIELDS = 'PRIORITY,SYSLOG_IDENTIFIER,_SYSTEMD_UNIT,_COMM,MESSAGE';

export type JournalOpts = {
  lines: number;
  since?: string;
  /** Only entries up to this time (microseconds): an older page. */
  until?: string;
  /** Only entries from this time on (microseconds): what is new. */
  after?: string;
  /** The run before the last reboot: what came before a crash. */
  previousBoot?: boolean;
  source: JournalSource;
  unit?: string;
  /** Asked from the journal itself, so errors are found however long ago they were. */
  level?: 'error' | 'warn';
  /** Text to find in the whole journal. */
  search?: string;
};

/** Service fields that journalctl prints whatever is asked for: two thirds of the traffic. */
const EXTRA =
  '__CURSOR|__MONOTONIC_TIMESTAMP|__SEQNUM|__SEQNUM_ID|_BOOT_ID|_MACHINE_ID|_HOSTNAME|_TRANSPORT';

const at = (us: string) => `@${us.slice(0, -6) || '0'}.${us.slice(-6).padStart(6, '0')}`;

/** A found text is data, not a pattern. */
const literal = (s: string) => s.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

/** "-15min" / "-1h" / "-24h" → seconds (0 = no limit). */
function sinceSeconds(since?: string) {
  const m = since?.match(/^-(\d+)\s*(min|m|h|d)$/);
  if (!m) return 0;
  return Number(m[1]) * (m[2] === 'd' ? 86400 : m[2] === 'h' ? 3600 : 60);
}

/** Plain log files: the first that exists, or the matching lines of the general log. */
function plainCommand(opts: JournalOpts) {
  const n = opts.lines;
  const unit = (opts.unit ?? '').replace(/\.service$/, '');
  const u = shq(unit);
  const general = '/var/log/messages /var/log/syslog';
  const pick = (() => {
    switch (opts.source) {
      case 'auth':
        return `plain /var/log/auth.log /var/log/secure || gr -E 'sshd|sudo|doas|login|su:|su\\[|pam_' ${general}`;
      case 'kernel':
        return `plain /var/log/kern.log || gr -F ' kernel:' ${general} || dmesg 2>/dev/null | tail -n ${n}`;
      case 'docker':
        return `plain /var/log/docker.log || gr -E 'dockerd|containerd' ${general}`;
      case 'agent':
        return `plain /var/log/smagent.log || gr -F smagent ${general}`;
      case 'unit':
        if (!unit || !/^[\w@.:-]+$/.test(unit)) return 'false';
        return `plain /var/log/${unit}.log /var/log/${unit}/error.log /var/log/${unit}/${unit}.log /var/log/${unit}/current || gr -F ${u} ${general} || { command -v logread >/dev/null 2>&1 && logread | grep -F ${u} | tail -n ${n}; }`;
      default:
        return `plain ${general} || { command -v logread >/dev/null 2>&1 && logread | tail -n ${n}; }`;
    }
  })();
  return [
    `plain() { for f in "$@"; do [ -r "$f" ] && { tail -n ${n} "$f"; return 0; }; done; return 1; }`,
    `gr() { o=$1; p=$2; shift 2; for f in "$@"; do [ -r "$f" ] && { grep $o -- "$p" "$f" | tail -n ${n}; return 0; }; done; return 1; }`,
    `${pick} || echo "${tr('Журнал не найден на сервере', 'No log found on the server')}"`,
  ].join('\n');
}

/** Windows event logs as JSON lines {t, l, s, m}. */
function windowsCommand(opts: JournalOpts) {
  const n = Math.min(opts.lines, 2000);
  const since = sinceSeconds(opts.since);
  const name = opts.unit ?? '';
  let pick: string;
  switch (opts.source) {
    case 'auth':
      pick =
        "Q @{LogName='Security'; Id=4624,4625,4634,4648,4672,4720,4726,4732} $n; Q @{LogName='OpenSSH/Operational'} $n";
      break;
    case 'kernel':
      pick =
        "Q @{LogName='System'} ($n * 4) | Where-Object { $_.ProviderName -match 'Kernel|WHEA|disk|Ntfs|volmgr|Wininit' }";
      break;
    case 'docker':
      pick = "Q @{LogName='Application'; ProviderName='docker'} $n";
      break;
    case 'agent':
      pick =
        "Q @{LogName='Application'} ($n * 4) | Where-Object { $_.ProviderName -like '*smagent*' -or $_.Message -like '*smagent*' }";
      break;
    case 'unit':
      pick = [
        `$name = ${psq(name)}`,
        '$svc = Get-Service -Name $name -ErrorAction SilentlyContinue',
        '$dn = if ($svc) { $svc.DisplayName } else { $name }',
        'Q @{LogName=\'System\'; ProviderName=\'Service Control Manager\'} ($n * 5) | Where-Object { $_.Message -like "*$dn*" -or $_.Message -like "*$name*" }',
        "Q @{LogName='Application'; ProviderName=$name} $n",
      ].join('\n');
      break;
    default:
      pick = "Q @{LogName='System','Application'} $n";
  }
  return psCommand(
    [
      '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
      `$n = ${n}; $since = ${since}`,
      'function Q($h, $max) { if ($since -gt 0) { $h.StartTime = (Get-Date).AddSeconds(-$since) }; Get-WinEvent -FilterHashtable $h -MaxEvents ([Math]::Min($max, 10000)) -ErrorAction SilentlyContinue }',
      `$ev = @( ${pick} )`,
      "'__WIN__'",
      '$ev | Sort-Object TimeCreated | Select-Object -Last $n | ForEach-Object { [pscustomobject]@{ t = ([DateTimeOffset]$_.TimeCreated).ToUnixTimeMilliseconds(); l = [int]$_.Level; s = [string]$_.ProviderName; m = [string]$_.Message } | ConvertTo-Json -Compress }',
    ].join('\n'),
  );
}

/**
 * Shell command for the system log: journalctl where systemd runs, plain
 * log files elsewhere, event logs on Windows.
 */
export function journalCommand(opts: JournalOpts, p?: ServerPlatform) {
  if (isWindows(p)) return windowsCommand(opts);
  if (p && p.init !== 'systemd') return `echo __PLAIN__\n${plainCommand(opts)}`;
  // Newest first (-r): with --since or --until alone, -n counts from the wrong end.
  // -a: texts over 4 KB (stack traces) come too.
  const args = ['--no-pager', '-a', '-r', '-o', 'json', '-n', String(opts.lines)];
  if (opts.after) args.push('--since', at(opts.after));
  else if (opts.since) args.push('--since', opts.since);
  if (opts.until) args.push('--until', at(opts.until));
  if (opts.previousBoot) args.push('--boot=-1');
  if (opts.level) args.push('-p', opts.level === 'error' ? 'err' : 'warning..warning');
  switch (opts.source) {
    case 'auth':
      args.push('SYSLOG_FACILITY=4', 'SYSLOG_FACILITY=10');
      break;
    case 'kernel':
      // Not -k: that is the current boot only, and a crash is in the previous one.
      args.push('_TRANSPORT=kernel');
      break;
    case 'docker':
      args.push('-u', 'docker', '-u', 'containerd');
      break;
    case 'agent':
      args.push('-u', 'smagent');
      break;
    case 'unit':
      if (opts.unit) args.push('-u', opts.unit);
      break;
  }
  const j = args.map(shq).join(' ');
  const slim = `sed -E 's/"(${EXTRA})":"[^"]*",//g'`;
  const find = opts.search?.trim();
  const search = find
    ? [
        // A big journal takes a while to read through: what was found by then is shown.
        'T=; command -v timeout >/dev/null 2>&1 && T="timeout 25"',
        // Versions built without PCRE2 can't search by themselves.
        `if [ "$V" -ge 237 ] && journalctl --version | grep -q '+PCRE2'; then { $T journalctl ${j} $O -g ${shq(literal(find))} --case-sensitive=false 2>/dev/null; [ $? = 124 ] && echo __CUT__; } | ${slim}`,
        `else { $T journalctl ${j.replace(`'-n' '${opts.lines}'`, "'-n' '30000'")} $O 2>/dev/null; [ $? = 124 ] && echo __CUT__; } | grep -iF -e ${shq(find)} -e __CUT__ | head -n ${opts.lines} | ${slim}; fi`,
      ]
    : opts.previousBoot
      ? [`journalctl ${j} $O 2>/dev/null | ${slim}`]
      : [`{ journalctl ${j} $O 2>&1 || echo __ERR__; } | ${slim}`];
  return [
    'if command -v journalctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then',
    "V=$(journalctl --version 2>/dev/null | sed -n '1s/[^0-9]*\\([0-9]*\\).*/\\1/p'); V=${V:-0}",
    // --output-fields needs systemd 236+; older ones print every field.
    `O=; [ "$V" -ge 236 ] && O=--output-fields=${FIELDS}`,
    ...search,
    'else echo __PLAIN__',
    plainCommand(opts),
    'fi',
  ].join('\n');
}

const PRIORITY: LogLevel[] = [
  'error', // 0 emerg
  'error', // 1 alert
  'error', // 2 crit
  'error', // 3 err
  'warn', // 4 warning
  'info', // 5 notice
  'info', // 6 info
  'debug', // 7 debug
];

function text(v: unknown): string {
  if (typeof v === 'string') return v;
  // Non-UTF-8 messages come as byte arrays.
  if (Array.isArray(v)) {
    try {
      return decodeURIComponent(
        v.map((b: number) => `%${b.toString(16).padStart(2, '0')}`).join(''),
      );
    } catch {
      return String.fromCharCode(...(v as number[]));
    }
  }
  return v == null ? '' : String(v);
}

const WIN_LEVEL: Record<number, LogLevel> = { 1: 'error', 2: 'error', 3: 'warn', 5: 'debug' };

function parseWindows(stdout: string): JournalEntry[] {
  const out: JournalEntry[] = [];
  let id = 0;
  for (const line of stdout.split('\n')) {
    const l = line.trim();
    if (!l.startsWith('{')) continue;
    let o: { t?: number; l?: number; s?: string; m?: string };
    try {
      o = JSON.parse(l);
    } catch {
      continue;
    }
    const message = (o.m ?? '').replace(/\r/g, '').trimEnd();
    const lines = message.split('\n').filter((x) => x.trim());
    const ts = Number(o.t);
    out.push({
      id: id++,
      ts: Number.isFinite(ts) ? ts : undefined,
      level: WIN_LEVEL[Number(o.l)] ?? 'info',
      message: lines[0] ?? '',
      more: lines.length > 1 ? lines.slice(1) : undefined,
      raw: `${Number.isFinite(ts) ? new Date(ts).toISOString() : ''} ${o.s ?? ''}: ${message}`,
      source: o.s || undefined,
    });
  }
  return withKeys(out);
}

export function parseJournal(stdout: string): JournalEntry[] {
  if (stdout.includes('__WIN__')) return parseWindows(stdout.slice(stdout.indexOf('__WIN__') + 7));
  if (stdout.startsWith('__PLAIN__')) return parseLogs(stdout.slice('__PLAIN__'.length).trim());
  const out: JournalEntry[] = [];
  let id = 0;
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue;
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const message = stripAnsi(text(o.MESSAGE)).trimEnd();
    const lines = message.split('\n');
    const ts = Number(o.__REALTIME_TIMESTAMP) / 1000;
    const prio = Number(o.PRIORITY);
    const unit = text(o._SYSTEMD_UNIT).replace(/\.service$/, '');
    const source = text(o.SYSLOG_IDENTIFIER) || unit || text(o._COMM) || undefined;
    out.push({
      id: id++,
      ts: Number.isFinite(ts) ? ts : undefined,
      level: Number.isFinite(prio) ? PRIORITY[prio] : undefined,
      message: lines[0],
      more: lines.length > 1 ? lines.slice(1) : undefined,
      raw: `${Number.isFinite(ts) ? new Date(ts).toISOString() : ''} ${source ?? ''}: ${message}`,
      source,
      us: text(o.__REALTIME_TIMESTAMP) || undefined,
    });
  }
  // The journal is read newest first.
  const first = out[0]?.ts;
  const last = out[out.length - 1]?.ts;
  if (first != null && last != null && first > last) out.reverse();
  return withKeys(out);
}

export type JournalPage = {
  entries: JournalEntry[];
  /** Plain files: no pages by time, a longer tail is asked for instead. */
  plain: boolean;
  /** Nothing older to load. */
  end: boolean;
  /** The search ran out of time: the oldest part of the journal wasn't looked through. */
  cut?: boolean;
};

export function parsePage(stdout: string, lines: number): JournalPage {
  const plain = stdout.startsWith('__PLAIN__') || stdout.includes('__WIN__');
  const entries = parseJournal(stdout);
  // journalctl refused: an empty list would look like "nothing was logged".
  if (!plain && !entries.length && /^__ERR__/m.test(stdout))
    throw new Error(
      stdout
        .replace(/^__ERR__$/m, '')
        .trim()
        .split('\n')
        .slice(-2)
        .join('\n') || tr('Не получилось прочитать журнал', 'Couldn’t read the journal'),
    );
  return {
    entries,
    plain,
    end: entries.length < (plain ? Math.min(lines / 2, 50) : lines),
    ...(/^__CUT__$/m.test(stdout) && { cut: true }),
  };
}

/** Puts pages together; an entry on the edge of two comes once. */
export function mergeEntries(...pages: JournalEntry[][]): JournalEntry[] {
  const seen = new Set<string>();
  const out: JournalEntry[] = [];
  for (const p of pages)
    for (const e of p) {
      const k = e.key ?? String(e.id);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(e);
    }
  return out;
}

// ---------- is anything being kept? ----------

export type LogKeeping =
  /** journald that keeps logs on disk across reboots. */
  | { kind: 'persistent'; usage: string; since: number }
  /** journald in RAM only: everything is gone after a reboot. */
  | { kind: 'volatile'; usage: string; since: number }
  /** No systemd: a syslog daemon writes /var/log files. */
  | { kind: 'syslog' }
  /** No systemd and no syslog daemon: nothing is written. */
  | { kind: 'none'; init: string }
  | { kind: 'unknown' };

export const LOG_STATUS_COMMAND = String.raw`export LC_ALL=C
if command -v journalctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  st=$(cat /etc/systemd/journald.conf /etc/systemd/journald.conf.d/*.conf /usr/lib/systemd/journald.conf.d/*.conf 2>/dev/null | sed -n 's/^[[:space:]]*Storage[[:space:]]*=[[:space:]]*//p' | tail -n 1)
  if [ "$st" = volatile ] || [ "$st" = none ] || { [ "$st" != persistent ] && [ ! -d /var/log/journal ]; }; then echo kind=volatile; else echo kind=persistent; fi
  if [ ! -d /var/log/journal ] || [ "$st" = volatile ]; then
    echo "since=$(journalctl -q --no-pager -o short-unix 2>/dev/null | head -n 1 | cut -d. -f1)"
  fi
elif [ "$(uname -s)" = FreeBSD ]; then
  pgrep -x syslogd >/dev/null 2>&1 && echo kind=syslog || echo "kind=none init=bsdrc"
else
  if pgrep -x syslogd >/dev/null 2>&1 || pgrep -x rsyslogd >/dev/null 2>&1 || pgrep -x syslog-ng >/dev/null 2>&1 || pgrep -f '^/sbin/syslogd' >/dev/null 2>&1; then echo kind=syslog
  elif command -v rc-update >/dev/null 2>&1; then echo "kind=none init=openrc"
  else echo "kind=none init=other"; fi
fi
echo __LOGSTAT_OK__`;

export function parseLogStatus(stdout: string): LogKeeping {
  if (!stdout.includes('__LOGSTAT_OK__')) return { kind: 'unknown' };
  const kind = stdout.match(/^kind=(\w+)/m)?.[1];
  if (kind === 'persistent' || kind === 'volatile')
    return {
      kind,
      usage: stdout.match(/^usage=(.*)$/m)?.[1]?.trim() ?? '',
      since: (Number(stdout.match(/^since=(\d+)/m)?.[1]) || 0) * 1000,
    };
  if (kind === 'syslog') return { kind };
  if (kind === 'none') return { kind, init: stdout.match(/init=(\w+)/)?.[1] ?? 'other' };
  return { kind: 'unknown' };
}

/** Max disk the journal may take once it's kept on disk. */
export const JOURNAL_MAX = '500M';

/**
 * Turns on keeping logs: journald on disk (with a size cap, so it can't fill the
 * disk), or the system's syslog daemon (BusyBox syslogd on Alpine, rsyslog elsewhere).
 */
export function enableLogsCommand(status: LogKeeping) {
  if (status.kind === 'volatile')
    return [
      'set -e',
      'mkdir -p /etc/systemd/journald.conf.d /var/log/journal',
      `printf '%s\\n' '# ServerMonitor: keep logs across reboots' '[Journal]' 'Storage=persistent' 'SystemMaxUse=${JOURNAL_MAX}' > /etc/systemd/journald.conf.d/60-servermonitor.conf`,
      'systemd-tmpfiles --create --prefix /var/log/journal >/dev/null 2>&1 || true',
      'systemctl restart systemd-journald',
      // Move what is in RAM now onto the disk.
      'journalctl --flush >/dev/null 2>&1 || true',
      '[ -d /var/log/journal ] && echo __OK__',
    ].join('\n');
  if (status.kind === 'none' && status.init === 'bsdrc')
    return 'sysrc syslogd_enable=YES >/dev/null && service syslogd start >/dev/null 2>&1; pgrep -x syslogd >/dev/null && echo __OK__';
  if (status.kind === 'none' && status.init === 'openrc')
    return [
      // Alpine ships BusyBox syslogd as the "syslog" service; otherwise rsyslog.
      'if [ -e /etc/init.d/syslog ]; then S=syslog; elif [ -e /etc/init.d/rsyslog ]; then S=rsyslog; else apk add -q rsyslog >/dev/null 2>&1 || emerge -q app-admin/rsyslog >/dev/null 2>&1; S=rsyslog; fi',
      'rc-update add "$S" boot >/dev/null 2>&1 || rc-update add "$S" default >/dev/null 2>&1',
      'rc-service "$S" start >/dev/null 2>&1 || rc-service "$S" restart >/dev/null 2>&1',
      // OpenRC sometimes thinks the service is "already starting": start the daemon itself.
      'sleep 1; { pgrep -x syslogd || pgrep -x rsyslogd; } >/dev/null 2>&1 || { [ "$S" = syslog ] && syslogd; } || rsyslogd',
      'sleep 1; { pgrep -x syslogd || pgrep -x rsyslogd; } >/dev/null 2>&1 && echo __OK__',
    ].join('\n');
  if (status.kind === 'none')
    return [
      'if command -v apt-get >/dev/null 2>&1; then DEBIAN_FRONTEND=noninteractive apt-get install -y -qq rsyslog >/dev/null 2>&1 || { apt-get update -qq >/dev/null 2>&1; DEBIAN_FRONTEND=noninteractive apt-get install -y -qq rsyslog >/dev/null 2>&1; }',
      'elif command -v dnf >/dev/null 2>&1; then dnf install -y -q rsyslog >/dev/null 2>&1',
      'elif command -v yum >/dev/null 2>&1; then yum install -y -q rsyslog >/dev/null 2>&1; fi',
      '(service rsyslog start || /etc/init.d/rsyslog start || sv up rsyslog) >/dev/null 2>&1',
      // No init script for it (rsyslog from a systemd distro): run the daemon itself.
      'sleep 1; pgrep -x rsyslogd >/dev/null 2>&1 || rsyslogd >/dev/null 2>&1',
      'sleep 1; pgrep -x rsyslogd >/dev/null 2>&1 && echo __OK__',
    ].join('\n');
  return '';
}
