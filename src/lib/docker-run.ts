/**
 * Starting containers from the app: a run spec (image, ports, env, volumes…),
 * `docker run` argv built from it, a parser for pasted `docker run …`
 * commands, port checks against what already listens on the host, a template
 * catalog, re-creating a container with changed settings, one-off script
 * containers, new Compose projects and registry logins.
 */
import { logged } from './action-log';
import { randomBytes } from './random';
import { AgentError, base64Encode, runAgent, runShell, shq } from './agent';
import { tr } from './i18n';
import { runJob, type JobProgress } from './jobs';
import { psq } from './os-packages';
import { ensurePlatform, isWindows, psCommand, type ServerPlatform } from './platform';
import type { Server } from './servers';

// ---------- spec ----------

export type PortMap = {
  /** Host port or range; '' = Docker picks a free one. */
  host: string;
  /** Container port or range. */
  container: string;
  proto: 'tcp' | 'udp';
  /** '' = all addresses, '127.0.0.1' = only from the server itself. */
  ip: string;
};
export type EnvVar = { key: string; value: string };
export type VolumeMap = { source: string; target: string; ro: boolean };
export type RestartPolicy = 'no' | 'always' | 'unless-stopped' | 'on-failure';

export type RunSpec = {
  image: string;
  name: string;
  ports: PortMap[];
  env: EnvVar[];
  volumes: VolumeMap[];
  network: string;
  restart: RestartPolicy;
  /** CPUs, e.g. "1.5"; '' = no limit. */
  cpus: string;
  /** Memory, e.g. "512m"; '' = no limit. */
  memory: string;
  /** Command and arguments after the image ('' = the image's default). */
  command: string;
  /** Other `docker run` flags, as shell words. */
  extra: string;
};

export const emptySpec = (): RunSpec => ({
  image: '',
  name: '',
  ports: [],
  env: [],
  volumes: [],
  network: '',
  restart: 'unless-stopped',
  cpus: '',
  memory: '',
  command: '',
  extra: '',
});

export const RESTART_LABEL: Record<RestartPolicy, string> = {
  'unless-stopped': tr('Всегда, пока не остановлен вручную', 'Always, unless stopped by hand'),
  always: tr('Всегда', 'Always'),
  'on-failure': tr('Только при ошибке', 'Only on failure'),
  no: tr('Нет', 'No'),
};

/** Env names that hold secrets: masked in previews and logs. */
export const SECRET_ENV =
  /pass|secret|token|key|pwd|credential|auth|private|salt|dsn|database_url|cert|cookie|session|api/i;

const LOCAL_IPS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
export const isLocalBind = (ip: string) => LOCAL_IPS.has(ip);

// ---------- shell words ----------

/** Splits a shell command line into words: quotes, backslashes, line continuations. */
export function shellWords(text: string): string[] {
  const out: string[] = [];
  let cur = '';
  let has = false;
  let q: '"' | "'" | null = null;
  const s = text.replace(/\\\r?\n/g, ' ');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q === "'") {
      if (c === "'") q = null;
      else cur += c;
      continue;
    }
    if (q === '"') {
      if (c === '"') q = null;
      else if (c === '\\' && i + 1 < s.length && '"\\$`'.includes(s[i + 1])) cur += s[++i];
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') {
      q = c;
      has = true;
    } else if (c === '\\' && i + 1 < s.length) {
      cur += s[++i];
      has = true;
    } else if (/\s/.test(c)) {
      if (has || cur) out.push(cur);
      cur = '';
      has = false;
    } else if (c === '#' && !has && !cur) {
      // Comment to the end of the line.
      while (i < s.length && s[i] !== '\n') i++;
    } else {
      cur += c;
      has = true;
    }
  }
  if (q) throw new Error(tr('Незакрытая кавычка в команде', 'Unclosed quote in the command'));
  if (has || cur) out.push(cur);
  return out;
}

/** Quotes a word for sh only when it needs it. */
export function shWord(w: string) {
  return /^[\w@%+=:,./-]+$/.test(w) ? w : shq(w);
}

// ---------- validation ----------

const RE_IMAGE = /^[a-z0-9][a-z0-9._\-/:@]*$/i;
const RE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const RE_PORT = /^\d{1,5}(-\d{1,5})?$/;
const RE_ENV = /^[A-Za-z_][A-Za-z0-9_.]*$/;
const RE_VOLNAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const RE_CPUS = /^\d+(\.\d+)?$/;
const RE_MEM = /^\d+(\.\d+)?[bkmgBKMG]?$/;

const portOk = (p: string) =>
  RE_PORT.test(p) && p.split('-').every((n) => Number(n) >= 1 && Number(n) <= 65535);

/** Problems with the spec, in the user's language; empty = OK. */
export function validateSpec(s: RunSpec): string[] {
  const err: string[] = [];
  if (!s.image.trim()) err.push(tr('Укажите образ', 'Enter an image'));
  else if (!RE_IMAGE.test(s.image.trim()))
    err.push(tr(`Странное имя образа: ${s.image}`, `Odd image name: ${s.image}`));
  if (s.name && !RE_NAME.test(s.name))
    err.push(
      tr(
        'Имя контейнера: латиница, цифры, _ . - (с буквы или цифры)',
        'Container name: letters, digits, _ . - (starting with a letter or digit)',
      ),
    );
  for (const p of s.ports) {
    if (!portOk(p.container))
      err.push(tr(`Порт контейнера «${p.container}»`, `Container port “${p.container}”`));
    if (p.host && !portOk(p.host))
      err.push(tr(`Порт на сервере «${p.host}»`, `Host port “${p.host}”`));
  }
  for (const e of s.env)
    if (!RE_ENV.test(e.key)) err.push(tr(`Имя переменной «${e.key}»`, `Variable name “${e.key}”`));
  for (const v of s.volumes) {
    if (!v.target.startsWith('/'))
      err.push(
        tr(
          `Путь в контейнере должен начинаться с /: «${v.target}»`,
          `The path inside the container must start with /: “${v.target}”`,
        ),
      );
    if (!(v.source.startsWith('/') || /^[A-Za-z]:\\/.test(v.source) || RE_VOLNAME.test(v.source)))
      err.push(
        tr(
          `Источник «${v.source}»: полный путь на сервере (/srv/data) или имя тома (pgdata)`,
          `Source “${v.source}”: a full path on the server (/srv/data) or a volume name (pgdata)`,
        ),
      );
  }
  if (s.network && !RE_VOLNAME.test(s.network))
    err.push(tr(`Сеть «${s.network}»`, `Network “${s.network}”`));
  if (s.cpus && !RE_CPUS.test(s.cpus))
    err.push(tr('CPU: число, например 1.5', 'CPU: a number, e.g. 1.5'));
  if (s.memory && !RE_MEM.test(s.memory))
    err.push(tr('Память: например 512m или 2g', 'Memory: e.g. 512m or 2g'));
  try {
    shellWords(s.command);
    shellWords(s.extra);
  } catch (e) {
    err.push(e instanceof Error ? e.message : String(e));
  }
  return err;
}

// ---------- argv ----------

export function portArg(p: PortMap) {
  const ip = p.ip ? (p.ip.includes(':') && !p.ip.startsWith('[') ? `[${p.ip}]` : p.ip) + ':' : '';
  const host = p.host ? `${p.host}:` : ip ? ':' : '';
  return `${ip}${host}${p.container}${p.proto === 'udp' ? '/udp' : ''}`;
}

/** Arguments after `docker`. `detach` adds -d (the usual way to start a service). */
export function runArgs(s: RunSpec, opts: { detach?: boolean } = {}): string[] {
  const a = ['run'];
  if (opts.detach !== false) a.push('-d');
  if (s.name) a.push('--name', s.name);
  if (s.restart !== 'no') a.push('--restart', s.restart);
  for (const p of s.ports) a.push('-p', portArg(p));
  for (const e of s.env) a.push('-e', `${e.key}=${e.value}`);
  for (const v of s.volumes) a.push('-v', `${v.source}:${v.target}${v.ro ? ':ro' : ''}`);
  if (s.network) a.push('--network', s.network);
  if (s.cpus) a.push('--cpus', s.cpus);
  if (s.memory) a.push('--memory', s.memory);
  a.push(...shellWords(s.extra));
  a.push(s.image.trim());
  a.push(...shellWords(s.command));
  return a;
}

