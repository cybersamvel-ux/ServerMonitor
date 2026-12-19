import { isEn, tr } from './i18n';

export type AlertMetric =
  | 'cpu'
  | 'memory'
  | 'disk'
  | 'swap'
  | 'load1'
  | 'net_in'
  | 'net_out'
  | 'net_usage'
  | 'traffic_quota'
  | 'ssl_days'
  | 'site_down'
  | 'host_down'
  | 'login_new'
  | 'security_updates'
  | 'inodes'
  | 'disk_days'
  | 'disk_health'
  | 'backup_age'
  | 'service_down'
  | 'container_down'
  | 'container_unhealthy'
  | 'container_cpu'
  | 'container_memory'
  | 'k8s_pod'
  | 'k8s_node'
  | 'k8s_workload'
  | 'wp_updates';

export type AlertRule = {
  id: string;
  name: string;
  enabled: boolean;
  metric: AlertMetric;
  op: '>' | '<';
  threshold: number;
  forSeconds: number;
  target?: string;
  /** Containers a "*" rule skips. */
  exclude?: string[];
};

export type AlertEvent = {
  id: string;
  ruleId: string;
  ruleName: string;
  /** info = a one-off event (a login), nothing to resolve. */
  state: 'firing' | 'resolved' | 'info';
  value: number;
  ts: number;
  message: string;
  /** English text of the message (agent 0.3.2+). */
  messageEn?: string;
  /** Container a "*" rule fired for. */
  subject?: string;
  /** Agent 0.4.2+: what it is about and its headline. */
  metric?: AlertMetric;
  target?: string;
  /** host_down: the name of the watched server. */
  host?: string;
  title?: string;
  titleEn?: string;
};

/** Target of a container rule meaning "each container". */
export const ANY_CONTAINER = '*';

export const METRIC_LABELS: Record<AlertMetric, string> = {
  cpu: 'CPU',
  memory: tr('Память', 'Memory'),
  disk: tr('Диск /', 'Disk /'),
  swap: 'Swap',
  load1: tr('Средняя нагрузка', 'Load average'),
  net_in: tr('Входящий трафик', 'Inbound traffic'),
  net_out: tr('Исходящий трафик', 'Outbound traffic'),
  net_usage: tr('Загрузка канала', 'Link utilization'),
  traffic_quota: tr('Лимит трафика', 'Traffic quota'),
  ssl_days: tr('SSL-сертификат', 'SSL certificate'),
  site_down: tr('Сайт не отвечает', 'Site down'),
  host_down: tr('Другой сервер недоступен', 'Another server unreachable'),
  login_new: tr('Вход с нового адреса', 'Login from a new address'),
  security_updates: tr('Обновления безопасности', 'Security updates'),
  inodes: 'Inode',
  disk_days: tr('Прогноз заполнения диска', 'Disk fill forecast'),
  disk_health: tr('Состояние дисков', 'Disk health'),
  backup_age: tr('Бэкап', 'Backup'),
  service_down: tr('Сервис не активен', 'Service inactive'),
  container_down: tr('Контейнер упал', 'Container down'),
  container_unhealthy: tr('Контейнер нездоров', 'Container unhealthy'),
  container_cpu: tr('CPU контейнера', 'Container CPU'),
  container_memory: tr('Память контейнера', 'Container memory'),
  k8s_pod: tr('Под в аварии', 'Pod failing'),
  k8s_node: tr('Нода не готова', 'Node not ready'),
  k8s_workload: tr('Не хватает реплик', 'Replicas missing'),
  wp_updates: tr('Обновления безопасности WordPress', 'WordPress security updates'),
};

export const METRIC_GROUPS: { title: string; metrics: AlertMetric[] }[] = [
  { title: tr('Сервер', 'Server'), metrics: ['cpu', 'memory', 'disk', 'swap', 'load1'] },
  { title: tr('Сеть', 'Network'), metrics: ['net_in', 'net_out', 'net_usage', 'traffic_quota'] },
  { title: tr('Сайты', 'Sites'), metrics: ['ssl_days'] },
  {
    title: 'Docker',
    metrics: ['container_down', 'container_unhealthy', 'container_cpu', 'container_memory'],
  },
  { title: tr('Сервисы', 'Services'), metrics: ['service_down'] },
  { title: 'Kubernetes', metrics: ['k8s_pod', 'k8s_node', 'k8s_workload'] },
  { title: 'WordPress', metrics: ['wp_updates'] },
];

