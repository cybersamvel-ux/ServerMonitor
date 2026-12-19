import fs from 'fs';
import path from 'path';

import {
  composeCommandFor,
  DEFAULT_COMPOSE_CMD,
  deployId,
  deployScript,
  extractDir,
  isArchive,
  parseDeployState,
  parseKeyState,
  parseReleases,
} from '@/lib/git-deploy';

const fixture = (name: string) =>
  fs.readFileSync(path.join(__dirname, 'fixtures', 'git-deploy', name), 'utf8');

const NO_ANSWER = /Сервер не ответил|did not answer/;

// ---------- parseDeployState ----------

// Real deployStateCommand('/opt/app') output in debian:12 (git 2.39.5, cron): the
// autodeploy script built from deployScript() with the command
// `echo "Сборка готова" && ls compose.yaml`, a */5 crontab line next to an unrelated job,
// and a log from two real runs: one where pull --ff-only failed (diverged), one OK.
const STATE = fixture('deploy-state.txt');
const CMD = 'echo "Сборка готова" && ls compose.yaml';
const B64 = 'ZWNobyAi0KHQsdC+0YDQutCwINCz0L7RgtC+0LLQsCIgJiYgbHMgY29tcG9zZS55YW1s';

describe('parseDeployState', () => {
  test('enabled, every 5 minutes, log of a failed and an OK run', () => {
    const s = parseDeployState(STATE);
    expect(s.enabled).toBe(true);
    expect(s.every).toBe(5);
    expect(s.command).toBe(CMD);
    expect(s.last).toEqual({
      time: 1797584837,
      ok: true,
      from: 'b630791',
      to: '38a4144',
    });
    expect(s.log[0]).toMatch(/^--- \d{4}-\d\d-\d\d \d\d:\d\d:\d\d 51d151f -> 38a4144$/);
    expect(s.log).toContain('fatal: Not possible to fast-forward, aborting.');
    expect(s.log).toContain('=== 1797584836 FAIL 51d151f 38a4144');
    expect(s.log).toContain(` a | 1 +`);
    expect(s.log).toContain(`$ ${CMD}`);
    expect(s.log).toContain('Сборка готова');
    expect(s.log).toHaveLength(15);
  });

  test('script without a cron line (real output before crontab was set)', () => {
    expect(parseDeployState(`script=1\ncmd=${B64}\n@@LOG\n__DEPLOY_OK__\n`)).toEqual({
      enabled: false,
      every: null,
      command: CMD,
      log: [],
      last: null,
    });
  });

  test('nothing set up', () => {
    expect(parseDeployState('@@LOG\n__DEPLOY_OK__\n')).toEqual({
      enabled: false,
      every: null,
      command: '',
      log: [],
      last: null,
    });
  });

  test('hourly, every-minute and */15 cron lines; pull-only (empty command)', () => {
    const st = (cron: string) =>
      parseDeployState(`script=1\ncmd=\ncron=${cron}\n@@LOG\n__DEPLOY_OK__\n`);
    const line = (when: string) =>
      `${when} * * * /usr/local/lib/smdeploy/opt-app.sh # sm-deploy:opt-app`;
    expect(st(line('0 *')).every).toBe(60);
    expect(st(line('* *')).every).toBe(1);
    expect(st(line('*/15 *'))).toMatchObject({
      every: 15,
      enabled: true,
      command: '',
    });
  });

  test('throws without the marker', () => {
    expect(() => parseDeployState('')).toThrow(NO_ANSWER);
    expect(() => parseDeployState(STATE.replace('__DEPLOY_OK__', ''))).toThrow(NO_ANSWER);
  });

  test('odd: broken base64 command, "no folder" failure line', () => {
    const s = parseDeployState(
      'script=1\ncmd=%%%not-base64\n@@LOG\n=== 1797584900 FAIL - - no folder\n__DEPLOY_OK__\n',
    );
    expect(s.command).toBe('');
    expect(s.last).toEqual({ time: 1797584900, ok: false, from: '-', to: '-' });
  });

  test('CRLF: settings still read', () => {
    const s = parseDeployState(STATE.replace(/\n/g, '\r\n'));
    expect(s).toMatchObject({ enabled: true, every: 5, command: CMD });
  });

  // Was a bug (fixed): parseDeployState splits on "@@LOG\n"; with CRLF the log is lost (log [] and last null).
  test('CRLF: log and last run survive', () => {
    const s = parseDeployState(STATE.replace(/\n/g, '\r\n'));
    expect(s.last).toEqual({
      time: 1797584837,
      ok: true,
      from: 'b630791',
      to: '38a4144',
    });
  });
});

