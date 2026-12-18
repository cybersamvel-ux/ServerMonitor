/**
 * Kubernetes over SSH: kubectl on the server (plain kubectl, k3s, microk8s,
 * rke2), with the kubeconfig those distributions write. Nothing connects to
 * the API from the phone. Queries print compact tab-separated lines via
 * jsonpath (pod JSON with managedFields can be megabytes).
 */
import { logged } from './action-log';
import { base64Encode, runShell, shq } from './agent';
import { tr } from './i18n';
import { runJob, type JobProgress } from './jobs';
import type { Server } from './servers';

/** Shell prelude: defines K (kubectl) and H (helm) with the cluster's kubeconfig. */
export function kubePrelude(context?: string) {
  const ctx = context ? ` --context ${shq(context)}` : '';
  return String.raw`export HOME="${'$'}{HOME:-/root}"
export PATH="/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:/snap/bin:/var/lib/rancher/rke2/bin:$PATH"
if [ -z "$KUBECONFIG" ] && [ ! -f "$HOME/.kube/config" ]; then
  for f in /etc/rancher/k3s/k3s.yaml /etc/rancher/rke2/rke2.yaml /etc/kubernetes/admin.conf /var/snap/microk8s/current/credentials/client.config; do
    [ -f "$f" ] && { export KUBECONFIG="$f"; break; }
  done
fi
if command -v kubectl >/dev/null 2>&1; then KB="kubectl"
elif command -v k3s >/dev/null 2>&1; then KB="k3s kubectl"
elif command -v microk8s >/dev/null 2>&1; then KB="microk8s kubectl"
else echo __NOKUBE__; exit 0; fi
K() { $KB --request-timeout=25s${ctx} "$@"; }
H() { helm${ctx.replace('--context', '--kube-context')} "$@"; }`;
}

const NS = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const NAME = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;
export const validNs = (s: string) => NS.test(s) && s.length <= 63;
export const validName = (s: string) => NAME.test(s) && s.length <= 253;
function check(ns: string, name: string) {
  if (!validNs(ns) || !validName(name))
    throw new Error(tr('Некорректное имя ресурса', 'Invalid resource name'));
}

const noKube = (out: string) => out.includes('__NOKUBE__');
const lines = (out: string, from: string, to: string) =>
  (out.replace(/\r/g, '').split(`${from}\n`)[1] ?? '')
    .split(to)[0]
    .split('\n')
    .filter((l) => l.trim());

export class NoKubeError extends Error {}
/** kubectl is there, but no kubeconfig / cluster to talk to. */
export class NoClusterError extends NoKubeError {}

// ---------- selection (per server, while the app runs) ----------

export type KubeSelection = { context?: string; ns: string | null };
const selection = new Map<string, KubeSelection>();
export const kubeSelection = (serverId: string): KubeSelection =>
  selection.get(serverId) ?? { ns: null };
export function setKubeSelection(serverId: string, patch: Partial<KubeSelection>) {
  const next = { ...kubeSelection(serverId), ...patch };
  selection.set(serverId, next);
  return next;
}

