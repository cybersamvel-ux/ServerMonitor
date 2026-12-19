/** Session life cycle against a fake SSH connection. */
import type { Server } from '@/lib/servers';
import {
  SUDO_MARK,
  closeSession,
  endTmux,
  getSession,
  resizeSession,
  restartSession,
  startSession,
} from '@/lib/terminal/sessions';

type Ev = { onData: (b: ArrayBuffer) => void; onClosed: (c?: number) => void };
const mockShells: any[] = [];
const mockRun: string[] = [];
let mockGate: Promise<void> = Promise.resolve();
let mockTmux = false;
let mockKill = 0;

jest.mock('@/lib/ssh/connection-manager', () => ({
  exec: async (_s: unknown, c: string) => ({
    stdout: c.includes('tmux') && mockTmux ? 'yes' : '',
    stderr: '',
    exitCode: 0,
  }),
  openShell: async (_s: unknown, o: any, ev: Ev) => {
    const sh = {
      o,
      ev,
      isOpen: true,
      sent: [] as string[],
      sizes: [] as string[],
      write: (d: string) => sh.sent.push(d),
      resize: (c: number, r: number) => sh.sizes.push(`${c}x${r}`),
      close: async () => {
        sh.isOpen = false;
      },
    };
    mockShells.push(sh);
    await mockGate;
    return sh;
  },
}));
jest.mock('@/lib/agent', () => ({
  shq: (s: string) => `'${s}'`,
  runShell: async (_s: unknown, c: string) => {
    mockRun.push(c);
    const live = mockShells[mockShells.length - 1];
    if (!mockKill) live.ev.onClosed(0);
    return { stdout: '', stderr: 'no', exitCode: mockKill };
  },
}));
jest.mock('@/lib/platform', () => ({ ensurePlatform: async () => null, isWindows: () => false }));
jest.mock('@/lib/secrets', () => ({ loadSecret: async () => ({ password: 'pw' }) }));
jest.mock('@/lib/settings', () => ({ getSettings: () => ({ terminalTmux: mockTmux }) }));
const mockServer = { id: 's', username: 'bob', host: 'h' };
jest.mock('@/lib/servers', () => ({ getServer: () => mockServer }));

const server = mockServer as unknown as Server;
const size = { cols: 80, rows: 24 };
const bytes = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;
const last = () => mockShells[mockShells.length - 1];
const tick = () => new Promise((r) => setTimeout(r, 5));

beforeEach(() => {
  mockShells.length = 0;
  mockRun.length = 0;
  mockGate = Promise.resolve();
  mockTmux = false;
  mockKill = 0;
});
afterEach(() => closeSession('s|host').then(() => closeSession('s|host:root')));

test('closed while connecting: the late shell is closed, not left running', async () => {
  let go = () => {};
  mockGate = new Promise((r) => (go = r));
  const p = startSession(server, { kind: 'host' }, size);
  await tick();
  await closeSession('s|host');
  go();
  await p;
  expect(last().isOpen).toBe(false);
  expect(getSession('s|host')).toBeUndefined();
});

test('a prompt and a new size that came before the shell was ready are not lost', async () => {
  let go = () => {};
  mockGate = new Promise((r) => (go = r));
  const p = startSession(server, { kind: 'host', root: true }, size);
  await tick();
  last().ev.onData(bytes(`The usual lecture.\r\n${SUDO_MARK}`));
  resizeSession('s|host:root', 80, 12);
  go();
  await p;
  expect(last().sent).toEqual(['pw\r']);
  expect(last().sizes).toEqual(['80x12']);
  // Only once, whatever is printed later.
  last().ev.onData(bytes(SUDO_MARK));
  expect(last().sent).toHaveLength(1);
});

test('start over really opens a new shell in the same place', async () => {
  const s = await startSession(server, { kind: 'host' }, size);
  s.openedAt = 5;
  const old = last();
  const n = await restartSession(server, { kind: 'host' }, size);
  expect(old.isOpen).toBe(false);
  expect(mockShells).toHaveLength(2);
  expect(n).toMatchObject({ state: 'open', openedAt: 5 });
  // The old shell's last words don't reach the new one.
  old.ev.onData(bytes('bye'));
  expect(n.chunks).toHaveLength(0);
});

test('tmux: start over ends the old session, a failure keeps the tab', async () => {
  mockTmux = true;
  const s = await startSession(server, { kind: 'host' }, size);
  expect(s.tmux).toBe(true);
  mockKill = 1;
  await expect(restartSession(server, { kind: 'host' }, size)).rejects.toThrow('no');
  expect(getSession('s|host')).toBe(s);
  mockKill = 0;
  const n = await restartSession(server, { kind: 'host' }, size);
  expect(n).not.toBe(s);
  expect(n.state).toBe('open');
  await endTmux(n);
  expect(getSession('s|host')).toBeUndefined();
  expect(mockRun).toHaveLength(3);
});
