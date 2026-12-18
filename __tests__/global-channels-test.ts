/// <reference types="jest" />
import type { AlertEvent, AlertRule } from '@/lib/alerts';
import { firingNow } from '@/lib/alerts';
import { applyBulk, hostTarget, planWatch, watchersIn } from '@/lib/bulk-alerts';
import { channelPayload, formOf, type BotMember, type Channel } from '@/lib/channels';
import {
  mergeChannels,
  payloadFor,
  peerKey,
  targetsOf,
  type GlobalChannel,
} from '@/lib/global-channels';
import type { Server } from '@/lib/servers';

jest.mock('@/lib/agent', () => ({ AgentError: class extends Error {} }));
jest.mock('@/lib/fleet-ops', () => ({ forEachServer: jest.fn() }));
jest.mock('@/lib/storage', () => ({ loadItem: jest.fn(async () => null), saveItem: jest.fn() }));
jest.mock('@/lib/servers', () => ({
  allServers: jest.fn(() => []),
  getServer: jest.fn(),
  serversReady: Promise.resolve(),
  subscribeServers: jest.fn(),
}));
jest.mock('expo-secure-store', () => ({}));

const server = (id: string, name = id, host = `${id}.example`) =>
  ({ id, name, host, port: 22 }) as Server;
const web = server('web1');
const db = server('db1');
const mail = server('mail1');

const bot = (patch: Partial<GlobalChannel> = {}, members: BotMember[] = []): GlobalChannel => ({
  id: 'c1',
  form: { ...formOf('achat'), chat: '-70', bot: 'control', members },
  servers: null,
  overrides: {},
  updatedAt: 1,
  ...patch,
});
const secrets = { token: '7000000123:x' };

describe('a shared bot', () => {
  it('goes to all servers or the chosen ones, never to the demo', () => {
    const all = [web, db, server('d', 'demo', 'demo')];
    expect(targetsOf(bot(), all)).toEqual([web, db]);
    expect(targetsOf(bot({ servers: ['db1'] }), all)).toEqual([db]);
  });

  it('tells each server who else is on the bot', () => {
    const p = payloadFor(bot(), secrets, db, [web, db]);
    expect(p).toMatchObject({ id: 'c1', token: secrets.token, bot: 'control', enabled: true });
    expect(p.self).toBe(peerKey('db1'));
    expect(p.peers).toEqual([
      { k: peerKey('web1'), n: 'web1' },
      { k: peerKey('db1'), n: 'db1' },
    ]);
    expect(peerKey('web1')).toMatch(/^[a-z0-9]{7}$/);
    expect(payloadFor(bot(), secrets, db, [db]).peers).toBeUndefined();
  });

  it('shows people only their servers, and never turns "none of these" into "all"', () => {
    const members: BotMember[] = [
      { id: 1, role: 'control' },
      { id: 2, role: 'read', servers: ['db1'] },
      { id: 3, role: 'read', servers: ['gone'] },
    ];
    const many = payloadFor(bot({}, members), secrets, web, [web, db]).members;
    expect(many).toEqual([
      { id: 1, role: 'control' },
      { id: 2, role: 'read', servers: [peerKey('db1')] },
    ]);
    const one = payloadFor(bot({}, members), secrets, web, [web]).members as BotMember[];
    expect(one.map((m) => m.id)).toEqual([1]);
  });

  it('one server can differ', () => {
    const c = bot({ overrides: { db1: { enabled: false, level: 'critical' } } });
    expect(payloadFor(c, secrets, db, [web, db])).toMatchObject({
      enabled: false,
      level: 'critical',
    });
    expect(payloadFor(c, secrets, web, [web, db])).toMatchObject({ enabled: true, level: 'all' });
  });

  it('switched off for everyone beats the server own switch', () => {
    const c = bot({ overrides: { db1: { enabled: true } } });
    c.form = { ...c.form, enabled: false };
    expect(payloadFor(c, secrets, db, [db]).enabled).toBe(false);
  });

  it('between devices the later edit wins and a deletion stays', () => {
    const item = (updatedAt: number) => ({ c1: { channel: bot({ updatedAt }), secrets } });
    const m = mergeChannels({ items: item(5), deleted: {} }, { items: item(9), deleted: {} });
    expect(m?.items.c1.channel.updatedAt).toBe(9);
    expect(
      mergeChannels({ items: {}, deleted: { c1: 9 } }, { items: item(9), deleted: {} }),
    ).toEqual({ items: {}, deleted: { c1: 9 } });
    expect(mergeChannels(undefined, undefined)).toBeUndefined();
  });
});

