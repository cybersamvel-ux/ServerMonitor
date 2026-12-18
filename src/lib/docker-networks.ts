/**
 * Docker networks in depth: who is on which network (with IPs and the names
 * other containers can use), creating and removing networks, connecting and
 * disconnecting containers, and checking that one container can reach another.
 *
 * How containers find each other: on a user-defined network (one you create,
 * or the one docker compose makes per project) Docker runs a DNS server, so a
 * container reaches another by its name, compose service name or alias. On
 * the default `bridge` network there is no such DNS: only IP addresses work.
 *
 * Windows servers: the same through PowerShell. With Windows containers the
 * networks are `nat` ones (the default is called `nat`), Docker's DNS serves
 * them too, there is no --internal and no BusyBox: a connection is checked
 * from another container of the network (nslookup) and the port from the server.
 */
import { logged } from './action-log';
import { runShell, shq } from './agent';
import { tr } from './i18n';
import { psq } from './os-packages';
import {
  bytesToBase64,
  ensurePlatform,
  isWindows,
  psCommand,
  type ServerPlatform,
} from './platform';
import type { Server } from './servers';

export type NetMember = {
  name: string;
  ip: string;
  /** Names other containers on this network can use (service name, aliases). */
  aliases: string[];
};

export type NetInfo = {
  name: string;
  driver: string;
  subnets: string[];
  /** No route out: containers on it can't reach the internet. */
  internal: boolean;
  /** Created by docker compose for this project. */
  project: string;
  /** Docker's own: bridge, host, none (can't be removed). */
  builtin: boolean;
  /** Has container name DNS (user-defined bridge/overlay networks). */
  dns: boolean;
  members: NetMember[];
};

export type ContainerBrief = {
  name: string;
  running: boolean;
  networks: string[];
  /** "80/tcp 443/tcp": ports the image declares. */
  exposed: string[];
};

export type NetOverview = {
  networks: NetInfo[];
  containers: ContainerBrief[];
  /** Docker on Windows running Windows containers: nat networks, no --internal. */
  windowsContainers: boolean;
};

const BUILTIN = new Set(['bridge', 'host', 'none', 'nat']);

/**
 * N lines: name, driver, internal, compose project, subnets; M lines per
 * connected container: network, name, ip, aliases (running ones — a stopped
 * container is attached but has no address). C lines: every container.
 */
export const NET_OVERVIEW_COMMAND = String.raw`export LC_ALL=C
command -v docker >/dev/null 2>&1 || { echo __NODOCKER__; exit 0; }
for n in $(docker network ls -q 2>/dev/null); do
  docker network inspect --format 'N	{{.Name}}	{{.Driver}}	{{.Internal}}	{{index .Labels "com.docker.compose.project"}}	{{range .IPAM.Config}}{{.Subnet}} {{end}}' "$n" 2>/dev/null
done
for c in $(docker ps -aq 2>/dev/null); do
  docker inspect --format 'C	{{.Name}}	{{.State.Running}}	{{range $p, $v := .Config.ExposedPorts}}{{$p}} {{end}}{{range $k, $v := .NetworkSettings.Networks}}
M	{{$k}}	{{$.Name}}	{{$v.IPAddress}}	{{join $v.Aliases " "}} {{join $v.DNSNames " "}}{{end}}' "$c" 2>/dev/null
done
echo __NETOV_OK__`;

const PS_HEAD =
  "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $OutputEncoding=[Text.Encoding]::UTF8; $ProgressPreference='SilentlyContinue'";

/** Windows: docker's own JSON, read by the app (PowerShell 5.1 mangles quotes in --format). */
const WIN_NET_OVERVIEW = [
  PS_HEAD,
  "if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { '__NODOCKER__'; exit }",
  "'ostype=' + (docker info --format '{{.OSType}}' 2>$null)",
  "'__NETJSON__'",
  "$n = @(docker network ls -q 2>$null); if ($n.Count) { docker network inspect @n 2>$null } else { '[]' }",
  "'__CTJSON__'",
  "$c = @(docker ps -aq 2>$null); if ($c.Count) { docker inspect @c 2>$null } else { '[]' }",
  "'__NETOV_OK__'",
].join('\n');

export function netOverviewCommand(p?: ServerPlatform) {
  return isWindows(p) ? psCommand(WIN_NET_OVERVIEW) : NET_OVERVIEW_COMMAND;
}

