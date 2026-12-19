import fs from 'fs';
import path from 'path';

import { runShell } from '@/lib/agent';
import {
  emptySpec,
  nameClash,
  parseDockerRun,
  parseLogins,
  parseUsedNames,
  portConflicts,
  runPreview,
  shellWords,
  specFromContainer,
  withFreeNames,
  type RunSpec,
} from '@/lib/docker-run';
import type { Server } from '@/lib/servers';

jest.mock('@/lib/agent', () => ({
  ...jest.requireActual('@/lib/agent'),
  runShell: jest.fn(),
}));
const mockRunShell = runShell as jest.MockedFunction<typeof runShell>;

const fixture = (f: string) =>
  fs.readFileSync(path.join(__dirname, 'fixtures', 'docker-run', f), 'utf8');

// ---------- shell words ----------

describe('shellWords', () => {
  test('quotes, escapes, line continuations, comments', () => {
    expect(shellWords(`docker run -e 'A=b c' -e "D=\\"q\\" $x" e\\ f # comment`)).toEqual([
      'docker',
      'run',
      '-e',
      'A=b c',
      '-e',
      'D="q" $x',
      'e f',
    ]);
    expect(shellWords('a \\\n  b \\\r\n  c')).toEqual(['a', 'b', 'c']);
    expect(shellWords(`x '' ""`)).toEqual(['x', '', '']);
    expect(shellWords("a#b 'it''s'")).toEqual(['a#b', 'its']);
    expect(shellWords('   ')).toEqual([]);
  });

  test('unclosed quote', () => {
    expect(() => shellWords(`echo 'oops`)).toThrow('Незакрытая кавычка в команде');
  });
});

// ---------- pasted docker run ----------

