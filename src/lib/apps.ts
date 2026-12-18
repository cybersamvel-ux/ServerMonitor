/**
 * Projects: the user's own app (Node, Python, Go, any binary) run as a systemd service
 * on a port. Everything we create carries our marker, so the list shows only these:
 *
 *   /etc/systemd/system/sm-app-NAME.service   unit, first line "# ServerMonitor app: <base64 JSON>"
 *   /etc/servermonitor/apps/NAME.sh           start script (PATH for nvm/bun/cargo, cd, exec)
 *   /etc/servermonitor/apps/NAME.env          variables, root-only (0600)
 */
import { logged } from './action-log';
import { base64Decode, base64Encode, runShell, shq } from './agent';
import { tr } from './i18n';
import { runJob, type JobProgress } from './jobs';
import type { Server } from './servers';

export const APPS_DIR = '/etc/servermonitor/apps';

export type RestartPolicy = 'always' | 'on-failure' | 'no';

export type AppSpec = {
  name: string;
  /** Project folder: the command runs there. */
  dir: string;
  /** What starts it, e.g. "npm start", "node server.js", "./app". */
  cmd: string;
  /** Linux user it runs as. */
  user: string;
  /** The port it listens on (given to it as $PORT); 0 = none. */
  port: number;
  restart: RestartPolicy;
  /** Memory limit in MB; 0 = none. */
  memMb: number;
};

export type AppState = {
  spec: AppSpec;
  unit: string;
  /** systemd ActiveState: active, inactive, failed, activating… */
  active: string;
  sub: string;
  enabled: boolean;
  pid: number;
  restarts: number;
  /** Since when it runs (ms), 0 if not running. */
  since: number;
  memBytes: number;
};

