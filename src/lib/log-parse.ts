/** Turns raw `docker logs` output into readable entries. */

export type LogLevel = 'error' | 'warn' | 'info' | 'debug';

export type LogEntry = {
  id: number;
  /** The same line has the same key in the next load too: rows aren't redrawn or mixed up. */
  key?: string;
  /** ms since epoch, from docker's --timestamps or the app's own JSON. */
  ts?: number;
  level?: LogLevel;
  message: string;
  /** Other fields of a JSON line, "key=value" pairs. */
  fields?: [string, string][];
  /** Continuation lines (stack traces) folded into the entry. */
  more?: string[];
  raw: string;
};

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;
const DOCKER_TS = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)) ?(.*)$/;
const LEVEL_WORD =
  /(?:^|[\s[(|"'=:])(FATAL|PANIC|EMERG|ALERT|CRIT(?:ICAL)?|ERROR|ERR|E|WARN(?:ING)?|W|INFO|NOTICE|I|DEBUG|TRACE|D)(?=[\s\])|:"',]|$)/i;

export function stripAnsi(s: string) {
  return s.replace(ANSI, '');
}

export function normalizeLevel(v: unknown): LogLevel | undefined {
  if (typeof v === 'number') {
    // pino / bunyan numbers
    return v >= 50 ? 'error' : v >= 40 ? 'warn' : v >= 30 ? 'info' : 'debug';
  }
  if (typeof v !== 'string') return undefined;
  const s = v.toLowerCase();
  if (/^(fatal|panic|emerg|alert|crit|critical|error|err|e|severe)$/.test(s)) return 'error';
  if (/^(warn|warning|w)$/.test(s)) return 'warn';
  if (/^(info|notice|i|information)$/.test(s)) return 'info';
  if (/^(debug|trace|d|verbose|fine)$/.test(s)) return 'debug';
  return undefined;
}

function levelFromText(text: string): LogLevel | undefined {
  const head = text.slice(0, 120);
  const kv = head.match(/\b(?:level|lvl|severity)[=:]\s*"?(\w+)/i);
  if (kv) return normalizeLevel(kv[1]);
  // BusyBox syslogd: "Dec 18 09:17:36 host user.err myapp: …".
  const fac = head.match(
    /\s(?:kern|user|mail|daemon|auth|syslog|lpr|news|uucp|cron|authpriv|ftp|local[0-7])\.(emerg|alert|crit|err|warn|warning|notice|info|debug)\s/,
  );
  if (fac) return normalizeLevel(fac[1]);
  // klog: "E1218 09:00:00.000000 1 file.go:138] …".
  const klog = head.match(/^([EWIF])\d{4} \d\d:\d\d:\d\d/);
  if (klog) return klog[1] === 'F' ? 'error' : normalizeLevel(klog[1]);
  const w = head.match(LEVEL_WORD);
  // A single letter only in bracket form, "[E]" or "(W)", to avoid false hits.
  if (w && (w[1].length > 1 || new RegExp(`[[(]${w[1]}[\\])]`).test(head)))
    return normalizeLevel(w[1]);
  // Access logs: `"GET /x HTTP/1.1" 502 ...`
  const http = head.match(/HTTP\/[\d.]+" (\d{3}) /);
  if (http) return http[1] >= '500' ? 'error' : http[1] >= '400' ? 'warn' : 'info';
  if (
    /^\s*(Traceback|Exception|panic:|Unhandled|Uncaught)/.test(text) ||
    /\b\w*Error: /.test(head)
  ) {
    return 'error';
  }
  return undefined;
}

function str(v: unknown) {
  return typeof v === 'string' ? v : JSON.stringify(v);
}

function parseTime(v: unknown): number | undefined {
  if (typeof v === 'number') return v > 1e12 ? v : v > 1e9 ? v * 1000 : undefined;
  if (typeof v === 'string') {
    const t = Date.parse(v);
    return Number.isNaN(t) ? undefined : t;
  }
  return undefined;
}

function fromJson(text: string): Partial<LogEntry> | null {
  if (!text.startsWith('{') || !text.endsWith('}')) return null;
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(text);
  } catch {
    return null;
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const take = (...keys: string[]) => {
    for (const k of keys) {
      if (k in o) {
        const v = o[k];
        delete o[k];
        return v;
      }
    }
    return undefined;
  };
  const level = normalizeLevel(take('level', 'lvl', 'severity', 'levelname', 'log.level'));
  const message = take('msg', 'message', 'text', 'event');
  const ts = parseTime(take('time', 'ts', 'timestamp', '@timestamp', 'datetime'));
  const fields = Object.entries(o).map(([k, v]) => [k, str(v)] as [string, string]);
  return {
    level,
    ts,
    message: message != null ? str(message) : text,
    fields: message != null && fields.length ? fields : undefined,
  };
}

const FOLLOW_UP =
  /^\s*(Read more|Learn more|See (more|https?:)|For more|More info|digest:|Did you mean|Hint:|Caused by)/i;

const CONTINUATION = /^(\s+\S|\s*at\s|\s*\.\.\.\s*\d+ more|Caused by:|\s*File ")/;

/** Parses docker logs; continuation lines join the previous entry. */
export function parseLogs(raw: string): LogEntry[] {
  const out: LogEntry[] = [];
  let id = 0;
  for (const line0 of raw.split('\n')) {
    let line = stripAnsi(line0).replace(/\r$/, '');
    if (!line.trim()) continue;
    let ts: number | undefined;
    const m = line.match(DOCKER_TS);
    if (m) {
      ts = Date.parse(m[1]);
      line = m[2];
      // A blank line of `docker logs --timestamps` is just the time.
      if (!line.trim()) continue;
    }
    const prev = out[out.length - 1];
    const follows =
      CONTINUATION.test(line) ||
      // Hints printed right after an error ("Read more: …", "digest: …").
      (prev?.level === 'error' && FOLLOW_UP.test(line));
    if (prev && follows && !line.trimStart().startsWith('{')) {
      (prev.more ??= []).push(line);
      prev.raw += '\n' + line;
      continue;
    }
    const json = fromJson(line.trim());
    const entry: LogEntry = {
      id: id++,
      ts: json?.ts ?? ts,
      level: json?.level ?? levelFromText(json?.message ?? line),
      message: json?.message ?? line,
      fields: json?.fields,
      raw: line0.replace(ANSI, '').replace(/\r$/, ''),
    };
    out.push(entry);
  }
  return withKeys(out);
}

/** Gives every entry a key of its own content; repeated lines are told apart by a number. */
export function withKeys<T extends LogEntry>(list: T[]): T[] {
  const seen = new Map<string, number>();
  for (const e of list) {
    const base = `${e.ts ?? ''}|${e.raw.slice(0, 160)}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    e.key = n ? `${base}|${n}` : base;
  }
  return list;
}

/** Text of an entry for search and export. */
export function entryText(e: LogEntry) {
  return e.raw;
}
