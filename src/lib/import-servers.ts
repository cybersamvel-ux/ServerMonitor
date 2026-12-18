/**
 * Bulk import: turns pasted text into servers. Understands
 * - lines like `user@host:port Name`, `host`, `Name user:password@host` (one server each),
 *   with `[Group]` lines putting the servers below into a group;
 * - CSV / TSV / `;` tables with a header row (name, host, port, user, password, group, tags);
 * - an OpenSSH client config (`Host` blocks with HostName, User, Port).
 */
export type ImportRow = {
  name: string;
  host: string;
  port: number;
  username: string;
  password?: string;
  group?: string;
  tags?: string[];
  /** 1-based line of the source text, for error messages. */
  line: number;
};

export type ImportResult = { rows: ImportRow[]; errors: { line: number; text: string }[] };

const HOST_RE =
  /^(?:\[[0-9a-f:]+\]|[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*|\d{1,3}(\.\d{1,3}){3})$/i;

export function validHost(h: string) {
  return HOST_RE.test(h) && h.length <= 253;
}

function portOf(v: string | undefined) {
  const n = Number(v);
  return v && Number.isInteger(n) && n > 0 && n < 65536 ? n : null;
}

/** `[user[:password]@]host[:port]` → parts, or null. */
export function parseAddress(token: string) {
  const m = /^(?:([^@:\s]+)(?::([^@\s]*))?@)?(\[[0-9a-f:]+\]|[^:\s@]+)(?::(\d+))?$/i.exec(token);
  if (!m) return null;
  const host = m[3].replace(/^\[|\]$/g, '');
  if (!validHost(m[3])) return null;
  const port = m[4] ? portOf(m[4]) : 22;
  if (!port) return null;
  return { username: m[1], password: m[2] || undefined, host, port };
}

function splitCells(line: string, sep: string) {
  // Quoted cells ("a,b") stay whole.
  const out: string[] = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (q && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else q = !q;
    } else if (c === sep && !q) {
      out.push(cur.trim());
      cur = '';
    } else cur += c;
  }
  out.push(cur.trim());
  return out;
}

const COLS: Record<string, string[]> = {
  name: ['name', 'имя', 'название', 'title', 'label'],
  host: ['host', 'hostname', 'ip', 'address', 'адрес', 'хост', 'server', 'сервер'],
  port: ['port', 'порт'],
  user: ['user', 'username', 'login', 'пользователь', 'логин'],
  password: ['password', 'pass', 'пароль'],
  group: ['group', 'группа', 'folder', 'папка', 'project', 'проект'],
  tags: ['tags', 'tag', 'метки', 'теги'],
};

function parseTable(lines: string[], defaultUser: string): ImportResult {
  const first = lines[0];
  const sep = first.includes('\t')
    ? '\t'
    : first.split(';').length > first.split(',').length
      ? ';'
      : ',';
  const head = splitCells(first, sep).map((h) => h.toLowerCase());
  const idx: Record<string, number> = {};
  for (const [k, names] of Object.entries(COLS)) idx[k] = head.findIndex((h) => names.includes(h));
  const rows: ImportRow[] = [];
  const errors: ImportResult['errors'] = [];
  lines.slice(1).forEach((raw, i) => {
    const line = i + 2;
    if (!raw.trim()) return;
    const c = splitCells(raw, sep);
    const get = (k: string) => (idx[k] >= 0 ? (c[idx[k]] ?? '').trim() : '');
    const addr = parseAddress(get('host'));
    if (!addr) return errors.push({ line, text: raw });
    const port = get('port') ? portOf(get('port')) : addr.port;
    if (!port) return errors.push({ line, text: raw });
    rows.push({
      name: get('name') || addr.host,
      host: addr.host,
      port,
      username: get('user') || addr.username || defaultUser,
      password: get('password') || addr.password,
      group: get('group') || undefined,
      tags: get('tags')
        ? get('tags')
            .split(/[\s,|]+/)
            .filter(Boolean)
        : undefined,
      line,
    });
  });
  return { rows, errors };
}