const RE_NAME = /^[a-z0-9][a-z0-9-]{0,30}$/;
const RE_USER = /^[a-z_][a-z0-9_.-]{0,31}\$?$/i;
const RE_DIR = /^\/[^\0\n'"`$\\]{0,250}$/;
const RE_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const validAppName = (s: string) => RE_NAME.test(s);
export const validAppUser = (s: string) => RE_USER.test(s);
export const validAppDir = (s: string) => RE_DIR.test(s) && !/(^|\/)\.\.(\/|$)/.test(s);

/** "KEY=value" lines → pairs; comments and blank lines are skipped. Bad lines → error text. */
export function parseEnvText(text: string): { env: [string, string][]; bad: string[] } {
  const env: [string, string][] = [];
  const bad: string[] = [];
  for (const raw of text.replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    const key =
      i > 0
        ? line
            .slice(0, i)
            .trim()
            .replace(/^export\s+/, '')
        : '';
    if (!RE_ENV_KEY.test(key)) {
      bad.push(line);
      continue;
    }
    let value = line.slice(i + 1).trim();
    if (/^(["']).*\1$/.test(value) && value.length >= 2) value = value.slice(1, -1);
    env.push([key, value]);
  }
  return { env, bad };
}

/**
 * systemd EnvironmentFile: one KEY=VALUE per line, the value in double quotes with \, "
 * and $ escaped is read back literally. Newlines can't be stored: they become spaces.
 */
export function envFileText(env: [string, string][], port: number) {
  const q = (v: string) =>
    `"${v
      .replace(/[\r\n]+/g, ' ')
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\$/g, '\\$')}"`;
  const lines = env.filter(([k]) => k !== 'PORT' || !port).map(([k, v]) => `${k}=${q(v)}`);
  if (port) lines.unshift(`PORT=${port}`);
  return `${lines.join('\n')}\n`;
}

/** The env file back as text for the editor (quotes and escapes removed). */
export function envFileToText(file: string) {
  return file
    .replace(/\r/g, '')
    .split('\n')
    .filter((l) => l.trim() && !l.startsWith('#'))
    .map((l) => {
      const i = l.indexOf('=');
      if (i < 0) return l;
      let v = l.slice(i + 1);
      if (/^".*"$/.test(v)) v = v.slice(1, -1).replace(/\\(["\\$])/g, '$1');
      else if (/^'.*'$/.test(v)) v = v.slice(1, -1);
      return `${l.slice(0, i)}=${v}`;
    })
    .join('\n');
}

export function checkSpec(s: AppSpec): string | null {
  if (!validAppName(s.name))
    return tr(
      'Имя: латиница в нижнем регистре, цифры и дефис, до 31 символа',
      'Name: lowercase letters, digits and dashes, up to 31 characters',
    );
  if (!validAppDir(s.dir)) return tr('Проверьте папку проекта', 'Check the project folder');
  if (!s.cmd.trim()) return tr('Укажите команду запуска', 'Enter the start command');
  if (/[\n\r\0]/.test(s.cmd)) return tr('Команда — одна строка', 'The command must be one line');
  if (!validAppUser(s.user)) return tr('Проверьте пользователя', 'Check the user');
  if (s.port && !(s.port >= 1 && s.port <= 65535)) return tr('Некорректный порт', 'Invalid port');
  return null;
}

/** Start script: a PATH that finds node/bun/deno/cargo/go installed per user, then exec. */
export function startScript(s: AppSpec) {
  return `#!/bin/sh
# ServerMonitor app ${s.name}: started by sm-app-${s.name}.service
H=$(getent passwd ${shq(s.user)} | cut -d: -f6); [ -n "$H" ] || H=/root
N=$(ls -d "$H"/.nvm/versions/node/*/bin 2>/dev/null | sort -V | tail -n 1)
[ -d /opt/sm-lang/java/current ] && export JAVA_HOME=/opt/sm-lang/java/current
[ -x /opt/sm-lang/dotnet/dotnet ] && export DOTNET_ROOT=/opt/sm-lang/dotnet DOTNET_CLI_TELEMETRY_OPTOUT=1
export HOME="$H" PATH="$N:$H/.local/bin:$H/.bun/bin:$H/.deno/bin:$H/.cargo/bin:$H/go/bin:/opt/sm-lang/node/current/bin:/opt/sm-lang/go/current/bin:/opt/sm-lang/java/current/bin:/usr/local/go/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
cd ${shq(s.dir)} || exit 1
exec ${s.cmd}
`;
}

export function unitText(s: AppSpec) {
  const spec = base64Encode(JSON.stringify(s));
  return `# ServerMonitor app: ${spec}
[Unit]
Description=${s.name} (ServerMonitor project)
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
User=${s.user}
WorkingDirectory=${s.dir}
EnvironmentFile=-${APPS_DIR}/${s.name}.env
ExecStart=/bin/sh ${APPS_DIR}/${s.name}.sh
Restart=${s.restart}
RestartSec=3
KillMode=mixed
TimeoutStopSec=20
${s.memMb > 0 ? `MemoryMax=${s.memMb}M\n` : ''}SyslogIdentifier=${s.name}

[Install]
WantedBy=multi-user.target
`;
}

export const unitName = (name: string) => `sm-app-${name}.service`;

export const APPS_COMMAND = String.raw`export LC_ALL=C
[ -d /run/systemd/system ] || { echo __NO_SYSTEMD__; exit 0; }
for f in /etc/systemd/system/sm-app-*.service; do
  [ -f "$f" ] || continue
  u=$(basename "$f")
  echo "== $u"
  sed -n '1s/^# ServerMonitor app: //p' "$f"
  systemctl show "$u" -p ActiveState -p SubState -p UnitFileState -p MainPID -p NRestarts -p ExecMainStartTimestampMonotonic -p MemoryCurrent 2>/dev/null
done
echo "uptime_us=$(awk '{printf "%d", $1 * 1000000}' /proc/uptime)"
echo __APPS_OK__`;

export type AppsData = { apps: AppState[]; systemd: boolean };

export function parseApps(raw: string, now = Date.now()): AppsData {
  const stdout = raw.replace(/\r/g, '');
  if (stdout.includes('__NO_SYSTEMD__')) return { apps: [], systemd: false };
  if (!stdout.includes('__APPS_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server did not answer'));
  const uptimeUs = Number(stdout.match(/^uptime_us=(\d+)/m)?.[1] ?? 0);
  const apps: AppState[] = [];
  for (const block of stdout.split(/^== /m).slice(1)) {
    const lines = block.split('\n');
    const unit = lines[0].trim();
    let spec: AppSpec | null = null;
    try {
      spec = JSON.parse(base64Decode(lines[1].trim())) as AppSpec;
    } catch {
      spec = null;
    }
    if (!spec || !validAppName(spec.name)) continue;
    const kv: Record<string, string> = {};
    for (const l of lines.slice(2)) {
      const i = l.indexOf('=');
      if (i > 0) kv[l.slice(0, i)] = l.slice(i + 1).trim();
    }
    const started = Number(kv.ExecMainStartTimestampMonotonic ?? 0);
    const active = kv.ActiveState ?? 'inactive';
    apps.push({
      spec,
      unit,
      active,
      sub: kv.SubState ?? '',
      enabled: kv.UnitFileState === 'enabled',
      pid: Number(kv.MainPID ?? 0) || 0,
      restarts: Number(kv.NRestarts ?? 0) || 0,
      since:
        active === 'active' && started > 0 && uptimeUs >= started
          ? now - Math.round((uptimeUs - started) / 1000)
          : 0,
      memBytes: /^\d+$/.test(kv.MemoryCurrent ?? '') ? Number(kv.MemoryCurrent) : 0,
    });
  }
  apps.sort((a, b) => a.spec.name.localeCompare(b.spec.name));
  return { apps, systemd: true };
}

/** Facts the form needs: who owns the folder, what's in it, ports in use. */
export function inspectDirCommand(dir: string) {
  return String.raw`D=${shq(dir)}
if [ -d "$D" ]; then echo dir=1; echo "owner=$(stat -c %U "$D" 2>/dev/null)"; else echo dir=0; fi
for f in package.json bun.lockb deno.json requirements.txt pyproject.toml manage.py main.py app.py go.mod Cargo.toml Gemfile composer.json; do [ -e "$D/$f" ] && echo "has=$f"; done
[ -f "$D/package.json" ] && sed -n 's/^[[:space:]]*"\(start\|dev\|build\|serve\)"[[:space:]]*:.*/script=\1/p' "$D/package.json"
echo __DIR_OK__`;
}

export type DirInfo = { exists: boolean; owner: string; has: string[]; scripts: string[] };

export function parseDirInfo(raw: string): DirInfo {
  const s = raw.replace(/\r/g, '');
  if (!s.includes('__DIR_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server did not answer'));
  return {
    exists: /^dir=1$/m.test(s),
    owner: s.match(/^owner=(\S+)/m)?.[1] ?? '',
    has: [...s.matchAll(/^has=(\S+)/gm)].map((m) => m[1]),
    scripts: [...s.matchAll(/^script=(\S+)/gm)].map((m) => m[1]),
  };
}

/** Command suggestions for what is in the folder. */
export function suggestCommands(info: DirInfo | null): string[] {
  const has = new Set(info?.has ?? []);
  const out: string[] = [];
  if (has.has('package.json')) {
    const run = has.has('bun.lockb') ? 'bun run' : 'npm run';
    if (info?.scripts.includes('start'))
      out.push(has.has('bun.lockb') ? 'bun run start' : 'npm start');
    for (const s of ['serve', 'dev']) if (info?.scripts.includes(s)) out.push(`${run} ${s}`);
    out.push('node server.js', 'node index.js');
  }
  if (has.has('deno.json')) out.push('deno task start');
  if (has.has('manage.py'))
    out.push(
      'gunicorn -b 127.0.0.1:$PORT config.wsgi',
      'python3 manage.py runserver 127.0.0.1:$PORT',
    );
  if (
    has.has('requirements.txt') ||
    has.has('pyproject.toml') ||
    has.has('main.py') ||
    has.has('app.py')
  )
    out.push(
      '.venv/bin/uvicorn main:app --host 127.0.0.1 --port $PORT',
      '.venv/bin/gunicorn -b 127.0.0.1:$PORT app:app',
      'python3 app.py',
    );
  if (has.has('go.mod')) out.push('./app');
  if (has.has('Cargo.toml')) out.push('./target/release/app');
  if (has.has('Gemfile')) out.push('bundle exec rails server -b 127.0.0.1 -p $PORT');
  if (!out.length) out.push('npm start', 'node server.js', 'python3 app.py', './app');
  return [...new Set(out)];
}

/**
 * Writes the project and (re)starts it. `setup`: commands run once as the user in the
 * folder first (npm ci, pip install…); `env`: null keeps the current variables.
 */
export function saveAppScript(
  s: AppSpec,
  o: { env: [string, string][] | null; setup?: string; isNew: boolean },
) {
  const U = unitName(s.name);
  const fail = (ru: string, en: string) => `{ echo "${tr(ru, en)}"; exit 1; }`;
  const lines = [
    'export LC_ALL=C',
    `[ -d /run/systemd/system ] || ${fail('Проекты работают через systemd, а его на сервере нет', 'Projects run under systemd, which this server lacks')}`,
    `id -u ${shq(s.user)} >/dev/null 2>&1 || ${fail(`Нет пользователя ${s.user}`, `No user ${s.user}`)}`,
    `[ -d ${shq(s.dir)} ] || ${fail(`Нет папки ${s.dir}`, `No folder ${s.dir}`)}`,
    o.isNew
      ? `[ -e /etc/systemd/system/${U} ] && ${fail('Проект с таким именем уже есть', 'A project with this name already exists')}`
      : `[ -e /etc/systemd/system/${U} ] || ${fail('Проект не найден', 'Project not found')}`,
  ];
  if (s.port)
    lines.push(
      // Someone else on the port: the app would fail to bind. Our own process is fine.
      `OWN=$(systemctl show ${U} -p MainPID --value 2>/dev/null)`,
      `PIDS=$(ss -Hltnp "sport = :${s.port}" 2>/dev/null | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u)`,
      `for p in $PIDS; do [ "$p" = "$OWN" ] && continue; c=$(sed -n 's#.*/\\([^/]*\\.service\\)$#\\1#p' /proc/$p/cgroup 2>/dev/null | tail -n 1); [ "$c" = ${shq(U)} ] && continue; echo "${tr('Порт', 'Port')} ${s.port} ${tr('уже занят', 'is already taken')}: $(ps -o comm= -p $p 2>/dev/null) ($c)"; exit 1; done`,
    );
  lines.push(
    // Readable to the app user (it runs the start script); the env files are 0600.
    `mkdir -p ${APPS_DIR} && chmod 755 ${APPS_DIR}`,
  );
  if (o.setup?.trim())
    lines.push(
      `echo "==> ${tr('Подготовка', 'Setup')}: ${o.setup
        .trim()
        .split('\n')[0]
        .replace(/["\\$`]/g, '')}"`,
      `printf %s ${base64Encode(o.setup.trim())} | base64 -d > /tmp/sm-app-setup.$$`,
      `H=$(getent passwd ${shq(s.user)} | cut -d: -f6)`,
      `N=$(ls -d "$H"/.nvm/versions/node/*/bin 2>/dev/null | sort -V | tail -n 1)`,
      `chmod 644 /tmp/sm-app-setup.$$`,
      // The setup's own exit code, past the pipe into tail.
      `{ runuser -u ${shq(s.user)} -- env HOME="$H" PATH="$N:$H/.local/bin:$H/.bun/bin:$H/.deno/bin:$H/.cargo/bin:$H/go/bin:/usr/local/go/bin:/usr/local/bin:/usr/bin:/bin" sh -e -c 'cd "$1" && . "$2"' sh ${shq(s.dir)} /tmp/sm-app-setup.$$ 2>&1; echo "__SETUP_RC__$?"; } | tail -n 40 > /tmp/sm-app-setup.$$.log`,
      `grep -v '^__SETUP_RC__' /tmp/sm-app-setup.$$.log; RC=$(sed -n 's/^__SETUP_RC__//p' /tmp/sm-app-setup.$$.log); rm -f /tmp/sm-app-setup.$$ /tmp/sm-app-setup.$$.log`,
      `[ "$RC" = 0 ] || ${fail('Подготовка завершилась с ошибкой — проект не запускаю', 'Setup failed — not starting the project')}`,
    );
  if (o.env)
    lines.push(
      `umask 077; printf %s ${base64Encode(envFileText(o.env, s.port))} | base64 -d > ${APPS_DIR}/${s.name}.env`,
    );
  else if (s.port)
    // Keep the variables, but PORT follows the form.
    lines.push(
      `F=${APPS_DIR}/${s.name}.env; touch "$F"; chmod 600 "$F"; grep -v '^PORT=' "$F" > "$F.new"; { echo "PORT=${s.port}"; cat "$F.new"; } > "$F"; rm -f "$F.new"`,
    );
  lines.push(
    `printf %s ${base64Encode(startScript(s))} | base64 -d > ${APPS_DIR}/${s.name}.sh && chmod 755 ${APPS_DIR}/${s.name}.sh`,
    `printf %s ${base64Encode(unitText(s))} | base64 -d > /etc/systemd/system/${U}`,
    'systemctl daemon-reload',
    `systemctl enable ${U} >/dev/null 2>&1`,
    `echo "==> ${tr('Запуск', 'Starting')}"`,
    `systemctl restart ${U} 2>&1`,
    // Give it a moment: a crash on start shows as failed / activating (auto-restart).
    'sleep 4',
    `ST=$(systemctl show ${U} -p ActiveState --value); SUB=$(systemctl show ${U} -p SubState --value)`,
    `if [ "$ST" != active ] || [ "$SUB" != running ]; then echo "${tr('Проект не запустился', 'The project did not start')} ($ST/$SUB):"; journalctl -u ${U} -n 15 --no-pager -o cat 2>/dev/null; exit 1; fi`,
  );
  if (s.port)
    lines.push(
      `ok=0; for i in 1 2 3 4 5 6 7 8; do ss -Hltn "sport = :${s.port}" 2>/dev/null | grep -q . && { ok=1; break; }; sleep 1; done`,
      `[ $ok = 1 ] || echo "${tr(`Работает, но порт ${s.port} пока никто не слушает — проверьте, что приложение берёт порт из $PORT`, `Running, but nothing listens on port ${s.port} yet — check that the app reads the port from $PORT`)}"`,
    );
  lines.push('echo __APP_OK__');
  return lines.join('\n');
}

export async function saveApp(
  server: Server,
  s: AppSpec,
  o: { env: [string, string][] | null; setup?: string; isNew: boolean },
  onProgress?: (p: JobProgress) => void,
) {
  const err = checkSpec(s);
  if (err) throw new Error(err);
  const job = await runJob(
    server,
    tr(`Проект ${s.name}`, `Project ${s.name}`),
    saveAppScript(s, o),
    onProgress,
    { maxMinutes: 30 },
  );
  if (job.rc !== 0 || !job.lines.some((l) => l.includes('__APP_OK__')))
    throw new Error(
      job.lines
        .filter((l) => !l.startsWith('==> ') && !l.startsWith('__'))
        .slice(-12)
        .join('\n') || tr('Не получилось', "Didn't work"),
    );
  return job;
}

export type AppAction = 'start' | 'stop' | 'restart';

export function appAction(server: Server, name: string, action: AppAction) {
  if (!validAppName(name)) throw new Error('bad name');
  const label = {
    start: tr(`Проект ${name} запущен`, `Project ${name} started`),
    stop: tr(`Проект ${name} остановлен`, `Project ${name} stopped`),
    restart: tr(`Проект ${name} перезапущен`, `Project ${name} restarted`),
  }[action];
  return logged(server, label, async () => {
    const U = unitName(name);
    const r = await runShell(
      server,
      `systemctl ${action} ${U} 2>&1 && ${action === 'stop' ? 'true' : `sleep 2; [ "$(systemctl show ${U} -p ActiveState --value)" = active ] || { journalctl -u ${U} -n 10 --no-pager -o cat; exit 1; }`} && echo __OK__`,
      { root: true },
    );
    if (!r.stdout.includes('__OK__'))
      throw new Error(r.stdout.trim().split('\n').slice(-8).join('\n') || r.stderr.trim());
  });
}

export function appLogsCommand(name: string, lines = 200) {
  return `journalctl -u ${unitName(name)} -n ${lines} --no-pager -o short-iso 2>&1; echo __LOGS_OK__`;
}

export function appEnvCommand(name: string) {
  return `cat ${APPS_DIR}/${name}.env 2>/dev/null; echo __ENV_OK__`;
}

export function removeApp(server: Server, name: string) {
  if (!validAppName(name)) throw new Error('bad name');
  const U = unitName(name);
  return logged(server, tr(`Проект ${name} удалён`, `Project ${name} removed`), async () => {
    const r = await runShell(
      server,
      `systemctl disable --now ${U} >/dev/null 2>&1; rm -f /etc/systemd/system/${U} ${APPS_DIR}/${name}.sh ${APPS_DIR}/${name}.env; systemctl daemon-reload; systemctl reset-failed ${U} 2>/dev/null; echo __OK__`,
      { root: true },
    );
    if (!r.stdout.includes('__OK__'))
      throw new Error(r.stderr.trim() || tr('Не получилось', "Didn't work"));
  });
}
