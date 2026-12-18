import {
  NoClusterError,
  NoKubeError,
  STATUS_COLOR,
  kubeAge,
  parseConfigData,
  parseConfigList,
  parseEvents,
  parseHelmHistory,
  parseHelmList,
  parseNet,
  parseOverview,
  parsePods,
  parseRolloutHistory,
  parseWorkloads,
  podColor,
  validName,
  validNs,
} from '@/lib/k8s';

// All fixtures here are hand-written: no cluster was started. They follow what the
// module's commands print — kubectl jsonpath with "\t"/"\n" separators, a go-template
// for config maps, `kubectl version -o json` through grep/cut, `kubectl top nodes
// --no-headers`, `helm list/history -o json` — with values typical for a k3s 1.33 node.

// ---------- overview ----------

const LABELS_CP =
  '{"beta.kubernetes.io/arch":"amd64","beta.kubernetes.io/instance-type":"k3s","beta.kubernetes.io/os":"linux","kubernetes.io/arch":"amd64","kubernetes.io/hostname":"k3s-1","kubernetes.io/os":"linux","node-role.kubernetes.io/control-plane":"true","node-role.kubernetes.io/master":"true","node.kubernetes.io/instance-type":"k3s"}';
const LABELS_WORKER = '{"kubernetes.io/arch":"arm64","kubernetes.io/hostname":"worker-2"}';

const OVERVIEW = `bin=k3s kubectl
cfg=/etc/rancher/k3s/k3s.yaml
@@CTX
default
staging
@@CUR
default
@@VER
v1.33.5+k3s1
v1.33.5+k3s1
@@NODES
k3s-1\tTrue\t${LABELS_CP}\tv1.33.5+k3s1\t192.168.1.10
worker-2\tFalse\t${LABELS_WORKER}\tv1.32.9+k3s1\t192.168.1.11
@@TOP
k3s-1   250m   6%    1843Mi   47%
worker-2   <unknown>   <unknown>   <unknown>   <unknown>
@@NS
default
kube-system
kube-public
kube-node-lease
@@HELM
v3.16.3+gcfd0749
@@K3S
yes
@@END
`;

