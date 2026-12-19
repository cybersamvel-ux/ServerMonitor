/// <reference types="jest" />
import { admits, describeTo, exposure, groupRules, type Firewall } from '@/lib/firewall';
import {
  checkAccess,
  normalizePorts,
  parseUfw,
  planAdd,
  planClose,
  planOpen,
  planRemove,
  simulate,
  stepsScript,
  validSource,
} from '@/lib/ufw';

jest.mock('@/lib/agent', () => ({
  runShell: jest.fn(),
  shq: (v: string) => `'${v.replace(/'/g, `'\\''`)}'`,
}));

// REAL: ufw 0.36.2 in a network namespace of its own.
const ON = `Status: active

     To                         Action      From
     --                         ------      ----
[ 1] 5432/tcp                   ALLOW IN    10.1.0.0/16                # my db
[ 2] OpenSSH                    ALLOW IN    Anywhere                  
[ 3] 9 on lo                    ALLOW IN    Anywhere                  
[ 4] 25                         DENY OUT    Anywhere                   (out)
[ 5] Anywhere                   ALLOW FWD   10.0.0.0/8                
[ 6] Anywhere                   ALLOW IN    1.2.3.4                   
[ 7] 2222/tcp                   LIMIT IN    Anywhere                  
[ 8] OpenSSH (v6)               ALLOW IN    Anywhere (v6)             
[ 9] 9 (v6) on lo               ALLOW IN    Anywhere (v6)             
[10] 25 (v6)                    DENY OUT    Anywhere (v6)              (out)
Default: deny (incoming), allow (outgoing), deny (routed)
__UFW_OK__`;
const off = (...rules: string[]) =>
  parseUfw(
    `Status: inactive\nDEFAULT_INPUT_POLICY="DROP"\n${rules.map((r) => `ufw ${r}`).join('\n')}\n__UFW_OK__`,
  );
const active = (...rules: string[]): Firewall => ({ ...off(...rules), active: true });
const kind = (fw: Firewall, port: number, proto = 'tcp') =>
  exposure({ proto, port, address: '0.0.0.0', process: '', pid: 0 }, { ...fw, active: true }).kind;

test('the numbered list', () => {
  const fw = parseUfw(ON);
  expect(fw).toMatchObject({ backend: 'ufw', active: true, defaultIncoming: 'deny' });
  expect(fw.rules).toHaveLength(10);
  expect(fw.rules[0]).toMatchObject({ to: '5432/tcp', from: '10.1.0.0/16', comment: 'my db' });
  expect(fw.rules[8]).toMatchObject({ num: 9, to: '9 on lo', from: 'Anywhere', v6: true });
  expect(groupRules(fw.rules)).toHaveLength(7);
  expect(kind(fw, 9)).toBe('restricted'); // only through lo
  expect(kind(fw, 25)).toBe('restricted'); // 1.2.3.4 gets in everywhere; OUT doesn't count
  expect(() => parseUfw('Status: active')).toThrow();
  expect(parseUfw('__NOUFW__\n__UFW_OK__').backend).toBe('none');
});

test('rules of a firewall that is off', () => {
  const fw = off(
    'allow 22/tcp',
    "allow from 10.1.0.0/16 to any port 5432 proto tcp comment 'my db'",
    'allow Nginx Full',
    'route allow from 10.0.0.0/8',
    'allow in on eth0 to any port 80',
  );
  expect(fw.active).toBe(false);
  expect(groupRules(fw.rules).map((g) => [g.rawAction, g.to, g.from])).toEqual([
    ['ALLOW IN', '22/tcp', 'Anywhere'],
    ['ALLOW IN', '5432/tcp', '10.1.0.0/16'],
    ['ALLOW IN', 'Nginx Full', 'Anywhere'],
    ['ALLOW FWD', 'Anywhere', '10.0.0.0/8'],
    ['ALLOW IN', '80 on eth0', 'Anywhere'],
  ]);
  const del = stepsScript(
    fw,
    groupRules(fw.rules).flatMap((g) => planRemove(fw, g)),
  );
  expect(del).toContain("run delete 'allow' 'Nginx Full'");
  expect(del).toContain("run route delete 'allow' 'from' '10.0.0.0/8'");
  expect(del).not.toContain('my db');
});

describe('a change takes effect', () => {
  test('a ban goes above what lets everyone in', () => {
    const fw = active('allow 22/tcp', 'allow 80/tcp');
    const steps = planAdd(fw, { action: 'deny', port: '80', proto: 'tcp', from: '9.9.9.9' });
    expect(stepsScript(fw, steps)).toContain("top deny from '9.9.9.9' to any port 80 proto tcp");
    const next = simulate(fw, steps);
    expect(admits(next, '9.9.9.9', 80)).toBe(false);
    expect(admits(next, '9.9.9.8', 80)).toBe(true);
  });
  test('closing a port a wider rule opens', () => {
    const fw = active('allow 80,443/tcp', 'deny 80/tcp');
    const next = simulate(fw, planClose(fw, 80, 'tcp'));
    expect([kind(next, 80), kind(next, 443)]).toEqual(['blocked', 'allowed']);
  });
  test('opening a port a rule rejects', () => {
    const fw = active('allow from 10.0.0.0/8 to any port 80 proto tcp', 'reject 80/tcp');
    expect(kind(fw, 80)).toBe('restricted');
    expect(kind(simulate(fw, planOpen(fw, 80, 'tcp')), 80)).toBe('allowed');
  });
  test('several ports and both protocols make two rules', () => {
    const fw = active();
    const s = stepsScript(fw, planAdd(fw, { action: 'allow', port: '70:90', proto: 'any' }));
    expect(s).toContain('run allow 70:90/tcp\nrun allow 70:90/udp');
  });
});

test('the app keeps its access', () => {
  const me = { ip: '9.9.9.9', port: 22 };
  const fw = active('allow 22/tcp', 'allow 80/tcp');
  const check = (rule: Parameters<typeof planAdd>[1]) => () =>
    checkAccess(fw, simulate(fw, planAdd(fw, rule)), me);
  expect(check({ action: 'deny', port: '20:30', proto: 'tcp' })).toThrow();
  expect(check({ action: 'deny', port: '22', proto: 'any', from: '9.9.0.0/16' })).toThrow();
  expect(check({ action: 'deny', port: '22', proto: 'udp' })).not.toThrow();
  expect(check({ action: 'deny', port: '22', proto: 'tcp', from: '8.8.8.8' })).not.toThrow();
  const gone = simulate(fw, planRemove(fw, groupRules(fw.rules)[0]));
  expect(() => checkAccess(fw, gone, me)).toThrow();
  expect(() => checkAccess(fw, gone, { ip: '', port: 22 })).toThrow();
  expect(() => checkAccess(fw, { ...gone, active: false }, me)).not.toThrow();
});

test('what people type', () => {
  expect(normalizePorts('6000-6010, 8080')).toBe('6000:6010,8080');
  for (const bad of ['', '0', '70000', '90-80', 'http', '80/tcp'])
    expect(normalizePorts(bad)).toBeNull();
  for (const ok of ['1.2.3.4', '10.0.0.0/8', '2001:db8::/32']) expect(validSource(ok)).toBe(true);
  for (const bad of ['999.1.1.1', '1.2.3.4/40', ':', '0.0.0.0/0', 'me'])
    expect(validSource(bad)).toBe(false);
  expect(describeTo('Anywhere').port).toBe('все порты');
  expect(describeTo('203.0.113.9 4789/tcp')).toMatchObject({
    port: '4789/tcp',
    dest: '203.0.113.9',
  });
  expect(describeTo('22/tcp on wg0')).toEqual({ port: '22/tcp · wg0', service: 'SSH' });
});