/** "5d", "3h", "12m", "40s" like kubectl. */
export function kubeAge(ms: number, now = Date.now()) {
  if (!ms) return '';
  const s = Math.max(0, Math.floor((now - ms) / 1000));
  if (s < 120) return `${s}s`;
  if (s < 7200) return `${Math.floor(s / 60)}m`;
  if (s < 172800) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

export const STATUS_COLOR = { ok: '#34C759', warn: '#FF9500', bad: '#FF3B30', muted: '#8E8E93' };
export function podColor(p: {
  status: string;
  problem: boolean;
  phase: string;
  terminating: boolean;
}) {
  if (p.terminating || p.phase === 'Succeeded') return STATUS_COLOR.muted;
  if (!p.problem) return STATUS_COLOR.ok;
  return p.phase === 'Pending' && !BAD.test(p.status) ? STATUS_COLOR.warn : STATUS_COLOR.bad;
}

// ---------- overview ----------

export type KubeNode = {
  name: string;
  ready: boolean;
  roles: string;
  version: string;
  ip: string;
  cpu?: string;
  cpuPct?: number;
  mem?: string;
  memPct?: number;
};

export type KubeOverview = {
  /** "k3s kubectl", "kubectl", "microk8s kubectl". */
  binary: string;
  kubeconfig: string;
  contexts: string[];
  context: string;
  server: string;
  client: string;
  nodes: KubeNode[];
  namespaces: string[];
  metrics: boolean;
  helm: string;
  /** k3s server on this host: join token readable. */
  k3sServer: boolean;
};

export function overviewCommand(context?: string) {
  return `${kubePrelude(context)}
echo "bin=$KB"; echo "cfg=$KUBECONFIG"
echo "@@CTX"; K config get-contexts -o name 2>/dev/null; echo "@@CUR"; K config current-context 2>/dev/null
echo "@@VER"; K version -o json 2>/dev/null | grep -o '"gitVersion": *"[^"]*"' | cut -d'"' -f4
echo "@@NODES"; K get nodes -o jsonpath='{range .items[*]}{.metadata.name}{"\\t"}{range .status.conditions[?(@.type=="Ready")]}{.status}{end}{"\\t"}{.metadata.labels}{"\\t"}{.status.nodeInfo.kubeletVersion}{"\\t"}{range .status.addresses[?(@.type=="InternalIP")]}{.address}{end}{"\\n"}{end}' 2>&1
echo "@@TOP"; K top nodes --no-headers 2>/dev/null
echo "@@NS"; K get namespaces -o jsonpath='{range .items[*]}{.metadata.name}{"\\n"}{end}' 2>/dev/null
echo "@@HELM"; command -v helm >/dev/null 2>&1 && helm version --short 2>/dev/null
echo "@@K3S"; [ -r /var/lib/rancher/k3s/server/node-token ] && echo yes
echo "@@END"`;
}

export function parseOverview(out: string, selected?: string): KubeOverview {
  if (noKube(out)) throw new NoKubeError('no kubectl');
  if (!out.includes('@@END')) throw new Error(tr('Сервер не ответил', 'The server did not answer'));
  const sec = (n: string, next: string) => lines(out, `@@${n}`, `@@${next}`);
  const ver = sec('VER', 'NODES');
  const nodeLines = sec('NODES', 'TOP');
  if (nodeLines.length && !nodeLines[0].includes('\t')) {
    const err = nodeLines.slice(0, 3).join('\n');
    if (/localhost:8080|k3s\.yaml: no such file|no configuration has been provided/i.test(err))
      throw new NoClusterError(err);
    throw new Error(err);
  }
  const top = new Map(
    sec('TOP', 'NS').map((l) => {
      const [name, cpu, cpuPct, mem, memPct] = l.trim().split(/\s+/);
      return [name, { cpu, cpuPct: parseFloat(cpuPct), mem, memPct: parseFloat(memPct) }];
    }),
  );
  return {
    binary: out.match(/^bin=(.*)$/m)?.[1] ?? 'kubectl',
    kubeconfig: out.match(/^cfg=(.*)$/m)?.[1] ?? '',
    contexts: sec('CTX', 'CUR'),
    context: selected || (sec('CUR', 'VER')[0] ?? ''),
    client: ver[0] ?? '',
    server: ver[1] ?? '',
    nodes: nodeLines.map((l) => {
      const [name, ready, labels, version, ip] = l.split('\t');
      const roles = [...(labels ?? '').matchAll(/node-role\.kubernetes\.io\/([^"]+)"/g)].map(
        (m) => m[1],
      );
      const t = top.get(name);
      return {
        name,
        ready: ready === 'True',
        roles: roles.join(', ') || 'worker',
        version: version ?? '',
        ip: ip ?? '',
        ...(t && !Number.isNaN(t.cpuPct) ? t : {}),
      };
    }),
    namespaces: sec('NS', 'HELM'),
    metrics: top.size > 0,
    helm: sec('HELM', 'K3S')[0] ?? '',
    k3sServer: sec('K3S', 'END')[0] === 'yes',
  };
}

// ---------- pods ----------

export type PodContainer = {
  name: string;
  ready: boolean;
  restarts: number;
  /** waiting / terminated reason now. */
  reason: string;
  /** Reason the previous instance ended (OOMKilled…). */
  lastReason: string;
};

export type Pod = {
  ns: string;
  name: string;
  phase: string;
  /** What kubectl shows in STATUS. */
  status: string;
  created: number;
  node: string;
  owner: string;
  containers: PodContainer[];
  restarts: number;
  ready: string;
  problem: boolean;
  terminating: boolean;
};

const BAD =
  /CrashLoopBackOff|ImagePullBackOff|ErrImagePull|CreateContainer|InvalidImageName|RunContainerError|OOMKilled|Error|Evicted|Unknown|Init:/;

export function podsCommand(context: string | undefined, ns: string | null) {
  if (ns && !validNs(ns)) throw new Error('bad ns');
  const scope = ns ? `-n ${ns}` : '-A';
  return `${kubePrelude(context)}
echo "@@PODS"
K get pods ${scope} -o jsonpath='{range .items[*]}{.metadata.namespace}{"\\t"}{.metadata.name}{"\\t"}{.status.phase}{"\\t"}{.metadata.creationTimestamp}{"\\t"}{.spec.nodeName}{"\\t"}{.metadata.ownerReferences[0].kind}/{.metadata.ownerReferences[0].name}{"\\t"}{.metadata.deletionTimestamp}{"\\t"}{.status.reason}{"\\t"}{range .status.initContainerStatuses[*]}{.name}|{.ready}|{.restartCount}|{.state.waiting.reason}{.state.terminated.reason}|{.lastState.terminated.reason};{end}{"\\t"}{range .status.containerStatuses[*]}{.name}|{.ready}|{.restartCount}|{.state.waiting.reason}{.state.terminated.reason}|{.lastState.terminated.reason};{end}{"\\n"}{end}' 2>&1
echo "@@END"`;
}

const parseContainers = (s: string): PodContainer[] =>
  (s ?? '')
    .split(';')
    .filter(Boolean)
    .map((c) => {
      const [name, ready, restarts, reason, lastReason] = c.split('|');
      return {
        name,
        ready: ready === 'true',
        restarts: Number(restarts) || 0,
        reason: reason ?? '',
        lastReason: lastReason ?? '',
      };
    });

export function parsePods(out: string): Pod[] {
  if (noKube(out)) throw new NoKubeError('no kubectl');
  const l = lines(out, '@@PODS', '@@END');
  if (l.length && l[0].split('\t').length < 8) throw new Error(l.slice(0, 3).join('\n'));
  const pods = l.map((line) => {
    const [ns, name, phase, created, node, owner, deleting, podReason, init, main] =
      line.split('\t');
    const inits = parseContainers(init);
    const cs = parseContainers(main);
    let status = podReason || phase;
    const badInit = inits.find((c) => c.reason && c.reason !== 'Completed');
    if (badInit) status = `Init:${badInit.reason}`;
    else {
      const waiting = cs.find((c) => c.reason && c.reason !== 'Completed');
      if (waiting) status = waiting.reason;
      else if (phase === 'Running' && cs.some((c) => !c.ready) && cs.some((c) => c.lastReason))
        status = cs.find((c) => c.lastReason)!.lastReason;
    }
    const terminating = !!deleting;
    if (terminating) status = 'Terminating';
    const restarts = cs.reduce((a, c) => a + c.restarts, 0);
    return {
      ns,
      name,
      phase,
      status,
      created: Date.parse(created) || 0,
      node,
      owner: owner === '/' ? '' : owner,
      containers: cs,
      restarts,
      ready: `${cs.filter((c) => c.ready).length}/${cs.length}`,
      problem:
        !terminating &&
        phase !== 'Succeeded' &&
        (BAD.test(status) ||
          phase === 'Pending' ||
          phase === 'Failed' ||
          (phase === 'Running' && cs.some((c) => !c.ready))),
      terminating,
    };
  });
  return pods.sort(
    (a, b) =>
      Number(b.problem) - Number(a.problem) ||
      a.ns.localeCompare(b.ns) ||
      a.name.localeCompare(b.name),
  );
}

export function podLogsCommand(
  context: string | undefined,
  ns: string,
  pod: string,
  container: string,
  previous: boolean,
  tail = 300,
) {
  check(ns, pod);
  if (container && !validName(container)) throw new Error('bad container');
  return `${kubePrelude(context)}
K logs -n ${ns} ${pod}${container ? ` -c ${container}` : ''} --tail=${tail} --timestamps${previous ? ' --previous' : ''} 2>&1`;
}

export type KubeEvent = {
  time: number;
  type: string;
  reason: string;
  message: string;
  count: number;
};

export function eventsCommand(context: string | undefined, ns: string, kind: string, name: string) {
  check(ns, name);
  return `${kubePrelude(context)}
echo "@@EV"
K get events -n ${ns} --field-selector involvedObject.name=${name}${kind ? `,involvedObject.kind=${kind}` : ''} -o jsonpath='{range .items[*]}{.lastTimestamp}{.eventTime}{"\\t"}{.type}{"\\t"}{.reason}{"\\t"}{.count}{"\\t"}{.message}{"\\n"}{end}' 2>&1
echo "@@END"`;
}

export function parseEvents(out: string): KubeEvent[] {
  if (noKube(out)) throw new NoKubeError('no kubectl');
  return lines(out, '@@EV', '@@END')
    .map((l) => {
      const [time, type, reason, count, ...msg] = l.split('\t');
      return {
        // lastTimestamp or eventTime: the empty one comes out as "null".
        time: Date.parse((time ?? '').replace(/null/g, '')) || 0,
        type,
        reason,
        count: Number(count) || 1,
        message: msg.join('\t'),
      };
    })
    .sort((a, b) => b.time - a.time);
}

// ---------- workloads ----------

export type WorkloadKind = 'Deployment' | 'StatefulSet' | 'DaemonSet';
/** Resource names that work on every cluster (short names may be missing). */
export const KIND_SHORT: Record<WorkloadKind, string> = {
  Deployment: 'deployment',
  StatefulSet: 'statefulset',
  DaemonSet: 'daemonset',
};

export type Workload = {
  kind: WorkloadKind;
  ns: string;
  name: string;
  desired: number;
  ready: number;
  updated: number;
  available: number;
  images: string[];
  created: number;
  /** Not all replicas ready / not all updated. */
  problem: boolean;
};

export function workloadsCommand(context: string | undefined, ns: string | null) {
  if (ns && !validNs(ns)) throw new Error('bad ns');
  const scope = ns ? `-n ${ns}` : '-A';
  return `${kubePrelude(context)}
echo "@@WL"
K get deployments,statefulsets,daemonsets ${scope} -o jsonpath='{range .items[*]}{.kind}{"\\t"}{.metadata.namespace}{"\\t"}{.metadata.name}{"\\t"}{.spec.replicas}{.status.desiredNumberScheduled}{"\\t"}{.status.readyReplicas}{.status.numberReady}{"\\t"}{.status.updatedReplicas}{.status.updatedNumberScheduled}{"\\t"}{.status.availableReplicas}{.status.numberAvailable}{"\\t"}{range .spec.template.spec.containers[*]}{.image} {end}{"\\t"}{.metadata.creationTimestamp}{"\\n"}{end}' 2>&1
echo "@@END"`;
}

export function parseWorkloads(out: string): Workload[] {
  if (noKube(out)) throw new NoKubeError('no kubectl');
  const l = lines(out, '@@WL', '@@END');
  if (l.length && l[0].split('\t').length < 8) throw new Error(l.slice(0, 3).join('\n'));
  return l
    .map((line) => {
      const [kind, ns, name, desired, ready, updated, available, images, created] =
        line.split('\t');
      const d = Number(desired) || 0;
      const r = Number(ready) || 0;
      const u = Number(updated) || 0;
      return {
        kind: kind as WorkloadKind,
        ns,
        name,
        desired: d,
        ready: r,
        updated: u,
        available: Number(available) || 0,
        images: (images ?? '').trim().split(' ').filter(Boolean),
        created: Date.parse(created) || 0,
        problem: r < d || u < d,
      };
    })
    .sort(
      (a, b) =>
        Number(b.problem) - Number(a.problem) ||
        a.ns.localeCompare(b.ns) ||
        a.name.localeCompare(b.name),
    );
}

export function rolloutHistoryCommand(
  context: string | undefined,
  w: { kind: WorkloadKind; ns: string; name: string },
) {
  check(w.ns, w.name);
  return `${kubePrelude(context)}
K rollout history ${KIND_SHORT[w.kind]}/${w.name} -n ${w.ns} 2>&1 | tail -n 25
echo "@@STATUS"
K rollout status ${KIND_SHORT[w.kind]}/${w.name} -n ${w.ns} --timeout=3s 2>&1 | tail -n 3`;
}

// ---------- services and ingress ----------

export type KubeService = {
  ns: string;
  name: string;
  type: string;
  clusterIP: string;
  /** "80→8080/TCP", with ":30080" for NodePort. */
  ports: { port: number; target: string; nodePort?: number; proto: string; name: string }[];
  external: string[];
};
export type KubeIngress = {
  ns: string;
  name: string;
  hosts: string[];
  tls: string[];
  paths: string[];
  address: string;
};

export function netCommand(context: string | undefined, ns: string | null) {
  if (ns && !validNs(ns)) throw new Error('bad ns');
  const scope = ns ? `-n ${ns}` : '-A';
  return `${kubePrelude(context)}
echo "@@SVC"
K get services ${scope} -o jsonpath='{range .items[*]}{.metadata.namespace}{"\\t"}{.metadata.name}{"\\t"}{.spec.type}{"\\t"}{.spec.clusterIP}{"\\t"}{range .spec.ports[*]}{.name}|{.port}|{.targetPort}|{.nodePort}|{.protocol};{end}{"\\t"}{range .status.loadBalancer.ingress[*]}{.ip}{.hostname} {end}{.spec.externalIPs}{"\\n"}{end}' 2>&1
echo "@@ING"
K get ingresses ${scope} -o jsonpath='{range .items[*]}{.metadata.namespace}{"\\t"}{.metadata.name}{"\\t"}{range .spec.rules[*]}{.host} {end}{"\\t"}{range .spec.tls[*]}{.hosts} {end}{"\\t"}{range .spec.rules[*]}{range .http.paths[*]}{.path}>{.backend.service.name}:{.backend.service.port.number}{.backend.service.port.name} {end}{end}{"\\t"}{range .status.loadBalancer.ingress[*]}{.ip}{.hostname} {end}{"\\n"}{end}' 2>/dev/null
echo "@@END"`;
}

export function parseNet(out: string): { services: KubeService[]; ingresses: KubeIngress[] } {
  if (noKube(out)) throw new NoKubeError('no kubectl');
  const svc = lines(out, '@@SVC', '@@ING');
  if (svc.length && svc[0].split('\t').length < 5) throw new Error(svc.slice(0, 3).join('\n'));
  return {
    services: svc.map((l) => {
      const [ns, name, type, clusterIP, ports, ext] = l.split('\t');
      return {
        ns,
        name,
        type,
        clusterIP,
        ports: (ports ?? '')
          .split(';')
          .filter(Boolean)
          .map((p) => {
            const [pname, port, target, nodePort, proto] = p.split('|');
            return {
              name: pname,
              port: Number(port),
              target: target || port,
              nodePort: Number(nodePort) || undefined,
              proto: proto || 'TCP',
            };
          }),
        external: (ext ?? '')
          .replace(/[[\]"]/g, ' ')
          .split(/[\s,]+/)
          .filter(Boolean),
      };
    }),
    ingresses: lines(out, '@@ING', '@@END').map((l) => {
      const [ns, name, hosts, tls, paths, address] = l.split('\t');
      const split = (s?: string) =>
        (s ?? '')
          .replace(/[[\]"]/g, ' ')
          .split(/[\s,]+/)
          .filter(Boolean);
      return {
        ns,
        name,
        hosts: split(hosts),
        tls: split(tls),
        paths: split(paths),
        address: split(address).join(', '),
      };
    }),
  };
}

// ---------- config maps and secrets ----------

export type ConfigItem = {
  kind: 'ConfigMap' | 'Secret';
  ns: string;
  name: string;
  keys: number;
  type: string;
};

export function configListCommand(context: string | undefined, ns: string | null) {
  if (ns && !validNs(ns)) throw new Error('bad ns');
  const scope = ns ? `-n ${ns}` : '-A';
  return `${kubePrelude(context)}
echo "@@CFG"
K get configmaps,secrets ${scope} -o go-template='{{range .items}}{{.kind}}{{"\\t"}}{{.metadata.namespace}}{{"\\t"}}{{.metadata.name}}{{"\\t"}}{{if .data}}{{len .data}}{{else}}0{{end}}{{"\\t"}}{{.type}}{{"\\n"}}{{end}}' 2>&1
echo "@@END"`;
}

export function parseConfigList(out: string): ConfigItem[] {
  if (noKube(out)) throw new NoKubeError('no kubectl');
  const l = lines(out, '@@CFG', '@@END');
  if (l.length && l[0].split('\t').length < 4) throw new Error(l.slice(0, 3).join('\n'));
  return l
    .map((line) => {
      const [kind, ns, name, keys, type] = line.split('\t');
      return {
        kind: kind as ConfigItem['kind'],
        ns,
        name,
        keys: Number(keys) || 0,
        type: type === '<no value>' ? '' : type,
      };
    })
    .filter((c) => !(c.kind === 'Secret' && c.type === 'helm.sh/release.v1'));
}

export function configGetCommand(
  context: string | undefined,
  kind: ConfigItem['kind'],
  ns: string,
  name: string,
) {
  check(ns, name);
  return `${kubePrelude(context)}
K get ${kind === 'Secret' ? 'secret' : 'configmap'} ${name} -n ${ns} -o jsonpath='{.data}' 2>&1`;
}

function b64decodeUtf8(b: string) {
  try {
    return decodeURIComponent(escape(atob(b)));
  } catch {
    try {
      return atob(b);
    } catch {
      return b;
    }
  }
}

/** Data as key → value; secrets decoded from base64. */
export function parseConfigData(kind: ConfigItem['kind'], out: string): Record<string, string> {
  const t = out.trim();
  if (!t || t === '{}' || t === 'map[]') return {};
  let data: Record<string, string>;
  try {
    data = JSON.parse(t);
  } catch {
    throw new Error(t.split('\n').slice(-3).join('\n'));
  }
  if (kind !== 'Secret') return data;
  return Object.fromEntries(Object.entries(data).map(([k, v]) => [k, b64decodeUtf8(v)]));
}

const RE_KEY = /^[-._a-zA-Z0-9]+$/;

/** Sets one key (merge patch); secrets are base64-encoded here. */
export function setConfigValue(
  server: Server,
  context: string | undefined,
  kind: ConfigItem['kind'],
  ns: string,
  name: string,
  key: string,
  value: string,
) {
  check(ns, name);
  if (!RE_KEY.test(key)) throw new Error(tr('Некорректный ключ', 'Invalid key'));
  const v = kind === 'Secret' ? base64Encode(value) : value;
  const patch = JSON.stringify({ data: { [key]: v } });
  return logged(
    server,
    tr(`${kind} ${ns}/${name}: ${key}`, `${kind} ${ns}/${name}: ${key}`),
    async () => {
      const r = await runShell(
        server,
        `${kubePrelude(context)}
P=$(printf %s ${base64Encode(patch)} | base64 -d)
K patch ${kind === 'Secret' ? 'secret' : 'configmap'} ${name} -n ${ns} --type merge -p "$P" 2>&1; echo "__RC__$?"`,
        { root: true },
      );
      if (!/__RC__0/.test(r.stdout))
        throw new Error(
          r.stdout
            .replace(/__RC__\d+/, '')
            .trim()
            .split('\n')
            .slice(-3)
            .join('\n'),
        );
    },
  );
}

// ---------- actions ----------

async function kubeAction(server: Server, title: string, cmd: string) {
  return logged(server, title, async () => {
    const r = await runShell(server, `${cmd} 2>&1; echo "__RC__$?"`, { root: true });
    if (noKube(r.stdout)) throw new Error(tr('kubectl не найден', 'kubectl not found'));
    const text = r.stdout.replace(/__RC__\d+\s*$/, '').trim();
    if (!/__RC__0\s*$/.test(r.stdout))
      throw new Error(text.split('\n').slice(-3).join('\n') || tr('Не получилось', "Didn't work"));
    return text;
  });
}

export function deletePod(server: Server, context: string | undefined, ns: string, pod: string) {
  check(ns, pod);
  return kubeAction(
    server,
    tr(`Удалить под ${ns}/${pod}`, `Delete pod ${ns}/${pod}`),
    `${kubePrelude(context)}\nK delete pod ${pod} -n ${ns} --wait=false`,
  );
}

export function scaleWorkload(
  server: Server,
  context: string | undefined,
  w: { kind: WorkloadKind; ns: string; name: string },
  replicas: number,
) {
  check(w.ns, w.name);
  if (!Number.isInteger(replicas) || replicas < 0 || replicas > 1000)
    throw new Error('bad replicas');
  return kubeAction(
    server,
    tr(`Масштаб ${w.ns}/${w.name} → ${replicas}`, `Scale ${w.ns}/${w.name} → ${replicas}`),
    `${kubePrelude(context)}\nK scale ${KIND_SHORT[w.kind]}/${w.name} -n ${w.ns} --replicas=${replicas}`,
  );
}

export function rollout(
  server: Server,
  context: string | undefined,
  w: { kind: WorkloadKind; ns: string; name: string },
  action: 'restart' | 'undo',
  revision?: number,
) {
  check(w.ns, w.name);
  const rev = action === 'undo' && revision ? ` --to-revision=${Math.floor(revision)}` : '';
  return kubeAction(
    server,
    action === 'restart'
      ? tr(`Перезапуск ${w.ns}/${w.name}`, `Restart ${w.ns}/${w.name}`)
      : tr(`Откат ${w.ns}/${w.name}`, `Roll back ${w.ns}/${w.name}`),
    `${kubePrelude(context)}\nK rollout ${action} ${KIND_SHORT[w.kind]}/${w.name} -n ${w.ns}${rev}`,
  );
}

const KINDS_DELETABLE =
  /^(pod|deployment|statefulset|daemonset|service|ingress|configmap|secret|job|cronjob|persistentvolumeclaim)$/;

export function deleteResource(
  server: Server,
  context: string | undefined,
  kind: string,
  ns: string,
  name: string,
) {
  check(ns, name);
  const k = kind.toLowerCase();
  if (!KINDS_DELETABLE.test(k)) throw new Error('bad kind');
  return kubeAction(
    server,
    tr(`Удалить ${k} ${ns}/${name}`, `Delete ${k} ${ns}/${name}`),
    `${kubePrelude(context)}\nK delete ${k} ${name} -n ${ns} --wait=false`,
  );
}

// ---------- manifests ----------

/** kubectl diff (server-side dry run): "" = no changes. */
export async function diffManifest(
  server: Server,
  context: string | undefined,
  yaml: string,
  ns?: string,
) {
  if (ns && !validNs(ns)) throw new Error('bad ns');
  const r = await runShell(
    server,
    `${kubePrelude(context)}
T=$(mktemp); printf %s ${base64Encode(yaml)} | base64 -d > "$T"
K diff ${ns ? `-n ${ns} ` : ''}-f "$T" 2>&1; rc=$?; rm -f "$T"; echo "__RC__$rc"`,
    { root: true },
  );
  if (noKube(r.stdout)) throw new Error(tr('kubectl не найден', 'kubectl not found'));
  const rc = Number(r.stdout.match(/__RC__(\d+)\s*$/)?.[1] ?? 2);
  const text = r.stdout.replace(/__RC__\d+\s*$/, '').trimEnd();
  if (rc > 1)
    throw new Error(
      text.split('\n').slice(-5).join('\n') || tr('Ошибка в манифесте', 'Manifest error'),
    );
  return rc === 0 ? '' : text;
}

export function applyManifest(
  server: Server,
  context: string | undefined,
  yaml: string,
  ns?: string,
) {
  if (ns && !validNs(ns)) throw new Error('bad ns');
  return kubeAction(
    server,
    tr('Применить манифест', 'Apply a manifest'),
    `${kubePrelude(context)}
T=$(mktemp); printf %s ${base64Encode(yaml)} | base64 -d > "$T"
K apply ${ns ? `-n ${ns} ` : ''}-f "$T"; rc=$?; rm -f "$T"; [ $rc = 0 ]`,
  );
}

/** Current manifest of a resource (for editing): without status and managedFields. */
export function getManifestCommand(
  context: string | undefined,
  kind: string,
  ns: string,
  name: string,
) {
  check(ns, name);
  if (!KINDS_DELETABLE.test(kind.toLowerCase())) throw new Error('bad kind');
  return `${kubePrelude(context)}
K get ${kind.toLowerCase()} ${name} -n ${ns} -o yaml --show-managed-fields=false 2>&1 | awk '/^status:/{s=1;next} s&&/^[^ ]/{s=0} !s' | grep -vE '^  (resourceVersion|uid|creationTimestamp|generation):'`;
}

// ---------- helm ----------

export type HelmRelease = {
  name: string;
  ns: string;
  revision: number;
  updated: string;
  status: string;
  chart: string;
  appVersion: string;
  /** Installed by k3s/rke2 from a HelmChart resource: its controller reverts manual changes. */
  managed?: boolean;
};

export function helmListCommand(context?: string) {
  return `${kubePrelude(context)}
command -v helm >/dev/null 2>&1 || { echo __NOHELM__; exit 0; }
echo "@@MANAGED"; K get helmcharts.helm.cattle.io -A -o jsonpath='{range .items[*]}{.spec.targetNamespace}{"\\t"}{.metadata.namespace}{"\\t"}{.metadata.name}{"\\n"}{end}' 2>/dev/null
echo "@@LIST"
H list -A -o json 2>&1`;
}

export function parseHelmList(out: string): HelmRelease[] | null {
  if (noKube(out)) throw new NoKubeError('no kubectl');
  if (out.includes('__NOHELM__')) return null;
  const managed = new Set(
    lines(out, '@@MANAGED', '@@LIST').map((l) => {
      const [target, ns, name] = l.split('\t');
      return `${target || ns}/${name}`;
    }),
  );
  const list = out.split('@@LIST\n')[1] ?? out;
  const i = list.indexOf('[');
  if (i < 0) throw new Error(list.trim().split('\n').slice(-3).join('\n'));
  return (JSON.parse(list.slice(i)) as Record<string, string>[]).map((r) => ({
    managed: managed.has(`${r.namespace}/${r.name}`),
    name: r.name,
    ns: r.namespace,
    revision: Number(r.revision) || 0,
    updated: r.updated,
    status: r.status,
    chart: r.chart,
    appVersion: r.app_version,
  }));
}

export type HelmRevision = {
  revision: number;
  updated: string;
  status: string;
  chart: string;
  description: string;
};

export function helmHistoryCommand(context: string | undefined, ns: string, name: string) {
  check(ns, name);
  return `${kubePrelude(context)}
H history ${name} -n ${ns} --max 20 -o json 2>&1`;
}

export function parseHelmHistory(out: string): HelmRevision[] {
  const i = out.indexOf('[');
  if (i < 0) throw new Error(out.trim().split('\n').slice(-3).join('\n'));
  return (JSON.parse(out.slice(i)) as Record<string, string>[])
    .map((r) => ({
      revision: Number(r.revision) || 0,
      updated: r.updated,
      status: r.status,
      chart: r.chart,
      description: r.description,
    }))
    .reverse();
}

export function helmRollback(
  server: Server,
  context: string | undefined,
  ns: string,
  name: string,
  revision: number,
) {
  check(ns, name);
  return kubeAction(
    server,
    tr(
      `Helm: откат ${name} к ревизии ${revision}`,
      `Helm: roll back ${name} to revision ${revision}`,
    ),
    `${kubePrelude(context)}\nH rollback ${name} ${Math.floor(revision)} -n ${ns}`,
  );
}

const RE_CHART = /^[A-Za-z0-9._\-/:@]+$/;

/** helm upgrade with the release's values; `chart` = repo/name or an OCI ref. */
export async function helmUpgrade(
  server: Server,
  context: string | undefined,
  o: { ns: string; name: string; chart: string; version?: string; repoUrl?: string },
  onProgress?: (j: JobProgress) => void,
) {
  check(o.ns, o.name);
  if (!RE_CHART.test(o.chart)) throw new Error(tr('Некорректный чарт', 'Invalid chart'));
  if (o.version && !/^[A-Za-z0-9.+\-]+$/.test(o.version))
    throw new Error(tr('Некорректная версия', 'Invalid version'));
  if (o.repoUrl && !/^https?:\/\/[^\s'"`$\\]+$/.test(o.repoUrl))
    throw new Error(tr('Некорректный адрес репозитория', 'Invalid repository URL'));
  const repo = o.chart.includes('/') && !o.chart.startsWith('oci://') ? o.chart.split('/')[0] : '';
  const script = `${kubePrelude(context)}
${o.repoUrl && repo ? `echo "==> helm repo add ${repo}"\nH repo add ${shq(repo)} ${shq(o.repoUrl)} --force-update 2>&1 | tail -n 2` : ''}
echo "==> helm repo update"
H repo update 2>&1 | tail -n 3
echo "==> helm upgrade ${o.name}"
# --reuse-values alone breaks when the new chart version adds values (nil pointer in templates);
# Helm 3.14+ merges the new defaults with the release's own values.
RV=--reuse-values; H upgrade --help 2>/dev/null | grep -q -- --reset-then-reuse-values && RV=--reset-then-reuse-values
H upgrade ${o.name} ${shq(o.chart)} -n ${o.ns} $RV${o.version ? ` --version ${shq(o.version)}` : ''} --wait --timeout 10m > /tmp/sm-helm.$$ 2>&1
rc=$?
tail -n 30 /tmp/sm-helm.$$; rm -f /tmp/sm-helm.$$
exit $rc`;
  const job = await runJob(
    server,
    tr(`Helm upgrade ${o.name}`, `Helm upgrade ${o.name}`),
    script,
    onProgress,
    {
      maxMinutes: 15,
    },
  );
  if (job.rc !== 0)
    throw new Error(
      job.lines
        .filter((l) => !l.startsWith('==> '))
        .slice(-5)
        .join('\n') || tr('Обновление не удалось', 'Upgrade failed'),
    );
  return job;
}

export function helmUninstall(
  server: Server,
  context: string | undefined,
  ns: string,
  name: string,
) {
  check(ns, name);
  return kubeAction(
    server,
    tr(`Helm: удалён релиз ${name}`, `Helm: release ${name} uninstalled`),
    `${kubePrelude(context)}\nH uninstall ${name} -n ${ns} --wait --timeout 5m`,
  );
}

// ---------- k3s install / join ----------

export async function installK3s(
  server: Server,
  o: { join?: { url: string; token: string }; noTraefik?: boolean },
  onProgress?: (j: JobProgress) => void,
) {
  if (o.join) {
    if (!/^https:\/\/[A-Za-z0-9.\-:[\]]+:\d+$/.test(o.join.url)) throw new Error('bad url');
    if (!/^[A-Za-z0-9:._]+$/.test(o.join.token)) throw new Error('bad token');
  }
  const env = o.join
    ? `K3S_URL=${shq(o.join.url)} K3S_TOKEN=${shq(o.join.token)} `
    : o.noTraefik
      ? `INSTALL_K3S_EXEC='--disable=traefik' `
      : '';
  const script = `set -e
command -v curl >/dev/null 2>&1 || command -v wget >/dev/null 2>&1 || { echo "${tr('Нужен curl или wget', 'curl or wget is required')}"; exit 1; }
if command -v k3s >/dev/null 2>&1 && [ -z "${o.join ? '1' : ''}" ]; then echo "${tr('k3s уже установлен', 'k3s is already installed')}"; k3s --version | head -n 1; exit 0; fi
echo "==> ${o.join ? tr('Присоединение к кластеру', 'Joining the cluster') : tr('Установка k3s', 'Installing k3s')}"
# firewalld (AlmaLinux, Rocky, CentOS) drops pod and service traffic: without this DNS inside the cluster fails.
if command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then
  echo "${tr('firewalld: сети подов 10.42.0.0/16 и сервисов 10.43.0.0/16 добавлены в доверенные', 'firewalld: pod network 10.42.0.0/16 and service network 10.43.0.0/16 added as trusted')}"
  firewall-cmd -q --permanent --zone=trusted --add-source=10.42.0.0/16 || true
  firewall-cmd -q --permanent --zone=trusted --add-source=10.43.0.0/16 || true
${
  o.join
    ? `  # A node: kubelet metrics and flannel VXLAN between nodes.
  firewall-cmd -q --permanent --add-port=10250/tcp --add-port=8472/udp || true
`
    : ''
}  firewall-cmd -q --reload || true
fi
if command -v curl >/dev/null 2>&1; then curl -sfL https://get.k3s.io -o /tmp/sm-k3s-install.sh; else wget -qO /tmp/sm-k3s-install.sh https://get.k3s.io; fi || { echo "${tr('Не скачался установщик с get.k3s.io', 'Could not download the installer from get.k3s.io')}"; exit 1; }
${env}sh /tmp/sm-k3s-install.sh > /tmp/sm-k3s.log 2>&1 || { tail -n 30 /tmp/sm-k3s.log; exit 1; }
grep -vE 'Skipping|Finding' /tmp/sm-k3s.log | tail -n 20
rm -f /tmp/sm-k3s-install.sh /tmp/sm-k3s.log
echo "==> ${tr('Проверка', 'Checking')}"
${
  o.join
    ? 'sleep 5; systemctl is-active k3s-agent 2>/dev/null || rc-service k3s-agent status 2>/dev/null'
    : 'for i in $(seq 1 30); do k3s kubectl get nodes >/dev/null 2>&1 && break; sleep 3; done; k3s kubectl get nodes'
}`;
  const job = await runJob(
    server,
    o.join ? tr('Присоединить к k3s', 'Join k3s') : tr('Установка k3s', 'Install k3s'),
    script,
    onProgress,
    {
      maxMinutes: 15,
    },
  );
  if (job.rc !== 0)
    throw new Error(
      job.lines
        .filter((l) => !l.startsWith('==> '))
        .slice(-5)
        .join('\n') || tr('Установка не удалась', 'Install failed'),
    );
  return job;
}

/** URL and token for joining nodes to the k3s server on this host. */
export async function k3sJoinInfo(server: Server): Promise<{ url: string; token: string }> {
  // Nodes are about to join: firewalld must let in the API (6443), kubelet and flannel.
  const fw = `if command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then firewall-cmd -q --permanent --add-port=6443/tcp --add-port=10250/tcp --add-port=8472/udp && firewall-cmd -q --reload; fi >/dev/null 2>&1`;
  const r = await runShell(
    server,
    `cat /var/lib/rancher/k3s/server/node-token 2>/dev/null; echo; ${fw}; echo "ip=$(k3s kubectl get node "$(hostname)" -o jsonpath='{.status.addresses[?(@.type=="InternalIP")].address}' 2>/dev/null)"`,
    { root: true },
  );
  const token = r.stdout.split('\n')[0].trim();
  const ip = r.stdout.match(/^ip=(.*)$/m)?.[1]?.trim() || server.host;
  if (!/^[A-Za-z0-9:._]+$/.test(token))
    throw new Error(tr('На этом сервере нет k3s-сервера', 'There is no k3s server on this host'));
  return { url: `https://${ip.includes(':') ? `[${ip}]` : ip}:6443`, token };
}

// ---------- helm install ----------

export async function installHelm(server: Server, onProgress?: (j: JobProgress) => void) {
  const script = `set -e
echo "==> ${tr('Установка Helm', 'Installing Helm')}"
U=https://raw.githubusercontent.com/helm/helm/main/scripts/get-helm-3
if command -v curl >/dev/null 2>&1; then curl -fsSL "$U" -o /tmp/sm-get-helm.sh; else wget -qO /tmp/sm-get-helm.sh "$U"; fi
command -v bash >/dev/null 2>&1 || { echo "${tr('Установщику Helm нужен bash', 'The Helm installer needs bash')}"; exit 1; }
command -v openssl >/dev/null 2>&1 || { echo "${tr('Установщику Helm нужен openssl (проверка контрольной суммы)', 'The Helm installer needs openssl (checksum)')}"; exit 1; }
HELM_INSTALL_DIR=/usr/local/bin bash /tmp/sm-get-helm.sh > /tmp/sm-get-helm.log 2>&1 || { tail -n 8 /tmp/sm-get-helm.log; exit 1; }
tail -n 3 /tmp/sm-get-helm.log; rm -f /tmp/sm-get-helm.log
rm -f /tmp/sm-get-helm.sh
helm version --short`;
  const job = await runJob(server, tr('Установка Helm', 'Install Helm'), script, onProgress, {
    maxMinutes: 10,
  });
  if (job.rc !== 0)
    throw new Error(
      job.lines
        .filter((l) => !l.startsWith('==> '))
        .slice(-4)
        .join('\n') || 'helm',
    );
  return job;
}

/** Removes the helm binary and (optionally) its repos and cache. Releases in the cluster stay. */
export function uninstallHelm(server: Server, withData: boolean) {
  const data = withData
    ? 'rm -rf /root/.config/helm /root/.cache/helm /root/.local/share/helm'
    : '';
  return logged(server, tr('Helm удалён', 'Helm removed'), async () => {
    const r = await runShell(
      server,
      `for b in /usr/local/bin/helm /usr/bin/helm; do [ -f "$b" ] && ! { command -v dpkg >/dev/null 2>&1 && dpkg -S "$b" >/dev/null 2>&1; } && rm -f "$b"; done
command -v snap >/dev/null 2>&1 && snap list helm >/dev/null 2>&1 && snap remove helm >/dev/null 2>&1
command -v dpkg >/dev/null 2>&1 && dpkg -s helm >/dev/null 2>&1 && DEBIAN_FRONTEND=noninteractive apt-get remove -y -qq helm >/dev/null 2>&1
${data}
command -v helm >/dev/null 2>&1 && { echo "${tr('Остался', 'Still present:')} $(command -v helm)"; exit 1; }
echo __RM_OK__`,
      { root: true },
    );
    if (!r.stdout.includes('__RM_OK__'))
      throw new Error(r.stdout.trim().split('\n').slice(-2).join('\n') || 'helm');
  });
}

/**
 * Removes k3s with its own uninstall script: the server (all workloads and
 * cluster data!) or the agent (this node leaves the cluster).
 */
export async function uninstallK3s(server: Server, onProgress?: (j: JobProgress) => void) {
  const script = `echo "==> ${tr('Удаление k3s', 'Removing k3s')}"
if [ -x /usr/local/bin/k3s-uninstall.sh ]; then U=/usr/local/bin/k3s-uninstall.sh
elif [ -x /usr/local/bin/k3s-agent-uninstall.sh ]; then U=/usr/local/bin/k3s-agent-uninstall.sh
else echo "${tr('Скрипт удаления k3s не найден — k3s ставился не через get.k3s.io', 'k3s uninstall script not found — k3s was not installed via get.k3s.io')}"; exit 1; fi
"$U" > /tmp/sm-k3s-rm.log 2>&1; rc=$?
tail -n 8 /tmp/sm-k3s-rm.log; rm -f /tmp/sm-k3s-rm.log
[ $rc -eq 0 ] || exit $rc
command -v k3s >/dev/null 2>&1 && { echo "${tr('k3s всё ещё на месте', 'k3s is still there')}"; exit 1; }
echo "==> ${tr('Готово', 'Done')}"`;
  const job = await runJob(server, tr('Удаление k3s', 'Remove k3s'), script, onProgress, {
    maxMinutes: 15,
  });
  if (job.rc !== 0)
    throw new Error(
      job.lines
        .filter((l) => !l.startsWith('==> '))
        .slice(-5)
        .join('\n') || tr('Удалить не получилось', 'Removal failed'),
    );
  return job;
}

// ---------- nodes ↔ app servers ----------

/** App servers that are nodes of this cluster (by address or name). */
export function clusterServers<
  S extends { id: string; host: string; name: string; tags?: string[] },
>(nodes: KubeNode[], servers: S[]): { node: KubeNode; server: S }[] {
  const out: { node: KubeNode; server: S }[] = [];
  for (const node of nodes) {
    const s = servers.find(
      (x) =>
        (node.ip && x.host === node.ip) ||
        x.host === node.name ||
        x.name.toLowerCase() === node.name.toLowerCase(),
    );
    if (s) out.push({ node, server: s });
  }
  return out;
}

/** Revisions from `kubectl rollout history` (number + change cause). */
export function parseRolloutHistory(out: string): {
  history: { revision: number; cause: string }[];
  status: string;
} {
  const [hist, status = ''] = out.replace(/\r/g, '').split('@@STATUS');
  const history = hist
    .split('\n')
    .map((l) => l.match(/^(\d+)\s+(.*)$/))
    .filter((m): m is RegExpMatchArray => !!m)
    .map((m) => ({ revision: Number(m[1]), cause: m[2].trim() === '<none>' ? '' : m[2].trim() }))
    .reverse();
  return { history, status: status.trim() };
}