type JsonNet = {
  Name: string;
  Driver?: string;
  Internal?: boolean;
  Labels?: Record<string, string> | null;
  IPAM?: { Config?: { Subnet?: string }[] | null };
};
type JsonCt = {
  Name: string;
  State?: { Running?: boolean };
  Config?: { ExposedPorts?: Record<string, unknown> | null };
  NetworkSettings?: {
    Networks?: Record<
      string,
      { IPAddress?: string; Aliases?: string[] | null; DNSNames?: string[] | null }
    > | null;
  };
};

function between(s: string, a: string, b: string) {
  const i = s.indexOf(a);
  const j = s.indexOf(b, i + a.length);
  return i < 0 || j < 0 ? '' : s.slice(i + a.length, j).trim();
}

/** The Windows JSON turned into the same N/C/M lines the Unix command prints. */
function jsonToLines(stdout: string) {
  const arr = <T>(raw: string): T[] => {
    try {
      const v = JSON.parse(raw || '[]');
      return Array.isArray(v) ? v : [];
    } catch {
      return [];
    }
  };
  const out: string[] = [];
  for (const n of arr<JsonNet>(between(stdout, '__NETJSON__', '__CTJSON__')))
    out.push(
      [
        'N',
        n.Name,
        n.Driver ?? '',
        String(!!n.Internal),
        n.Labels?.['com.docker.compose.project'] ?? '',
        (n.IPAM?.Config ?? []).map((c) => c.Subnet ?? '').join(' '),
      ].join('\t'),
    );
  for (const c of arr<JsonCt>(between(stdout, '__CTJSON__', '__NETOV_OK__'))) {
    out.push(
      [
        'C',
        c.Name,
        String(!!c.State?.Running),
        Object.keys(c.Config?.ExposedPorts ?? {}).join(' '),
      ].join('\t'),
    );
    for (const [net, v] of Object.entries(c.NetworkSettings?.Networks ?? {}))
      out.push(
        [
          'M',
          net,
          c.Name,
          v.IPAddress ?? '',
          [...(v.Aliases ?? []), ...(v.DNSNames ?? [])].join(' '),
        ].join('\t'),
      );
  }
  return out.join('\n');
}

export function parseNetOverview(raw: string): NetOverview {
  const stdout = raw.replace(/\r/g, '');
  const windowsContainers = /^ostype=windows/m.test(stdout);
  const lines = stdout.includes('__NETJSON__') ? jsonToLines(stdout) : stdout;
  if (stdout.includes('__NODOCKER__'))
    throw new Error(tr('Docker не установлен', 'Docker isn’t installed'));
  if (!stdout.includes('__NETOV_OK__'))
    throw new Error(tr('Сервер не вернул сети Docker', 'The server returned no Docker networks'));
  const nets = new Map<string, NetInfo>();
  const containers = new Map<string, ContainerBrief>();
  const strip = (n: string) => n.replace(/^\//, '');
  for (const raw of lines.split('\n')) {
    const f = raw.split('\t');
    if (f[0] === 'N' && f[1]) {
      const driver = f[2] ?? '';
      nets.set(f[1], {
        name: f[1],
        driver,
        internal: f[3] === 'true',
        project: (f[4] ?? '').replace('<no value>', '').trim(),
        subnets: (f[5] ?? '').split(/\s+/).filter(Boolean),
        builtin: BUILTIN.has(f[1]),
        // Windows: Docker's DNS serves nat networks, the default one included.
        dns: windowsContainers
          ? driver !== 'null' && driver !== 'host'
          : !BUILTIN.has(f[1]) && driver !== 'host' && driver !== 'null',
        members: [],
      });
    } else if (f[0] === 'C' && f[1]) {
      const name = strip(f[1]);
      containers.set(name, {
        name,
        running: f[2] === 'true',
        networks: [],
        exposed: (f[3] ?? '').split(/\s+/).filter(Boolean),
      });
    } else if (f[0] === 'M' && f[1] && f[2]) {
      const name = strip(f[2]);
      containers.get(name)?.networks.push(f[1]);
      const n = nets.get(f[1]);
      if (!n) continue;
      const short = name;
      const aliases = [
        ...new Set(
          (f[4] ?? '').split(/\s+/).filter((a) => a && a !== short && !/^[0-9a-f]{12}$/.test(a)),
        ),
      ];
      // Docker 29 prints "invalid IP" for a stopped container: only a real address counts.
      const ip = (f[3] ?? '').trim();
      n.members.push({ name, ip: /^[0-9a-f:.]+$/i.test(ip) ? ip : '', aliases });
    }
  }
  const networks = [...nets.values()]
    .map((n) => ({ ...n, members: n.members.sort((a, b) => a.name.localeCompare(b.name)) }))
    .sort(
      (a, b) =>
        Number(a.builtin) - Number(b.builtin) ||
        b.members.length - a.members.length ||
        a.name.localeCompare(b.name),
    );
  return {
    networks,
    containers: [...containers.values()].sort((a, b) => a.name.localeCompare(b.name)),
    windowsContainers,
  };
}

/** Docker's own rule for network names. */
export const NET_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;
const CT_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

function check(ok: boolean, what: string) {
  if (!ok) throw new Error(tr(`Некорректное имя: ${what}`, `Invalid name: ${what}`));
}

/** Runs `docker <args>`: sh on Unix, PowerShell on Windows. */
async function docker(server: Server, args: string[]) {
  const win = isWindows((await ensurePlatform(server)) ?? undefined);
  const r = await runShell(
    server,
    win
      ? psCommand(
          `${PS_HEAD}; & docker ${args.map(psq).join(' ')} 2>&1 | ForEach-Object { "$_" }; if ($LASTEXITCODE -eq 0) { '__OK__' }`,
        )
      : `docker ${args.map(shq).join(' ')} 2>&1 && echo __OK__`,
    { root: true },
  );
  if (!r.stdout.includes('__OK__'))
    throw new Error(
      (r.stdout + '\n' + r.stderr)
        .replace(/\r/g, '')
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !/^exit status \d+$/.test(l))
        .slice(-2)
        .join('\n')
        .replace(/^Error response from daemon: /, '') || tr('Docker отказал', 'Docker refused'),
    );
}