// ---------- parseKeyState ----------

describe('parseKeyState', () => {
  // Real deployKeyStateCommand('/opt/app') outputs in debian:12 (openssh-client 9.2).
  const NONE = 'path=/root/.ssh/sm-deploy-opt-app\n__KEY_OK__\n';
  const PUB =
    'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFhc/XHkKvNBShBVNJZJDqII99OWLRbaJxMuP49V3i3/ ServerMonitor opt-app@d985a726cec0';
  const MADE = `pub=${PUB}\npath=/root/.ssh/sm-deploy-opt-app\n__KEY_OK__\n`;
  const USED = `pub=${PUB}\npath=/root/.ssh/sm-deploy-opt-app\ninuse=1\n__KEY_OK__\n`;

  test('no key yet', () => {
    expect(parseKeyState(NONE)).toEqual({
      exists: false,
      inUse: false,
      publicKey: '',
      keyPath: '/root/.ssh/sm-deploy-opt-app',
    });
  });

  test('key made, not used yet', () => {
    expect(parseKeyState(MADE)).toMatchObject({
      exists: true,
      inUse: false,
      publicKey: PUB,
    });
  });

  test('key in use by the repository', () => {
    expect(parseKeyState(USED)).toMatchObject({ exists: true, inUse: true });
  });

  test('throws without the marker', () => {
    expect(() => parseKeyState('')).toThrow(NO_ANSWER);
  });

  test('CRLF', () => {
    expect(parseKeyState(USED.replace(/\n/g, '\r\n'))).toEqual({
      exists: true,
      inUse: true,
      publicKey: PUB,
      keyPath: '/root/.ssh/sm-deploy-opt-app',
    });
  });

  test('odd: empty .pub file, home with a space', () => {
    expect(parseKeyState('pub=\npath=/home/my user/.ssh/sm-deploy-x\n__KEY_OK__')).toEqual({
      exists: false,
      inUse: false,
      publicKey: '',
      keyPath: '/home/my user/.ssh/sm-deploy-x',
    });
  });
});

// ---------- parseReleases ----------

describe('parseReleases', () => {
  // Hand-written in the format of GitHub REST GET /repos/{owner}/{repo}/releases (gh api).
  const GH = fixture('gh-releases.json');
  // Hand-written in the format of GitLab GET /projects/:id/releases (glab api).
  const GL = fixture('glab-releases.json');

  test('github: prerelease without a name, assets, draft without published_at', () => {
    const r = parseReleases('github', GH);
    expect(r).toHaveLength(3);
    expect(r[0]).toEqual({
      tag: 'v1.3.0-rc.1',
      name: 'v1.3.0-rc.1',
      time: Date.parse('2026-12-10T09:05:00Z'),
      prerelease: true,
      draft: false,
      url: 'https://github.com/octocat/app/releases/tag/v1.3.0-rc.1',
      assets: [],
    });
    expect(r[1].name).toBe('v1.2.0 — новая версия');
    expect(r[1].assets).toEqual([
      { name: 'app-linux-amd64.tar.gz', size: 12582912, downloads: 42 },
      { name: 'checksums.txt', size: 210, downloads: 0 },
    ]);
    expect(r[2]).toMatchObject({
      draft: true,
      time: Date.parse('2026-12-15T08:00:00Z'),
    });
  });

  test('gitlab: links as assets, upcoming release', () => {
    const r = parseReleases('gitlab', GL);
    expect(r[0]).toEqual({
      tag: 'v2.0.0',
      name: 'Release 2.0',
      time: Date.parse('2026-12-01T12:00:00.000Z'),
      prerelease: false,
      draft: false,
      url: 'https://gitlab.com/group/sub/site/-/releases/v2.0.0',
      assets: [
        { name: 'site-linux-amd64.zip', size: 0, downloads: 0 },
        { name: 'site.sha256', size: 0, downloads: 0 },
      ],
    });
    expect(r[1]).toMatchObject({
      tag: 'v2.1.0',
      name: 'v2.1.0',
      prerelease: true,
      assets: [],
    });
  });

  test('no releases', () => {
    expect(parseReleases('github', '[]\n')).toEqual([]);
  });

  test('error output throws its last lines', () => {
    const notFound =
      '{"message":"Not Found","documentation_url":"https://docs.github.com/rest/releases/releases#list-releases","status":"404"}gh: Not Found (HTTP 404)\n';
    expect(() => parseReleases('github', notFound)).toThrow(/HTTP 404/);
    expect(() => parseReleases('gitlab', '')).toThrow(/релизы|releases/);
  });

  test('CRLF and a notice before the JSON', () => {
    const out = `A new version of glab has been released: 1.48.0 -> 1.50.0\r\n${GL.replace(/\n/g, '\r\n')}`;
    expect(parseReleases('gitlab', out).map((r) => r.tag)).toEqual(['v2.0.0', 'v2.1.0']);
  });
});