export const isKubeMetric = (m: AlertMetric) => m.startsWith('k8s_');

export const isContainerMetric = (m: AlertMetric) => m.startsWith('container_');
export const needsTarget = (m: AlertMetric) =>
  isContainerMetric(m) ||
  m === 'service_down' ||
  m === 'site_down' ||
  m === 'host_down' ||
  m === 'wp_updates';
export const hasThreshold = (m: AlertMetric) =>
  (!needsTarget(m) && m !== 'login_new' && !m.startsWith('k8s_')) ||
  m === 'container_cpu' ||
  m === 'container_memory';
const isMbit = (m: AlertMetric) => m === 'net_in' || m === 'net_out';
const isPercent = (m: AlertMetric) =>
  !['load1', 'ssl_days', 'security_updates', 'disk_days', 'backup_age', 'disk_health'].includes(
    m,
  ) && !isMbit(m);
/** Unit shown after a threshold. */
export const metricUnit = (m: AlertMetric) =>
  m === 'ssl_days' || m === 'security_updates' || m === 'disk_days'
    ? tr(' дн.', ' d')
    : m === 'backup_age'
      ? tr(' ч', ' h')
      : isMbit(m)
        ? tr(' Мбит/с', ' Mbit/s')
        : isPercent(m)
          ? '%'
          : '';

function minutes(sec: number) {
  if (!sec) return '';
  return sec < 60
    ? tr(` дольше ${sec} с`, ` for over ${sec} s`)
    : tr(` дольше ${Math.round(sec / 60)} мин`, ` for over ${Math.round(sec / 60)} min`);
}

/** Human description, e.g. "CPU > 90% дольше 5 мин", "Любой контейнер упал". */
export function describeRule(r: AlertRule) {
  const who =
    r.target === ANY_CONTAINER
      ? tr('любой контейнер', 'any container')
      : tr(`«${r.target ?? '?'}»`, `"${r.target ?? '?'}"`);
  switch (r.metric) {
    case 'k8s_pod':
      return (
        tr(
          'Под в CrashLoop, ImagePull, OOM или Pending',
          'Pod in CrashLoop, ImagePull, OOM or Pending',
        ) + minutes(r.forSeconds)
      );
    case 'k8s_node':
      return tr('Нода Kubernetes NotReady', 'Kubernetes node NotReady') + minutes(r.forSeconds);
    case 'k8s_workload':
      return (
        tr(
          'Deployment / StatefulSet / DaemonSet: не хватает реплик',
          'Deployment / StatefulSet / DaemonSet short of replicas',
        ) + minutes(r.forSeconds)
      );
    case 'container_down':
      return r.target === ANY_CONTAINER
        ? tr(`Любой контейнер упал`, `Any container down`) + minutes(r.forSeconds)
        : tr(`Контейнер «${r.target}» не работает`, `Container "${r.target}" down`) +
            minutes(r.forSeconds);
    case 'container_unhealthy':
      return (
        (r.target === ANY_CONTAINER
          ? tr('Любой контейнер нездоров', 'Any container unhealthy')
          : tr(`Контейнер «${r.target}» нездоров`, `Container "${r.target}" unhealthy`)) +
        minutes(r.forSeconds)
      );
    case 'container_cpu':
    case 'container_memory':
      return `${r.metric === 'container_cpu' ? 'CPU' : tr('Память', 'Memory')} (${who}) ${r.op} ${r.threshold}%${minutes(r.forSeconds)}`;
    case 'service_down':
      return (
        tr(`Сервис «${r.target ?? '?'}» не активен`, `Service "${r.target ?? '?'}" inactive`) +
        minutes(r.forSeconds)
      );
    case 'ssl_days':
      return tr(
        `SSL-сертификат истекает меньше чем через ${r.threshold} дн.`,
        `SSL certificate expires in under ${r.threshold} d`,
      );
    case 'disk_days':
      return tr(
        `Диск заполнится быстрее чем за ${r.threshold} дн.`,
        `Disk fills up in under ${r.threshold} d`,
      );
    case 'disk_health':
      return tr('Проблема с дисками (SMART, RAID, ZFS)', 'Disk problem (SMART, RAID, ZFS)');
    case 'wp_updates':
      return tr(
        `WordPress «${r.name || r.target}»: вышло обновление безопасности`,
        `WordPress "${r.name || r.target}": security update available`,
      );
    case 'backup_age':
      return tr(
        `Бэкап «${r.name || r.target}» старше ${r.threshold} ч`,
        `Backup "${r.name || r.target}" older than ${r.threshold} h`,
      );
    case 'security_updates':
      return tr(
        `Обновления безопасности не установлены дольше ${r.threshold} дн.`,
        `Security updates pending for over ${r.threshold} d`,
      );
    case 'login_new':
      return r.threshold >= 1
        ? tr('Вход из новой подсети', 'Login from a new subnet')
        : tr('Вход с нового адреса', 'Login from a new address');
    case 'host_down':
      return `${r.name} (${r.target ?? '?'}) ${tr('недоступен', 'unreachable')}${minutes(r.forSeconds)}`;
    case 'site_down':
      return (
        (r.target === ANY_CONTAINER
          ? tr('Любой сайт не отвечает', 'Any site down')
          : tr(`Сайт ${r.target ?? '?'} не отвечает`, `Site ${r.target ?? '?'} down`)) +
        minutes(r.forSeconds)
      );
  }
  const unit = metricUnit(r.metric);
  return `${METRIC_LABELS[r.metric]} ${r.op} ${r.threshold}${unit}${minutes(r.forSeconds)}`;
}

