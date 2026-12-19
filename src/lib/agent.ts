import { isEn, tr } from './i18n';
import { useCallback, useEffect, useState } from 'react';
import { AppState } from 'react-native';

import { setBusy } from './reboot-state';
import { loadSecret } from './secrets';
import { getServer, type Server } from './servers';
import { onNetworkChange } from './network-watch';
import { exec } from './ssh/connection-manager';
import { agentAsset, agentBinPath, ensurePlatform, isWindows, psCommand } from './platform';
import { latestVerifiedRelease, releaseUrl } from './release';
import { describeAgentArgs, logged } from './action-log';
import { useScreenGate } from './screen-ready';
import { setOrphanDoneHandler, useRefreshTracking } from './refresh-tracker';

/** GitHub repo that publishes agent releases (install.sh + binaries). */
export const AGENT_REPO = 'cybersamvel-ux/ServerMonitor';
/** The agent on Linux and FreeBSD; Windows: see agentBinPath(). */
export const AGENT_BIN = '/usr/local/bin/smagent';

export type AgentErrorCode =
  | 'NOT_ROOT'
  | 'NOT_SUPPORTED'
  | 'NOT_FOUND'
  | 'BAD_ARGS'
  | 'FAILED'
  | 'NOT_INSTALLED'
  | 'SUDO'
  | 'PARSE';

export class AgentError extends Error {
  constructor(
    public code: AgentErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AgentError';
  }
}

/** POSIX single-quote escaping. */
export function shq(value: string) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Wraps a command with sudo when the SSH user isn't root.
 * Password auth: the password goes through `printf` (a shell builtin, so it
 * never shows up in `ps`) into `sudo -S`. Key auth: requires NOPASSWD sudo.
 * Servers with doas (Alpine, OpenBSD-style) use `doas -n` (doas can't take
 * a password on stdin, so it needs a nopass rule). Windows has no sudo: an
 * administrator's SSH session is already elevated.
 * `input` is one line for the command's stdin; it follows the password, which
 * sudo leaves unread when it doesn't ask, so the reader takes the last line.
 */
export async function withSudo(server: Server, command: string, input?: string) {
  const feed = input == null ? '' : `printf '%s\\n' ${shq(input)}`;
  const piped = feed ? `${feed} | ` : '';
  if (server.username === 'root' || server.host === 'demo') return piped + command;
  const p = await ensurePlatform(server);
  if (isWindows(p ?? undefined)) return command;
  // sudo's secure_path (RHEL, AlmaLinux, CentOS, Rocky) leaves out /usr/local/bin,
  // where k3s, kubectl, helm, wp and other installers put their programs.
  const cmd = `PATH="/usr/local/sbin:/usr/local/bin:$PATH"; export PATH\n${command}`;
  if (p?.sudo === 'doas') return `${piped}doas -n sh -c ${shq(cmd)}`;
  const secret = await loadSecret(server.id);
  // With key login a saved password is still there for sudo.
  if (secret?.password) {
    const password = `printf '%s\\n' ${shq(secret.password)}`;
    return `${feed ? `{ ${password}; ${feed}; }` : password} | sudo -S -p '' sh -c ${shq(cmd)}`;
  }
  return `${piped}sudo -n sh -c ${shq(cmd)}`;
}

export function sudoError(stderr: string): AgentError | null {
  if (/a password is required|incorrect password|Sorry, try again|no tty present/i.test(stderr)) {
    return new AgentError(
      'SUDO',
      tr(
        'Нет прав sudo: для входа по ключу нужен NOPASSWD sudo, либо подключайтесь под root',
        'No sudo rights: key login needs NOPASSWD sudo, or connect as root',
      ),
    );
  }
  if (/doas: (Authentication|a password is) required|doas: Operation not permitted/i.test(stderr)) {
    return new AgentError(
      'SUDO',
      tr(
        'doas требует пароль: нужно правило «permit nopass» для этого пользователя, либо подключайтесь под root',
        'doas wants a password: add a "permit nopass" rule for this user, or connect as root',
      ),
    );
  }
  if (/is not in the sudoers file|not allowed to execute/i.test(stderr)) {
    return new AgentError(
      'SUDO',
      tr('Пользователь не может выполнять sudo', 'The user cannot run sudo'),
    );
  }
  return null;
}

