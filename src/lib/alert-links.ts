/**
 * Where an alert leads: the screen where its problem can be seen and fixed.
 * Used by taps on notifications and by every list of alerts in the app.
 */
import type { Href } from 'expo-router';

import type { AlertEvent, AlertMetric } from './alerts';
import { hostTarget } from './bulk-alerts';
import { isEn } from './i18n';
import type { Server } from './servers';

export type AlertAbout = {
  metric?: string;
  /** Container, service, site, "ns/pod"…; what the alert is about. */
  target?: string;
  state?: string;
  ruleId?: string;
};

/** Agents before 0.4.2 don't send the metric; the default rules tell it by id. */
const DEFAULT_RULES: Record<string, AlertMetric> = {
  'default-cpu': 'cpu',
  'default-memory': 'memory',
  'default-disk': 'disk',
  'default-inodes': 'inodes',
  'default-disk-days': 'disk_days',
  'default-disk-health': 'disk_health',
  'default-traffic-quota': 'traffic_quota',
  'default-container-down': 'container_down',
  'default-container-unhealthy': 'container_unhealthy',
  'default-ssl': 'ssl_days',
  'default-login-new': 'login_new',
  'default-security-updates': 'security_updates',
  'default-site-down': 'site_down',
};

/** Pushes name a rule of many objects as "rule|object". */
const ruleOf = (ruleId?: string) => ruleId?.split('|')[0] ?? '';

export function alertAbout(e: AlertEvent): AlertAbout {
  return {
    metric: e.metric || DEFAULT_RULES[e.ruleId],
    target: e.target || e.subject,
    state: e.state,
    ruleId: e.ruleId,
  };
}

export function alertHref(server: Server, about: AlertAbout, servers: Server[]): Href {
  const id = server.id;
  const rule = ruleOf(about.ruleId);
  const metric = about.metric || DEFAULT_RULES[rule];
  const target = about.target || about.ruleId?.split('|')[1] || '';
  const to = (screen: string, params: Record<string, string> = {}) =>
    ({ pathname: `/server/[id]/${screen}`, params: { id, ...params } }) as unknown as Href;

  if (rule === 'digest') return to('report');
  if (rule === 'agent-update' || rule === 'unreachable') return `/server/${id}` as Href;
  if (rule === 'payment') return to('notes');
  if (rule === 'domain') return to('domains');

  switch (metric) {
    case 'memory':
      return to('processes', { sort: 'mem' });
    case 'cpu':
    case 'load1':
      return to('processes');
    case 'swap':
      return to('swap');
    case 'disk':
    case 'inodes':
    case 'disk_days':
      return to('disk');
    case 'disk_health':
      return to('disk-health');
    case 'net_in':
    case 'net_out':
    case 'net_usage':
    case 'traffic_quota':
      return to('traffic');
    case 'ssl_days':
      return to('ssl');
    case 'security_updates':
      return to('updates');
    case 'login_new':
      return to('logins');
    case 'backup_age':
      return to('backups');
    case 'site_down':
      return to('sites');
    case 'service_down':
      return to('services', target ? { find: target.replace(/\.service$/, '') } : {});
    case 'container_down':
    case 'container_unhealthy':
      // The log says why it fell; once it's over, the list says how it is now.
      return target && target !== '*' && about.state === 'firing'
        ? to('logs', { container: target, name: target })
        : to('docker');
    case 'container_cpu':
    case 'container_memory':
      return to('docker');
    case 'wp_updates':
      return target ? to('wp-site', { path: target }) : to('wp');
    case 'k8s_pod': {
      const [ns, name] = target.split('/');
      return name && about.state === 'firing' ? to('k8s-pod', { ns, name }) : to('k8s-pods');
    }
    case 'k8s_workload': {
      const m = target.match(/^(\w+) ([^/]+)\/(.+)$/);
      return m ? to('k8s-workload', { kind: m[1], ns: m[2], name: m[3] }) : to('k8s-workloads');
    }
    case 'k8s_node':
      return to('k8s');
    case 'host_down': {
      // About another server: open that one.
      const other = servers.find((s) => hostTarget(s) === target);
      return other ? (`/server/${other.id}` as Href) : to('alerts');
    }
  }
  return to('alerts');
}

/** "🔴 web-1: Контейнер упал": the same headline the agent's pushes have. */
export function alertHeadline(server: Server, e: AlertEvent) {
  const icon =
    e.state === 'resolved'
      ? '✅'
      : e.state === 'info'
        ? e.metric && e.metric !== 'login_new'
          ? 'ℹ️'
          : '🔑'
        : '🔴';
  const title = (isEn && e.titleEn) || e.title;
  const name = (e.metric === 'host_down' && e.host) || server.name;
  return title ? `${icon} ${name}: ${title}` : `${icon} ${name}`;
}

/** Buttons under a notification (the same the agent's pushes ask for). */
export function alertCategory({ metric, state }: AlertAbout) {
  if (state === 'resolved') return undefined;
  if (state === 'firing' && metric?.startsWith('container_')) return 'container';
  if (state === 'firing' && metric === 'service_down') return 'service';
  return 'alert';
}