function parseSshConfig(lines: string[], defaultUser: string): ImportResult {
  const rows: ImportRow[] = [];
  let cur: (ImportRow & { alias: string }) | null = null;
  const flush = () => {
    if (cur && !/[*?!]/.test(cur.alias)) {
      const { alias, ...row } = cur;
      if (!row.host) row.host = alias;
      if (validHost(row.host)) rows.push(row);
    }
    cur = null;
  };
  lines.forEach((raw, i) => {
    const t = raw.trim();
    if (!t || t.startsWith('#')) return;
    const m = /^(\S+)\s*=?\s*(.*)$/.exec(t);
    if (!m) return;
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    if (key === 'host') {
      flush();
      const alias = val.split(/\s+/)[0];
      cur = { alias, name: alias, host: '', port: 22, username: defaultUser, line: i + 1 };
    } else if (key === 'match') flush();
    else if (cur && key === 'hostname') cur.host = val;
    else if (cur && key === 'user') cur.username = val;
    else if (cur && key === 'port') cur.port = portOf(val) ?? 22;
  });
  flush();
  return { rows, errors: [] };
}

function parseLines(lines: string[], defaultUser: string): ImportResult {
  const rows: ImportRow[] = [];
  const errors: ImportResult['errors'] = [];
  let group: string | undefined;
  lines.forEach((raw, i) => {
    const t = raw.trim();
    if (!t || t.startsWith('#') || t.startsWith('//')) return;
    const g = /^\[(.+)\]$/.exec(t);
    if (g) {
      group = g[1].trim() || undefined;
      return;
    }
    const tokens = t.split(/\s+/);
    // The address is the token with an @, else the first one that looks like a host.
    let at = tokens.findIndex((x) => x.includes('@') && parseAddress(x));
    if (at < 0) at = tokens.findIndex((x) => /[.:]/.test(x) && parseAddress(x));
    if (at < 0 && tokens.length === 1 && parseAddress(tokens[0])) at = 0;
    const addr = at >= 0 ? parseAddress(tokens[at]) : null;
    if (!addr) return errors.push({ line: i + 1, text: t });
    const rest = tokens.filter((_, j) => j !== at);
    // A bare port after the address: `1.2.3.4 2222 Name`.
    let port = addr.port;
    if (rest.length && portOf(rest[0]) && /^\d+$/.test(rest[0])) port = portOf(rest.shift())!;
    rows.push({
      name: rest.join(' ') || addr.host,
      host: addr.host,
      port,
      username: addr.username || defaultUser,
      password: addr.password,
      group,
      line: i + 1,
    });
  });
  return { rows, errors };
}

export function parseServerList(text: string, defaultUser = 'root'): ImportResult {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const meaningful = lines.filter((l) => l.trim() && !l.trim().startsWith('#'));
  if (!meaningful.length) return { rows: [], errors: [] };
  if (
    meaningful.some((l) => /^\s*host\s*=?\s*\S/i.test(l)) &&
    meaningful.some((l) => /^\s*hostname\s/i.test(l))
  )
    return parseSshConfig(lines, defaultUser);
  const firstIdx = lines.findIndex((l) => l.trim());
  const head = lines[firstIdx].toLowerCase();
  const cells = head.split(/[\t;,]/).map((x) => x.trim());
  if (cells.length > 1 && cells.some((c) => COLS.host.includes(c))) {
    const res = parseTable(lines.slice(firstIdx), defaultUser);
    return {
      rows: res.rows.map((r) => ({ ...r, line: r.line + firstIdx })),
      errors: res.errors.map((e) => ({ ...e, line: e.line + firstIdx })),
    };
  }
  return parseLines(lines, defaultUser);
}

/** Rows already in the app (same user, host and port) are skipped. */
export function withoutDuplicates(
  rows: ImportRow[],
  existing: { host: string; port: number; username: string }[],
) {
  const key = (r: { host: string; port: number; username: string }) =>
    `${r.username}@${r.host.toLowerCase()}:${r.port}`;
  const seen = new Set(existing.map(key));
  const fresh: ImportRow[] = [];
  const dup: ImportRow[] = [];
  for (const r of rows) {
    if (seen.has(key(r))) dup.push(r);
    else {
      seen.add(key(r));
      fresh.push(r);
    }
  }
  return { fresh, dup };
}
