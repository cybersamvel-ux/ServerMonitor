export type AlertMetric =
  | 'cpu'
  | 'memory'
  | 'disk'
  | 'swap'
  | 'load1'
  | 'service_down'
  | 'container_down'
  | 'container_unhealthy'
  | 'container_cpu'
  | 'container_memory';

export type AlertRule = {
  id: string;
  name: string;
  enabled: boolean;
  metric: AlertMetric;
  op: '>' | '<';
  threshold: number;
  forSeconds: number;
  target?: string;
};

export type AlertEvent = {
  id: string;
  ruleId: string;
  ruleName: string;
  state: 'firing' | 'resolved';
  value: number;
  ts: number;
  message: string;
  /** Container a "*" rule fired for. */
  subject?: string;
};

/** Target of a container rule meaning "each container". */
export const ANY_CONTAINER = '*';

export const METRIC_LABELS: Record<AlertMetric, string> = {
  cpu: 'CPU',
  memory: 'Память',
  disk: 'Диск /',
  swap: 'Swap',
  load1: 'Средняя нагрузка',
  service_down: 'Сервис не активен',
  container_down: 'Контейнер упал',
  container_unhealthy: 'Контейнер нездоров',
  container_cpu: 'CPU контейнера',
  container_memory: 'Память контейнера',
};

export const METRIC_GROUPS: { title: string; metrics: AlertMetric[] }[] = [
  { title: 'Сервер', metrics: ['cpu', 'memory', 'disk', 'swap', 'load1'] },
  {
    title: 'Docker',
    metrics: ['container_down', 'container_unhealthy', 'container_cpu', 'container_memory'],
  },
  { title: 'Сервисы', metrics: ['service_down'] },
];

export const isContainerMetric = (m: AlertMetric) => m.startsWith('container_');
export const needsTarget = (m: AlertMetric) => isContainerMetric(m) || m === 'service_down';
export const hasThreshold = (m: AlertMetric) =>
  !needsTarget(m) || m === 'container_cpu' || m === 'container_memory';
const isPercent = (m: AlertMetric) => m !== 'load1';

function minutes(sec: number) {
  if (!sec) return '';
  return sec < 60 ? ` дольше ${sec} с` : ` дольше ${Math.round(sec / 60)} мин`;
}

/** Human description, e.g. "CPU > 90% дольше 5 мин", "Любой контейнер упал". */
export function describeRule(r: AlertRule) {
  const who = r.target === ANY_CONTAINER ? 'любой контейнер' : `«${r.target ?? '?'}»`;
  switch (r.metric) {
    case 'container_down':
      return r.target === ANY_CONTAINER
        ? `Любой контейнер упал${minutes(r.forSeconds)}`
        : `Контейнер «${r.target}» не работает${minutes(r.forSeconds)}`;
    case 'container_unhealthy':
      return `${r.target === ANY_CONTAINER ? 'Любой контейнер' : `Контейнер «${r.target}»`} нездоров${minutes(r.forSeconds)}`;
    case 'container_cpu':
    case 'container_memory':
      return `${r.metric === 'container_cpu' ? 'CPU' : 'Память'} (${who}) ${r.op} ${r.threshold}%${minutes(r.forSeconds)}`;
    case 'service_down':
      return `Сервис «${r.target ?? '?'}» не активен${minutes(r.forSeconds)}`;
  }
  const unit = isPercent(r.metric) ? '%' : '';
  return `${METRIC_LABELS[r.metric]} ${r.op} ${r.threshold}${unit}${minutes(r.forSeconds)}`;
}

export function newRuleId() {
  return `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
}
