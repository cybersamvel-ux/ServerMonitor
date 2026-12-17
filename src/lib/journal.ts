/** System logs: systemd journal (JSON) or, without it, /var/log/syslog. */
import { shq } from './agent';
import { tr } from './i18n';
import { parseLogs, stripAnsi, type LogEntry, type LogLevel } from './log-parse';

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

/** Shell command for the journal with a fallback to plain log files. */
export function journalCommand(opts: {
  lines: number;
  since?: string;
  source: JournalSource;
  unit?: string;
}) {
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
  const file =
    opts.source === 'auth'
      ? '/var/log/auth.log /var/log/secure'
      : '/var/log/syslog /var/log/messages';
  return [
    'if command -v journalctl >/dev/null 2>&1; then',
    // --output-fields needs systemd 236+; older ones print every field.
    `journalctl ${j} --output-fields=${FIELDS} 2>/dev/null || journalctl ${j};`,
    'else echo __PLAIN__;',
    `for f in ${file}; do [ -r "$f" ] && tail -n ${opts.lines} "$f" && break; done;`,
    'fi',
  ].join(' ');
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

export function parseJournal(stdout: string): JournalEntry[] {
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