/** The command as text; secrets masked unless `reveal`. */
export function runPreview(s: RunSpec, reveal = false) {
  const masked = reveal
    ? s
    : {
        ...s,
        env: s.env.map((e) => (SECRET_ENV.test(e.key) && e.value ? { ...e, value: '••••••' } : e)),
      };
  let words: string[];
  try {
    words = runArgs(masked);
  } catch {
    return '';
  }
  // One option per line, like people write them in READMEs.
  const imageAt = words.length - shellWords(s.command).length - 1;
  const lines: string[] = ['docker run -d'];
  for (let i = 2; i < imageAt; i++) {
    const w = words[i];
    if (VALUE_FLAGS.has(w) && i + 1 < imageAt) lines.push(`  ${w} ${shWord(words[++i])}`);
    else lines.push(`  ${shWord(w)}`);
  }
  lines.push(`  ${words.slice(imageAt).map(shWord).join(' ')}`);
  return lines.join(' \\\n');
}

// ---------- parsing a pasted docker run ----------

/** `docker run` flags that take a value (so the next word is not the image). */
const VALUE_FLAGS = new Set([
  '-p',
  '--publish',
  '-e',
  '--env',
  '-v',
  '--volume',
  '--name',
  '--restart',
  '--network',
  '--net',
  '--cpus',
  '-m',
  '--memory',
  '-w',
  '--workdir',
  '-u',
  '--user',
  '-h',
  '--hostname',
  '-l',
  '--label',
  '--add-host',
  '--cap-add',
  '--cap-drop',
  '--device',
  '--dns',
  '--dns-search',
  '--entrypoint',
  '--env-file',
  '--expose',
  '--gpus',
  '--health-cmd',
  '--health-interval',
  '--health-retries',
  '--health-start-period',
  '--health-timeout',
  '--ip',
  '--ip6',
  '--label-file',
  '--link',
  '--log-driver',
  '--log-opt',
  '--mount',
  '--platform',
  '--pull',
  '--security-opt',
  '--shm-size',
  '--stop-signal',
  '--stop-timeout',
  '--sysctl',
  '--tmpfs',
  '--ulimit',
  '--cpuset-cpus',
  '--cpuset-mems',
  '--cpu-shares',
  '-c',
  '--memory-swap',
  '--memory-reservation',
  '--pid',
  '--ipc',
  '--userns',
  '--uts',
  '--group-add',
  '--mac-address',
  '--runtime',
  '--cgroupns',
  '--oom-score-adj',
  '--pids-limit',
  '--blkio-weight',
  '--network-alias',
  '--volumes-from',
  '--cidfile',
  '--attach',
  '-a',
  '--detach-keys',
  '--cgroup-parent',
  '--domainname',
  '--isolation',
  '--kernel-memory',
  '--storage-opt',
  '--volume-driver',
  '--annotation',
  '--device-cgroup-rule',
]);

/** Short boolean flags that may be glued together: -dit. */
const SHORT_BOOL = new Set(['d', 'i', 't', 'P']);

function parsePort(v: string): PortMap {
  let rest = v;
  let proto: 'tcp' | 'udp' = 'tcp';
  const pm = rest.match(/\/(tcp|udp|sctp)$/i);
  if (pm) {
    proto = pm[1].toLowerCase() === 'udp' ? 'udp' : 'tcp';
    rest = rest.slice(0, -pm[0].length);
  }
  let ip = '';
  const v6 = rest.match(/^\[([^\]]+)\]:(.*)$/);
  if (v6) {
    ip = v6[1];
    rest = v6[2];
  }
  const parts = rest.split(':');
  if (parts.length === 3) {
    ip = parts[0];
    return { ip: ip === '0.0.0.0' ? '' : ip, host: parts[1], container: parts[2], proto };
  }
  if (parts.length === 2)
    return { ip: ip === '0.0.0.0' ? '' : ip, host: parts[0], container: parts[1], proto };
  return { ip, host: '', container: parts[0], proto };
}

function parseVolume(v: string): VolumeMap | null {
  // A Windows drive letter in the source: C:\data:/data
  const drive = v.match(/^([A-Za-z]:\\[^:]*):(.*)$/);
  const [source, rest] = drive
    ? [drive[1], drive[2]]
    : [v.split(':')[0], v.split(':').slice(1).join(':')];
  if (!rest) return null; // anonymous volume: keep as an extra flag
  const [target, opts = ''] = rest.split(':');
  const optList = opts.split(',').filter(Boolean);
  if (optList.some((o) => o !== 'ro' && o !== 'rw')) return null;
  return { source, target, ro: optList.includes('ro') };
}

export type ParsedRun = { spec: RunSpec; notes: string[] };

/**
 * `docker run …` (or `docker container run`, with sudo, line continuations)
 * → a spec. Flags the form has no field for go to `extra`.
 */
export function parseDockerRun(text: string): ParsedRun {
  const words = shellWords(text.trim());
  const notes: string[] = [];
  let i = 0;
  while (i < words.length && /^(sudo|doas|-E|env)$/.test(words[i])) i++;
  if (words[i] === 'docker' || words[i]?.endsWith('/docker') || words[i] === 'podman') i++;
  if (words[i] === 'container') i++;
  if (words[i] === 'run') i++;
  else if (i > 0 || words[0] === 'docker')
    throw new Error(tr('Это не команда docker run', 'This is not a docker run command'));
  const spec = emptySpec();
  spec.restart = 'no';
  const extra: string[] = [];
  let detached = false;
  for (; i < words.length; i++) {
    let w = words[i];
    if (!w.startsWith('-') || w === '-') break;
    if (w === '--') {
      i++;
      break;
    }
    let val: string | undefined;
    const eq = w.startsWith('--') ? w.indexOf('=') : -1;
    if (eq > 0) {
      val = w.slice(eq + 1);
      w = w.slice(0, eq);
    }
    // Glued short flags: -dit, -p8080:80
    if (/^-[a-zA-Z]{2,}$/.test(w) && [...w.slice(1)].every((c) => SHORT_BOOL.has(c))) {
      if (w.includes('d')) detached = true;
      const keep = [...w.slice(1)].filter((c) => c !== 'd' && c !== 'i' && c !== 't');
      if (keep.length) extra.push(`-${keep.join('')}`);
      continue;
    }
    if (/^-[a-zA-Z]./.test(w) && VALUE_FLAGS.has(w.slice(0, 2)) && !w.startsWith('--')) {
      val = w.slice(2);
      w = w.slice(0, 2);
    }
    if (VALUE_FLAGS.has(w)) {
      if (val === undefined) {
        val = words[++i];
        if (val === undefined) throw new Error(tr(`Нет значения у ${w}`, `${w} has no value`));
      }
    }
    switch (w) {
      case '-d':
      case '--detach':
        detached = true;
        break;
      case '-i':
      case '-t':
      case '--interactive':
      case '--tty':
        break;
      case '--rm':
        notes.push(
          tr(
            '--rm убран: контейнер-сервис должен оставаться после остановки',
            '--rm dropped: a service container should stay after it stops',
          ),
        );
        break;
      case '-p':
      case '--publish':
        if (val!.includes('=')) extra.push(w, val!);
        else spec.ports.push(parsePort(val!));
        break;
      case '-e':
      case '--env': {
        const k = val!.indexOf('=');
        if (k < 0) {
          notes.push(
            tr(
              `Переменная ${val} берётся из окружения — впишите значение`,
              `Variable ${val} comes from the shell — fill in its value`,
            ),
          );
          spec.env.push({ key: val!, value: '' });
        } else spec.env.push({ key: val!.slice(0, k), value: val!.slice(k + 1) });
        break;
      }
      case '-v':
      case '--volume': {
        const v = parseVolume(val!);
        if (v) spec.volumes.push(v);
        else extra.push(w, val!);
        break;
      }
      case '--name':
        spec.name = val!;
        break;
      case '--restart': {
        const r = val!.split(':')[0] as RestartPolicy;
        if (r in RESTART_LABEL && !val!.includes(':')) spec.restart = r;
        else extra.push(w, val!);
        break;
      }
      case '--network':
      case '--net':
        spec.network = val!;
        break;
      case '--cpus':
        spec.cpus = val!;
        break;
      case '-m':
      case '--memory':
        spec.memory = val!;
        break;
      case '--env-file':
        notes.push(
          tr(
            `--env-file ${val}: файл должен лежать на сервере`,
            `--env-file ${val}: the file must be on the server`,
          ),
        );
        extra.push(w, val!);
        break;
      default:
        if (val !== undefined) extra.push(w, val);
        else extra.push(w);
    }
  }
  const image = words[i];
  if (!image) throw new Error(tr('В команде нет образа', 'The command has no image'));
  spec.image = image;
  spec.command = words
    .slice(i + 1)
    .map(shWord)
    .join(' ');
  spec.extra = extra.map(shWord).join(' ');
  if (!detached)
    notes.push(
      tr('Контейнер будет запущен в фоне (-d)', 'The container will run in the background (-d)'),
    );
  return { spec, notes };
}