describe('bot settings in the form', () => {
  it('survive saving again (the on/off switch sends the whole form)', () => {
    const saved: Channel = {
      id: 'c',
      kind: 'telegram',
      enabled: true,
      level: 'all',
      chat: '1',
      bot: 'read',
      members: [{ id: 5, role: 'read' }],
      rev: 7,
      digest: { every: 'week', at: 545, weekday: 0 },
    };
    expect(channelPayload(formOf('telegram', saved), 'c')).toMatchObject({
      bot: 'read',
      members: [{ id: 5, role: 'read' }],
      rev: 7,
      digest: { every: 'week', at: 545, weekday: 0 },
    });
  });
  it('off: nothing about the bot is sent', () => {
    const f = { ...formOf('achat'), bot: 'off' as const };
    expect(channelPayload(f, 'c')).not.toHaveProperty('bot');
  });
});

const rule = (patch: Partial<AlertRule>): AlertRule => ({
  id: 'r',
  name: 'x',
  enabled: true,
  metric: 'cpu',
  op: '>',
  threshold: 90,
  forSeconds: 300,
  ...patch,
});

describe('rules on many servers', () => {
  it('changes only what was asked', () => {
    const before = [
      rule({ id: 'a', metric: 'cpu' }),
      rule({ id: 'b', metric: 'memory', threshold: 70 }),
      rule({ id: 'c', metric: 'container_down', target: '*', exclude: ['tmp'] }),
    ];
    const after = applyBulk(before, {
      cpu: { on: true, threshold: 80, forSeconds: 60 },
      container_down: { on: false },
      swap: { on: false },
      disk_days: { on: true, threshold: 3 },
    });
    expect(after.find((r) => r.id === 'a')).toMatchObject({ threshold: 80, forSeconds: 60 });
    expect(after.find((r) => r.id === 'b')).toBe(before[1]);
    expect(after.find((r) => r.id === 'c')).toMatchObject({ enabled: false, exclude: ['tmp'] });
    expect(after.some((r) => r.metric === 'swap')).toBe(false);
    expect(after.find((r) => r.metric === 'disk_days')).toMatchObject({ op: '<', threshold: 3 });
  });

  it('services: no doubles, and off removes them', () => {
    const on = applyBulk([], {}, { names: ['nginx'], on: true });
    expect(on).toHaveLength(1);
    expect(on[0]).toMatchObject({ metric: 'service_down', target: 'nginx.service' });
    expect(applyBulk(on, {}, { names: ['nginx.service'], on: true })).toHaveLength(1);
    expect(applyBulk(on, {}, { names: ['nginx'], on: false })).toHaveLength(0);
  });

  it("the phone's own key never alerts on login", () => {
    const [r] = applyBulk([], { login_new: { on: true } }, undefined, 'SHA256:me');
    expect(r).toMatchObject({ metric: 'login_new', exclude: ['SHA256:me'] });
  });
});

describe('availability from outside', () => {
  it('everyone gets one watcher, shared evenly, never itself', () => {
    const rules = new Map<string, AlertRule[]>([web, db, mail].map((s) => [s.id, []]));
    const plan = planWatch([web, db, mail], rules, new Set(['web1', 'db1', 'mail1']));
    expect(plan.uncovered).toEqual([]);
    for (const s of [web, db, mail]) {
      const by = watchersIn(s, plan.rules);
      expect(by).toHaveLength(1);
      expect(by[0]).not.toBe(s.id);
    }
    // A second run has nothing to do.
    expect(planWatch([web, db, mail], plan.rules, new Set(['web1'])).changed).toEqual([]);
  });
  it('a single able server cannot watch itself', () => {
    const rules = new Map<string, AlertRule[]>([
      ['web1', []],
      ['db1', []],
    ]);
    const plan = planWatch([web, db], rules, new Set(['web1']));
    expect(plan.uncovered).toEqual([web]);
    expect(watchersIn(db, plan.rules)).toEqual(['web1']);
  });
  it('IPv6 addresses are in brackets', () => {
    expect(hostTarget({ host: 'fe80::1', port: 0 } as Server)).toBe('[fe80::1]:22');
  });
});

describe('what is wrong now', () => {
  const ev = (ts: number, state: AlertEvent['state'], ruleId = 'a', subject?: string) =>
    ({
      id: `${ts}`,
      ts,
      state,
      ruleId,
      subject,
      ruleName: '',
      value: 0,
      message: '',
    }) as AlertEvent;
  it('the last event of each rule and subject counts', () => {
    const list = [
      ev(1, 'firing'),
      ev(2, 'resolved'),
      ev(3, 'firing', 'b', 'x'),
      ev(4, 'firing', 'c'),
    ];
    expect(firingNow(list, null).map((e) => e.ts)).toEqual([4, 3]);
    expect(firingNow(list, new Set(['b'])).map((e) => e.ts)).toEqual([3]);
    expect(firingNow(list, null, 3).map((e) => e.ts)).toEqual([4]);
  });
});
