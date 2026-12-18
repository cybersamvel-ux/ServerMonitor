import { parseServiceOutput, serviceCommand } from '../src/lib/fleet-ops';

jest.mock('../src/lib/agent', () => ({ runShell: jest.fn() }));
jest.mock('../src/lib/updates', () => ({ eachLimited: jest.fn() }));
jest.mock('../src/lib/domains', () => ({}));
jest.mock('../src/lib/site-discovery', () => ({}));

describe('fleet services', () => {
  it('builds a command per kind', () => {
    expect(serviceCommand('nginx', 'reload')).toContain('nginx -t');
    expect(serviceCommand('php', 'status')).toContain("'php*-fpm.service'");
    expect(serviceCommand('redis', 'status')).not.toContain('__MSG__%s');
  });
  it('parses results', () => {
    expect(parseServiceOutput('__NONE__\n')).toEqual({ kind: 'none' });
    expect(parseServiceOutput('bad config\n__TESTFAIL__\n').kind).toBe('testfail');
    expect(
      parseServiceOutput(
        '__MSG__php8.2-fpm.service\t\n__ST__php8.2-fpm.service\tactive\n__ST__php7.4-fpm.service\tfailed\n',
      ),
    ).toEqual({
      kind: 'ok',
      units: [
        { unit: 'php8.2-fpm.service', state: 'active', message: undefined },
        { unit: 'php7.4-fpm.service', state: 'failed', message: undefined },
      ],
    });
  });
});