// ---------- port checks ----------

export type ListenPort = { proto: string; address: string; port: number; process: string };

const range = (p: string): [number, number] => {
  const [a, b] = p.split('-').map(Number);
  return [a, b ?? a];
};

export type PortConflict = { port: PortMap; by: ListenPort[]; suggest?: number };

/** Host ports of the spec that something already listens on, with a free one to use instead. */
export function portConflicts(spec: RunSpec, listening: ListenPort[]): PortConflict[] {
  const used = (n: number, proto: string) =>
    listening.filter((l) => l.port === n && l.proto.startsWith(proto));
  const taken = new Set(listening.map((l) => `${l.proto.slice(0, 3)}:${l.port}`));
  const mine = new Set<string>();
  const out: PortConflict[] = [];
  for (const p of spec.ports) {
    if (!p.host || !portOk(p.host)) continue;
    const [a, b] = range(p.host);
    const by: ListenPort[] = [];
    for (let n = a; n <= b && n - a < 1000; n++) {
      by.push(...used(n, p.proto));
      if (mine.has(`${p.proto}:${n}`))
        by.push({
          proto: p.proto,
          address: '',
          port: n,
          process: tr('этот же контейнер', 'this container'),
        });
      mine.add(`${p.proto}:${n}`);
    }
    if (!by.length) continue;
    let suggest: number | undefined;
    if (a === b)
      for (let n = a + 1; n < 65536; n++)
        if (!taken.has(`${p.proto}:${n}`) && !mine.has(`${p.proto}:${n}`)) {
          suggest = n;
          break;
        }
    out.push({ port: p, by, suggest });
  }
  return out;
}

// ---------- templates ----------

/** Random password: letters and digits only (safe in env files and URLs). */
export function genPassword(len = 24): string {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  // Extra bytes: rejection sampling drops some.
  const bytes = randomBytes(len * 2);
  if (!bytes) return '';
  let s = '';
  // Rejection sampling: no modulo bias.
  const lim = 256 - (256 % abc.length);
  for (const b of bytes) {
    if (b >= lim) continue;
    s += abc[b % abc.length];
    if (s.length === len) break;
  }
  return s.length === len ? s : '';
}

export type Template = {
  id: string;
  name: string;
  desc: string;
  /** SF Symbol / Material icon. */
  icon: { ios: string; android: string; web: string };
  color: string;
  /** Shown above the form. */
  note?: string;
  /** Where to open it after start ({port} = first host port). */
  open?: string;
  /** Catalog group (see docker-catalog.ts). */
  category?: string;
  /** Extra words for search. */
  tags?: string;
  spec: () => RunSpec;
};

export const T = (s: Partial<RunSpec> & { image: string; name: string }): RunSpec => ({
  ...emptySpec(),
  ...s,
});
export const P = (
  host: string,
  container: string,
  local = false,
  proto: 'tcp' | 'udp' = 'tcp',
): PortMap => ({
  host,
  container,
  proto,
  ip: local ? '127.0.0.1' : '',
});
export const V = (source: string, target: string, ro = false): VolumeMap => ({
  source,
  target,
  ro,
});

export const LOCAL_DB = tr(
  'Порт открыт только для самого сервера — приложения на нём подключаются к 127.0.0.1. Пароль сгенерирован, сохраните его.',
  'The port is open only to the server itself — apps there connect to 127.0.0.1. The password is generated; keep it.',
);