type AgentResponse<T> = { ok: true; data: T } | { ok: false; error: string; code: AgentErrorCode };

function parseResponse<T>(stdout: string, stderr: string, exitCode: number): T {
  const line = stdout
    .trim()
    .split('\n')
    .reverse()
    .find((l) => l.startsWith('{'));
  if (!line) {
    if (
      exitCode === 127 ||
      /smagent: (command )?not found|No such file|smagent\.exe.{0,40}(is not recognized|не является)|cannot find the path/i.test(
        stderr,
      )
    ) {
      throw new AgentError(
        'NOT_INSTALLED',
        tr('Агент не установлен на сервере', 'The agent is not installed on the server'),
      );
    }
    throw (
      sudoError(stderr) ??
      new AgentError(
        'PARSE',
        stderr.trim() || tr('Пустой ответ агента', 'Empty response from the agent'),
      )
    );
  }
  let res: AgentResponse<T>;
  try {
    res = JSON.parse(line) as AgentResponse<T>;
  } catch {
    throw new AgentError(
      'PARSE',
      tr('Не удалось разобрать ответ агента', "Couldn't parse the agent's response"),
    );
  }
  if (!res.ok) throw new AgentError(res.code ?? 'FAILED', res.error);
  return res.data;
}

/** Builds the command line that runs `smagent <args>` on this server. */
export async function agentCommand(server: Server, args: string[], root: boolean) {
  const p = (await ensurePlatform(server)) ?? undefined;
  const bin = agentBinPath(p);
  if (isWindows(p)) {
    // One base64 argument: no quoting rules of cmd.exe or PowerShell apply.
    const list = isEn ? ['--lang=en', ...args] : args;
    return `${bin} --args64 ${base64Encode(JSON.stringify(list))}`;
  }
  // The agent answers errors in the app's language (agents before 0.3.2 ignore it).
  const base = (isEn ? 'SMAGENT_LANG=en ' : '') + [bin, ...args].map(shq).join(' ');
  if (!root || server.username === 'root') return base;
  // A sudoers rule just for smagent: call it directly, sudo keeps SMAGENT_LANG.
  if (getServer(server.id)?.agentSudo)
    return (
      (isEn ? 'SMAGENT_LANG=en ' : '') +
      [p?.sudo === 'doas' ? 'doas' : 'sudo', '-n', bin, ...args].map(shq).join(' ')
    );
  return withSudo(server, base);
}

/** Runs `smagent <args>` over the server's shared SSH connection. */
export async function runAgent<T>(server: Server, args: string[], opts: { root?: boolean } = {}) {
  if (server.host === 'demo') return demoAgent<T>(args);
  const command = await agentCommand(server, args, !!opts.root);
  const title = opts.root ? describeAgentArgs(args) : null;
  if (!title) {
    const res = await exec(server, command);
    return parseResponse<T>(res.stdout, res.stderr, res.exitCode);
  }
  return logged(server, title, async () => {
    const res = await exec(server, command);
    return parseResponse<T>(res.stdout, res.stderr, res.exitCode);
  });
}

/**
 * `smagent <args> -` as root with a base64 payload on stdin: tokens and passwords
 * in arguments would stay in the server's sudo log.
 */
export async function agentPayloadCommand(server: Server, args: string[], payload: string) {
  const p = (await ensurePlatform(server)) ?? undefined;
  // No sudo and no log of it there: the payload goes the usual way.
  if (isWindows(p)) return agentCommand(server, [...args, payload], true);
  const lang = isEn ? 'SMAGENT_LANG=en ' : '';
  const line = [agentBinPath(p), ...args, '-'].map(shq).join(' ');
  if (server.username !== 'root' && getServer(server.id)?.agentSudo)
    return `printf '%s\\n' ${shq(payload)} | ${lang}${p?.sudo === 'doas' ? 'doas' : 'sudo'} -n ${line}`;
  return withSudo(server, lang + line, payload);
}

export async function runAgentPayload<T>(server: Server, args: string[], payload: string) {
  if (server.host === 'demo') return demoAgent<T>(args);
  const command = await agentPayloadCommand(server, args, payload);
  const go = async () => {
    const res = await exec(server, command);
    return parseResponse<T>(res.stdout, res.stderr, res.exitCode);
  };
  const title = describeAgentArgs(args);
  return title ? logged(server, title, go) : go();
}

export type AgentVersion = { version: string; commit: string };

