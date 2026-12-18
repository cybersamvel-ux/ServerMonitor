/** The same alert rules on many servers at once, and who watches whom from outside. */
import {
  ANY_CONTAINER,
  anyRule,
  describeRule,
  loginRule,
  newRuleId,
  secUpdatesRule,
  serverRule,
  setLoginRule,
  setSecUpdatesRule,
  setServerRule,
  setSingleRule,
  setSiteRule,
  singleRule,
  siteRule,
  type AlertRule,
  type ServerMetric,
} from './alerts';
import type { Server } from './servers';

export type BulkMetric =
  | Extract<ServerMetric, 'cpu' | 'memory' | 'disk' | 'swap' | 'load1' | 'ssl_days' | 'net_usage'>
  | 'site_down'
  | 'container_down'
  | 'container_unhealthy'
  | 'disk_days'
  | 'inodes'
  | 'disk_health'
  | 'security_updates'
  | 'login_new';

export type BulkChange = { on: boolean; threshold?: number; forSeconds?: number };
export type BulkChanges = Partial<Record<BulkMetric, BulkChange>>;

const defined = <T extends object>(o: T) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;

const fixedRule = (
  metric: AlertRule['metric'],
  target: string,
  patch: Partial<AlertRule> = {},
): AlertRule => {
  const r: AlertRule = {
    id: newRuleId(),
    name: '',
    enabled: true,
    metric,
    op: '>',
    threshold: 0,
    forSeconds: 60,
    target,
    ...patch,
  };
  r.name ||= describeRule(r);
  return r;
};

function anyContainer(rules: AlertRule[], metric: 'container_down' | 'container_unhealthy') {
  const r = anyRule(rules, metric);
  if (r) return rules.map((x) => (x === r ? { ...x, enabled: true } : x));
  const forSeconds = metric === 'container_unhealthy' ? 60 : 0;
  return [...rules, fixedRule(metric, ANY_CONTAINER, { forSeconds })];
}

function find(rules: AlertRule[], m: BulkMetric) {
  switch (m) {
    case 'site_down':
      return siteRule(rules);
    case 'container_down':
    case 'container_unhealthy':
      return anyRule(rules, m);
    case 'disk_days':
    case 'inodes':
    case 'disk_health':
      return singleRule(rules, m);
    case 'security_updates':
      return secUpdatesRule(rules);
    case 'login_new':
      return loginRule(rules);
    default:
      return serverRule(rules, m);
  }
}

/**
 * Applies the changes to one server's rules; everything not mentioned stays as it is.
 * `services`: units to watch (or to stop watching). `ownKey`: this phone's key, whose
 * logins never alert.
 */
export function applyBulk(
  rules: AlertRule[],
  changes: BulkChanges,
  services: { names: string[]; on: boolean } = { names: [], on: true },
  ownKey?: string,
): AlertRule[] {
  let next = rules;
  for (const [key, c] of Object.entries(changes) as [BulkMetric, BulkChange][]) {
    const current = find(next, key);
    if (!c.on) {
      if (current) next = next.map((r) => (r === current ? { ...r, enabled: false } : r));
      continue;
    }
    const value = defined({ enabled: true, threshold: c.threshold });
    switch (key) {
      case 'site_down':
        next = setSiteRule(next, { enabled: true });
        break;
      case 'container_down':
      case 'container_unhealthy':
        next = anyContainer(next, key);
        break;
      case 'disk_days':
      case 'inodes':
      case 'disk_health':
        next = setSingleRule(next, key, value);
        break;
      case 'security_updates':
        next = setSecUpdatesRule(next, value);
        break;
      case 'login_new': {
        const exclude = [...new Set([...(current?.exclude ?? []), ...(ownKey ? [ownKey] : [])])];
        next = setLoginRule(next, { enabled: true, ...(exclude.length ? { exclude } : {}) });
        break;
      }
      default:
        next = setServerRule(next, key, { ...value, ...defined({ forSeconds: c.forSeconds }) });
    }
  }
  for (const raw of services.names) {
    const unit = /\.[a-z]+$/.test(raw) ? raw : `${raw}.service`;
    const same = (r: AlertRule) =>
      r.metric === 'service_down' && (r.target === unit || r.target === raw);
    if (!services.on) next = next.filter((r) => !same(r));
    else if (next.some(same)) next = next.map((r) => (same(r) ? { ...r, enabled: true } : r));
    else next = [...next, fixedRule('service_down', unit)];
  }
  return next;
}

// ---------- availability from outside ----------

/** What a host_down rule checks. */
export const hostTarget = (s: Pick<Server, 'host' | 'port'>) =>
  `${s.host.includes(':') ? `[${s.host}]` : s.host}:${s.port || 22}`;

/** Ids of the servers that watch `target`. */
export function watchersIn(target: Server, rules: Map<string, AlertRule[]>) {
  const t = hostTarget(target);
  return [...rules.entries()]
    .filter(
      ([id, list]) =>
        id !== target.id &&
        list.some((r) => r.metric === 'host_down' && r.enabled && r.target === t),
    )
    .map(([id]) => id);
}

/**
 * Finds a watcher for every server that has none: the one with the least to watch.
 * `able` = servers whose agent can watch. Returns the new rules of each watcher.
 */
export function planWatch(targets: Server[], rules: Map<string, AlertRule[]>, able: Set<string>) {
  const next = new Map(rules);
  const changed = new Set<string>();
  const uncovered: Server[] = [];
  const load = (id: string) =>
    next.get(id)!.filter((r) => r.metric === 'host_down' && r.enabled).length;
  for (const t of targets) {
    if (watchersIn(t, next).length) continue;
    const best = [...next.keys()]
      .filter((id) => id !== t.id && able.has(id))
      .sort((a, b) => load(a) - load(b))[0];
    if (!best) {
      uncovered.push(t);
      continue;
    }
    const target = hostTarget(t);
    next.set(best, [
      ...next.get(best)!.filter((r) => !(r.metric === 'host_down' && r.target === target)),
      fixedRule('host_down', target, { name: t.name.slice(0, 100) || target }),
    ]);
    changed.add(best);
  }
  return { rules: next, changed: [...changed], uncovered };
}