/** Core templates; the full catalog with categories is in docker-catalog.ts. */
export const BASE_TEMPLATES: Template[] = [
  {
    id: 'nginx',
    name: 'Nginx',
    desc: tr('Веб-сервер, статический сайт', 'Web server, static site'),
    icon: { ios: 'globe', android: 'language', web: 'language' },
    color: '#009639',
    open: 'http://{host}:{port}',
    spec: () =>
      T({
        image: 'nginx:alpine',
        name: 'nginx',
        ports: [P('8080', '80')],
        volumes: [V('/srv/nginx/html', '/usr/share/nginx/html', true)],
      }),
  },
  {
    id: 'postgres',
    name: 'PostgreSQL',
    desc: tr('База данных', 'Database'),
    icon: { ios: 'cylinder.split.1x2.fill', android: 'database', web: 'database' },
    color: '#336791',
    note: LOCAL_DB,
    spec: () =>
      T({
        image: 'postgres:17',
        name: 'postgres',
        ports: [P('5432', '5432', true)],
        env: [
          { key: 'POSTGRES_USER', value: 'app' },
          { key: 'POSTGRES_PASSWORD', value: genPassword() },
          { key: 'POSTGRES_DB', value: 'app' },
        ],
        volumes: [V('pgdata', '/var/lib/postgresql/data')],
      }),
  },
  {
    id: 'mysql',
    name: 'MySQL',
    desc: tr('База данных', 'Database'),
    icon: { ios: 'cylinder.split.1x2.fill', android: 'database', web: 'database' },
    color: '#00758F',
    note: LOCAL_DB,
    spec: () =>
      T({
        image: 'mysql:8.4',
        name: 'mysql',
        ports: [P('3306', '3306', true)],
        env: [
          { key: 'MYSQL_ROOT_PASSWORD', value: genPassword() },
          { key: 'MYSQL_DATABASE', value: 'app' },
        ],
        volumes: [V('mysqldata', '/var/lib/mysql')],
      }),
  },
  {
    id: 'mariadb',
    name: 'MariaDB',
    desc: tr('База данных, совместима с MySQL', 'Database, MySQL-compatible'),
    icon: { ios: 'cylinder.split.1x2.fill', android: 'database', web: 'database' },
    color: '#C0765A',
    note: LOCAL_DB,
    spec: () =>
      T({
        image: 'mariadb:11',
        name: 'mariadb',
        ports: [P('3306', '3306', true)],
        env: [
          { key: 'MARIADB_ROOT_PASSWORD', value: genPassword() },
          { key: 'MARIADB_DATABASE', value: 'app' },
        ],
        volumes: [V('mariadb', '/var/lib/mysql')],
      }),
  },
  {
    id: 'redis',
    name: 'Redis',
    desc: tr('Кеш и очереди', 'Cache and queues'),
    icon: { ios: 'bolt.horizontal.fill', android: 'bolt', web: 'bolt' },
    color: '#DC382D',
    note: LOCAL_DB,
    spec: () =>
      T({
        image: 'redis:7-alpine',
        name: 'redis',
        ports: [P('6379', '6379', true)],
        volumes: [V('redisdata', '/data')],
        command: `redis-server --appendonly yes --requirepass ${genPassword()}`,
      }),
  },
  {
    id: 'mongo',
    name: 'MongoDB',
    desc: tr('Документная база данных', 'Document database'),
    icon: { ios: 'leaf.fill', android: 'eco', web: 'eco' },
    color: '#47A248',
    note: LOCAL_DB,
    spec: () =>
      T({
        image: 'mongo:8',
        name: 'mongo',
        ports: [P('27017', '27017', true)],
        env: [
          { key: 'MONGO_INITDB_ROOT_USERNAME', value: 'admin' },
          { key: 'MONGO_INITDB_ROOT_PASSWORD', value: genPassword() },
        ],
        volumes: [V('mongodata', '/data/db')],
      }),
  },
  {
    id: 'uptime-kuma',
    name: 'Uptime Kuma',
    desc: tr('Мониторинг сайтов и сервисов', 'Website and service monitoring'),
    icon: { ios: 'waveform.path.ecg', android: 'monitor_heart', web: 'monitor_heart' },
    color: '#5CDD8B',
    open: 'http://{host}:{port}',
    spec: () =>
      T({
        image: 'louislam/uptime-kuma:2',
        name: 'uptime-kuma',
        ports: [P('3001', '3001')],
        volumes: [V('uptime-kuma', '/app/data')],
      }),
  },
  {
    id: 'portainer',
    name: 'Portainer',
    desc: tr('Веб-панель для Docker', 'Web UI for Docker'),
    icon: { ios: 'square.grid.3x3.fill', android: 'grid_view', web: 'grid_view' },
    color: '#13BEF9',
    note: tr(
      'Получает полный доступ к Docker на сервере. Создайте админа в первые 5 минут после запуска.',
      'Gets full access to Docker on the server. Create the admin within 5 minutes of starting it.',
    ),
    open: 'https://{host}:{port}',
    spec: () =>
      T({
        image: 'portainer/portainer-ce:lts',
        name: 'portainer',
        ports: [P('9443', '9443')],
        volumes: [V('/var/run/docker.sock', '/var/run/docker.sock'), V('portainer_data', '/data')],
      }),
  },
  {
    id: 'n8n',
    name: 'n8n',
    desc: tr('Автоматизации и интеграции', 'Automations and integrations'),
    icon: { ios: 'point.3.connected.trianglepath.dotted', android: 'hub', web: 'hub' },
    color: '#EA4B71',
    note: tr(
      'Открывается по http без сертификата. Для работы через интернет лучше дать ему домен с HTTPS.',
      'Opens over http without a certificate. For use over the internet, give it a domain with HTTPS.',
    ),
    open: 'http://{host}:{port}',
    spec: () =>
      T({
        image: 'docker.n8n.io/n8nio/n8n',
        name: 'n8n',
        ports: [P('5678', '5678')],
        env: [{ key: 'N8N_SECURE_COOKIE', value: 'false' }],
        volumes: [V('n8n_data', '/home/node/.n8n')],
      }),
  },
  {
    id: 'gitea',
    name: 'Gitea',
    desc: tr('Свой Git-хостинг', 'Self-hosted Git'),
    icon: { ios: 'arrow.triangle.branch', android: 'merge', web: 'merge' },
    color: '#609926',
    open: 'http://{host}:{port}',
    spec: () =>
      T({
        image: 'gitea/gitea:1',
        name: 'gitea',
        ports: [P('3000', '3000'), P('2222', '22')],
        volumes: [V('gitea', '/data')],
      }),
  },
  {
    id: 'vaultwarden',
    name: 'Vaultwarden',
    desc: tr('Менеджер паролей (Bitwarden)', 'Password manager (Bitwarden)'),
    icon: { ios: 'lock.shield.fill', android: 'shield_lock', web: 'shield_lock' },
    color: '#175DDC',
    note: tr(
      'Работает только по HTTPS: порт открыт для самого сервера, дайте ему домен с сертификатом (раздел «Сайты») или откройте через туннель.',
      'Works only over HTTPS: the port is open to the server itself; give it a domain with a certificate (Sites) or open it through a tunnel.',
    ),
    spec: () =>
      T({
        image: 'vaultwarden/server:latest',
        name: 'vaultwarden',
        ports: [P('8081', '80', true)],
        volumes: [V('vw-data', '/data')],
      }),
  },
  {
    id: 'minio',
    name: 'MinIO',
    desc: tr('Хранилище файлов, совместимое с S3', 'S3-compatible object storage'),
    icon: { ios: 'externaldrive.fill', android: 'storage', web: 'storage' },
    color: '#C72E49',
    open: 'http://{host}:{port2}',
    spec: () =>
      T({
        image: 'minio/minio',
        name: 'minio',
        ports: [P('9000', '9000'), P('9001', '9001')],
        env: [
          { key: 'MINIO_ROOT_USER', value: 'admin' },
          { key: 'MINIO_ROOT_PASSWORD', value: genPassword() },
        ],
        volumes: [V('minio', '/data')],
        command: 'server /data --console-address :9001',
      }),
  },
  {
    id: 'wg-easy',
    name: 'WireGuard (wg-easy)',
    desc: tr('Свой VPN с веб-панелью', 'Own VPN with a web UI'),
    icon: { ios: 'network.badge.shield.half.filled', android: 'vpn_lock', web: 'vpn_lock' },
    color: '#88171A',
    note: tr(
      'Панель (51821) открыта только для сервера — зайдите через туннель. Порт VPN 51820/udp должен быть открыт в файрволе и у провайдера.',
      'The panel (51821) is open to the server only — use a tunnel. VPN port 51820/udp must be open in the firewall and at the provider.',
    ),
    spec: () =>
      T({
        image: 'ghcr.io/wg-easy/wg-easy:15',
        name: 'wg-easy',
        ports: [P('51820', '51820', false, 'udp'), P('51821', '51821', true)],
        env: [{ key: 'INSECURE', value: 'true' }],
        volumes: [V('wg-easy', '/etc/wireguard'), V('/lib/modules', '/lib/modules', true)],
        extra:
          '--cap-add NET_ADMIN --cap-add SYS_MODULE --sysctl net.ipv4.ip_forward=1 --sysctl net.ipv4.conf.all.src_valid_mark=1',
      }),
  },
  {
    id: 'nextcloud',
    name: 'Nextcloud',
    desc: tr('Своё облако: файлы, календарь', 'Own cloud: files, calendar'),
    icon: { ios: 'cloud.fill', android: 'cloud', web: 'cloud' },
    color: '#0082C9',
    open: 'http://{host}:{port}',
    spec: () =>
      T({
        image: 'nextcloud:apache',
        name: 'nextcloud',
        ports: [P('8082', '80')],
        volumes: [V('nextcloud', '/var/www/html')],
      }),
  },
  {
    id: 'grafana',
    name: 'Grafana',
    desc: tr('Графики и дашборды', 'Charts and dashboards'),
    icon: { ios: 'chart.xyaxis.line', android: 'monitoring', web: 'monitoring' },
    color: '#F46800',
    note: tr(
      'Вход по умолчанию: admin / admin, сразу смените.',
      'Default login: admin / admin — change it right away.',
    ),
    open: 'http://{host}:{port}',
    spec: () =>
      T({
        image: 'grafana/grafana-oss',
        name: 'grafana',
        ports: [P('3002', '3000')],
        volumes: [V('grafana', '/var/lib/grafana')],
      }),
  },
];

// ---------- running ----------

/** Windows: argv as base64 JSON, splatted into docker (no PowerShell quoting of user text). */
function winDocker(args: string[], tail = '') {
  const b64 = base64Encode(JSON.stringify(args));
  return psCommand(
    `[Console]::OutputEncoding=[Text.Encoding]::UTF8; $ProgressPreference='SilentlyContinue'; $a = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')) | ConvertFrom-Json; ${tail || '& docker @a 2>&1 | ForEach-Object { "$_" }; "__RC__$LASTEXITCODE"'}`,
  );
}

export type RunResult = {
  ok: boolean;
  id?: string;
  /** Container state a few seconds after start. */
  state?: string;
  /** Output: pull, errors, the first logs if it stopped. */
  log: string;
  /** Re-create failed and the old container was put back. */
  restored?: boolean;
};

function parseRunOutput(lines: string[]): RunResult {
  const text = lines.join('\n').replace(/\r/g, '');
  const id = text.match(/__CID__([0-9a-f]{12,64})/)?.[1]?.slice(0, 12);
  const state = text.match(/__STATE__(\w+)/)?.[1];
  const log = text
    .replace(/__CID__\S*\n?/g, '')
    .replace(/__STATE__\S*\n?/g, '')
    .replace(/__RC__\d+\s*$/, '')
    .trim();
  return { ok: !!id && state === 'running', id, state, log };
}

/** Shell lines: pull (falls back to a local image), run, report the state after 3 s. */
function runScript(argv: string[], image: string, pull = true) {
  const run = ['docker', ...argv].map(shWord).join(' ');
  return [
    pull
      ? `echo "==> ${tr('Загрузка образа', 'Pulling the image')} ${image.replace(/["$`\\]/g, '')}"`
      : '',
    !pull
      ? ''
      : `docker pull ${shq(image)} 2>&1 | grep -v -E '^[0-9a-f]{12}: (Waiting|Downloading|Extracting|Verifying|Pull complete|Download complete|Already exists)' || docker image inspect ${shq(image)} >/dev/null 2>&1 || exit 1`,
    `echo "==> ${tr('Запуск контейнера', 'Starting the container')}"`,
    `CID=$(${run} 2>&1) || { echo "$CID"; exit 1; }`,
    'echo "__CID__$CID"',
    'sleep 3',
    `ST=$(docker inspect -f '{{.State.Status}}' "$CID" 2>/dev/null)`,
    'echo "__STATE__$ST"',
    `[ "$ST" = running ] || { docker logs --tail 30 "$CID" 2>&1; exit 1; }`,
  ]
    .filter(Boolean)
    .join('\n');
}

/** Just the pull, with progress (a local image is fine if the pull fails). */
function pullScript(image: string) {
  return runScript([], image).split('\n').slice(0, 2).join('\n');
}

/** The spec as the agent's `docker run`/`docker recreate` takes it (base64 JSON). */
function agentSpec(s: RunSpec) {
  return base64Encode(
    JSON.stringify({
      image: s.image.trim(),
      name: s.name,
      ports: s.ports,
      env: s.env.map((e) => `${e.key}=${e.value}`),
      volumes: s.volumes,
      network: s.network,
      restart: s.restart,
      cpus: s.cpus,
      memory: s.memory,
      cmd: shellWords(s.command),
      extra: shellWords(s.extra),
    }),
  );
}

