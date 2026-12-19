import { parseStatus } from '../src/lib/fail2ban';
import {
  checkRule,
  ownFileText,
  parseOwnFile,
  parseRules,
  toSeconds,
  withOffer,
  withoutJail,
  withoutRule,
  withRule,
} from '../src/lib/fail2ban-rules';

jest.mock('../src/lib/agent', () => ({
  runShell: jest.fn(),
  shq: (s: string) => `'${s.replace(/'/g, `'\\''`)}'`,
}));

// From a real server (fail2ban 1.0.2), as RULES_COMMAND filters it.
const OUT = `active=1
['set', 'syslogsocket', 'auto']
['set', 'dbmaxmatches', 10]
['add', 'sshd', 'auto']
['set', 'sshd', 'usedns', 'warn']
['set', 'sshd', 'maxretry', 5]
['set', 'sshd', 'findtime', '10m']
['set', 'sshd', 'bantime', '1h']
['set', 'sshd', 'bantime.increment', True]
['set', 'sshd', 'bantime.factor', '2']
['set', 'sshd', 'bantime.maxtime', '1w']
['set', 'sshd', 'ignorecommand', '']
['add', 'nginx-http-auth', 'auto']
['set', 'nginx-http-auth', 'maxretry', 3]
['set', 'nginx-http-auth', 'bantime', '-1']
stat sshd 1 26
own # Managed by ServerMonitor
own [sshd]
own maxretry = 5
offer recidive /var/log/fail2ban.log
offer nginx-http-auth /var/log/nginx/error.log
__F2B_OK__`;

test('parseRules', () => {
  const d = parseRules({ stdout: OUT });
  expect(d).toMatchObject({ installed: true, active: true, error: undefined });
  expect(d.jails).toEqual([
    {
      name: 'sshd',
      maxretry: 5,
      findtime: 600,
      bantime: 3600,
      increment: true,
      maxtime: 604800,
      banned: 1,
      total: 26,
      running: true,
      ours: true,
    },
    expect.objectContaining({
      name: 'nginx-http-auth',
      maxretry: 3,
      bantime: -1,
      increment: false,
      running: false,
      ours: false,
    }),
  ]);
  expect(d.offers).toEqual([{ name: 'recidive', log: '/var/log/fail2ban.log' }]);
  expect(() => parseRules({ stdout: 'active=1' })).toThrow();
});

test('toSeconds', () => {
  expect(['10m', '1h 30m', '1w', '3600', '-1', '1mo'].map(toSeconds)).toEqual([
    600, 5400, 604800, 3600, -1, 2592000,
  ]);
  expect([toSeconds('soon'), toSeconds(''), toSeconds('5x')]).toEqual([null, null, null]);
});

const RULE = { maxretry: 3, findtime: 3600, bantime: 86400, increment: true, maxtime: 3600 };

describe('our file', () => {
  test('a rule is added next to what else is in the section', () => {
    const own = withRule({ sshd: { ignoreip: '::1 192.0.2.1' } }, 'sshd', RULE);
    expect(own.sshd).toEqual({
      ignoreip: '::1 192.0.2.1',
      maxretry: '3',
      findtime: '3600',
      bantime: '86400',
      'bantime.increment': 'true',
      // Never below the ban itself.
      'bantime.maxtime': '86400',
    });
    expect(parseOwnFile(ownFileText(own))).toEqual(own);
    expect(withoutRule(own, 'sshd').sshd).toEqual({ ignoreip: '::1 192.0.2.1' });
  });
  test('a ban forever does not grow', () => {
    const own = withRule({}, 'sshd', { ...RULE, bantime: -1 });
    expect(own.sshd['bantime.increment']).toBe('false');
    expect(own.sshd['bantime.maxtime']).toBeUndefined();
  });
  test('turning jails on and off', () => {
    const o = { name: 'recidive', log: '/var/log/fail2ban.log' };
    const on = withOffer({}, o, false);
    expect(on.recidive).toMatchObject({
      enabled: 'true',
      backend: 'auto',
      logpath: o.log,
      maxretry: '3',
      bantime: '604800',
    });
    expect(withOffer({}, o, false, ['::1', '192.0.2.1']).DEFAULT).toEqual({
      ignoreip: '::1 192.0.2.1',
    });
    expect(withoutJail(on, 'recidive').recidive).toEqual({ enabled: 'false' });
    expect(withOffer(withoutJail(on, 'recidive'), o, false)).toEqual(on);
  });
  test('checkRule', () => {
    expect(() => checkRule(RULE)).not.toThrow();
    expect(() => checkRule({ ...RULE, bantime: -1 })).not.toThrow();
    for (const bad of [{ maxretry: 0 }, { maxretry: 2.5 }, { findtime: 0 }, { bantime: 0 }])
      expect(() => checkRule({ ...RULE, ...bad })).toThrow();
  });
});

test('parseStatus takes what is in force over jail.local', () => {
  const s = parseStatus({
    stdout: `__ACTIVE__ active
__CONF__
ignoreip = 127.0.0.1/8 ::1 192.0.2.1
['set', 'sshd', 'maxretry', 7]
['set', 'sshd', 'bantime', '1d']
['set', 'sshd', 'addignoreip', '127.0.0.1/8', '::1', '198.51.100.0/24']
__JAILS__
`,
    stderr: '',
    exitCode: 0,
  });
  expect(s).toMatchObject({ whitelist: ['198.51.100.0/24'], maxretry: '7', bantime: '1d' });
});