// ---------- change notifications ----------

const changeListeners = new Map<string, Set<() => void>>();

/** Called when the agent on a server was installed, updated or removed. */
export function onAgentChanged(serverId: string, fn: () => void) {
  let set = changeListeners.get(serverId);
  if (!set) changeListeners.set(serverId, (set = new Set()));
  set.add(fn);
  return () => {
    set.delete(fn);
  };
}

/** Every open screen of this server re-reads what the agent reports. */
export function agentChanged(serverId: string) {
  changeListeners.get(serverId)?.forEach((fn) => fn());
}

// An action that ended after its screen was closed: open screens of the server reload.
setOrphanDoneHandler(agentChanged);

/**
 * Runs a plain shell command (optionally as root via sudo) on the shared
 * connection. Used where the agent isn't needed: system logs, traffic, fail2ban.
 */
export async function runShell(
  server: Server,
  command: string,
  opts: { root?: boolean } = {},
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const res = await exec(server, opts.root ? await withSudo(server, command) : command);
  if (res.exitCode !== 0 && opts.root) {
    const e = sudoError(res.stderr);
    if (e) throw e;
  }
  return res;
}

/** True if the agent version is at least `min` ("dev" builds count as new). */
export function agentAtLeast(version: string | undefined, min: string) {
  if (!version) return false;
  if (version === 'dev') return true;
  const a = version.split('.').map(Number);
  const b = min.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}

export type AgentStatus = { installed: false } | { installed: true; version: string };

export async function agentStatus(server: Server): Promise<AgentStatus> {
  try {
    const v = await runAgent<AgentVersion>(server, ['version']);
    return { installed: true, version: v.version };
  } catch (e) {
    if (e instanceof AgentError && e.code === 'NOT_INSTALLED') return { installed: false };
    throw e;
  }
}

/**
 * Installs, updates or removes the agent. The phone first checks the
 * release signature (release.ts); the server then gets the installer of
 * that exact release, runs it only if its checksum matches, and the
 * installer checks the binary against the same signed checksums.
 */
async function installAgentRaw(server: Server, uninstall = false) {
  if (server.host === 'demo')
    return tr('demo: агент уже «установлен»', 'demo: the agent is already “installed”');
  const p = (await ensurePlatform(server)) ?? undefined;
  const rel = await latestVerifiedRelease();
  if (!uninstall && p && !agentAsset(p)) {
    throw new AgentError(
      'FAILED',
      tr(
        `Для ${p.pretty} (${p.arch}) нет сборки агента`,
        `There is no agent build for ${p.pretty} (${p.arch})`,
      ),
    );
  }
  const command = isWindows(p)
    ? windowsInstallCommand(rel, uninstall)
    : unixInstallScript(rel, uninstall);
  setBusy(
    server.id,
    uninstall ? tr('Удаляю агент…', 'Removing agent…') : tr('Обновляю агент…', 'Updating agent…'),
  );
  const res = await exec(server, isWindows(p) ? command : await withSudo(server, command)).finally(
    () => setBusy(server.id, null),
  );
  const output = `${res.stdout}\n${res.stderr}`.trim();
  if (res.exitCode !== 0) {
    const json = res.stdout
      .split(/\r?\n/)
      .reverse()
      .find((l) => l.startsWith('{"ok":false'));
    let msg = output.split('\n').slice(-5).join('\n');
    try {
      if (json) msg = (JSON.parse(json) as { error: string }).error;
    } catch {}
    throw sudoError(res.stderr) ?? new AgentError('FAILED', msg);
  }
  agentChanged(server.id);
  return output;
}