// The commands below are hand-written copies of the usual README forms
// (official postgres image, Portainer CE install, nginx); docker itself was not run.
describe('parseDockerRun', () => {
  test('postgres README one-liner', () => {
    const { spec, notes } = parseDockerRun(
      'docker run -d --name some-postgres -e POSTGRES_PASSWORD=mysecretpassword -p 5432:5432 -v pgdata:/var/lib/postgresql/data postgres:17',
    );
    expect(spec).toEqual({
      ...emptySpec(),
      image: 'postgres:17',
      name: 'some-postgres',
      restart: 'no',
      env: [{ key: 'POSTGRES_PASSWORD', value: 'mysecretpassword' }],
      ports: [{ ip: '', host: '5432', container: '5432', proto: 'tcp' }],
      volumes: [{ source: 'pgdata', target: '/var/lib/postgresql/data', ro: false }],
    });
    expect(notes).toEqual([]);
  });

  test('Portainer install, multi-line with backslashes', () => {
    const { spec } = parseDockerRun(`docker run -d \\
  -p 8000:8000 -p 9443:9443 \\
  --name portainer \\
  --restart=always \\
  -v /var/run/docker.sock:/var/run/docker.sock \\
  -v portainer_data:/data \\
  portainer/portainer-ce:lts`);
    expect(spec.image).toBe('portainer/portainer-ce:lts');
    expect(spec.name).toBe('portainer');
    expect(spec.restart).toBe('always');
    expect(spec.ports.map((p) => `${p.host}:${p.container}`)).toEqual(['8000:8000', '9443:9443']);
    expect(spec.volumes).toEqual([
      { source: '/var/run/docker.sock', target: '/var/run/docker.sock', ro: false },
      { source: 'portainer_data', target: '/data', ro: false },
    ]);
    expect(spec.extra).toBe('');
  });

  test('sudo, -it --rm, localhost and IPv6 binds, command after the image', () => {
    const { spec, notes } = parseDockerRun(
      `sudo docker run -it --rm -p 127.0.0.1:8080:80/tcp -p [::1]:8443:443 -p 5353:53/udp nginx:alpine nginx -g 'daemon off;'`,
    );
    expect(spec.ports).toEqual([
      { ip: '127.0.0.1', host: '8080', container: '80', proto: 'tcp' },
      { ip: '::1', host: '8443', container: '443', proto: 'tcp' },
      { ip: '', host: '5353', container: '53', proto: 'udp' },
    ]);
    expect(spec.command).toBe(`nginx -g 'daemon off;'`);
    expect(notes).toEqual([
      '--rm убран: контейнер-сервис должен оставаться после остановки',
      'Контейнер будет запущен в фоне (-d)',
    ]);
  });

  test('glued flags, =values, env from the shell, extras the form has no field for', () => {
    const { spec, notes } = parseDockerRun(
      `docker container run -dit --name x -p8080:80 -p 9000 --env-file .env --cpus=1.5 -m 512m --network host -e HOME --restart on-failure:5 --cap-add NET_ADMIN -v 'C:\\data:/data:ro' -v /cache -v /a:/b:z alpine sh -c "echo hi && sleep 1"`,
    );
    expect(spec).toMatchObject({
      image: 'alpine',
      name: 'x',
      cpus: '1.5',
      memory: '512m',
      network: 'host',
      restart: 'no',
      command: `sh -c 'echo hi && sleep 1'`,
    });
    expect(spec.ports).toEqual([
      { ip: '', host: '8080', container: '80', proto: 'tcp' },
      { ip: '', host: '', container: '9000', proto: 'tcp' },
    ]);
    expect(spec.env).toEqual([{ key: 'HOME', value: '' }]);
    expect(spec.volumes).toEqual([{ source: 'C:\\data', target: '/data', ro: true }]);
    expect(spec.extra).toBe(
      '--env-file .env --restart on-failure:5 --cap-add NET_ADMIN -v /cache -v /a:/b:z',
    );
    expect(notes).toEqual([
      '--env-file .env: файл должен лежать на сервере',
      'Переменная HOME берётся из окружения — впишите значение',
    ]);
  });

  test('podman, -P glued with -d, -- before the image', () => {
    const { spec, notes } = parseDockerRun('podman run -dP -- docker.io/library/redis:7');
    expect(spec.image).toBe('docker.io/library/redis:7');
    expect(spec.extra).toBe('-P');
    expect(notes).toEqual([]);
  });

  test('a bare image with arguments (no "docker run")', () => {
    expect(parseDockerRun('  redis:7 --appendonly yes ').spec).toMatchObject({
      image: 'redis:7',
      command: '--appendonly yes',
    });
  });

  test('CRLF line continuations (pasted from Windows)', () => {
    const { spec } = parseDockerRun(
      'docker run -d \\\r\n  --name web \\\r\n  -p 80:80 \\\r\n  nginx\r\n',
    );
    expect(spec).toMatchObject({ name: 'web', image: 'nginx' });
    expect(spec.ports).toHaveLength(1);
  });

  test('round trip through runPreview', () => {
    const s: RunSpec = {
      ...emptySpec(),
      image: 'ghcr.io/acme/app:1.2',
      name: 'app',
      ports: [
        { ip: '127.0.0.1', host: '3000', container: '3000', proto: 'tcp' },
        { ip: '', host: '', container: '9000', proto: 'udp' },
      ],
      env: [{ key: 'GREETING', value: "it's a test" }],
      volumes: [{ source: '/srv/app data', target: '/data', ro: true }],
      network: 'web',
      cpus: '2',
      memory: '1g',
      command: 'serve --port 3000',
      extra: '--cap-add SYS_PTRACE',
    };
    const back = parseDockerRun(runPreview(s, true));
    expect(back.spec).toEqual(s);
    expect(back.notes).toEqual([]);
  });

  test('errors', () => {
    expect(() => parseDockerRun('docker ps -a')).toThrow('Это не команда docker run');
    expect(() => parseDockerRun('sudo docker exec -it x sh')).toThrow('Это не команда docker run');
    expect(() => parseDockerRun('docker run -d')).toThrow('В команде нет образа');
    expect(() => parseDockerRun('')).toThrow('В команде нет образа');
    expect(() => parseDockerRun('docker run -d -e')).toThrow('Нет значения у -e');
    expect(() => parseDockerRun(`docker run -e 'X=1 alpine`)).toThrow(
      'Незакрытая кавычка в команде',
    );
  });
});

// ---------- port conflicts ----------

describe('portConflicts', () => {
  test('taken port gets the next free one suggested; duplicate within the spec', () => {
    const spec: RunSpec = {
      ...emptySpec(),
      image: 'x',
      ports: [
        { ip: '', host: '8080', container: '80', proto: 'tcp' },
        { ip: '', host: '5432', container: '5432', proto: 'tcp' },
        { ip: '', host: '8080', container: '8080', proto: 'udp' },
        { ip: '', host: '5432', container: '5433', proto: 'tcp' },
        { ip: '', host: '', container: '9000', proto: 'tcp' },
      ],
    };
    const listening = [
      { proto: 'tcp', address: '0.0.0.0', port: 8080, process: 'nginx' },
      { proto: 'tcp6', address: '::', port: 8081, process: 'nginx' },
    ];
    const c = portConflicts(spec, listening);
    expect(
      c.map((x) => [x.port.host, x.port.container, x.by.map((b) => b.process), x.suggest]),
    ).toEqual([
      ['8080', '80', ['nginx'], 8082],
      ['5432', '5433', ['этот же контейнер'], 5433],
    ]);
  });
});

// ---------- registry logins ----------

