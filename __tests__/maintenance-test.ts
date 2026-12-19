import { AgentError, runAgent } from '@/lib/agent';
import { readMaintenance, setMaintenance, untilText } from '@/lib/maintenance';
import { addServer, getServer, isMuted, type Server } from '@/lib/servers';

jest.mock('@/lib/agent', () => ({
  ...jest.requireActual('@/lib/agent'),
  runAgent: jest.fn(),
}));
jest.mock('@/lib/notifications', () => ({ getPushToken: async () => null }));

const run = runAgent as jest.Mock;
let server: Server;
const now = () => getServer(server.id)!;

beforeEach(async () => {
  run.mockReset().mockResolvedValue({});
  server = (await addServer({
    name: 'web',
    host: 'h',
    port: 22,
    username: 'root',
  } as never)) as Server;
});

test('mute ends only when the server has agreed', async () => {
  await setMaintenance(now(), Date.now() + 3_600_000);
  expect(isMuted(now())).toBe(true);
  run.mockRejectedValueOnce(new Error('offline'));
  await expect(setMaintenance(now(), null)).rejects.toThrow('offline');
  expect(isMuted(now())).toBe(true);
  await setMaintenance(now(), null);
  expect(isMuted(now())).toBe(false);
});

test('without an agent there is nothing to wait for', async () => {
  await setMaintenance(now(), Date.now() + 3_600_000);
  run.mockRejectedValueOnce(new AgentError('NOT_INSTALLED', 'no agent'));
  await setMaintenance(now(), null);
  expect(isMuted(now())).toBe(false);
});

test('a mute set or ended elsewhere shows up', async () => {
  run.mockResolvedValueOnce({ muteUntil: Math.floor(Date.now() / 1000) + 600 });
  await readMaintenance(now());
  expect(isMuted(now())).toBe(true);
  run.mockResolvedValueOnce({ muteUntil: 0 });
  await readMaintenance(now());
  expect(isMuted(now())).toBe(false);
});

test('an answer from before the last change is ignored', async () => {
  let answer = (_: unknown) => {};
  run.mockReturnValueOnce(new Promise((r) => (answer = r)));
  const reading = readMaintenance(now());
  await setMaintenance(now(), null);
  answer({ muteUntil: Math.floor(Date.now() / 1000) + 600 });
  await reading;
  expect(isMuted(now())).toBe(false);
});

test('far dates are not called tomorrow', () => {
  const at = new Date(2026, 0, 10, 12, 0).getTime();
  expect(untilText(at + 86_400_000, at)).toMatch(/завтра|tomorrow/);
  expect(untilText(at + 30 * 86_400_000, at)).not.toMatch(/завтра|tomorrow/);
});
