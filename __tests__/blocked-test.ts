import { runShell } from '@/lib/agent';
import { blockCommand, blockIp, parseBlocked, unblockCommand, unblockIps } from '@/lib/blocked';

jest.mock('@/lib/agent', () => ({
  ...jest.requireActual('@/lib/agent'),
  runShell: jest.fn(),
}));
const run = runShell as jest.Mock;
const server = { id: 's', name: 's', host: '198.51.100.1' } as never;
const done = (stdout: string) => ({ stdout, stderr: '', exitCode: 0 });
beforeEach(() => run.mockReset());

// The fail2ban lines have the format fail2ban 1.0.2 prints (tab before the time).
const OUT = `tz=+0300
O 203.0.113.5 1797584741
O 2001:db8::7 1797584000
J sshd 203.0.113.9 \t2026-12-19 05:10:37 + 14400 = 2026-12-19 09:10:37
J sshd 203.0.113.5 \t2026-12-19 05:10:37 + 14400 = 2026-12-19 09:10:37
J nginx 203.0.113.10 \t2026-12-19 05:10:37 + -1 = 9999-12-31 23:59:59
J old 203.0.113.11
R 203.0.113.20/32
R 10.0.0.0/8
R Anywhere
__BLOCKED_OK__
`;

describe('parseBlocked', () => {
  const r = parseBlocked({ stdout: OUT });
  const of = (ip: string) => r.list.find((b) => b.ip === ip);

  test('who blocks, our own first, each address once', () => {
    expect(r.off).toBe(false);
    expect(r.list.map((b) => `${b.by} ${b.ip}`)).toEqual([
      'app 203.0.113.5',
      'app 2001:db8::7',
      'firewall 10.0.0.0/8',
      'firewall 203.0.113.20',
      'fail2ban 203.0.113.10',
      'fail2ban 203.0.113.9',
      'fail2ban 203.0.113.11',
    ]);
  });

  test("fail2ban's times are in the server's zone; a permanent ban has no end", () => {
    const at = Date.UTC(2026, 11, 19, 2, 10, 37);
    expect(of('203.0.113.9')).toMatchObject({ at, until: at + 14400_000, jail: 'sshd' });
    expect(of('203.0.113.10')?.until).toBeUndefined();
    expect(of('203.0.113.11')?.at).toBeUndefined();
  });

  test('rules cleared, cut-off output', () => {
    expect(parseBlocked({ stdout: 'O 203.0.113.5 1\noff=1\n__BLOCKED_OK__' }).off).toBe(true);
    expect(() => parseBlocked({ stdout: 'O 203.0.113.5 1' })).toThrow(/\S/);
  });
});

describe('blocking', () => {
  test('never the own address, also when the screen did not know it', async () => {
    await expect(blockIp(server, '203.0.113.5', '203.0.113.5')).rejects.toThrow(/\S/);
    expect(run).not.toHaveBeenCalled();
    run.mockResolvedValueOnce(done('me=203.0.113.5\n'));
    await expect(blockIp(server, '203.0.113.5', '')).rejects.toThrow(/\S/);
    expect(run).toHaveBeenCalledTimes(1);
  });

  test('not a subnet, not loopback, not something else', async () => {
    for (const bad of ['10.0.0.0/8', '127.0.0.1', '::1', '1.2.3.4; reboot', 'example.com'])
      await expect(blockIp(server, bad, '203.0.113.1')).rejects.toThrow(/\S/);
    expect(run).not.toHaveBeenCalled();
  });

  test('success, until reboot only, failure with its reason', async () => {
    run.mockResolvedValueOnce(done('__BLOCKED__'));
    await expect(blockIp(server, '203.0.113.5', '1.1.1.1')).resolves.toEqual({ boot: true });
    run.mockResolvedValueOnce(done('boot=0\n__BLOCKED__'));
    await expect(blockIp(server, '203.0.113.5', '1.1.1.1')).resolves.toEqual({ boot: false });
    run.mockResolvedValueOnce({ stdout: '', stderr: 'Operation not permitted', exitCode: 0 });
    await expect(blockIp(server, '203.0.113.5', '1.1.1.1')).rejects.toThrow('not permitted');
  });

  test('unblocking says what is still blocked', async () => {
    run.mockResolvedValueOnce(done(OUT));
    await expect(unblockIps(server, ['203.0.113.20'])).rejects.toThrow('203.0.113.20');
    run.mockResolvedValueOnce(done(OUT));
    await expect(unblockIps(server, ['203.0.113.77'])).resolves.toBeUndefined();
  });

  test('commands carry the address', () => {
    expect(blockCommand('203.0.113.5')).toContain('203.0.113.5');
    expect(unblockCommand(['203.0.113.5', '2001:db8::7'])).toMatch(/203\.0\.113\.5.*2001:db8::7/);
  });
});