function unixInstallScript(
  rel: { tag: string; sums: string; hashes: Record<string, string> },
  uninstall: boolean,
) {
  const want = rel.hashes['install.sh'];
  if (!want)
    throw new AgentError('FAILED', tr('В релизе нет install.sh', 'The release has no install.sh'));
  const bin = shq(AGENT_BIN);
  const url = shq(releaseUrl(rel.tag, 'install.sh'));
  const restart =
    '(systemctl restart smagent || rc-service smagent restart || service smagent restart) >/dev/null 2>&1';
  return [
    'd=$(mktemp -d)',
    `if command -v curl >/dev/null 2>&1; then curl -fsSL ${url} -o "$d/i.sh"; ` +
      `elif command -v wget >/dev/null 2>&1; then wget -qO "$d/i.sh" ${url}; else fetch -qo "$d/i.sh" ${url}; fi || ` +
      `{ rm -rf "$d"; echo "${tr('Не удалось скачать install.sh', "Couldn't download install.sh")}" >&2; exit 1; }`,
    `h=$( (sha256sum "$d/i.sh" 2>/dev/null || sha256 -r "$d/i.sh" 2>/dev/null || shasum -a 256 "$d/i.sh") | cut -d' ' -f1)`,
    `if [ "$h" != ${shq(want)} ]; then rm -rf "$d"; echo "${tr('install.sh не совпал с подписанной контрольной суммой', "install.sh doesn't match the signed checksum")}" >&2; exit 1; fi`,
    `export SMAGENT_VERSION=${shq(rel.tag)} SMAGENT_SUMS=${shq(rel.sums)}`,
    ...(uninstall
      ? ['sh "$d/i.sh" --uninstall; rc=$?; rm -rf "$d"; exit $rc']
      : [
          // Update safely: keep the current binary, check the new one answers,
          // otherwise put the old one back and restart it.
          `if [ -x ${bin} ]; then cp -p ${bin} ${bin}.prev; fi`,
          'sh "$d/i.sh"; rc=$?; rm -rf "$d"',
          `if [ $rc -eq 0 ] && ${bin} version >/dev/null 2>&1; then rm -f ${bin}.prev; exit 0; fi`,
          `if [ -f ${bin}.prev ]; then mv -f ${bin}.prev ${bin}; ${restart}; echo "${tr('Новая версия агента не заработала — возвращена прежняя', "The new agent version didn't work, the previous one was restored")}" >&2; fi`,
          'exit 1',
        ]),
  ].join('\n');
}

function windowsInstallCommand(
  rel: { tag: string; hashes: Record<string, string> },
  uninstall: boolean,
) {
  const want = rel.hashes['install.ps1'];
  if (!want)
    throw new AgentError(
      'FAILED',
      tr('В релизе нет install.ps1', 'The release has no install.ps1'),
    );
  const hashes = Object.entries(rel.hashes)
    .filter(([n]) => n.startsWith('smagent-windows-'))
    .map(([n, h]) => `${n}=${h}`)
    .join(';');
  const script = [
    "$ProgressPreference='SilentlyContinue'",
    '[Net.ServicePointManager]::SecurityProtocol=[Net.ServicePointManager]::SecurityProtocol -bor 3072',
    "$f=Join-Path $env:TEMP 'smagent-install.ps1'",
    `try { Invoke-WebRequest -UseBasicParsing -Uri '${releaseUrl(rel.tag, 'install.ps1')}' -OutFile $f } catch { Write-Output ('{"ok":false,"code":"FAILED","error":"install.ps1: ' + $_.Exception.Message.Replace('"',"'") + '"}'); exit 1 }`,
    `if ((Get-FileHash -Algorithm SHA256 -Path $f).Hash.ToLower() -ne '${want}') { Remove-Item $f -Force; Write-Output '{"ok":false,"code":"FAILED","error":"install.ps1: checksum mismatch"}'; exit 1 }`,
    `& $f -Version '${rel.tag}' -Hashes '${hashes}'${uninstall ? ' -Uninstall' : ''}`,
    '$c=$LASTEXITCODE',
    'Remove-Item $f -Force -ErrorAction SilentlyContinue',
    'exit $c',
  ].join('; ');
  return psCommand(script);
}

// ---------- React helpers ----------

export type QueryState<T> = {
  data: T | null;
  error: AgentError | Error | null;
  loading: boolean;
  /** When data last arrived (ms), including quiet polls. */
  updatedAt: number | null;
  /** `data` answers earlier arguments, the new ones are still being asked. */
  stale?: boolean;
  refresh: () => void;
};

/**
 * Fetches `smagent <args>` on mount and on refresh(). With `pollMs` it also
 * re-fetches quietly (no loading state) while the app is in the foreground.
 */