type AgentRun = { id: string; state: string; ok: boolean; log?: string; restored?: boolean };

/**
 * Through the agent's Docker API path (smagent ≥ 0.3.2). `null` = use the CLI:
 * an older agent, no agent, or a flag the API path doesn't handle.
 */
async function viaAgent(server: Server, args: string[]): Promise<RunResult | null> {
  try {
    const r = await runAgent<AgentRun>(server, args, { root: true });
    return {
      ok: r.ok,
      id: r.id || undefined,
      state: r.state,
      log: (r.log ?? '').trim(),
      restored: r.restored,
    };
  } catch (e) {
    if (
      e instanceof AgentError &&
      (e.code === 'BAD_ARGS' ||
        e.code === 'NOT_INSTALLED' ||
        e.code === 'NOT_SUPPORTED' ||
        e.code === 'PARSE')
    )
      return null;
    throw e;
  }
}

/** Starts the container (pull, run, check it stays up). Unix servers get progress. */
export async function runContainer(
  server: Server,
  spec: RunSpec,
  onProgress?: (p: JobProgress) => void,
): Promise<RunResult> {
  const errs = validateSpec(spec);
  if (errs.length) throw new Error(errs.join('\n'));
  const argv = runArgs(spec);
  const title = tr(
    `Запуск контейнера ${spec.name || spec.image}`,
    `Start container ${spec.name || spec.image}`,
  );
  const p = (await ensurePlatform(server)) ?? undefined;
  if (isWindows(p)) {
    return logged(server, title, async () => {
      const r = await runShell(
        server,
        winDocker(
          argv,
          `$o = & docker @a 2>&1 | ForEach-Object { "$_" }; if ($LASTEXITCODE -ne 0) { $o; exit 1 }; $id = ($o | Select-Object -Last 1).Trim(); "__CID__$id"; Start-Sleep 3; $st = docker inspect -f '{{.State.Status}}' $id; "__STATE__$st"; if ($st -ne 'running') { docker logs --tail 30 $id 2>&1 | ForEach-Object { "$_" } }`,
        ),
        { root: true },
      );
      const res = parseRunOutput(r.stdout.split('\n'));
      if (!res.id)
        throw new Error(
          res.log || r.stderr || tr('Контейнер не запустился', 'The container did not start'),
        );
      return res;
    });
  }
  const image = spec.image.trim();
  // Pull first with progress, then create and start through the agent.
  const pull = await runJob(server, title, pullScript(image), onProgress, { maxMinutes: 20 });
  if (pull.rc !== 0) return { ok: false, log: pull.lines.join('\n') };
  const viaApi = await logged(server, title, () =>
    viaAgent(server, ['docker', 'run', agentSpec(spec)]),
  );
  if (viaApi) return viaApi;
  const job = await runJob(server, title, runScript(argv, image, false), onProgress, {
    maxMinutes: 20,
  });
  const res = parseRunOutput(job.lines);
  if (!res.id && !res.log) res.log = job.lines.join('\n');
  return res;
}

// ---------- re-create with changed settings ----------

type Health = {
  Test?: string[] | null;
  Interval?: number;
  Timeout?: number;
  Retries?: number;
  StartPeriod?: number;
};

type FullInspect = {
  Id: string;
  Name: string;
  Image: string;
  Config: {
    Image: string;
    Env?: string[];
    Cmd?: string[] | null;
    Entrypoint?: string[] | null;
    WorkingDir?: string;
    User?: string;
    Labels?: Record<string, string> | null;
    Hostname?: string;
    Healthcheck?: Health | null;
    StopSignal?: string;
    StopTimeout?: number | null;
    Tty?: boolean;
    OpenStdin?: boolean;
  };
  HostConfig: {
    RestartPolicy?: { Name: string; MaximumRetryCount?: number };
    PortBindings?: Record<string, { HostIp: string; HostPort: string }[] | null> | null;
    NetworkMode?: string;
    NanoCpus?: number;
    Memory?: number;
    CapAdd?: string[] | null;
    Privileged?: boolean;
    Sysctls?: Record<string, string> | null;
    ExtraHosts?: string[] | null;
    CapDrop?: string[] | null;
    Devices?: { PathOnHost: string; PathInContainer: string; CgroupPermissions: string }[] | null;
    DeviceRequests?: { Driver?: string; Count?: number; DeviceIDs?: string[] | null }[] | null;
    SecurityOpt?: string[] | null;
    Tmpfs?: Record<string, string> | null;
    ShmSize?: number;
    LogConfig?: { Type?: string; Config?: Record<string, string> | null };
    Ulimits?: { Name: string; Soft: number; Hard: number }[] | null;
    Init?: boolean | null;
    ReadonlyRootfs?: boolean;
    Dns?: string[] | null;
    DnsSearch?: string[] | null;
    GroupAdd?: string[] | null;
    PidMode?: string;
    IpcMode?: string;
    PidsLimit?: number | null;
    MemorySwap?: number;
    MemoryReservation?: number;
    CpuShares?: number;
    CpusetCpus?: string;
    VolumesFrom?: string[] | null;
    Links?: string[] | null;
    AutoRemove?: boolean;
  };
  Mounts?: { Type: string; Source: string; Destination: string; RW: boolean; Name?: string }[];
  NetworkSettings?: { Networks?: Record<string, { Aliases?: string[] | null } | null> | null };
};
type ImageInspect = {
  Config?: {
    Env?: string[];
    Cmd?: string[] | null;
    Entrypoint?: string[] | null;
    WorkingDir?: string;
    User?: string;
    Labels?: Record<string, string> | null;
    Healthcheck?: Health | null;
    StopSignal?: string;
  };
};

export type FromContainer = {
  spec: RunSpec;
  /** The container's current name (spec.name may be edited). */
  current: string;
  compose?: string;
  notes: string[];
  /** Settings that can't be carried over: re-creating without a look at them isn't safe. */
  lost: string[];
  /** Networks besides the main one: `docker run` takes one, the rest are connected after. */
  moreNetworks: string[];
};

const same = (a?: string[] | null, b?: string[] | null) =>
  JSON.stringify(a ?? []) === JSON.stringify(b ?? []);

