/// <reference types="jest" />
import { existsSync } from 'fs';
import { join } from 'path';

import { alertAbout, alertCategory, alertHeadline, alertHref } from '@/lib/alert-links';
import { METRIC_LABELS, type AlertEvent, type AlertMetric } from '@/lib/alerts';
import type { Server } from '@/lib/servers';

const web = { id: 'w1', name: 'Прод', host: '203.0.113.5', port: 22 } as Server;
const db = { id: 'd1', name: 'База', host: '203.0.113.7', port: 2222 } as Server;
const go = (metric: string | undefined, target?: string, state = 'firing', ruleId = 'r1') =>
  alertHref(web, { metric, target, state, ruleId }, [web, db]) as unknown as
    string | { pathname: string; params: Record<string, string> };

const TARGETS: Partial<Record<AlertMetric, string>> = {
  container_down: 'shop',
  container_unhealthy: 'shop',
  container_cpu: 'shop',
  container_memory: 'shop',
  service_down: 'nginx.service',
  site_down: 'shop.example',
  host_down: '203.0.113.7:2222',
  wp_updates: '/var/www/blog',
  k8s_pod: 'prod/api-1',
  k8s_node: 'node-1',
  k8s_workload: 'Deployment prod/api',
};

describe('a tap on an alert', () => {
  it.each(Object.keys(METRIC_LABELS) as AlertMetric[])('%s opens an existing screen', (m) => {
    for (const state of ['firing', 'resolved', 'info']) {
      const to = go(m, TARGETS[m], state);
      if (typeof to === 'string') {
        expect(to).toBe('/server/d1');
        continue;
      }
      expect(to.params.id).toBe('w1');
      expect(Object.values(to.params).every(Boolean)).toBe(true);
      const file = to.pathname.replace('/server/[id]/', '');
      expect(existsSync(join(__dirname, '../src/app/server/[id]', `${file}.tsx`))).toBe(true);
      // Every metric has a screen of its own; "alerts" is only the last resort.
      expect(file).not.toBe('alerts');
    }
  });

  it('opens the object itself', () => {
    expect(go('container_down', 'shop')).toMatchObject({
      pathname: '/server/[id]/logs',
      params: { container: 'shop' },
    });
    expect(go('container_down', 'shop', 'resolved')).toMatchObject({
      pathname: '/server/[id]/docker',
    });
    expect(go('service_down', 'nginx.service')).toMatchObject({ params: { find: 'nginx' } });
    expect(go('k8s_pod', 'prod/api-1')).toMatchObject({ params: { ns: 'prod', name: 'api-1' } });
    expect(go('k8s_workload', 'Deployment prod/api')).toMatchObject({
      params: { kind: 'Deployment', ns: 'prod', name: 'api' },
    });
    expect(go('host_down', '203.0.113.7:2222')).toBe('/server/d1');
    expect(go('host_down', '198.51.100.1:22')).toMatchObject({ pathname: '/server/[id]/alerts' });
  });

  it('digest, update, payment, unreachable, unknown', () => {
    expect(go(undefined, undefined, 'info', 'digest')).toMatchObject({
      pathname: '/server/[id]/report',
    });
    expect(go(undefined, undefined, 'info', 'agent-update')).toBe('/server/w1');
    expect(go(undefined, undefined, 'firing', 'unreachable')).toBe('/server/w1');
    expect(go(undefined, undefined, '', 'payment')).toMatchObject({
      pathname: '/server/[id]/notes',
    });
    expect(go(undefined)).toMatchObject({ pathname: '/server/[id]/alerts' });
  });

  it('agents that send no metric: default rules are known by id', () => {
    expect(go(undefined, undefined, 'firing', 'default-disk')).toMatchObject({
      pathname: '/server/[id]/disk',
    });
    expect(go(undefined, undefined, 'firing', 'default-container-down|shop')).toMatchObject({
      pathname: '/server/[id]/logs',
      params: { container: 'shop' },
    });
  });
});

describe('a local notification', () => {
  const e = { id: '1', ruleId: 'r', ruleName: '', state: 'firing', value: 1, ts: 1, message: '' };
  it('has the headline of the agent push', () => {
    expect(alertHeadline(web, { ...e, title: 'Контейнер упал' } as AlertEvent)).toBe(
      '🔴 Прод: Контейнер упал',
    );
    expect(alertHeadline(web, { ...e, state: 'resolved' } as AlertEvent)).toBe('✅ Прод');
    expect(
      alertHeadline(web, {
        ...e,
        metric: 'host_down',
        host: 'База',
        title: 'Сервер недоступен',
      } as AlertEvent),
    ).toBe('🔴 База: Сервер недоступен');
  });
  it('has buttons that fit', () => {
    const about = alertAbout({
      ...e,
      ruleId: 'default-container-down',
      subject: 'shop',
    } as AlertEvent);
    expect(about).toMatchObject({ metric: 'container_down', target: 'shop' });
    expect(alertCategory(about)).toBe('container');
    expect(alertCategory({ metric: 'service_down', state: 'firing' })).toBe('service');
    expect(alertCategory({ metric: 'cpu', state: 'firing' })).toBe('alert');
    expect(alertCategory({ metric: 'cpu', state: 'resolved' })).toBeUndefined();
  });
});