describe('parseOverview', () => {
  test('k3s single server + a NotReady worker', () => {
    const o = parseOverview(OVERVIEW);
    expect(o).toEqual({
      binary: 'k3s kubectl',
      kubeconfig: '/etc/rancher/k3s/k3s.yaml',
      contexts: ['default', 'staging'],
      context: 'default',
      client: 'v1.33.5+k3s1',
      server: 'v1.33.5+k3s1',
      nodes: [
        {
          name: 'k3s-1',
          ready: true,
          roles: 'control-plane, master',
          version: 'v1.33.5+k3s1',
          ip: '192.168.1.10',
          cpu: '250m',
          cpuPct: 6,
          mem: '1843Mi',
          memPct: 47,
        },
        {
          name: 'worker-2',
          ready: false,
          roles: 'worker',
          version: 'v1.32.9+k3s1',
          ip: '192.168.1.11',
        },
      ],
      namespaces: ['default', 'kube-system', 'kube-public', 'kube-node-lease'],
      metrics: true,
      helm: 'v3.16.3+gcfd0749',
      k3sServer: true,
    });
  });

  test('selected context wins; no metrics-server, no helm, unreachable server version', () => {
    const out = OVERVIEW.replace(/@@VER\n.*\n.*\n/, '@@VER\nv1.31.0\n')
      .replace(/@@TOP\n[\s\S]*?@@NS/, '@@TOP\n@@NS')
      .replace(/@@HELM\n.*\n/, '@@HELM\n')
      .replace(/@@K3S\nyes\n/, '@@K3S\n');
    const o = parseOverview(out, 'staging');
    expect(o.context).toBe('staging');
    expect(o.client).toBe('v1.31.0');
    expect(o.server).toBe('');
    expect(o.metrics).toBe(false);
    expect(o.nodes[0].cpu).toBeUndefined();
    expect(o.helm).toBe('');
    expect(o.k3sServer).toBe(false);
  });

  test('kubectl without a cluster: NoClusterError', () => {
    const out = OVERVIEW.replace(
      /@@NODES\n[\s\S]*?@@TOP/,
      '@@NODES\nThe connection to the server localhost:8080 was refused - did you specify the right host or port?\n@@TOP',
    );
    expect(() => parseOverview(out)).toThrow(NoClusterError);
  });

  test('other kubectl error is passed on', () => {
    const out = OVERVIEW.replace(
      /@@NODES\n[\s\S]*?@@TOP/,
      '@@NODES\nerror: You must be logged in to the server (Unauthorized)\n@@TOP',
    );
    let err: unknown;
    try {
      parseOverview(out);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(NoKubeError);
    expect((err as Error).message).toBe(
      'error: You must be logged in to the server (Unauthorized)',
    );
  });

  test('no kubectl, no marker', () => {
    expect(() => parseOverview('__NOKUBE__\n')).toThrow(NoKubeError);
    expect(() => parseOverview('')).toThrow('Сервер не ответил');
    expect(() => parseOverview(OVERVIEW.replace('@@END', ''))).toThrow('Сервер не ответил');
  });

  // Was a bug (fixed): sections are cut with split("@@X\n"); with CRLF nothing matches and the overview comes back empty (no nodes, no contexts) instead of the same data.
  test('CRLF', () => {
    expect(parseOverview(OVERVIEW.replace(/\n/g, '\r\n')).nodes).toHaveLength(2);
  });
});

// ---------- pods ----------

const T0 = '2026-12-01T10:00:00Z';
const PODS = `@@PODS
kube-system\tcoredns-697968c856-x2v8p\tRunning\t${T0}\tk3s-1\tReplicaSet/coredns-697968c856\t\t\t\tcoredns|true|0||;
default\tapi-7d9f8c-abcde\tRunning\t2026-12-17T09:00:00Z\tk3s-1\tReplicaSet/api-7d9f8c\t\t\t\tapi|false|12|CrashLoopBackOff|Error;sidecar|true|0||;
default\tweb-0\tPending\t2026-12-18T08:00:00Z\t\tStatefulSet/web\t\t\t\tweb|false|0|ImagePullBackOff|;
default\tmigrate-x7k2p\tPending\t2026-12-18T08:01:00Z\tk3s-1\tJob/migrate\t\t\tinit-db|false|3|CrashLoopBackOff|Error;\tapp|false|0|PodInitializing|;
default\tbackup-29001-q8w\tSucceeded\t2026-12-18T03:00:00Z\tk3s-1\tJob/backup-29001\t\t\t\tbackup|false|0|Completed|;
default\tcache-5c4\tFailed\t2026-12-10T00:00:00Z\tk3s-1\tReplicaSet/cache-5c4\t\tEvicted\t\tredis|false|0|ContainerStatusUnknown|;
default\tworker-oom\tRunning\t2026-12-18T07:00:00Z\tk3s-1\t/\t\t\t\tw|false|3||OOMKilled;
default\told-api-1\tRunning\t2026-12-01T00:00:00Z\tk3s-1\tReplicaSet/old\t2026-12-18T09:00:00Z\t\t\tapi|true|0||;
@@END
`;

describe('parsePods', () => {
  const pods = parsePods(PODS);
  const by = (name: string) => pods.find((p) => p.name === name)!;

  test('problems first, then by namespace and name', () => {
    expect(pods.map((p) => [p.name, p.problem])).toEqual([
      ['api-7d9f8c-abcde', true],
      ['cache-5c4', true],
      ['migrate-x7k2p', true],
      ['web-0', true],
      ['worker-oom', true],
      ['backup-29001-q8w', false],
      ['old-api-1', false],
      ['coredns-697968c856-x2v8p', false],
    ]);
  });

  test('healthy pod', () => {
    expect(by('coredns-697968c856-x2v8p')).toEqual({
      ns: 'kube-system',
      name: 'coredns-697968c856-x2v8p',
      phase: 'Running',
      status: 'Running',
      created: Date.parse(T0),
      node: 'k3s-1',
      owner: 'ReplicaSet/coredns-697968c856',
      containers: [{ name: 'coredns', ready: true, restarts: 0, reason: '', lastReason: '' }],
      restarts: 0,
      ready: '1/1',
      problem: false,
      terminating: false,
    });
  });

  test('statuses as kubectl shows them', () => {
    expect(by('api-7d9f8c-abcde')).toMatchObject({
      status: 'CrashLoopBackOff',
      restarts: 12,
      ready: '1/2',
    });
    expect(by('api-7d9f8c-abcde').containers[0].lastReason).toBe('Error');
    expect(by('web-0')).toMatchObject({ status: 'ImagePullBackOff', node: '', ready: '0/1' });
    expect(by('migrate-x7k2p').status).toBe('Init:CrashLoopBackOff');
    expect(by('backup-29001-q8w')).toMatchObject({ status: 'Succeeded', problem: false });
    expect(by('cache-5c4').status).toBe('ContainerStatusUnknown');
    expect(by('worker-oom')).toMatchObject({ status: 'OOMKilled', owner: '', restarts: 3 });
    expect(by('old-api-1')).toMatchObject({
      status: 'Terminating',
      terminating: true,
      problem: false,
    });
  });

  test('colors', () => {
    expect(podColor(by('coredns-697968c856-x2v8p'))).toBe(STATUS_COLOR.ok);
    expect(podColor(by('api-7d9f8c-abcde'))).toBe(STATUS_COLOR.bad);
    expect(podColor(by('web-0'))).toBe(STATUS_COLOR.bad);
    expect(podColor(by('old-api-1'))).toBe(STATUS_COLOR.muted);
    expect(podColor(by('backup-29001-q8w'))).toBe(STATUS_COLOR.muted);
    expect(
      podColor({ status: 'ContainerCreating', problem: true, phase: 'Pending', terminating: false }),
    ).toBe(STATUS_COLOR.warn);
  });

  test('empty namespace', () => {
    expect(parsePods('@@PODS\n@@END\n')).toEqual([]);
  });

  test('kubectl error / no kubectl', () => {
    expect(() =>
      parsePods(
        '@@PODS\nError from server (Forbidden): pods is forbidden: User "dev" cannot list resource "pods"\n@@END\n',
      ),
    ).toThrow('Error from server (Forbidden)');
    expect(() => parsePods('__NOKUBE__')).toThrow(NoKubeError);
  });

  test('no marker: empty list (no check)', () => {
    expect(parsePods('')).toEqual([]);
  });

  // Was a bug (fixed): the "@@PODS\n" split misses with CRLF and the pod list comes back empty.
  test('CRLF', () => {
    expect(parsePods(PODS.replace(/\n/g, '\r\n'))).toHaveLength(8);
  });
});

// ---------- events ----------

describe('parseEvents', () => {
  test('lastTimestamp or eventTime, newest first, message with a tab', () => {
    const ev = parseEvents(`@@EV
2026-12-18T08:00:00Znull\tWarning\tBackOff\t42\tBack-off restarting failed container api in pod api-7d9f8c-abcde_default(1b2c)
null2026-12-18T08:05:00.123456Z\tNormal\tScheduled\t\tSuccessfully assigned default/api-7d9f8c-abcde to k3s-1
2026-12-18T07:00:00Znull\tNormal\tPulled\t1\tContainer image "ghcr.io/acme/api:1.4" already present\twith tab
@@END
`);
    expect(ev).toEqual([
      {
        time: Date.parse('2026-12-18T08:05:00.123456Z'),
        type: 'Normal',
        reason: 'Scheduled',
        count: 1,
        message: 'Successfully assigned default/api-7d9f8c-abcde to k3s-1',
      },
      {
        time: Date.parse('2026-12-18T08:00:00Z'),
        type: 'Warning',
        reason: 'BackOff',
        count: 42,
        message: 'Back-off restarting failed container api in pod api-7d9f8c-abcde_default(1b2c)',
      },
      {
        time: Date.parse('2026-12-18T07:00:00Z'),
        type: 'Normal',
        reason: 'Pulled',
        count: 1,
        message: 'Container image "ghcr.io/acme/api:1.4" already present\twith tab',
      },
    ]);
  });

  test('no events, no kubectl', () => {
    expect(parseEvents('@@EV\n@@END\n')).toEqual([]);
    expect(() => parseEvents('__NOKUBE__')).toThrow(NoKubeError);
  });
});

// ---------- workloads ----------

describe('parseWorkloads', () => {
  const out = `@@WL
Deployment\tdefault\tapi\t3\t2\t3\t2\tghcr.io/acme/api:1.4 busybox:1.36 \t2026-11-01T00:00:00Z
Deployment\tdefault\toff\t0\t\t\t\tnginx:1.27 \t2026-11-02T00:00:00Z
StatefulSet\tdefault\tdb\t1\t\t1\t\tpostgres:17 \t2026-11-03T00:00:00Z
DaemonSet\tkube-system\tsvclb-traefik-4f9b1c2e\t1\t1\t1\t1\trancher/klipper-lb:v0.4.13 rancher/klipper-lb:v0.4.13 \t2026-11-04T00:00:00Z
Deployment\tkube-system\tcoredns\t1\t1\t1\t1\trancher/mirrored-coredns-coredns:1.12.3 \t2026-11-04T00:00:00Z
@@END
`;

  test('replica counts, images, problems first', () => {
    const w = parseWorkloads(out);
    expect(w.map((x) => [x.kind, x.name, x.desired, x.ready, x.updated, x.available, x.problem])).toEqual([
      ['Deployment', 'api', 3, 2, 3, 2, true],
      ['StatefulSet', 'db', 1, 0, 1, 0, true],
      ['Deployment', 'off', 0, 0, 0, 0, false],
      ['Deployment', 'coredns', 1, 1, 1, 1, false],
      ['DaemonSet', 'svclb-traefik-4f9b1c2e', 1, 1, 1, 1, false],
    ]);
    expect(w[0].images).toEqual(['ghcr.io/acme/api:1.4', 'busybox:1.36']);
    expect(w[0].created).toBe(Date.parse('2026-11-01T00:00:00Z'));
  });

  test('empty, error, no kubectl', () => {
    expect(parseWorkloads('@@WL\n@@END')).toEqual([]);
    expect(() =>
      parseWorkloads('@@WL\nerror: the server doesn\'t have a resource type "statefulsets"\n@@END\n'),
    ).toThrow('the server doesn');
    expect(() => parseWorkloads('__NOKUBE__')).toThrow(NoKubeError);
  });
});

describe('parseRolloutHistory', () => {
  test('kubectl rollout history + status', () => {
    const r = parseRolloutHistory(`deployment.apps/api
REVISION  CHANGE-CAUSE
1         <none>
2         kubectl set image deployment/api api=ghcr.io/acme/api:1.4
3         <none>

@@STATUS
Waiting for deployment "api" rollout to finish: 2 of 3 updated replicas are available...
error: timed out waiting for the condition
`);
    expect(r.history).toEqual([
      { revision: 3, cause: '' },
      { revision: 2, cause: 'kubectl set image deployment/api api=ghcr.io/acme/api:1.4' },
      { revision: 1, cause: '' },
    ]);
    expect(r.status).toBe(
      'Waiting for deployment "api" rollout to finish: 2 of 3 updated replicas are available...\nerror: timed out waiting for the condition',
    );
  });

  test('not found, no status part', () => {
    expect(
      parseRolloutHistory('Error from server (NotFound): deployments.apps "x" not found\n'),
    ).toEqual({ history: [], status: '' });
  });

  // Was a bug (fixed): /^(\d+)\s+(.*)$/ has no "m" flag and "." stops at "\r", so with CRLF no revision line matches and the history is empty.
  test('CRLF', () => {
    const r = parseRolloutHistory('REVISION  CHANGE-CAUSE\r\n1         <none>\r\n2         fix\r\n@@STATUS\r\ndone\r\n');
    expect(r.history).toEqual([
      { revision: 2, cause: 'fix' },
      { revision: 1, cause: '' },
    ]);
    expect(r.status).toBe('done');
  });
});

// ---------- services and ingress ----------

describe('parseNet', () => {
  const out = `@@SVC
default\tkubernetes\tClusterIP\t10.43.0.1\thttps|443|6443||TCP;\t
kube-system\ttraefik\tLoadBalancer\t10.43.12.34\tweb|80|web|30080|TCP;websecure|443|websecure|30443|TCP;\t192.168.1.10
default\tapi\tNodePort\t10.43.5.6\t|8080|8080|31000|TCP;\t["203.0.113.7","203.0.113.8"]
default\tdns\tClusterIP\tNone\tdns|53||||UDP;\t
@@ING
default\tshop\tshop.example.com api.example.com \t["shop.example.com","api.example.com"] \t/>shop:80 /api>api:http \t192.168.1.10
default\tbare\t \t\t/>web:80 \t
@@END
`;

  test('services: ports, node ports, external addresses', () => {
    const { services } = parseNet(out);
    expect(services[0]).toEqual({
      ns: 'default',
      name: 'kubernetes',
      type: 'ClusterIP',
      clusterIP: '10.43.0.1',
      ports: [{ name: 'https', port: 443, target: '6443', nodePort: undefined, proto: 'TCP' }],
      external: [],
    });
    expect(services[1].ports).toEqual([
      { name: 'web', port: 80, target: 'web', nodePort: 30080, proto: 'TCP' },
      { name: 'websecure', port: 443, target: 'websecure', nodePort: 30443, proto: 'TCP' },
    ]);
    expect(services[1].external).toEqual(['192.168.1.10']);
    expect(services[2]).toMatchObject({
      type: 'NodePort',
      ports: [{ name: '', port: 8080, target: '8080', nodePort: 31000, proto: 'TCP' }],
      external: ['203.0.113.7', '203.0.113.8'],
    });
    // missing targetPort falls back to the port
    expect(services[3].ports[0]).toMatchObject({ port: 53, target: '53' });
  });

  test('ingresses', () => {
    const { ingresses } = parseNet(out);
    expect(ingresses).toEqual([
      {
        ns: 'default',
        name: 'shop',
        hosts: ['shop.example.com', 'api.example.com'],
        tls: ['shop.example.com', 'api.example.com'],
        paths: ['/>shop:80', '/api>api:http'],
        address: '192.168.1.10',
      },
      { ns: 'default', name: 'bare', hosts: [], tls: [], paths: ['/>web:80'], address: '' },
    ]);
  });

  test('empty, error, no kubectl', () => {
    expect(parseNet('@@SVC\n@@ING\n@@END\n')).toEqual({ services: [], ingresses: [] });
    expect(() =>
      parseNet('@@SVC\nerror: the server has asked for the client to provide credentials\n@@ING\n@@END\n'),
    ).toThrow('provide credentials');
    expect(() => parseNet('__NOKUBE__')).toThrow(NoKubeError);
  });
});

// ---------- config maps and secrets ----------

describe('parseConfigList / parseConfigData', () => {
  test('go-template list; helm release secrets hidden', () => {
    const l = parseConfigList(`@@CFG
ConfigMap\tdefault\tkube-root-ca.crt\t1\t<no value>
ConfigMap\tdefault\tapp-config\t2\t<no value>
Secret\tdefault\tdb-creds\t2\tOpaque
Secret\tdefault\tempty\t0\tOpaque
Secret\tdefault\tsh.helm.release.v1.shop.v1\t1\thelm.sh/release.v1
Secret\tdefault\tregistry\t1\tkubernetes.io/dockerconfigjson
@@END
`);
    expect(l).toEqual([
      { kind: 'ConfigMap', ns: 'default', name: 'kube-root-ca.crt', keys: 1, type: '' },
      { kind: 'ConfigMap', ns: 'default', name: 'app-config', keys: 2, type: '' },
      { kind: 'Secret', ns: 'default', name: 'db-creds', keys: 2, type: 'Opaque' },
      { kind: 'Secret', ns: 'default', name: 'empty', keys: 0, type: 'Opaque' },
      {
        kind: 'Secret',
        ns: 'default',
        name: 'registry',
        keys: 1,
        type: 'kubernetes.io/dockerconfigjson',
      },
    ]);
    expect(parseConfigList('@@CFG\n@@END')).toEqual([]);
    expect(() => parseConfigList('@@CFG\nerror: unknown\n@@END')).toThrow('error: unknown');
  });

  test('config map data as is; secrets decoded (UTF-8 and binary)', () => {
    expect(
      parseConfigData('ConfigMap', '{"LOG_LEVEL":"debug","app.conf":"a=1\\nb=2"}'),
    ).toEqual({ LOG_LEVEL: 'debug', 'app.conf': 'a=1\nb=2' });
    expect(
      parseConfigData(
        'Secret',
        '{"name":"0J/RgNC40LLQtdGC","password":"czNjcjN0","raw":"/w==","bad":"%%%"}',
      ),
    ).toEqual({ name: 'Привет', password: 's3cr3t', raw: 'ÿ', bad: '%%%' });
  });

  test('empty data and errors', () => {
    expect(parseConfigData('Secret', '')).toEqual({});
    expect(parseConfigData('ConfigMap', '{}')).toEqual({});
    expect(parseConfigData('ConfigMap', 'map[]\n')).toEqual({});
    expect(() =>
      parseConfigData('Secret', 'Error from server (NotFound): secrets "x" not found\n'),
    ).toThrow('Error from server (NotFound): secrets "x" not found');
    expect(parseConfigData('ConfigMap', '{"a":"1"}\r\n')).toEqual({ a: '1' });
  });
});

// ---------- helm ----------

const HELM_JSON =
  '[{"name":"traefik","namespace":"kube-system","revision":"1","updated":"2026-12-01 10:00:00.123456789 +0000 UTC","status":"deployed","chart":"traefik-34.2.1+up34.2.0","app_version":"v3.3.6"},{"name":"traefik-crd","namespace":"kube-system","revision":"1","updated":"2026-12-01 10:00:00.1 +0000 UTC","status":"deployed","chart":"traefik-crd-34.2.1+up34.2.0","app_version":"v3.3.6"},{"name":"shop","namespace":"default","revision":"4","updated":"2026-12-17 21:13:05.5 +0300 MSK","status":"failed","chart":"shop-1.2.0","app_version":"1.2"}]';

describe('parseHelmList', () => {
  test('releases; k3s HelmChart ones marked managed; kubeconfig warning before the JSON', () => {
    const r = parseHelmList(`@@MANAGED
kube-system\tkube-system\ttraefik
kube-system\tkube-system\ttraefik-crd
@@LIST
WARNING: Kubernetes configuration file is group-readable. This is insecure. Location: /etc/rancher/k3s/k3s.yaml
${HELM_JSON}
`);
    expect(r).toEqual([
      {
        managed: true,
        name: 'traefik',
        ns: 'kube-system',
        revision: 1,
        updated: '2026-12-01 10:00:00.123456789 +0000 UTC',
        status: 'deployed',
        chart: 'traefik-34.2.1+up34.2.0',
        appVersion: 'v3.3.6',
      },
      expect.objectContaining({ name: 'traefik-crd', managed: true }),
      expect.objectContaining({ name: 'shop', ns: 'default', revision: 4, status: 'failed', managed: false }),
    ]);
  });

  test('HelmChart with an empty targetNamespace uses its own namespace', () => {
    const r = parseHelmList(`@@MANAGED\n\tkube-system\ttraefik\n@@LIST\n${HELM_JSON}`)!;
    expect(r[0].managed).toBe(true);
  });

  test('no helm, empty list, helm error, no kubectl', () => {
    expect(parseHelmList('__NOHELM__\n')).toBeNull();
    expect(parseHelmList('@@MANAGED\n@@LIST\n[]\n')).toEqual([]);
    expect(() =>
      parseHelmList(
        '@@MANAGED\n@@LIST\nError: Kubernetes cluster unreachable: Get "https://127.0.0.1:6443/version": dial tcp 127.0.0.1:6443: connect: connection refused\n',
      ),
    ).toThrow('Kubernetes cluster unreachable');
    expect(() => parseHelmList('__NOKUBE__')).toThrow(NoKubeError);
  });

  // Was a bug (fixed): with CRLF the "@@MANAGED\n" split misses, so k3s-managed releases are not marked managed.
  test('CRLF', () => {
    const r = parseHelmList(
      `@@MANAGED\nkube-system\tkube-system\ttraefik\n@@LIST\n${HELM_JSON}\n`.replace(/\n/g, '\r\n'),
    )!;
    expect(r[0].managed).toBe(true);
  });
});

describe('parseHelmHistory', () => {
  test('newest first', () => {
    const h = parseHelmHistory(
      '[{"revision":1,"updated":"2026-11-01T10:00:00.1+00:00","status":"superseded","chart":"shop-1.0.0","app_version":"1.0","description":"Install complete"},{"revision":2,"updated":"2026-12-17T21:13:05.5+03:00","status":"deployed","chart":"shop-1.2.0","app_version":"1.2","description":"Upgrade complete"}]\n',
    );
    expect(h).toEqual([
      {
        revision: 2,
        updated: '2026-12-17T21:13:05.5+03:00',
        status: 'deployed',
        chart: 'shop-1.2.0',
        description: 'Upgrade complete',
      },
      {
        revision: 1,
        updated: '2026-11-01T10:00:00.1+00:00',
        status: 'superseded',
        chart: 'shop-1.0.0',
        description: 'Install complete',
      },
    ]);
  });

  test('error', () => {
    expect(() => parseHelmHistory('Error: release: not found\n')).toThrow(
      'Error: release: not found',
    );
    expect(() => parseHelmHistory('')).toThrow();
  });
});

// ---------- small helpers ----------

describe('kubeAge / names', () => {
  test('kubectl-style ages', () => {
    const now = Date.parse('2026-12-18T12:00:00Z');
    expect(kubeAge(0, now)).toBe('');
    expect(kubeAge(now - 40_000, now)).toBe('40s');
    expect(kubeAge(now - 119_000, now)).toBe('119s');
    expect(kubeAge(now - 12 * 60_000, now)).toBe('12m');
    expect(kubeAge(now - 3 * 3600_000, now)).toBe('3h');
    expect(kubeAge(now - 47 * 3600_000, now)).toBe('47h');
    expect(kubeAge(now - 5 * 86400_000, now)).toBe('5d');
    expect(kubeAge(now + 5000, now)).toBe('0s');
  });

  test('namespace and resource names', () => {
    expect(validNs('kube-system')).toBe(true);
    expect(validNs('Kube')).toBe(false);
    expect(validNs('a'.repeat(64))).toBe(false);
    expect(validName('traefik-crd')).toBe(true);
    expect(validName('kube-root-ca.crt')).toBe(true);
    expect(validName('-x')).toBe(false);
    expect(validName('x;rm')).toBe(false);
  });
});
