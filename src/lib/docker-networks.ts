/**
 * Docker networks in depth: who is on which network (with IPs and the names
 * other containers can use), creating and removing networks, connecting and
 * disconnecting containers, and checking that one container can reach another.
 *
 * How containers find each other: on a user-defined network (one you create,
 * or the one docker compose makes per project) Docker runs a DNS server, so a
 * container reaches another by its name, compose service name or alias. On
 * the default `bridge` network there is no such DNS: only IP addresses work.
 */
import { logged } from './action-log';
import { runShell, shq } from './agent';
import { tr } from './i18n';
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

export type NetOverview = { networks: NetInfo[]; containers: ContainerBrief[] };

const BUILTIN = new Set(['bridge', 'host', 'none']);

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

export function parseNetOverview(stdout: string): NetOverview {
  if (stdout.includes('__NODOCKER__'))
    throw new Error(tr('Docker не установлен', 'Docker isn’t installed'));
  if (!stdout.includes('__NETOV_OK__'))
    throw new Error(tr('Сервер не вернул сети Docker', 'The server returned no Docker networks'));
  const nets = new Map<string, NetInfo>();
  const containers = new Map<string, ContainerBrief>();
  const strip = (n: string) => n.replace(/^\//, '');
  for (const raw of stdout.replace(/\r/g, '').split('\n')) {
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
        dns: !BUILTIN.has(f[1]) && driver !== 'host' && driver !== 'null',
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
      n.members.push({ name, ip: (f[3] ?? '').trim(), aliases });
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
  };
}

/** Docker's own rule for network names. */
export const NET_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;
const CT_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

function check(ok: boolean, what: string) {
  if (!ok) throw new Error(tr(`Некорректное имя: ${what}`, `Invalid name: ${what}`));
}

async function docker(server: Server, cmd: string) {
  const r = await runShell(server, `${cmd} 2>&1 && echo __OK__`, { root: true });
  if (!r.stdout.includes('__OK__'))
    throw new Error(
      (r.stdout + '\n' + r.stderr)
        .trim()
        .split('\n')
        .filter((l) => l && !/^exit status \d+$/.test(l))
        .slice(-2)
        .join('\n')
        .replace(/^Error response from daemon: /, '') || tr('Docker отказал', 'Docker refused'),
    );
}

/** A bridge network with name DNS; `internal`: no way out to the internet. */
export function createNetwork(server: Server, name: string, internal: boolean) {
  check(NET_NAME.test(name), name);
  return logged(server, tr(`Docker: создана сеть ${name}`, `Docker: network ${name} created`), () =>
    docker(
      server,
      `docker network create --driver bridge${internal ? ' --internal' : ''} ${shq(name)}`,
    ),
  );
}

export function removeNetwork(server: Server, name: string) {
  check(NET_NAME.test(name) && !BUILTIN.has(name), name);
  return logged(server, tr(`Docker: удалена сеть ${name}`, `Docker: network ${name} removed`), () =>
    docker(server, `docker network rm ${shq(name)}`),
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
      docker(
        server,
        `docker network connect${alias ? ` --alias ${shq(alias)}` : ''} ${shq(net)} ${shq(container)}`,
      ),
  );
}

export function disconnectContainer(server: Server, net: string, container: string) {
  check(NET_NAME.test(net), net);
  check(CT_NAME.test(container), container);
  return logged(
    server,
    tr(`Docker: ${container} отключён от ${net}`, `Docker: ${container} disconnected from ${net}`),
    () => docker(server, `docker network disconnect ${shq(net)} ${shq(container)}`),
  );
}

export type ReachResult = {
  /** The name resolved to this address (empty: no DNS answer). */
  resolved: string;
  /** TCP port answered; null when no port was tried. */
  open: boolean | null;
  /** Probing needed a helper image and it couldn't be pulled. */
  noProbe?: boolean;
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
): Promise<ReachResult> {
  check(NET_NAME.test(net), net);
  check(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/.test(target), target);
  const p = port && port > 0 && port < 65536 ? Math.round(port) : 0;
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
  const r = await runShell(
    server,
    `timeout 60 docker run --rm --network ${shq(net)} busybox:stable sh -c ${shq(probe)} 2>&1; echo __DONE__`,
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
