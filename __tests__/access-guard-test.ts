import {
  armCommand,
  isAccessPath,
  isRiskyCommand,
  LockoutError,
  serviceRisk,
  withAccess,
} from '../src/lib/access-guard';
import { runShell } from '../src/lib/agent';
import { checkLockout } from '../src/lib/iptables';
import type { Server } from '../src/lib/servers';
import { connectTo } from '../src/lib/ssh/connection-manager';
import { canKeepSsh, checkAccess, keepingSsh, parseUfw, planAdd, simulate } from '../src/lib/ufw';

jest.mock('@/lib/agent', () => ({
  ...jest.requireActual('@/lib/agent'),
  runShell: jest.fn(),
}));
jest.mock('@/lib/ssh/connection-manager', () => ({ connectTo: jest.fn() }));
jest.mock('@/lib/secrets', () => ({ loadSecret: async () => null, saveSecret: jest.fn() }));

const server = { id: 's', host: 'h', port: 22, username: 'root', name: 'S' } as Server;
const shell = runShell as jest.Mock;
const connect = connectTo as jest.Mock;
const login = (ok: () => boolean) =>
  connect.mockImplementation(async () => {
    if (!ok()) throw new Error('refused');
    return { exec: async () => ({ stdout: '__LOGIN_OK__' }), disconnect: async () => {} };
  });

describe('withAccess', () => {
  let calls: string[];
  beforeEach(() => {
    jest.useFakeTimers();
    calls = [];
    shell.mockImplementation(async (_s: Server, cmd: string) => {
      const kind = cmd.includes('__ARMED__') ? 'arm' : cmd.includes('__KEPT__') ? 'keep' : 'undo';
      calls.push(kind);
      return {
        stdout: { arm: '__ARMED__ 1-2', keep: '__KEPT__', undo: '__UNDONE__' }[kind],
        stderr: '',
        exitCode: 0,
      };
    });
  });
  afterEach(() => jest.useRealTimers());

  const settle = async <T>(p: Promise<T>) => {
    const r = p.then(
      (v) => ({ v }),
      (e: Error) => ({ e }),
    );
    await jest.advanceTimersByTimeAsync(400_000);
    return r as Promise<{ v?: T; e?: Error }>;
  };

  it('keeps the change when a new login works', async () => {
    login(() => true);
    expect((await settle(withAccess(server, async () => 7))).v).toBe(7);
    expect(calls).toEqual(['arm', 'keep']);
  });

  it('undoes the change and the saved password when it does not', async () => {
    login(() => calls.includes('undo'));
    const onUndo = jest.fn(async () => {});
    const r = await settle(withAccess(server, async () => 7, { onUndo }));
    expect(r.e?.message).toMatch(/вернул всё как было/);
    expect(calls).toEqual(['arm', 'undo']);
    expect(onUndo).toHaveBeenCalledTimes(1);
  });

  it('passes on an error of the work itself while access is there', async () => {
    login(() => true);
    const r = await settle(
      withAccess(server, async () => {
        throw new Error('ufw: no');
      }),
    );
    expect(r.e?.message).toBe('ufw: no');
    expect(calls).toEqual(['arm', 'keep']);
  });

  it('without root: no insurance in the way of soft work, none of it for the rest', async () => {
    login(() => true);
    shell.mockRejectedValue(new Error('sudo'));
    expect((await settle(withAccess(server, async () => 1, { soft: true }))).v).toBe(1);
    const work = jest.fn(async () => 1);
    expect((await settle(withAccess(server, work))).e?.message).toBe('sudo');
    expect(work).not.toHaveBeenCalled();
  });
});

it('carries the extra undo', () => {
  expect(armCommand('root', 9, '/x', 'cat a > b')).toContain('more.sh');
  expect(armCommand('root', 9, '/x')).not.toContain(`> "$D/more.sh"`);
});

