import { inSubnet } from '../src/lib/ip';
import {
  addOwnRule,
  buildRule,
  checkLockout,
  deleteRuleCommands,
  describeRule,
  parseIptables,
  parseOwnRule,
  type OwnRule,
} from '../src/lib/iptables';
import { suggestTrusted, tookEffect } from '../src/lib/trusted';

jest.mock('../src/lib/agent', () => ({
  runShell: jest.fn(),
  shq: (s: string) => `'${s.replace(/'/g, `'\\''`)}'`,
}));
jest.mock('../src/lib/security', () => ({ verifyLogin: jest.fn() }));

const rule = (line: string) => parseOwnRule(line) as OwnRule;

// Trimmed from a real server (Ubuntu 26.04, ufw + Docker), with a hand-made rule added.
const OUT = `4 filter -P INPUT DROP -c 134 7137
4 filter -N DOCKER
4 filter -A INPUT -c 1719 258532 -j ufw-before-input
4 filter -A INPUT -s 203.0.113.7/32 -p tcp -m tcp --dport 5432 -m comment --comment "office db" -c 12 600 -j ACCEPT
4 filter -A FORWARD -c 0 0 -j DOCKER-USER
4 filter -A DOCKER ! -i docker0 -o docker0 -c 0 0 -j DROP
4 nat -A POSTROUTING -s 172.17.0.0/16 ! -o docker0 -c 0 0 -j MASQUERADE
6 filter -P INPUT ACCEPT -c 0 0
own deny tcp 8080 -
own allow all - 203.0.113.0/24
off=1
__IPT_OK__`;

describe('parseIptables', () => {
  const d = parseIptables({ stdout: OUT });
  test('finds the hand-made rule among the managed ones', () => {
    const mine = d.rules.filter((r) => !r.owner);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ chain: 'INPUT', num: 2, packets: 12 });
    expect(mine[0].text).toBe(
      '-A INPUT -s 203.0.113.7/32 -p tcp -m tcp --dport 5432 -m comment --comment "office db" -j ACCEPT',
    );
    expect(d.rules.map((r) => r.owner)).toEqual(['ufw', undefined, 'Docker', 'Docker', 'Docker']);
  });
  test('policies, own rules, state', () => {
    expect(d.input).toEqual({ 4: 'DROP', 6: 'ACCEPT' });
    expect(d.off).toBe(true);
    expect(d.own).toEqual([
      { action: 'deny', proto: 'tcp', port: '8080', from: '' },
      { action: 'allow', proto: 'all', port: '', from: '203.0.113.0/24' },
    ]);
  });
  test('cut output throws', () => {
    expect(() => parseIptables({ stdout: '4 filter -P INPUT DROP' })).toThrow();
  });
});

test('describeRule', () => {
  const a = describeRule(
    '-A INPUT -s 203.0.113.7/32 -p tcp -m tcp --dport 5432 -m comment --comment "office db" -j ACCEPT',
  );
  expect(a.title).toMatch(/5432\/tcp/);
  expect(a.details.join()).toMatch(/203\.0\.113\.7,office db$/);
  expect(a.allows).toBe(true);
  const mask = describeRule('-A INPUT ! -s 10.0.0.0/8 -j DROP', () => '•••');
  expect(mask.details[0]).toMatch(/•••$/);
  expect(mask.blocks).toBe(true);
});

describe('own rules', () => {
  const D = { action: 'deny', proto: 'tcp', port: '', from: '' } as OwnRule;
  test('buildRule checks the fields', () => {
    expect(buildRule({ ...D, port: '8000 - 8100' }).port).toBe('8000:8100');
    expect(buildRule({ ...D, port: '80', from: '0.0.0.0/0' }).from).toBe('');
    for (const bad of [
      D,
      { ...D, port: '0' },
      { ...D, port: '70000' },
      { ...D, port: '90:80' },
      { ...D, port: '80;reboot' },
      { ...D, port: '80', from: 'example.com' },
      { ...D, from: '0.0.0.0/0' },
    ])
      expect(() => buildRule(bad)).toThrow();
  });
  test('exceptions go first, the same port is replaced', () => {
    const list = addOwnRule([rule('deny tcp 80 -')], rule('allow tcp 80 203.0.113.7'));
    expect(list.map((r) => r.action)).toEqual(['allow', 'deny']);
    expect(addOwnRule(list, rule('allow tcp 80 -'))).toHaveLength(2);
  });
  test('the way in for the app stays open', () => {
    const conn = '203.0.113.7 50000 198.51.100.1 22';
    const ok = (...l: string[]) => checkLockout(l.map(rule), conn, 2222);
    expect(() => ok('deny tcp 22 -')).toThrow();
    expect(() => ok('deny all 20:30 -')).toThrow();
    expect(() => ok('deny all - 203.0.113.0/24')).toThrow();
    // An allow for the current address isn't enough: the phone's address changes.
    expect(() => ok('allow tcp 22 203.0.113.7', 'deny tcp 22 -')).toThrow();
    expect(() => ok('allow tcp 22 203.0.113.7', 'deny all - 203.0.113.0/24')).not.toThrow();
    expect(() => ok('deny udp 22 -', 'deny tcp 2222 -', 'deny all - 192.0.2.1')).not.toThrow();
  });
  test('undo puts the rule back in its place', () => {
    const r = parseIptables({ stdout: OUT }).rules[1];
    expect(deleteRuleCommands(r).undo).toContain("'-I INPUT 2 -s 203.0.113.7/32");
  });
});

test('inSubnet', () => {
  expect(inSubnet('10.1.2.3', '10.0.0.0/8')).toBe(true);
  expect(inSubnet('11.1.2.3', '10.0.0.0/8')).toBe(false);
  expect(inSubnet('1.2.3.4', '1.2.3.4')).toBe(true);
  expect(inSubnet('2001:db8::1', '2001:db8::/32')).toBe(true);
  expect(inSubnet('2001:db9::1', '2001:db8::/32')).toBe(false);
  expect(inSubnet('::1', '1.2.3.4/0')).toBe(false);
  expect(inSubnet('', '1.2.3.4')).toBe(false);
});

describe('exceptions', () => {
  const login = (ip: string, user: string, last: number) => ({
    ip,
    user,
    method: 'password',
    count: 2,
    first: 0,
    last,
  });
  test('suggests own address first, skips covered ones', () => {
    const s = suggestTrusted(
      ['198.51.100.0/24'],
      [
        login('198.51.100.9', 'root', 9),
        login('192.0.2.1', 'root', 5),
        login('192.0.2.1', 'bob', 7),
        login('203.0.113.7', 'root', 1),
      ],
      '203.0.113.7',
    );
    expect(s.map((x) => x.ip)).toEqual(['203.0.113.7', '192.0.2.1']);
    expect(s[1]).toMatchObject({ users: ['root', 'bob'], count: 4, last: 7 });
  });
  test('tookEffect', () => {
    const out = "['set', 'sshd', 'addignoreip', '127.0.0.1/8', '192.0.2.1']\n";
    expect(tookEffect(out, '192.0.2.1', true)).toBe(true);
    expect(tookEffect(out, '192.0.2.1', false)).toBe(false);
    expect(tookEffect(out, '192.0.2.2', true)).toBe(false);
    expect(tookEffect('', '192.0.2.1', true)).toBe(true);
  });
});