describe('parseLogins', () => {
  test('real config.json printed by LOGINS_COMMAND (debian:12)', () => {
    const out = `{
\t"auths": {
\t\t"https://index.docker.io/v1/": {
\t\t\t"auth": "dXNlcjpwYXNz"
\t\t},
\t\t"ghcr.io": {
\t\t\t"auth": "dXNlcjpwYXNz"
\t\t},
\t\t"registry.example.com:5000": {}
\t},
\t"credsStore": "desktop"
}

__LOGINS_OK__
`;
    expect(parseLogins(out)).toEqual(['docker.io', 'ghcr.io', 'registry.example.com:5000']);
    // PowerShell (Get-Content -Raw) on Windows: CRLF
    expect(parseLogins(out.replace(/\n/g, '\r\n'))).toEqual([
      'docker.io',
      'ghcr.io',
      'registry.example.com:5000',
    ]);
  });

  test('no config file, no auths, broken JSON', () => {
    expect(parseLogins('\n__LOGINS_OK__\n')).toEqual([]);
    expect(parseLogins('{"auths": {}, "credsStore": "pass"}\n__LOGINS_OK__')).toEqual([]);
    expect(parseLogins('{"credHelpers": {"gcr.io": "gcloud"}}\n__LOGINS_OK__')).toEqual([]);
    expect(
      parseLogins('cat: /root/.docker/config.json: Permission denied\n\n__LOGINS_OK__'),
    ).toEqual([]);
    expect(parseLogins('{"auths": {"http://registry.local/v1/": {}}}\n\n__LOGINS_OK__')).toEqual([
      'registry.local',
    ]);
  });

  test('no marker: throws', () => {
    expect(() => parseLogins('')).toThrow('Сервер не ответил');
  });
});

// ---------- names taken on the server ----------

// Real USED_NAMES_COMMAND output (docker:cli on the host socket), trimmed to this
// suite's containers and volumes. smt-b-data is mounted by two containers, the
// compose redis has an anonymous volume, smt-b-empty is mounted by nobody.
const USED = `ctr=smt-b-starting
ctr=smt-b-stack-db-1
use=7ee8dd1df6b1de554f1009bd33044a46c1e483183433cd6d4754715b51d94216 smt-b-stack-db-1
ctr=smt-b-stack-web-1
ctr=smt-b-dead
ctr=smt-b-app
use=smt-b-data smt-b-app
ctr=smt-b-redis
use=smt-b-data smt-b-redis
vol=7ee8dd1df6b1de554f1009bd33044a46c1e483183433cd6d4754715b51d94216
vol=smt-b-data
vol=smt-b-empty
__USED_OK__
`;

describe('parseUsedNames / nameClash / withFreeNames', () => {
  test('real: containers, volume users, volumes', () => {
    const u = parseUsedNames(USED);
    expect([...u.containers]).toEqual([
      'smt-b-starting',
      'smt-b-stack-db-1',
      'smt-b-stack-web-1',
      'smt-b-dead',
      'smt-b-app',
      'smt-b-redis',
    ]);
    expect(Object.fromEntries(u.volumeUsers)).toEqual({
      '7ee8dd1df6b1de554f1009bd33044a46c1e483183433cd6d4754715b51d94216': ['smt-b-stack-db-1'],
      'smt-b-data': ['smt-b-app', 'smt-b-redis'],
    });
    expect([...u.volumes]).toEqual([
      '7ee8dd1df6b1de554f1009bd33044a46c1e483183433cd6d4754715b51d94216',
      'smt-b-data',
      'smt-b-empty',
    ]);
  });

  test('clash and free names', () => {
    const u = parseUsedNames(USED);
    const spec: RunSpec = {
      ...emptySpec(),
      image: 'redis:7-alpine',
      name: 'smt-b-redis',
      volumes: [
        { source: 'smt-b-data', target: '/data', ro: false },
        { source: 'smt-b-empty', target: '/x', ro: false },
        { source: '/srv/host', target: '/y', ro: true },
        { source: 'fresh', target: '/z', ro: false },
      ],
    };
    expect(nameClash(spec, u)).toEqual({
      name: true,
      shared: [{ volume: 'smt-b-data', by: ['smt-b-app', 'smt-b-redis'] }],
      leftover: ['smt-b-empty'],
    });
    const free = withFreeNames(spec, u);
    expect(free.name).toBe('smt-b-redis-2');
    expect(free.volumes.map((v) => v.source)).toEqual([
      'smt-b-data-2',
      'smt-b-empty-2',
      '/srv/host',
      'fresh',
    ]);
    expect(nameClash({ ...spec, name: 'new-one', volumes: [] }, u)).toEqual({
      name: false,
      shared: [],
      leftover: [],
    });
  });

  test('no docker, no marker, CRLF', () => {
    expect(parseUsedNames('__USED_OK__\n').containers.size).toBe(0);
    expect(() => parseUsedNames('')).toThrow('Сервер не ответил');
    const u = parseUsedNames(USED.replace(/\n/g, '\r\n'));
    expect(u.containers.has('smt-b-redis')).toBe(true);
    expect(u.volumeUsers.get('smt-b-data')).toEqual(['smt-b-app', 'smt-b-redis']);
    expect(u.volumes.has('smt-b-empty')).toBe(true);
  });
});