it.each([
  'ufw enable',
  'sudo ufw deny 22/tcp',
  'ufw --force reset',
  'iptables -P INPUT DROP',
  'iptables -F',
  'iptables-restore < /tmp/r',
  'nft flush ruleset',
  'systemctl stop ssh',
  'sudo systemctl disable --now sshd.service',
  'service ssh restart',
  'systemctl restart networking',
  'systemctl start firewalld',
  'ip link set eth0 down',
  'ip route del default',
  'netplan apply',
  "sed -i 's/22/2222/' /etc/ssh/sshd_config",
  'rm -rf ~/.ssh',
  'echo key > ~/.ssh/authorized_keys',
  'chmod -R 777 /root',
  'passwd root',
  'userdel -r deploy',
  'apt purge -y openssh-server',
  'pkill sshd',
  'cd /tmp\nwg-quick down wg0',
])('risky: %s', (c) => expect(isRiskyCommand(c)).toBe(true));

it.each([
  'ufw status numbered',
  'iptables -L -n',
  'iptables -S',
  'iptables-save',
  'nft list ruleset',
  'systemctl status ssh',
  'systemctl restart nginx',
  'journalctl -u ssh -n 50',
  'ip addr show',
  'ip route',
  'cat /etc/ssh/sshd_config',
  'df -h',
  'docker restart api',
  'apt update && apt upgrade -y',
  'ls -la ~/.ssh',
  'uptime # then ufw enable',
  'chmod 755 /var/www/site',
])('harmless: %s', (c) => expect(isRiskyCommand(c)).toBe(false));

it('knows risky services', () => {
  expect(serviceRisk('NetworkManager.service', 'restart')).toMatch(/сеть/);
  expect(serviceRisk('wg-quick@wg0', 'stop')).toMatch(/VPN/);
  expect(serviceRisk('ufw', 'start')).toMatch(/файрвол/);
  expect(serviceRisk('ufw', 'stop')).toBeNull();
  expect(serviceRisk('NetworkManager', 'start')).toBeNull();
  expect(serviceRisk('nginx', 'stop')).toBeNull();
});

it('knows the paths a login depends on', () => {
  const me = { username: 'deploy' };
  for (const p of [
    '/home/deploy',
    '/home/deploy/',
    '/home/deploy/.ssh/authorized_keys',
    '/root/.ssh',
    '/etc/pam.d/sshd',
    '/etc/shadow',
  ])
    expect(isAccessPath(p, me)).toBe(true);
  for (const p of ['/home/deploy/site', '/home/other', '/etc/nginx/nginx.conf', '/var/www'])
    expect(isAccessPath(p, me)).toBe(false);
});

const caught = (f: () => void) => {
  try {
    f();
  } catch (e) {
    return e as LockoutError;
  }
};

describe('leaving SSH open', () => {
  const fw = parseUfw(
    `Status: active\n\n[ 1] 22/tcp                     ALLOW IN    Anywhere\n[ 2] 22/tcp (v6)                ALLOW IN    Anywhere (v6)\nDefault: deny (incoming), allow (outgoing), disabled (routed)\n__UFW_OK__`,
  );
  const me = { ip: '203.0.113.5', port: 22 };

  it('offers it for a ban on a range, not on SSH alone', () => {
    const range = planAdd(fw, { action: 'deny', port: '1:1024', proto: 'tcp' });
    expect(canKeepSsh(range, 22)).toBe(true);
    const e = caught(() => checkAccess(fw, simulate(fw, range), me, true));
    expect(e).toBeInstanceOf(LockoutError);
    expect(e?.canKeep).toBe(true);
    expect(() => checkAccess(fw, simulate(fw, keepingSsh(fw, range, 22)), me)).not.toThrow();
    expect(canKeepSsh(planAdd(fw, { action: 'deny', port: '22', proto: 'tcp' }), 22)).toBe(false);
    expect(canKeepSsh([{ del: fw.rules[0] }], 22)).toBe(false);
  });

  it('does the same for iptables', () => {
    const conn = '203.0.113.5 5000 10.0.0.1 22';
    const range = { action: 'deny' as const, proto: 'tcp' as const, port: '1:1024', from: '' };
    expect(caught(() => checkLockout([range], conn, 22))?.canKeep).toBe(true);
    expect(caught(() => checkLockout([{ ...range, port: '22' }], conn, 22))?.canKeep).toBe(false);
    const ssh = { ...range, action: 'allow' as const, port: '22' };
    expect(() => checkLockout([ssh, range], conn, 22)).not.toThrow();
  });
});
