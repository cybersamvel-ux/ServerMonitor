/**
 * System logs: the systemd journal (JSON); without it the plain log files
 * each system keeps (/var/log/messages on Alpine, FreeBSD and RHEL without
 * journal, syslog/auth.log on Debian, the service's own log under
 * /var/log); on Windows the event logs.
 */
import { shq } from './agent';
import { tr } from './i18n';
import { parseLogs, stripAnsi, type LogEntry, type LogLevel } from './log-parse';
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

export type JournalEntry = LogEntry & { source?: string };

const FIELDS = 'PRIORITY,SYSLOG_IDENTIFIER,_SYSTEMD_UNIT,_COMM,MESSAGE';

type JournalOpts = { lines: number; since?: string; source: JournalSource; unit?: string };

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
  const args = ['--no-pager', '-o', 'json', '-n', String(opts.lines)];
  if (opts.since) args.push('--since', opts.since);
  switch (opts.source) {
    case 'auth':
      args.push('SYSLOG_FACILITY=4', 'SYSLOG_FACILITY=10');
      break;
    case 'kernel':
      args.push('-k');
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
  return [
    'if command -v journalctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then',
    // --output-fields needs systemd 236+; older ones print every field.
    `journalctl ${j} --output-fields=${FIELDS} 2>/dev/null || journalctl ${j};`,
    'else echo __PLAIN__;',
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
  return out;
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
    });
  }
  return out;
}