export function useAgentQuery<T>(
  serverId: string | undefined,
  args: string[],
  opts: { root?: boolean; pollMs?: number } = {},
): QueryState<T> {
  const [state, setState] = useState<{
    data: T | null;
    error: Error | null;
    loading: boolean;
    updatedAt: number | null;
    key?: string;
  }>({
    data: null,
    error: null,
    loading: true,
    updatedAt: null,
  });
  const [nonce, setNonce] = useState(0);
  const key = args.join('\u0000');
  const root = !!opts.root;
  const pollMs = opts.pollMs ?? 0;
  const tracking = useRefreshTracking();
  useScreenGate(state.data != null || state.error != null, !!serverId);

  // Agent installed/updated elsewhere: fetch again right away.
  useEffect(() => {
    if (!serverId) return;
    return onAgentChanged(serverId, () => setNonce((n) => n + 1));
  }, [serverId]);

  useEffect(() => {
    const server = serverId ? getServer(serverId) : undefined;
    if (!server) return tracking.finish();
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retry = false;
    const load = () => {
      const s = getServer(server.id);
      if (!s) return tracking.finish();
      runAgent<T>(s, key.split('\u0000'), { root })
        .then(
          (data) =>
            !cancelled &&
            setState({ data, error: null, loading: false, updatedAt: Date.now(), key }),
          (error: Error) => {
            // Closed by the app (background, network change): not the server's fault,
            // keep what is shown and fetch again in a moment.
            if ((error as { code?: string }).code === 'CANCELLED') retry = true;
            else if (!cancelled) setState((st) => ({ ...st, error, loading: false }));
          },
        )
        .finally(() => {
          if (!cancelled) tracking.finish();
          if (!cancelled && (retry || pollMs > 0)) timer = setTimeout(tick, retry ? 1500 : pollMs);
          retry = false;
        });
    };
    // Don't poll in the background; catch up as soon as the app is back.
    const tick = () => {
      if (AppState.currentState === 'active') load();
      else timer = setTimeout(tick, 1000);
    };
    load();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [serverId, key, root, nonce, pollMs, tracking]);

  const refresh = useCallback(() => {
    tracking.start();
    setState((s) => ({ ...s, loading: true }));
    setNonce((n) => n + 1);
  }, [tracking]);

  // The phone's network changed: whatever was in flight died with the old connection.
  useEffect(() => (serverId ? onNetworkChange(refresh) : undefined), [serverId, refresh]);

  return { ...state, stale: state.data != null && state.key !== key, refresh };
}

// ---------- demo ----------

const demoDb = {
  sites: [
    {
      id: 'demo1',
      url: 'https://example.com',
      name: 'example.com',
      result: {
        ok: true,
        status: 200,
        ms: 138,
        checkedAt: Date.now(),
        since: Date.now() - 3 * 86400_000,
        history: Array.from({ length: 1440 }, (_, i) => (i > 300 && i < 306 ? -1 : 120 + (i % 40))),
      },
    },
  ] as { id: string; url: string; name: string; result?: object }[],
  containers: [
    {
      id: 'a1b2c3d4e5f6',
      name: 'web',
      image: 'nginx:1.27',
      state: 'running',
      status: 'Up 3 days',
      ports: '0.0.0.0:80->80/tcp, 0.0.0.0:443->443/tcp',
      createdAt: '',
    },
    {
      id: 'b2c3d4e5f6a1',
      name: 'api',
      image: 'node:22-alpine',
      state: 'running',
      status: 'Up 3 days',
      ports: '127.0.0.1:3000->3000/tcp',
      createdAt: '',
    },
    {
      id: 'c3d4e5f6a1b2',
      name: 'postgres',
      image: 'postgres:17',
      state: 'running',
      status: 'Up 12 days',
      ports: '5432/tcp',
      createdAt: '',
    },
    {
      id: 'd4e5f6a1b2c3',
      name: 'old-worker',
      image: 'worker:0.9',
      state: 'exited',
      status: 'Exited (0) 2 weeks ago',
      ports: '',
      createdAt: '',
    },
  ],
  firewall: {
    backend: 'ufw',
    active: true,
    defaultIncoming: 'deny',
    defaultOutgoing: 'allow',
    rules: [
      { num: 1, to: '22/tcp', action: 'ALLOW IN', from: 'Anywhere', v6: false },
      { num: 2, to: '80/tcp', action: 'ALLOW IN', from: 'Anywhere', v6: false },
      { num: 3, to: '443/tcp', action: 'ALLOW IN', from: 'Anywhere', v6: false },
    ],
  },
  swap: {
    total: 0,
    used: 0,
    swappiness: 60,
    devices: [] as { path: string; type: string; size: number; used: number }[],
  },
  rules: [
    {
      id: 'r1',
      name: 'CPU > 90%',
      enabled: true,
      metric: 'cpu',
      op: '>',
      threshold: 90,
      forSeconds: 120,
    },
    {
      id: 'r2',
      name: tr('Диск > 85%', 'Disk > 85%'),
      enabled: true,
      metric: 'disk',
      op: '>',
      threshold: 85,
      forSeconds: 0,
    },
  ] as unknown[],
};

async function demoAgent<T>(args: string[]): Promise<T> {
  await new Promise((r) => setTimeout(r, 150));
  const [cmd, sub, a1, ...rest] = args;
  const done = (v: unknown) => v as T;
  switch (cmd) {
    case 'version':
      return done({ version: 'demo', commit: 'demo' });
    case 'info':
      return done({
        hostname: 'demo-vps',
        os: 'Ubuntu 24.04.1 LTS',
        kernel: '6.8.0-demo',
        arch: 'amd64',
        isRoot: true,
        docker: true,
        firewall: 'ufw',
        systemd: true,
        daemonRunning: true,
        agentVersion: 'demo',
      });
    case 'docker':
      if (sub === 'ps') return done(demoDb.containers);
      if (sub === 'logs')
        return done({
          logs: Array.from(
            { length: 30 },
            (_, i) =>
              `2026-12-17T12:${String(i).padStart(2, '0')}:00Z GET /api/health 200 ${3 + (i % 7)}ms`,
          ).join('\n'),
        });
      if (sub === 'action') {
        const c = demoDb.containers.find((x) => x.id === rest[0] || x.name === rest[0]);
        if (c) {
          if (a1 === 'rm') demoDb.containers = demoDb.containers.filter((x) => x !== c);
          else {
            c.state = a1 === 'stop' ? 'exited' : a1 === 'pause' ? 'paused' : 'running';
            c.status =
              c.state === 'running'
                ? 'Up 1 second'
                : c.state === 'paused'
                  ? 'Up (Paused)'
                  : 'Exited (0) 1 second ago';
          }
        }
        return done({});
      }
      break;
    case 'ports':
      return done([
        { proto: 'tcp', address: '0.0.0.0', port: 22, process: 'sshd', pid: 812 },
        { proto: 'tcp', address: '0.0.0.0', port: 80, process: 'docker-proxy', pid: 2101 },
        { proto: 'tcp', address: '0.0.0.0', port: 443, process: 'docker-proxy', pid: 2102 },
        { proto: 'tcp', address: '127.0.0.1', port: 3000, process: 'docker-proxy', pid: 2103 },
        { proto: 'udp', address: '127.0.0.53', port: 53, process: 'systemd-resolve', pid: 501 },
      ]);
    case 'firewall': {
      const fw = demoDb.firewall;
      if (sub === 'status') return done(fw);
      if (sub === 'allow' || sub === 'deny') {
        fw.rules.push({
          num: fw.rules.length + 1,
          to: a1,
          action: sub === 'allow' ? 'ALLOW IN' : 'DENY IN',
          from: rest[1] ?? 'Anywhere',
          v6: false,
        });
      }
      if (sub === 'delete')
        fw.rules = fw.rules
          .filter((r) => r.num !== Number(a1))
          .map((r, i) => ({ ...r, num: i + 1 }));
      if (sub === 'enable') fw.active = true;
      if (sub === 'disable') fw.active = false;
      return done({});
    }
    case 'swap': {
      const s = demoDb.swap;
      if (sub === 'status') return done(s);
      if (sub === 'create') {
        const size = Number(a1) * 1024 * 1024;
        s.devices = [{ path: '/swapfile', type: 'file', size, used: 0 }];
        s.total = size;
      }
      if (sub === 'remove') Object.assign(s, { devices: [], total: 0, used: 0 });
      if (sub === 'swappiness') s.swappiness = Number(a1);
      return done({});
    }
    case 'services':
      return done([
        {
          name: 'docker.service',
          active: 'active',
          sub: 'running',
          description: 'Docker Application Container Engine',
        },
        {
          name: 'nginx.service',
          active: 'active',
          sub: 'running',
          description: 'A high performance web server',
        },
        {
          name: 'ssh.service',
          active: 'active',
          sub: 'running',
          description: 'OpenBSD Secure Shell server',
        },
        {
          name: 'cron.service',
          active: 'active',
          sub: 'running',
          description: 'Regular background program processing daemon',
        },
        {
          name: 'smagent.service',
          active: 'active',
          sub: 'running',
          description: 'ServerMonitor agent',
        },
      ]);
    case 'service':
      return done({});
    case 'alerts':
      if (sub === 'get') return done({ rules: demoDb.rules });
      if (sub === 'defaults') {
        return done({
          rules: [
            {
              id: 'default-cpu',
              name: tr('Высокая нагрузка CPU', 'High CPU load'),
              enabled: true,
              metric: 'cpu',
              op: '>',
              threshold: 90,
              forSeconds: 300,
            },
            {
              id: 'default-memory',
              name: tr('Заканчивается память', 'Low memory'),
              enabled: true,
              metric: 'memory',
              op: '>',
              threshold: 90,
              forSeconds: 300,
            },
            {
              id: 'default-disk',
              name: tr('Диск почти заполнен', 'Disk almost full'),
              enabled: true,
              metric: 'disk',
              op: '>',
              threshold: 90,
              forSeconds: 0,
            },
            {
              id: 'default-container-down',
              name: tr('Контейнер упал', 'Container down'),
              enabled: true,
              metric: 'container_down',
              op: '>',
              threshold: 0,
              forSeconds: 0,
              target: '*',
            },
            {
              id: 'default-container-unhealthy',
              name: tr('Контейнер нездоров', 'Container unhealthy'),
              enabled: true,
              metric: 'container_unhealthy',
              op: '>',
              threshold: 0,
              forSeconds: 60,
              target: '*',
            },
          ],
        });
      }
      if (sub === 'set') {
        demoDb.rules = (JSON.parse(base64Decode(a1)) as { rules: unknown[] }).rules;
        return done({});
      }
      if (sub === 'events') return done([]);
      if (sub === 'check') return done({ firing: [] });
      break;
    case 'push':
      if (sub === 'channel') return done({ channels: [], chats: [] });
      return done(sub === 'test' ? { sent: 0 } : {});
    case 'sites': {
      if (sub === 'list') return done({ sites: demoDb.sites });
      if (sub === 'set') {
        const next = (JSON.parse(base64Decode(a1)) as { sites: { id: string; url: string }[] })
          .sites;
        demoDb.sites = next.map((x) => ({
          ...x,
          name: x.url.replace(/^https?:\/\//, '').replace(/\/$/, ''),
          result: demoDb.sites.find((o) => o.id === x.id)?.result,
        }));
        return done({});
      }
      if (sub === 'check')
        return done({ ok: true, status: 200, ms: 142, checkedAt: Date.now(), since: Date.now() });
      break;
    }
  }
  throw new AgentError(
    'NOT_SUPPORTED',
    tr(
      `demo: команда ${args.join(' ')} не поддерживается`,
      `demo: command ${args.join(' ')} is not supported`,
    ),
  );
}

// ---------- base64 for JSON args (UTF-8 safe, no Buffer in RN) ----------

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function base64Encode(text: string) {
  const bytes = new TextEncoder().encode(text);
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const [a, b = 0, c = 0] = [bytes[i], bytes[i + 1], bytes[i + 2]];
    const n = (a << 16) | (b << 8) | c;
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63];
    out += i + 1 < bytes.length ? B64[(n >> 6) & 63] : '=';
    out += i + 2 < bytes.length ? B64[n & 63] : '=';
  }
  return out;
}

export function base64Decode(b64: string) {
  const clean = b64.replace(/=+$/, '');
  const bytes: number[] = [];
  for (let i = 0; i < clean.length; i += 4) {
    const n = [0, 1, 2, 3].reduce(
      (acc, k) => (acc << 6) | Math.max(0, B64.indexOf(clean[i + k] ?? 'A')),
      0,
    );
    bytes.push((n >> 16) & 255);
    if (i + 2 < clean.length) bytes.push((n >> 8) & 255);
    if (i + 3 < clean.length) bytes.push(n & 255);
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

// ---------- journalled entry points ----------

export function installAgent(server: Server, uninstall = false) {
  return logged(
    server,
    uninstall
      ? tr('Агент удалён', 'Agent removed')
      : tr('Агент установлен / обновлён', 'Agent installed / updated'),
    () => installAgentRaw(server, uninstall),
  );
}