/**
 * A network with name DNS: bridge, or nat for Windows containers.
 * `internal` (no way out to the internet) exists for Linux containers only.
 */
export function createNetwork(
  server: Server,
  name: string,
  opts: { internal: boolean; windowsContainers: boolean },
) {
  check(NET_NAME.test(name), name);
  const driver = opts.windowsContainers ? 'nat' : 'bridge';
  return logged(server, tr(`Docker: создана сеть ${name}`, `Docker: network ${name} created`), () =>
    docker(server, [
      'network',
      'create',
      '--driver',
      driver,
      ...(opts.internal && !opts.windowsContainers ? ['--internal'] : []),
      name,
    ]),
  );
}

export function removeNetwork(server: Server, name: string) {
  check(NET_NAME.test(name) && !BUILTIN.has(name), name);
  return logged(server, tr(`Docker: удалена сеть ${name}`, `Docker: network ${name} removed`), () =>
    docker(server, ['network', 'rm', name]),
  );
}

/** Joins a running or stopped container to a network, optionally under an extra name. */
export function connectContainer(server: Server, net: string, container: string, alias?: string) {
  check(NET_NAME.test(net), net);
  check(CT_NAME.test(container), container);
  if (alias) check(CT_NAME.test(alias), alias);
  return logged(
    server,
    tr(`Docker: ${container} подключён к ${net}`, `Docker: ${container} connected to ${net}`),
    () =>
      docker(server, ['network', 'connect', ...(alias ? ['--alias', alias] : []), net, container]),
  );
}

export function disconnectContainer(server: Server, net: string, container: string) {
  check(NET_NAME.test(net), net);
  check(CT_NAME.test(container), container);
  return logged(
    server,
    tr(`Docker: ${container} отключён от ${net}`, `Docker: ${container} disconnected from ${net}`),
    () => docker(server, ['network', 'disconnect', net, container]),
  );
}

export type ReachResult = {
  /** The name resolved to this address (empty: no DNS answer). */
  resolved: string;
  /** TCP port answered; null when no port was tried. */
  open: boolean | null;
  /** Probing needed a helper image and it couldn't be pulled. */
  noProbe?: boolean;
  /** Windows containers: no other container could look the name up; `resolved` is its IP. */
  nameUnchecked?: boolean;
  /** Windows containers: the port was tried from the server itself. */
  portFromServer?: boolean;
};

/**
 * Can a container on `net` reach `target` (by name, or IP on the default
 * bridge) on `port`? Checked from a throwaway BusyBox container on the same
 * network — every container there sees the same thing, and app images often
 * have no nslookup or nc of their own.
 */