/**
 * Name to show for a rule. Default rules come from the agent with Russian
 * names, so in English they are shown by their description.
 */
export function ruleLabel(r: AlertRule) {
  return isEn && r.id.startsWith('default-') ? describeRule(r) : r.name;
}

/** Event text in the interface language (agent 0.3.2+ sends an English one). */
export function eventMessage(e: Pick<AlertEvent, 'message' | 'messageEn'>) {
  return isEn && e.messageEn ? e.messageEn : e.message;
}

/**
 * What is wrong right now: the latest event of each rule, when it is "firing".
 * `on` = ids of the enabled rules; a rule turned off while firing never resolves
 * (agents before 0.3.6), so it doesn't count. Clearing the history doesn't end a problem.
 */
export function firingNow(events: AlertEvent[], on: Set<string> | null) {
  const last = new Map<string, AlertEvent>();
  for (const e of [...events].sort((a, b) => b.ts - a.ts)) {
    const k = `${e.ruleId}|${e.subject ?? ''}`;
    if (!last.has(k)) last.set(k, e);
  }
  return [...last.values()].filter((e) => e.state === 'firing' && (!on || on.has(e.ruleId)));
}

export function newRuleId() {
  return `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
}

// ---------- toggles on top of the rule list ----------

export const SERVER_METRICS = ['cpu', 'memory', 'disk', 'swap', 'load1'] as const;
/** Network rules (agent 0.2.4+), handled like server metrics. */
export const NET_METRICS = ['net_in', 'net_out', 'net_usage', 'traffic_quota'] as const;
export type NetMetric = (typeof NET_METRICS)[number];
/** Certificate expiry (agent 0.2.5+). */
export const SSL_METRICS = ['ssl_days'] as const;
export type ServerMetric =
  (typeof SERVER_METRICS)[number] | NetMetric | (typeof SSL_METRICS)[number];

const NEW_RULE: Partial<Record<ServerMetric, Partial<AlertRule>>> = {
  load1: { threshold: 4, forSeconds: 300 },
  net_in: { threshold: 500, forSeconds: 300 },
  net_out: { threshold: 500, forSeconds: 300 },
  net_usage: { threshold: 90, forSeconds: 300 },
  traffic_quota: { threshold: 90, forSeconds: 0 },
  ssl_days: { op: '<', threshold: 14, forSeconds: 0 },
};
export const CONTAINER_METRICS = [
  'container_down',
  'container_unhealthy',
  'container_cpu',
  'container_memory',
] as const;
export type ContainerMetric = (typeof CONTAINER_METRICS)[number];

export const SHORT_LABELS: Record<ContainerMetric, string> = {
  container_down: tr('Упал', 'Down'),
  container_unhealthy: tr('Нездоров', 'Unhealthy'),
  container_cpu: 'CPU',
  container_memory: tr('Память', 'Memory'),
};

const blank = (metric: AlertMetric, patch: Partial<AlertRule>): AlertRule => {
  const r: AlertRule = {
    id: newRuleId(),
    name: '',
    enabled: true,
    metric,
    op: '>',
    threshold: 0,
    forSeconds: 0,
    ...patch,
  };
  r.name = describeRule(r);
  return r;
};

/** The rule behind a server metric toggle (first one for the metric). */
export const serverRule = (rules: AlertRule[], metric: ServerMetric) =>
  rules.find((r) => r.metric === metric && !r.target);

export function setServerRule(
  rules: AlertRule[],
  metric: ServerMetric,
  patch: Partial<Pick<AlertRule, 'enabled' | 'threshold' | 'forSeconds'>>,
): AlertRule[] {
  const current = serverRule(rules, metric);
  if (!current) {
    return [
      ...rules,
      blank(metric, { threshold: 90, forSeconds: 300, ...NEW_RULE[metric], ...patch }),
    ];
  }
  return rules.map((r) => {
    if (r !== current) return r;
    const next = { ...r, ...patch };
    // Keep auto-generated names in sync; leave the user's own names alone.
    if (r.name === describeRule(r) || r.id.startsWith('default-')) next.name = describeRule(next);
    return next;
  });
}

export const anyRule = (rules: AlertRule[], metric: ContainerMetric) =>
  rules.find((r) => r.metric === metric && r.target === ANY_CONTAINER);
export const ownRule = (rules: AlertRule[], metric: ContainerMetric, name: string) =>
  rules.find((r) => r.metric === metric && r.target === name);

/** Whether a container is watched for a metric, and by which rule. */
export function containerAlert(rules: AlertRule[], metric: ContainerMetric, name: string) {
  const own = ownRule(rules, metric, name);
  if (own) return { on: own.enabled, rule: own, viaAny: false };
  const any = anyRule(rules, metric);
  const on = !!any?.enabled && !any.exclude?.includes(name);
  return { on, rule: on ? any : undefined, viaAny: on };
}

/**
 * Turns one container alert on/off. "Упал" and "Нездоров" use the shared
 * "*" rule when there is one (the container is just excluded or not);
 * thresholds get a rule of the container's own.
 */
export function setContainerAlert(
  rules: AlertRule[],
  metric: ContainerMetric,
  name: string,
  on: boolean,
  threshold?: number,
): AlertRule[] {
  const any = anyRule(rules, metric);
  const own = ownRule(rules, metric, name);
  const withThreshold = metric === 'container_cpu' || metric === 'container_memory';
  let next = rules.filter((r) => r !== own);
  const exclude = (yes: boolean) => {
    if (!any) return;
    next = next.map((r) => {
      if (r !== any) return r;
      const set = new Set(r.exclude ?? []);
      if (yes) set.add(name);
      else set.delete(name);
      return { ...r, exclude: set.size ? [...set].sort() : undefined };
    });
  };
  if (!on) {
    exclude(true);
    return next;
  }
  if (any?.enabled && !withThreshold) {
    exclude(false);
    return next;
  }
  exclude(true);
  return [
    ...next,
    blank(metric, {
      target: name,
      threshold: withThreshold ? (threshold ?? own?.threshold ?? 90) : 0,
      forSeconds: withThreshold
        ? (own?.forSeconds ?? 120)
        : metric === 'container_unhealthy'
          ? 60
          : 0,
    }),
  ];
}

// ---------- website checks (agent 0.2.8+) ----------

/** The "any site is down" rule. */
export const siteRule = (rules: AlertRule[]) =>
  rules.find((r) => r.metric === 'site_down' && r.target === ANY_CONTAINER);

export function setSiteRule(
  rules: AlertRule[],
  patch: Partial<Pick<AlertRule, 'enabled' | 'forSeconds'>>,
): AlertRule[] {
  const current = siteRule(rules);
  if (!current) {
    return [
      ...rules,
      blank('site_down', { target: ANY_CONTAINER, forSeconds: 120, enabled: true, ...patch }),
    ];
  }
  return rules.map((r) => {
    if (r !== current) return r;
    const next = { ...r, ...patch };
    if (r.name === describeRule(r) || r.id.startsWith('default-')) next.name = describeRule(next);
    return next;
  });
}

// ---------- logins from new addresses (agent 0.2.9+) ----------

export const LOGINS_MIN_AGENT = '0.2.9';

export const loginRule = (rules: AlertRule[]) => rules.find((r) => r.metric === 'login_new');

/** Turns the login alert on/off; `keep` = key fingerprints / networks that never alert. */
export function setLoginRule(
  rules: AlertRule[],
  patch: Partial<Pick<AlertRule, 'enabled' | 'threshold' | 'exclude'>>,
): AlertRule[] {
  const current = loginRule(rules);
  if (!current) {
    const r = blank('login_new', { threshold: 1, forSeconds: 0, enabled: true, ...patch });
    r.name = tr('Вход с нового адреса', 'Login from a new address');
    return [...rules, r];
  }
  return rules.map((r) => (r === current ? { ...r, ...patch } : r));
}

// ---------- security updates pending too long (agent 0.2.9+) ----------

export const secUpdatesRule = (rules: AlertRule[]) =>
  rules.find((r) => r.metric === 'security_updates');

export function setSecUpdatesRule(
  rules: AlertRule[],
  patch: Partial<Pick<AlertRule, 'enabled' | 'threshold'>>,
): AlertRule[] {
  const current = secUpdatesRule(rules);
  if (!current) {
    const r = blank('security_updates', { threshold: 7, forSeconds: 0, enabled: true, ...patch });
    r.name = tr('Обновления безопасности не установлены', 'Security updates pending');
    return [...rules, r];
  }
  return rules.map((r) => (r === current ? { ...r, ...patch } : r));
}

// ---------- disk and maintenance (agent 0.2.9+) ----------

const SINGLE_DEFAULTS: Partial<Record<AlertMetric, Partial<AlertRule>>> = {
  inodes: { op: '>', threshold: 90, name: tr('Заканчиваются inode', 'Running out of inodes') },
  disk_days: { op: '<', threshold: 7, name: tr('Диск скоро заполнится', 'Disk filling up soon') },
  disk_health: { name: tr('Проблема с дисками', 'Disk problem') },
};

/** The one rule of a metric that has a single server-wide rule. */
export const singleRule = (rules: AlertRule[], metric: AlertMetric) =>
  rules.find((r) => r.metric === metric);

export function setSingleRule(
  rules: AlertRule[],
  metric: 'inodes' | 'disk_days' | 'disk_health',
  patch: Partial<Pick<AlertRule, 'enabled' | 'threshold'>>,
): AlertRule[] {
  const current = singleRule(rules, metric);
  if (!current) {
    const r = blank(metric, { enabled: true, ...SINGLE_DEFAULTS[metric], ...patch });
    r.name = SINGLE_DEFAULTS[metric]?.name ?? r.name;
    return [...rules, r];
  }
  return rules.map((r) => (r === current ? { ...r, ...patch } : r));
}

export const backupRules = (rules: AlertRule[]) => rules.filter((r) => r.metric === 'backup_age');

// ---------- Kubernetes (agent 0.3.3+) ----------

export const K8S_MIN_AGENT = '0.3.3';
export type KubeMetric = 'k8s_pod' | 'k8s_node' | 'k8s_workload';
export const KUBE_METRICS: KubeMetric[] = ['k8s_pod', 'k8s_node', 'k8s_workload'];
/** Pending pods and short deployments are normal for a minute or two during a rollout. */
const KUBE_DEFAULT_FOR: Record<KubeMetric, number> = {
  k8s_pod: 300,
  k8s_node: 120,
  k8s_workload: 300,
};

export const kubeRule = (rules: AlertRule[], metric: KubeMetric) =>
  rules.find((r) => r.metric === metric && r.target === ANY_CONTAINER);

export function setKubeRule(
  rules: AlertRule[],
  metric: KubeMetric,
  patch: Partial<Pick<AlertRule, 'enabled' | 'forSeconds' | 'exclude'>>,
): AlertRule[] {
  const current = kubeRule(rules, metric);
  if (!current)
    return [
      ...rules,
      blank(metric, { target: ANY_CONTAINER, forSeconds: KUBE_DEFAULT_FOR[metric], ...patch }),
    ];
  return rules.map((r) => {
    if (r !== current) return r;
    const next = { ...r, ...patch };
    if (r.name === describeRule(r)) next.name = describeRule(next);
    return next;
  });
}

// ---------- WordPress (agent 0.3.4+) ----------

export const WP_MIN_AGENT = '0.3.4';

export const wpRule = (rules: AlertRule[], path: string) =>
  rules.find((r) => r.metric === 'wp_updates' && r.target === path);

/** Turns the security-update alert for one site on or off. */
export function setWpRule(
  rules: AlertRule[],
  path: string,
  name: string,
  enabled: boolean,
): AlertRule[] {
  const current = wpRule(rules, path);
  if (!current)
    return enabled
      ? [...rules, { ...blank('wp_updates', { target: path }), name: name.slice(0, 100) || path }]
      : rules;
  return rules.map((r) => (r === current ? { ...r, enabled } : r));
}
