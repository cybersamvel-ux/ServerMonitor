/// <reference types="jest" />
import { agentPayloadCommand } from '@/lib/agent';
import {
  botLink,
  channelPayload,
  channelTarget,
  formOf,
  formProblem,
  type Channel,
} from '@/lib/channels';
import { loadSecret } from '@/lib/secrets';
import { getServer, type Server } from '@/lib/servers';

jest.mock('@/lib/ssh/connection-manager', () => ({ exec: jest.fn() }));
jest.mock('@/lib/action-log', () => ({ logged: jest.fn(), describeAgentArgs: jest.fn() }));
jest.mock('@/lib/secrets', () => ({ loadSecret: jest.fn() }));
jest.mock('@/lib/servers', () => ({ getServer: jest.fn() }));
jest.mock('@/lib/network-watch', () => ({ onNetworkChange: jest.fn() }));
jest.mock('@/lib/platform-ready', () => ({
  ensurePlatform: jest.fn(async () => ({ family: 'linux', sudo: 'sudo' })),
}));

const ARGS = ['push', 'channel', 'set'];
const server = (username: string) => ({ id: 's', host: 'h', username }) as Server;
const secret = loadSecret as jest.Mock;
const saved = getServer as jest.Mock;

describe('agentPayloadCommand keeps the payload out of the sudo command line', () => {
  beforeEach(() => {
    secret.mockResolvedValue(null);
    saved.mockReturnValue(undefined);
  });
  const sudoPart = (cmd: string) => cmd.slice(cmd.indexOf('sudo -'));

  it('root: plain pipe', async () => {
    const cmd = await agentPayloadCommand(server('root'), ARGS, 'UEFZ');
    expect(cmd).toMatch(/^printf '%s\\n' 'UEFZ' \| .*'push' 'channel' 'set' '-'$/);
    expect(cmd).not.toContain('sudo');
  });

  it('sudo with a password: the password line first, then the payload', async () => {
    secret.mockResolvedValue({ password: 'pw' });
    const cmd = await agentPayloadCommand(server('bob'), ARGS, 'UEFZ');
    expect(cmd).toContain("{ printf '%s\\n' 'pw'; printf '%s\\n' 'UEFZ'; } | sudo -S");
    expect(sudoPart(cmd)).not.toContain('UEFZ');
  });

  it('sudo without a password, and the rule just for smagent', async () => {
    const plain = await agentPayloadCommand(server('bob'), ARGS, 'UEFZ');
    expect(plain).toMatch(/^printf '%s\\n' 'UEFZ' \| sudo -n sh -c /);
    expect(sudoPart(plain)).not.toContain('UEFZ');
    saved.mockReturnValue({ agentSudo: true });
    const rule = await agentPayloadCommand(server('bob'), ARGS, 'UEFZ');
    expect(rule).toMatch(/\| (SMAGENT_LANG=en )?sudo -n '[^']*smagent' 'push'/);
    expect(sudoPart(rule)).not.toContain('UEFZ');
  });
});

describe('channel form', () => {
  it('A-chat: the same fields as Telegram, its own links', () => {
    const f = { ...formOf('achat'), chat: '-7000000099', thread: '5', token: '7000000123:x' };
    expect(formProblem(f)).toBeNull();
    expect(channelPayload(f, 'c')).toMatchObject({ kind: 'achat', chat: '-7000000099', thread: 5 });
    expect(botLink('achat', 'ops_bot', 'chat')).toBe('https://a-chat.app/b/ops_bot?start=alerts');
    expect(botLink('achat', 'ops_bot', 'channel')).toBe(
      'https://a-chat.app/b/ops_bot?startchannel=alerts&admin=can_post_messages',
    );
    expect(botLink('telegram', 'ops_bot', 'group')).toBe('https://t.me/ops_bot?startgroup=alerts');
  });

  it('asks for a token only until one is saved', () => {
    const f = { ...formOf('telegram'), chat: '42' };
    expect(formProblem(f)).toBeTruthy();
    expect(formProblem({ ...f, token: '1:a' })).toBeNull();
    expect(
      formProblem(f, { id: 'x', kind: 'telegram', enabled: true, level: 'all', hasToken: true }),
    ).toBeNull();
  });

  it('sends only the fields of its kind and leaves blank secrets out', () => {
    const f = { ...formOf('telegram'), chat: ' -100 ', thread: '7', host: 'smtp.x.com' };
    const p = JSON.parse(JSON.stringify(channelPayload(f, 'c1')));
    expect(p).toMatchObject({ id: 'c1', kind: 'telegram', chat: '-100', thread: 7, level: 'all' });
    expect(p).not.toHaveProperty('token');
    expect(p).not.toHaveProperty('host');
  });

  it('mail: port follows the encryption, the sender defaults to the login', () => {
    const f = {
      ...formOf('email'),
      host: 'smtp.x.com',
      user: 'a@x.com',
      pass: ' p ',
      to: 'b@x.com',
      security: 'starttls' as const,
    };
    expect(formProblem(f)).toBeNull();
    expect(channelPayload(f, 'c')).toMatchObject({ port: 587, pass: ' p ' });
    expect(formProblem({ ...f, pass: '' })).toBeTruthy();
  });

  it("a saved webhook: its host isn't taken for a mail server, the address may stay blank", () => {
    const c: Channel = {
      id: 'w',
      kind: 'webhook',
      enabled: true,
      level: 'critical',
      host: 'hooks.slack.com',
      hasUrl: true,
    };
    const f = formOf('webhook', c);
    expect(f.host).toBe('');
    expect(formProblem(f, c)).toBeNull();
    expect(formProblem(f)).toBeTruthy();
    expect(channelTarget(c)).toBe('hooks.slack.com');
  });
});