export async function checkReach(
  server: Server,
  net: string,
  target: string,
  port: number | null,
  /** Windows containers: another running container of the network, and the target's IP. */
  win?: { windowsContainers: boolean; from?: string; ip: string },
): Promise<ReachResult> {
  check(NET_NAME.test(net), net);
  check(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/.test(target), target);
  const p = port && port > 0 && port < 65536 ? Math.round(port) : 0;
  if (win?.windowsContainers) return checkReachWindows(server, target, p, win);
  const probe = [
    // The answer's Address comes after "Name:"; the first Address is the DNS server's.
    `a=$(nslookup ${target} 2>/dev/null | awk '/^Name:/ { f = 1 } f && /^Address/ { print $NF }' | grep -E '^[0-9.]+$' | head -n 1)`,
    // An IP target needs no lookup.
    `case ${target} in *[!0-9.]*) ;; *) a=${target};; esac`,
    'echo "resolved=$a"',
    p
      ? `if [ -n "$a" ] && nc -z -w 3 "$a" ${p} 2>/dev/null; then echo open=1; else echo open=0; fi`
      : ':',
  ].join('; ');
  // Linux containers on a Windows server too: the probe travels in base64, no quoting to break.
  const winHost = isWindows((await ensurePlatform(server)) ?? undefined);
  const b64 = bytesToBase64([...probe].map((ch) => ch.charCodeAt(0) & 0xff));
  const r = await runShell(
    server,
    winHost
      ? psCommand(
          `${PS_HEAD}; & docker run --rm --network ${psq(net)} busybox:stable sh -c 'echo ${b64} | base64 -d | sh' 2>&1 | ForEach-Object { "$_" }; '__DONE__'`,
        )
      : `timeout 60 docker run --rm --network ${shq(net)} busybox:stable sh -c ${shq(probe)} 2>&1; echo __DONE__`,
    { root: true },
  );
  if (
    /Unable to find image|pull access denied|error pulling|TLS handshake|dial tcp/.test(r.stdout) &&
    !/resolved=/.test(r.stdout)
  )
    return { resolved: '', open: null, noProbe: true };
  return {
    resolved: r.stdout.match(/^resolved=(.*)$/m)?.[1]?.trim() ?? '',
    open: p ? /^open=1/m.test(r.stdout) : null,
  };
}

/**
 * Windows containers: the name is looked up from another container of the
 * network (Docker's DNS answers inside containers only), the port is tried
 * from the server, which reaches nat container addresses directly.
 */
async function checkReachWindows(
  server: Server,
  target: string,
  p: number,
  win: { from?: string; ip: string },
): Promise<ReachResult> {
  const isIp = /^[0-9.]+$/.test(target);
  const script = [
    PS_HEAD,
    `$t = ${psq(target)}; $a = ''`,
    !isIp && win.from && CT_NAME.test(win.from)
      ? [
          `$o = (& docker exec ${psq(win.from)} cmd /c nslookup $t 2>&1 | Out-String)`,
          // The answer follows "Name:"; the first Address is the DNS server's.
          "$m = [regex]::Match($o, 'Name:\\s*\\S+\\s+Address(?:es)?:\\s*([0-9.]+)')",
          "if ($m.Success) { $a = $m.Groups[1].Value; 'looked=1' } elseif ($o -match 'executable file not found|not recognized|cannot find|is not running|No such container') { 'looked=0' } else { 'looked=1' }",
        ].join('\n')
      : isIp
        ? "$a = $t; 'looked=1'"
        : "'looked=0'",
    "'resolved=' + $a",
    p
      ? [
          `$ip = if ($a) { $a } else { ${psq(win.ip)} }`,
          '$c = New-Object Net.Sockets.TcpClient',
          `try { $ok = $c.ConnectAsync($ip, ${p}).Wait(3000) -and $c.Connected } catch { $ok = $false }`,
          "$c.Close(); if ($ok) { 'open=1' } else { 'open=0' }",
        ].join('\n')
      : '',
    "'__DONE__'",
  ].join('\n');
  const r = await runShell(server, psCommand(script), { root: true });
  const out = r.stdout.replace(/\r/g, '');
  const looked = /^looked=1/m.test(out);
  const resolved = out.match(/^resolved=(.*)$/m)?.[1]?.trim() ?? '';
  return {
    resolved: looked ? resolved : win.ip,
    nameUnchecked: !looked,
    open: p ? /^open=1/m.test(out) : null,
    portFromServer: !!p,
  };
}
