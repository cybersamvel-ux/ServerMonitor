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

const LOGIN_RE = /^[a-z_][a-z0-9_.-]{0,31}$/;

/**
 * Credential lists: `ip;login;password[;name]` (also `|`, tab), `ip:port:login:password`,
 * `ip:login:password`.
 */
function credentialLine(t: string, defaultUser: string): Omit<ImportRow, 'line'> | null {
  const sep = ['\t', ';', '|'].find((c) => t.includes(c));
  if (sep) {
    const cells = t.split(sep).map((c) => c.trim());
    const ai = cells.findIndex((c) => !!parseAddress(c));
    if (ai < 0) return null;
    const addr = parseAddress(cells[ai])!;
    const rest = cells.filter((_, j) => j !== ai);
    let port = addr.port;
    if (rest.length && /^\d+$/.test(rest[0]) && portOf(rest[0])) port = portOf(rest.shift())!;
    const username = addr.username || rest.shift() || defaultUser;
    const password = addr.password || rest.shift() || undefined;
    return {
      name: rest.filter(Boolean).join(' ') || addr.host,
      host: addr.host,
      port,
      username,
      password,
    };
  }
  if (/\s/.test(t)) return null;
  const m =
    /^([^:\s@]+):(\d{1,5}):([^:\s]+):(.+)$/.exec(t) ?? /^([^:\s@]+):([a-z_][^:\s]*):(.+)$/.exec(t);
  if (!m || !validHost(m[1])) return null;
  const withPort = m.length === 5;
  const port = withPort ? portOf(m[2]) : 22;
  if (!port) return null;
  return {
    name: m[1],
    host: m[1],
    port,
    username: withPort ? m[3] : m[2],
    password: withPort ? m[4] : m[3],
  };
}

/** Hosting e-mails: `IP: 1.2.3.4` / `Логин: root` / `Пароль: …` blocks. */
const LABELS: [keyof Omit<ImportRow, 'line' | 'tags' | 'group'>, RegExp][] = [
  ['host', /^(ip(?:[-\s]?(?:адрес|address))?|адрес|хост|host(?:name)?|сервер|server)$/i],
  ['port', /^(порт|port|ssh[-\s]?порт|ssh[-\s]?port)$/i],
  ['username', /^(логин|login|user(?:name)?|пользователь|юзер)$/i],
  ['password', /^(пароль|password|pass(?:wd)?|pw)$/i],
  ['name', /^(название|имя|name|hostname сервера)$/i],
];

function labelOf(line: string) {
  const m = /^\s*([^:=]{1,30}?)\s*[:=]\s*(.+?)\s*$/.exec(line);
  if (!m) return null;
  const hit = LABELS.find(([, re]) => re.test(m[1].trim()));
  return hit ? { field: hit[0], value: m[2] } : null;
}

function looksLikeBlocks(lines: string[]) {
  const fields = new Set(
    lines
      .map(labelOf)
      .filter(Boolean)
      .map((l) => l!.field),
  );
  return fields.has('host') && (fields.has('username') || fields.has('password'));
}

function parseBlocks(lines: string[], defaultUser: string): ImportResult {
  const rows: ImportRow[] = [];
  const errors: ImportResult['errors'] = [];
  let cur: Partial<ImportRow> & { line: number } = { line: 1 };
  const flush = () => {
    if (cur.host) {
      const addr = parseAddress(cur.host);
      if (!addr) errors.push({ line: cur.line, text: cur.host });
      else
        rows.push({
          name: cur.name || addr.host,
          host: addr.host,
          port: cur.port ?? addr.port,
          username: cur.username || addr.username || defaultUser,
          password: cur.password || addr.password,
          line: cur.line,
        });
    }
    cur = { line: 0 };
  };
  lines.forEach((raw, i) => {
    const l = labelOf(raw);
    if (!l) return;
    if (l.field === 'host' && cur.host) flush();
    if (!cur.line) cur.line = i + 1;
    if (l.field === 'port') cur.port = portOf(l.value) ?? 22;
    else cur[l.field] = l.value;
  });
  flush();
  return { rows, errors };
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
    // Just addresses on the line (`1.2.3.4, 5.6.7.8 9.9.9.9`): one server each.
    const bare = t.split(/[\s,;]+/).filter(Boolean);
    if (bare.length > 1 && bare.every((x) => /[.:@]/.test(x) && parseAddress(x))) {
      for (const x of bare) {
        const ad = parseAddress(x)!;
        rows.push({
          name: ad.host,
          host: ad.host,
          port: ad.port,
          username: ad.username || defaultUser,
          password: ad.password,
          group,
          line: i + 1,
        });
      }
      return;
    }
    const cred = credentialLine(t, defaultUser);
    if (cred) {
      rows.push({ ...cred, group, line: i + 1 });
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
    // `1.2.3.4 admin p@ss [Name]`: a lowercase login and a password after the address.
    let username: string | undefined = addr.username;
    let password = addr.password;
    if (!username && rest.length >= 2 && LOGIN_RE.test(rest[0])) {
      username = rest.shift();
      password = rest.shift();
    } else if (
      username &&
      !password &&
      rest.length === 1 &&
      at === 0 &&
      !/^[A-ZА-Я]/.test(rest[0])
    ) {
      // `root@1.2.3.4 p@ss`
      password = rest.shift();
    }
    rows.push({
      name: rest.join(' ') || addr.host,
      host: addr.host,
      port,
      username: username || defaultUser,
      password,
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
  if (looksLikeBlocks(lines)) return parseBlocks(lines, defaultUser);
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
