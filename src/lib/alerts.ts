export type AlertMetric =
  | 'cpu'
  | 'memory'
  | 'disk'
  | 'swap'
  | 'load1'
  | 'container_down'
  | 'service_down';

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
};

export const METRIC_LABELS: Record<AlertMetric, string> = {
  cpu: 'CPU, %',
  memory: 'Память, %',
  disk: 'Диск /, %',
  swap: 'Swap, %',
  load1: 'Средняя нагрузка (1 мин)',
  container_down: 'Контейнер остановлен',
  service_down: 'Сервис не активен',
};

export const needsTarget = (m: AlertMetric) => m === 'container_down' || m === 'service_down';

export function describeRule(r: AlertRule) {
  if (needsTarget(r.metric)) return `${METRIC_LABELS[r.metric]}: ${r.target ?? '?'}`;
  const unit = r.metric === 'load1' ? '' : '%';
  const dur = r.forSeconds ? ` дольше ${Math.round(r.forSeconds / 60)} мин` : '';
  return `${METRIC_LABELS[r.metric].split(',')[0]} ${r.op} ${r.threshold}${unit}${dur}`;
}

export function newRuleId() {
  return `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
}