// ---------- a container read back into a spec ----------

const server = { id: 's1', host: 'example' } as unknown as Server;

describe('specFromContainer (runShell mocked with real docker inspect output)', () => {
  beforeEach(() => mockRunShell.mockReset());

  // Real `docker inspect smt-b-app` and `docker image inspect alpine:3` (Docker 29).
  // The container was started with:
  // docker run -d --name smt-b-app --network smt-b-net --network-alias api -p 18080:80
  //   -p 18053:53/udp -e DB_PASSWORD=s3cr3t -e TZ=Europe/Moscow -e EMPTY=
  //   --restart unless-stopped -v smt-b-data:/srv/data:ro -v /tmp:/host-tmp alpine:3 sleep 86400
  // and then `docker network connect smt-b-int smt-b-app`.
  const stdout = `${fixture('inspect-app.json')}__IMG__\n${fixture('image-alpine.json')}`;

  test('real: the run options come back', async () => {
    mockRunShell.mockResolvedValue({ stdout, stderr: '', code: 0 } as never);
    const r = await specFromContainer(server, 'smt-b-app');
    expect(mockRunShell.mock.calls[0][1]).toContain(`docker inspect 'smt-b-app'`);
    expect(r.current).toBe('smt-b-app');
    expect(r.compose).toBeUndefined();
    expect(r.notes).toEqual(['Новый контейнер будет снова подключён к сетям: smt-b-int']);
    expect(r.moreNetworks).toEqual(['smt-b-int']);
    expect(r.spec).toEqual({
      ...emptySpec(),
      image: 'alpine:3',
      name: 'smt-b-app',
      restart: 'unless-stopped',
      ports: [
        { container: '53', host: '18053', proto: 'udp', ip: '' },
        { container: '80', host: '18080', proto: 'tcp', ip: '' },
      ],
      // PATH comes from the image: not repeated
      env: [
        { key: 'DB_PASSWORD', value: 's3cr3t' },
        { key: 'TZ', value: 'Europe/Moscow' },
        { key: 'EMPTY', value: '' },
      ],
      volumes: [
        { source: '/tmp', target: '/host-tmp', ro: false },
        { source: 'smt-b-data', target: '/srv/data', ro: true },
      ],
      network: 'smt-b-net',
      command: 'sleep 86400',
      // Others reach it by this name.
      extra: '--network-alias api',
    });
  });

  // Was a bug (fixed): a container on two networks (smt-b-net + smt-b-int) comes back with only HostConfig.NetworkMode; the second network is dropped without a note, so a recreate silently disconnects it.
  test('real: second network is kept or mentioned', async () => {
    mockRunShell.mockResolvedValue({ stdout, stderr: '', code: 0 } as never);
    const r = await specFromContainer(server, 'smt-b-app');
    expect(`${r.spec.extra} ${r.notes.join(' ')}`).toContain('smt-b-int');
  });

  test('real compose container, image part missing: anonymous volume note', async () => {
    const db = fs.readFileSync(
      path.join(__dirname, 'fixtures', 'docker-tools', 'inspect-compose-db.json'),
      'utf8',
    );
    mockRunShell.mockResolvedValue({ stdout: `${db}__IMG__\n`, stderr: '', code: 0 } as never);
    const r = await specFromContainer(server, 'smt-b-stack-db-1');
    expect(r.compose).toBe('smt-b-stack');
    expect(r.spec.volumes).toEqual([
      { source: expect.stringMatching(/^[0-9a-f]{64}$/), target: '/data', ro: false },
    ]);
    expect(r.notes).toEqual([
      'Том /data без имени: новый контейнер получит его же, данные сохранятся',
    ]);
    expect(r.spec.network).toBe('smt-b-stack_default');
    expect(r.spec.command).toBe('redis-server');
    // without the image's config everything that is set looks custom
    expect(r.spec.extra).toBe('--entrypoint docker-entrypoint.sh -w /data --network-alias db');
  });

  test('real error for a missing container', async () => {
    mockRunShell.mockResolvedValue({
      stdout: '[]\nerror: no such object: smt-b-nope\n__IMG__\n',
      stderr: '',
      code: 0,
    } as never);
    await expect(specFromContainer(server, 'smt-b-nope')).rejects.toThrow(
      'error: no such object: smt-b-nope',
    );
    await expect(specFromContainer(server, 'bad name')).rejects.toThrow('Некорректный контейнер');
  });
});