/** The less common settings as `docker run` flags; returns what has no flag here. */
function restOfSettings(
  c: FullInspect,
  ic: NonNullable<ImageInspect['Config']>,
  main: string,
  extra: string[],
): string[] {
  const h = c.HostConfig;
  const lost: string[] = [];
  const each = (flag: string, list?: string[] | null) =>
    (list ?? []).forEach((v) => extra.push(flag, v));
  const shared = /^(host|none|container:)/.test(main);
  const id = c.Id.slice(0, 12);
  if (!shared) {
    if (c.Config.Hostname && c.Config.Hostname !== id) extra.push('--hostname', c.Config.Hostname);
    const own = c.Name.replace(/^\//, '');
    if (main !== 'bridge')
      each(
        '--network-alias',
        (c.NetworkSettings?.Networks?.[main]?.Aliases ?? []).filter((a) => a !== id && a !== own),
      );
  }
  for (const [k, v] of Object.entries(c.Config.Labels ?? {}))
    if (ic.Labels?.[k] !== v && !/^(com\.docker\.|desktop\.docker\.)/.test(k))
      extra.push('--label', `${k}=${v}`);
  each('--cap-drop', h.CapDrop);
  each('--security-opt', h.SecurityOpt);
  for (const d of h.Devices ?? [])
    extra.push(
      '--device',
      `${d.PathOnHost}:${d.PathInContainer}${d.CgroupPermissions && d.CgroupPermissions !== 'rwm' ? `:${d.CgroupPermissions}` : ''}`,
    );
  for (const r of h.DeviceRequests ?? [])
    if (r.Count === -1 && !r.DeviceIDs?.length && (!r.Driver || r.Driver === 'nvidia'))
      extra.push('--gpus', 'all');
    else lost.push('--gpus');
  for (const [k, v] of Object.entries(h.Tmpfs ?? {})) extra.push('--tmpfs', v ? `${k}:${v}` : k);
  if (h.ShmSize && h.ShmSize !== 67108864) extra.push('--shm-size', String(h.ShmSize));
  const log = h.LogConfig;
  // json-file and local without options are what the daemon gives by itself.
  if (
    log?.Type &&
    (!/^(json-file|local)$/.test(log.Type) || Object.keys(log.Config ?? {}).length)
  ) {
    extra.push('--log-driver', log.Type);
    for (const [k, v] of Object.entries(log.Config ?? {})) extra.push('--log-opt', `${k}=${v}`);
  }
  for (const u of h.Ulimits ?? []) extra.push('--ulimit', `${u.Name}=${u.Soft}:${u.Hard}`);
  if (h.Init) extra.push('--init');
  if (h.ReadonlyRootfs) extra.push('--read-only');
  each('--dns', h.Dns);
  each('--dns-search', h.DnsSearch);
  each('--group-add', h.GroupAdd);
  if (h.PidMode) extra.push('--pid', h.PidMode);
  if (h.IpcMode && !/^(private|shareable)$/.test(h.IpcMode)) extra.push('--ipc', h.IpcMode);
  if (h.PidsLimit && h.PidsLimit > 0) extra.push('--pids-limit', String(h.PidsLimit));
  if (h.Memory && h.MemorySwap && h.MemorySwap !== h.Memory * 2)
    extra.push('--memory-swap', String(h.MemorySwap));
  if (h.MemoryReservation) extra.push('--memory-reservation', String(h.MemoryReservation));
  if (h.CpuShares) extra.push('--cpu-shares', String(h.CpuShares));
  if (h.CpusetCpus) extra.push('--cpuset-cpus', h.CpusetCpus);
  each('--volumes-from', h.VolumesFrom);
  if (h.Links?.length) lost.push('--link');
  if (c.Config.Tty) extra.push('-t');
  if (c.Config.OpenStdin) extra.push('-i');
  if (c.Config.StopSignal && c.Config.StopSignal !== ic.StopSignal)
    extra.push('--stop-signal', c.Config.StopSignal);
  if (c.Config.StopTimeout != null) extra.push('--stop-timeout', String(c.Config.StopTimeout));
  const hc = c.Config.Healthcheck;
  if (hc?.Test?.length && JSON.stringify(hc) !== JSON.stringify(ic.Healthcheck ?? null)) {
    if (hc.Test[0] === 'NONE') extra.push('--no-healthcheck');
    else {
      extra.push(
        '--health-cmd',
        hc.Test[0] === 'CMD-SHELL' ? (hc.Test[1] ?? '') : hc.Test.slice(1).map(shWord).join(' '),
      );
      if (hc.Interval) extra.push('--health-interval', `${hc.Interval}ns`);
      if (hc.Timeout) extra.push('--health-timeout', `${hc.Timeout}ns`);
      if (hc.StartPeriod) extra.push('--health-start-period', `${hc.StartPeriod}ns`);
      if (hc.Retries) extra.push('--health-retries', String(hc.Retries));
    }
  }
  return lost;
}

/** Reads a container back into a spec (only what differs from its image). */
export async function specFromContainer(server: Server, cid: string): Promise<FromContainer> {
  if (!/^[\w.-]+$/.test(cid)) throw new Error(tr('Некорректный контейнер', 'Invalid container'));
  const r = await runShell(
    server,
    `docker inspect ${shq(cid)} 2>&1; echo __IMG__; docker image inspect "$(docker inspect -f '{{.Image}}' ${shq(cid)})" 2>/dev/null`,
    { root: true },
  );
  const [a, b = ''] = r.stdout.split('__IMG__');
  let c: FullInspect;
  let img: ImageInspect | undefined;
  try {
    c = (JSON.parse(a) as FullInspect[])[0];
  } catch {
    throw new Error(
      a.trim().split('\n').slice(-2).join('\n') || tr('Контейнер не найден', 'Container not found'),
    );
  }
  try {
    img = (JSON.parse(b) as ImageInspect[])[0];
  } catch {
    img = undefined;
  }
  if (c.HostConfig.AutoRemove)
    throw new Error(
      tr(
        'Контейнер запущен с --rm: при остановке он исчезнет вместе с данными, поэтому пересоздать его нельзя.',
        'The container runs with --rm: once stopped it is gone with its data, so it can’t be re-created.',
      ),
    );
  const notes: string[] = [];
  const ic = img?.Config ?? {};
  const imgEnv = new Set(ic.Env ?? []);
  const spec = emptySpec();
  spec.image = c.Config.Image;
  spec.name = c.Name.replace(/^\//, '');
  const rp = c.HostConfig.RestartPolicy?.Name || 'no';
  spec.restart = (rp in RESTART_LABEL ? rp : 'no') as RestartPolicy;
  for (const [cp, binds] of Object.entries(c.HostConfig.PortBindings ?? {})) {
    const [port, proto = 'tcp'] = cp.split('/');
    for (const bnd of binds ?? [])
      spec.ports.push({
        container: port,
        host: bnd.HostPort,
        proto: proto === 'udp' ? 'udp' : 'tcp',
        ip: bnd.HostIp === '0.0.0.0' || bnd.HostIp === '::' ? '' : bnd.HostIp,
      });
  }
  // Same host port for IPv4 and IPv6: one row.
  spec.ports = spec.ports.filter(
    (p, i, all) =>
      all.findIndex(
        (q) => q.host === p.host && q.container === p.container && q.proto === p.proto,
      ) === i,
  );
  for (const e of c.Config.Env ?? []) {
    if (imgEnv.has(e)) continue;
    const k = e.indexOf('=');
    spec.env.push(k < 0 ? { key: e, value: '' } : { key: e.slice(0, k), value: e.slice(k + 1) });
  }
  for (const m of c.Mounts ?? []) {
    if (m.Type === 'volume' && m.Name && /^[0-9a-f]{64}$/.test(m.Name)) {
      // By its long name it goes to the new container like any other volume: a database
      // started without -v keeps its data there.
      notes.push(
        tr(
          `Том ${m.Destination} без имени: новый контейнер получит его же, данные сохранятся`,
          `Volume ${m.Destination} has no name: the new container gets the same one, the data stays`,
        ),
      );
    }
    if (m.Type === 'volume' || m.Type === 'bind')
      spec.volumes.push({
        source: m.Type === 'volume' ? (m.Name ?? m.Source) : m.Source,
        target: m.Destination,
        ro: !m.RW,
      });
  }
  const net = c.HostConfig.NetworkMode ?? '';
  if (net && net !== 'default' && net !== 'bridge') spec.network = net;
  const main = net && net !== 'default' ? net : 'bridge';
  const moreNetworks = Object.keys(c.NetworkSettings?.Networks ?? {}).filter(
    (n) => n !== main && RE_VOLNAME.test(n),
  );
  if (moreNetworks.length)
    notes.push(
      tr(
        `Новый контейнер будет снова подключён к сетям: ${moreNetworks.join(', ')}`,
        `The new container will be reconnected to: ${moreNetworks.join(', ')}`,
      ),
    );
  if (c.HostConfig.NanoCpus) spec.cpus = String(c.HostConfig.NanoCpus / 1e9);
  if (c.HostConfig.Memory) spec.memory = `${Math.round(c.HostConfig.Memory / 1048576)}m`;
  const ownEntry = !same(c.Config.Entrypoint, ic.Entrypoint);
  const entry = c.Config.Entrypoint ?? [];
  // --entrypoint takes one word: the rest goes in front of the command.
  if (ownEntry) spec.command = [...entry.slice(1), ...(c.Config.Cmd ?? [])].map(shWord).join(' ');
  else if (!same(c.Config.Cmd, ic.Cmd)) spec.command = (c.Config.Cmd ?? []).map(shWord).join(' ');
  const extra: string[] = [];
  if (ownEntry) extra.push('--entrypoint', entry[0] ?? '');
  if (c.Config.WorkingDir && c.Config.WorkingDir !== (ic.WorkingDir ?? ''))
    extra.push('-w', c.Config.WorkingDir);
  if (c.Config.User && c.Config.User !== (ic.User ?? '')) extra.push('-u', c.Config.User);
  for (const cap of c.HostConfig.CapAdd ?? []) extra.push('--cap-add', cap);
  if (c.HostConfig.Privileged) extra.push('--privileged');
  for (const [k, v] of Object.entries(c.HostConfig.Sysctls ?? {}))
    extra.push('--sysctl', `${k}=${v}`);
  for (const h of c.HostConfig.ExtraHosts ?? []) extra.push('--add-host', h);
  const compose = c.Config.Labels?.['com.docker.compose.project'];
  const lost = restOfSettings(c, ic, main, extra);
  if (lost.length)
    notes.push(
      tr(
        `Не перенесётся, добавьте сами: ${lost.join(', ')}`,
        `Not carried over, add it yourself: ${lost.join(', ')}`,
      ),
    );
  spec.extra = extra.map(shWord).join(' ');
  return { spec, current: spec.name, compose, notes, lost, moreNetworks };
}

/**
 * Replaces a container with a new one from `spec`: the old one is renamed and
 * stopped first, removed only when the new one runs; otherwise it comes back.
 * Named volumes and bind mounts keep their data.
 */
export async function recreateContainer(
  server: Server,
  current: string,
  spec: RunSpec,
  onProgress?: (p: JobProgress) => void,
  moreNetworks: string[] = [],
): Promise<RunResult> {
  const res = await recreateOnly(server, current, spec, onProgress);
  const nets = moreNetworks.filter((n) => RE_VOLNAME.test(n) && n !== spec.network);
  if (!res.ok || !nets.length) return res;
  const name = shq(spec.name.trim() || current);
  const r = await runShell(
    server,
    nets
      .map((n) => `docker network connect ${shq(n)} ${name} 2>&1 || echo "__NETFAIL__ ${n}"`)
      .join('\n'),
    { root: true },
  );
  const failed = r.stdout.match(/__NETFAIL__ \S+/g)?.map((x) => x.slice(12)) ?? [];
  if (failed.length)
    res.log = [
      res.log,
      tr(
        `Не удалось подключить к сетям: ${failed.join(', ')}`,
        `Could not connect to networks: ${failed.join(', ')}`,
      ),
      r.stdout.replace(/__NETFAIL__.*\n?/g, '').trim(),
    ]
      .filter(Boolean)
      .join('\n');
  return res;
}

async function recreateOnly(
  server: Server,
  current: string,
  spec: RunSpec,
  onProgress?: (p: JobProgress) => void,
): Promise<RunResult> {
  const errs = validateSpec(spec);
  if (errs.length) throw new Error(errs.join('\n'));
  if (!/^[\w.-]+$/.test(current))
    throw new Error(tr('Некорректный контейнер', 'Invalid container'));
  const p = (await ensurePlatform(server)) ?? undefined;
  if (isWindows(p))
    throw new Error(
      tr('Пересоздание пока только на Linux-серверах', 'Re-creating is Linux-only for now'),
    );
  const image = spec.image.trim();
  const title = tr(`Пересоздание ${current}`, `Re-create ${current}`);
  const pull = await runJob(server, title, pullScript(image), onProgress, { maxMinutes: 20 });
  if (pull.rc !== 0) return { ok: false, log: pull.lines.join('\n') };
  const viaApi = await logged(server, title, () =>
    viaAgent(server, ['docker', 'recreate', current, agentSpec(spec)]),
  );
  if (viaApi) return viaApi;
  const old = shq(current);
  const bak = shq(`${current}-sm-old`);
  const run = ['docker', ...runArgs(spec)].map(shWord).join(' ');
  const script = [
    `echo "==> ${tr('Остановка старого контейнера', 'Stopping the old container')}"`,
    `docker rm -f ${bak} >/dev/null 2>&1`,
    `docker rename ${old} ${bak} || exit 1`,
    `docker stop ${bak} >/dev/null || { docker rename ${bak} ${old}; exit 1; }`,
    `echo "==> ${tr('Запуск нового', 'Starting the new one')}"`,
    'restore() {',
    `  echo "==> ${tr('Возвращаю старый контейнер', 'Restoring the old container')}"`,
    `  [ -n "$CID" ] && docker rm -f "$CID" >/dev/null 2>&1`,
    `  docker rename ${bak} ${old} && docker start ${old} >/dev/null`,
    '  exit 1',
    '}',
    `CID=$(${run} 2>&1) || { echo "$CID"; CID=; restore; }`,
    'echo "__CID__$CID"',
    'sleep 3',
    `ST=$(docker inspect -f '{{.State.Status}}' "$CID" 2>/dev/null)`,
    'echo "__STATE__$ST"',
    `[ "$ST" = running ] || { docker logs --tail 30 "$CID" 2>&1; restore; }`,
    `docker rm ${bak} >/dev/null`,
  ].join('\n');
  const job = await runJob(server, title, script, onProgress, { maxMinutes: 20 });
  const res = parseRunOutput(job.lines);
  if (!res.ok && !res.log) res.log = job.lines.join('\n');
  return res;
}

// ---------- one-off script ----------

export type ScriptRun = { rc: number; out: string; ms: number };

export const SCRIPT_TIMEOUT_SEC = 600;

/** Command that pipes `script` into a throwaway container's shell. */
export function scriptCommand(o: {
  image: string;
  script: string;
  shell: 'sh' | 'bash';
  volumes?: VolumeMap[];
  network?: string;
  env?: EnvVar[];
}) {
  const args = ['run', '--rm', '-i'];
  for (const v of o.volumes ?? []) args.push('-v', `${v.source}:${v.target}${v.ro ? ':ro' : ''}`);
  for (const e of o.env ?? []) args.push('-e', `${e.key}=${e.value}`);
  if (o.network) args.push('--network', o.network);
  args.push(o.image.trim(), o.shell, '-s');
  return `printf %s ${base64Encode(o.script)} | base64 -d | timeout ${SCRIPT_TIMEOUT_SEC} docker ${args.map(shWord).join(' ')} 2>&1; echo "__RC__$?"`;
}

export async function runScriptContainer(
  server: Server,
  o: Parameters<typeof scriptCommand>[0],
): Promise<ScriptRun> {
  if (!RE_IMAGE.test(o.image.trim())) throw new Error(tr('Укажите образ', 'Enter an image'));
  const p = (await ensurePlatform(server)) ?? undefined;
  if (isWindows(p))
    throw new Error(
      tr('Скрипты в контейнере пока только на Linux', 'Container scripts are Linux-only for now'),
    );
  return logged(
    server,
    tr(`Скрипт в ${o.image}`, `Script in ${o.image}`),
    async () => {
      const t = Date.now();
      const r = await runShell(server, scriptCommand(o), { root: true });
      const stdout = r.stdout.replace(/\r/g, '');
      const rc = Number(stdout.match(/__RC__(\d+)\s*$/)?.[1] ?? 1);
      const out = stdout.replace(/__RC__\d+\s*$/, '');
      return {
        rc,
        out: out.length > 200_000 ? `…${out.slice(-200_000)}` : out,
        ms: Date.now() - t,
      };
    },
    o.script.slice(0, 200),
  );
}

// ---------- new compose project ----------

export const STACKS_DIR = '/opt/stacks';
const RE_PROJECT = /^[a-z0-9][a-z0-9_-]{0,62}$/;

export const COMPOSE_EXAMPLE = `services:
  web:
    image: nginx:alpine
    ports:
      - "8080:80"
    volumes:
      - ./html:/usr/share/nginx/html:ro
    restart: unless-stopped
`;

function composeFiles(name: string, yaml: string) {
  if (!RE_PROJECT.test(name))
    throw new Error(
      tr(
        'Имя проекта: строчные латинские буквы, цифры, _ и -',
        'Project name: lowercase letters, digits, _ and -',
      ),
    );
  if (!yaml.trim()) throw new Error(tr('Пустой docker-compose.yml', 'Empty docker-compose.yml'));
  const dir = `${STACKS_DIR}/${name}`;
  return { dir, file: `${dir}/compose.yaml` };
}

/** Writes the file to a temp dir and runs `docker compose config`: errors or ''. */
export async function checkCompose(server: Server, name: string, yaml: string) {
  composeFiles(name, yaml);
  const r = await runShell(
    server,
    [
      'T=$(mktemp -d)',
      `printf %s ${base64Encode(yaml)} | base64 -d > "$T/compose.yaml"`,
      `docker compose -p ${shq(name)} -f "$T/compose.yaml" config -q 2>&1; RC=$?`,
      'rm -rf "$T"',
      'echo "__RC__$RC"',
    ].join('\n'),
    { root: true },
  );
  const rc = Number(r.stdout.match(/__RC__(\d+)/)?.[1] ?? 1);
  const out = r.stdout.replace(/__RC__\d+\s*$/, '').trim();
  if (rc !== 0)
    return (
      out ||
      r.stderr.trim() ||
      tr('docker compose не принял файл', 'docker compose rejected the file')
    );
  return '';
}

/** Creates /opt/stacks/<name>/compose.yaml and runs `up -d`. Refuses to overwrite. */
export async function createComposeProject(
  server: Server,
  name: string,
  yaml: string,
  onProgress?: (p: JobProgress) => void,
) {
  const { dir, file } = composeFiles(name, yaml);
  const script = [
    `if [ -e ${shq(file)} ] || [ -e ${shq(`${dir}/docker-compose.yml`)} ]; then echo "${tr('Проект уже есть', 'Project already exists')}: ${dir}"; exit 1; fi`,
    `mkdir -p ${shq(dir)}`,
    `printf %s ${base64Encode(yaml)} | base64 -d > ${shq(file)}`,
    `chmod 600 ${shq(file)}`,
    `cd ${shq(dir)} || exit 1`,
    `echo "==> ${tr('Загрузка образов', 'Pulling images')}"`,
    'docker compose pull -q 2>&1 | tail -n 5',
    `echo "==> ${tr('Запуск', 'Starting')}"`,
    'docker compose up -d 2>&1 || exit 1',
    'docker compose ps --format "{{.Service}}: {{.State}}" 2>/dev/null',
  ].join('\n');
  const job = await runJob(server, tr(`Compose: ${name}`, `Compose: ${name}`), script, onProgress, {
    maxMinutes: 30,
  });
  return { ok: job.rc === 0, dir, log: job.lines.join('\n') };
}

// ---------- registries ----------

export const REGISTRIES = [
  { host: 'docker.io', label: 'Docker Hub' },
  { host: 'ghcr.io', label: 'GitHub (ghcr.io)' },
  { host: 'registry.gitlab.com', label: 'GitLab' },
];

const RE_REGISTRY = /^[a-z0-9.-]+(:\d+)?(\/[\w.-]+)*$/i;

/** Registries docker on the server (as root) is logged in to. */
export const LOGINS_COMMAND = `C="\${DOCKER_CONFIG:-$HOME/.docker}/config.json"; [ -f "$C" ] && cat "$C"; echo; echo __LOGINS_OK__`;

const WIN_PS_HEAD =
  "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $OutputEncoding=[Text.Encoding]::UTF8; $ProgressPreference='SilentlyContinue'";

/** Registries the server is logged in to: sh on Unix, PowerShell on Windows. */
export function loginsCommand(p?: ServerPlatform) {
  return isWindows(p)
    ? psCommand(
        [
          WIN_PS_HEAD,
          "$c = if ($env:DOCKER_CONFIG) { Join-Path $env:DOCKER_CONFIG 'config.json' } else { Join-Path $env:USERPROFILE '.docker\\config.json' }",
          'if (Test-Path $c) { Get-Content -Raw $c }',
          "''",
          "'__LOGINS_OK__'",
        ].join('\n'),
      )
    : LOGINS_COMMAND;
}

export function parseLogins(stdout: string): string[] {
  if (!stdout.includes('__LOGINS_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server did not answer'));
  const json = stdout.split('__LOGINS_OK__')[0].trim();
  if (!json) return [];
  try {
    const cfg = JSON.parse(json) as { auths?: Record<string, unknown> };
    return Object.keys(cfg.auths ?? {})
      .map((h) => h.replace(/^https?:\/\//, '').replace(/\/v1\/?$/, ''))
      .map((h) => (h === 'index.docker.io' ? 'docker.io' : h))
      .sort();
  } catch {
    return [];
  }
}

/** `docker login` with the password on stdin (never on the command line). */
export function registryLogin(server: Server, registry: string, user: string, password: string) {
  const reg = registry.trim() || 'docker.io';
  if (!RE_REGISTRY.test(reg))
    throw new Error(tr('Некорректный адрес реестра', 'Invalid registry address'));
  if (!user.trim() || !password)
    throw new Error(tr('Нужны логин и пароль/токен', 'Login and password/token are required'));
  return logged(server, tr(`Вход в ${reg}`, `Log in to ${reg}`), async () => {
    const win = isWindows((await ensurePlatform(server)) ?? undefined);
    // The password travels base64-encoded and reaches docker on stdin only.
    const r = await runShell(
      server,
      win
        ? psCommand(
            `${WIN_PS_HEAD}; [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${base64Encode(password)}')) | & docker login ${reg === 'docker.io' ? '' : psq(reg)} -u ${psq(user.trim())} --password-stdin 2>&1 | ForEach-Object { "$_" }; "__RC__$LASTEXITCODE"`,
          )
        : `printf %s ${base64Encode(password)} | base64 -d | docker login ${reg === 'docker.io' ? '' : shq(reg)} -u ${shq(user.trim())} --password-stdin 2>&1; echo "__RC__$?"`,
      { root: true },
    );
    const rc = Number(r.stdout.match(/__RC__(\d+)/)?.[1] ?? 1);
    if (rc !== 0)
      throw new Error(
        r.stdout
          .replace(/\r/g, '')
          .replace(/__RC__\d+\s*$/, '')
          .trim()
          .split('\n')
          .filter((l) => !/^WARNING/i.test(l))
          .slice(-3)
          .join('\n') || tr('Вход не удался', 'Login failed'),
      );
  });
}

export function registryLogout(server: Server, registry: string) {
  if (!RE_REGISTRY.test(registry))
    throw new Error(tr('Некорректный адрес реестра', 'Invalid registry address'));
  return logged(server, tr(`Выход из ${registry}`, `Log out of ${registry}`), async () => {
    const win = isWindows((await ensurePlatform(server)) ?? undefined);
    return runShell(
      server,
      win
        ? psCommand(
            `${WIN_PS_HEAD}; & docker logout ${registry === 'docker.io' ? '' : psq(registry)} 2>&1 | ForEach-Object { "$_" }`,
          )
        : `docker logout ${registry === 'docker.io' ? '' : shq(registry)} 2>&1`,
      { root: true },
    );
  });
}

// ---------- a new container next to existing ones ----------

/** Containers and named volumes on the server: "ctr=name", "use=volume container", "vol=volume". */
export const USED_NAMES_COMMAND = String.raw`if command -v docker >/dev/null 2>&1; then
  docker ps -a --format '{{.Names}}' 2>/dev/null | while read -r n; do
    echo "ctr=$n"
    docker inspect -f '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}}{{"\n"}}{{end}}{{end}}' "$n" 2>/dev/null | sed "/^$/d; s|$| $n|; s|^|use=|"
  done
  docker volume ls -q 2>/dev/null | sed 's/^/vol=/'
fi
echo __USED_OK__`;

export type UsedNames = {
  containers: Set<string>;
  /** Named volume → containers that mount it. */
  volumeUsers: Map<string, string[]>;
  volumes: Set<string>;
};

export function parseUsedNames(stdout: string): UsedNames {
  if (!stdout.includes('__USED_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server did not answer'));
  const containers = new Set<string>();
  const volumeUsers = new Map<string, string[]>();
  const volumes = new Set<string>();
  for (const line of stdout.split('\n')) {
    const l = line.trim();
    if (l.startsWith('ctr=')) containers.add(l.slice(4));
    else if (l.startsWith('vol=')) volumes.add(l.slice(4));
    else if (l.startsWith('use=')) {
      const [v, c] = l.slice(4).split(' ');
      if (v && c) volumeUsers.set(v, [...(volumeUsers.get(v) ?? []), c]);
    }
  }
  return { containers, volumeUsers, volumes };
}

/** A named volume (not a host folder). */
export const isNamedVolume = (src: string) =>
  !!src && !/^[/~.]/.test(src) && !/^[A-Za-z]:[\\/]/.test(src);

export type NameClash = {
  /** The container name is taken. */
  name: boolean;
  /** Named volumes another container already mounts: two of them on the same files. */
  shared: { volume: string; by: string[] }[];
  /** Named volumes left from an old container: the new one starts with that data. */
  leftover: string[];
};

export function nameClash(spec: RunSpec, used: UsedNames): NameClash {
  const named = spec.volumes.map((v) => v.source).filter(isNamedVolume);
  return {
    name: used.containers.has(spec.name),
    shared: named
      .filter((v) => used.volumeUsers.has(v))
      .map((v) => ({ volume: v, by: used.volumeUsers.get(v)! })),
    leftover: named.filter((v) => used.volumes.has(v) && !used.volumeUsers.has(v)),
  };
}

/** The same spec under a free name, with its own fresh named volumes (name-2, volume-2…). */
export function withFreeNames(spec: RunSpec, used: UsedNames): RunSpec {
  const taken = (n: string) =>
    used.containers.has(n) || used.volumes.has(n) || used.volumeUsers.has(n);
  let k = 2;
  while (
    used.containers.has(`${spec.name}-${k}`) ||
    spec.volumes.some((v) => isNamedVolume(v.source) && taken(`${v.source}-${k}`))
  )
    k++;
  return {
    ...spec,
    name: `${spec.name}-${k}`,
    volumes: spec.volumes.map((v) =>
      isNamedVolume(v.source) && taken(v.source) ? { ...v, source: `${v.source}-${k}` } : v,
    ),
  };
}