// ---------- helpers ----------

describe('deployId / isArchive / extractDir', () => {
  test('deployId', () => {
    expect(deployId('/opt/app')).toBe('opt-app');
    expect(deployId('/opt/app/')).toBe('opt-app');
    expect(deployId('/opt/my/app')).toBe('opt-my-app');
    // Paths that would give the same name get a hash.
    const ids = ['/opt/my-app', '/opt/my app', '/opt/my_app', '/opt/сайт', '/opt/блог'].map(
      deployId,
    );
    expect(new Set(ids).size).toBe(5);
    for (const id of ids) expect(id).toMatch(/^opt(-my-app)?-[a-z0-9]+$/);
    expect(deployId(`/${'a'.repeat(80)}`)).not.toBe(deployId(`/${'a'.repeat(81)}`));
  });

  test('the script fast-forwards only to what is new and gives back only its own files', () => {
    const s = deployScript('/opt/app', 'echo 1');
    expect(s).toContain("rev-list --count 'HEAD..@{u}'");
    expect(s).not.toMatch(/chown -R|undefined/);
  });

  test('a check that fails is shown', () => {
    const s = parseDeployState(
      'script=1\ncmd=\ncron=* * * * * /x.sh >/dev/null 2>&1 # sm-deploy:a\nerr=fatal: x\n@@LOG\n__DEPLOY_OK__\n',
    );
    expect(s).toMatchObject({ enabled: true, every: 1, error: 'fatal: x' });
  });

  test('compose command: own files and name of a project started in another way', () => {
    const p = { name: 'shop', status: '', running: 1, total: 1, services: [], dir: '/opt/app' };
    expect(composeCommandFor([])).toBe(DEFAULT_COMPOSE_CMD);
    expect(composeCommandFor([{ ...p, files: ['/opt/app/compose.yml'] }])).toBe(
      DEFAULT_COMPOSE_CMD,
    );
    expect(composeCommandFor([{ ...p, files: ['/opt/app/a.yml', '/opt/app/b.yml'] }])).toBe(
      "docker compose -p 'shop' --project-directory '/opt/app' -f '/opt/app/a.yml' -f '/opt/app/b.yml' up -d --build",
    );
  });

  test('isArchive and extractDir', () => {
    expect(['a.tar.gz', 'b.TGZ', 'c.tar.zst', 'd.zip', 'e.tar'].every(isArchive)).toBe(true);
    expect(isArchive('checksums.txt')).toBe(false);
    expect(isArchive('app.gz')).toBe(false);
    expect(extractDir('/opt/rel/', 'app-linux-amd64.tar.gz')).toBe('/opt/rel/app-linux-amd64');
    expect(extractDir('/opt/rel', '.tar.gz')).toBe('/opt/rel/unpacked');
  });
});
