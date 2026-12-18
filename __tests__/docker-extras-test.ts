import {
  VOLUMES_COMMAND,
  caddyInDocker,
  canUse,
  parseCaddySites,
  parseContainerSites,
  parseVolumes,
  parseWebDetect,
  pickWeb,
} from '@/lib/docker-extras';

// ---------- web server detection ----------

// Real WEB_DETECT output on debian:12 with nginx installed and started (ss from iproute2).
const WEB_NGINX = `running=nginx
have=nginx
port80=nginx
__WEB_OK__
`;

// Real output in a docker:cli container on the host socket, with three containers
// whose images are named like caddy, traefik and nginx-proxy-manager; port 80 free.
const WEB_DOCKER = `dock=npm smt-b-npm
dock=traefik smt-b-traefik
dock=caddy smt-b-caddy
port80=
__WEB_OK__
`;

describe('parseWebDetect', () => {
  test('real: nginx running on the host', () => {
    const d = parseWebDetect(WEB_NGINX);
    expect(d).toEqual({
      running: 'nginx',
      have: ['nginx'],
      certbot: false,
      docker: [],
      port80: 'nginx',
    });
    expect(canUse(d, 'nginx')).toEqual({ ok: true });
    expect(canUse(d, 'caddy')).toEqual({
      ok: false,
      why: 'Порт 80 занят: nginx. Выберите его или освободите порт.',
    });
    expect(canUse(d, 'apache')).toEqual({ ok: false });
    expect(pickWeb(d)).toBe('nginx');
    expect(caddyInDocker(d)).toBe(true);
  });

  test('real: proxy containers, nothing on port 80', () => {
    const d = parseWebDetect(WEB_DOCKER);
    expect(d.running).toBeNull();
    expect(d.have).toEqual([]);
    expect(d.port80).toBe('');
    expect(d.docker).toEqual([
      { kind: 'npm', name: 'smt-b-npm' },
      { kind: 'traefik', name: 'smt-b-traefik' },
      { kind: 'caddy', name: 'smt-b-caddy' },
    ]);
    // someone else's Traefik: the app must not add its own
    expect(canUse(d, 'traefik').ok).toBe(false);
    expect(canUse(d, 'traefik').why).toContain('Traefik уже запущен не приложением');
    expect(canUse(d, 'caddy')).toEqual({ ok: true });
    expect(pickWeb(d)).toBe('nginx');
  });

  test('apache2 + certbot, httpd name normalised (hand-written lines)', () => {
    const d = parseWebDetect(
      'running=apache2\nhave=apache2\nhave=httpd\ncertbot=1\nport80=apache2\n__WEB_OK__',
    );
    expect(d.running).toBe('apache');
    expect(d.have).toEqual(['apache']);
    expect(d.certbot).toBe(true);
    expect(canUse(d, 'apache')).toEqual({ ok: true });
    expect(canUse(d, 'nginx').ok).toBe(false);
  });

  test('our own sm-traefik on port 80 counts as running traefik', () => {
    const d = parseWebDetect('dock=traefik sm-traefik\nport80=traefik\n__WEB_OK__');
    expect(d.running).toBe('traefik');
    expect(canUse(d, 'traefik')).toEqual({ ok: true });
    expect(pickWeb(d)).toBe('traefik');
  });

  test('port 80 held by a published container', () => {
    const d = parseWebDetect('have=caddy\nport80=docker-proxy\n__WEB_OK__');
    expect(canUse(d, 'caddy')).toEqual({
      ok: false,
      why: 'Порт 80 занят: контейнер Docker. Выберите его или освободите порт.',
    });
    expect(caddyInDocker(d)).toBe(false);
    expect(pickWeb(d)).toBe('nginx');
  });

  test('empty host', () => {
    expect(parseWebDetect('port80=\n__WEB_OK__\n')).toEqual({
      running: null,
      have: [],
      certbot: false,
      docker: [],
      port80: '',
    });
  });

  test('no marker: throws', () => {
    expect(() => parseWebDetect('')).toThrow('Сервер не ответил');
    expect(() => parseWebDetect('running=nginx\n')).toThrow('Сервер не ответил');
  });

  test('CRLF', () => {
    expect(parseWebDetect(WEB_NGINX.replace(/\n/g, '\r\n'))).toEqual(parseWebDetect(WEB_NGINX));
    expect(parseWebDetect(WEB_DOCKER.replace(/\n/g, '\r\n')).docker).toHaveLength(3);
  });
});

// ---------- volumes ----------

// Real VOLUMES_COMMAND output as it is today (docker:cli container with
// /var/lib/docker mounted): the size column is the literal "${sz:-0}" — see the BUG below.
const VOLUMES_AS_IS = `V\tsmt-b-data\t\${sz:-0}\tsmt-b-app:running smt-b-redis:running
V\tsmt-b-empty\t\${sz:-0}\t
__VOL_OK__
`;

// Real output of the same script with the escape fixed ("${sz:-0}"), plus two
// backup archives in /var/backups/docker-volumes (one with a space in its name).
const VOLUMES = `V\t7ee8dd1df6b1de554f1009bd33044a46c1e483183433cd6d4754715b51d94216\t4\tsmt-b-stack-db-1:running
V\tsmt-b-data\t4\tsmt-b-app:running smt-b-redis:running
V\tsmt-b-empty\t304\t
B\tmy vol-20261217-090000.tar.gz\t4\t1797498000
B\tsmt-b-data-20261218-101500.tar.gz\t304\t1797588900
__VOL_OK__
`;

describe('parseVolumes', () => {
  test('real: volumes, users, backups newest first', () => {
    const r = parseVolumes(VOLUMES);
    expect(r.volumes).toEqual([
      {
        name: '7ee8dd1df6b1de554f1009bd33044a46c1e483183433cd6d4754715b51d94216',
        kb: 4,
        containers: [{ name: 'smt-b-stack-db-1', running: true }],
      },
      {
        name: 'smt-b-data',
        kb: 4,
        containers: [
          { name: 'smt-b-app', running: true },
          { name: 'smt-b-redis', running: true },
        ],
      },
      { name: 'smt-b-empty', kb: 304, containers: [] },
    ]);
    expect(r.backups).toEqual([
      {
        file: 'smt-b-data-20261218-101500.tar.gz',
        volume: 'smt-b-data',
        kb: 304,
        at: 1797588900000,
      },
      { file: 'my vol-20261217-090000.tar.gz', volume: 'my vol', kb: 4, at: 1797498000000 },
    ]);
  });

  test('real (as the command is today): unexpanded size reads as 0', () => {
    expect(parseVolumes(VOLUMES_AS_IS).volumes.map((v) => [v.name, v.kb])).toEqual([
      ['smt-b-data', 0],
      ['smt-b-empty', 0],
    ]);
  });

  // Was a bug (fixed): VOLUMES_COMMAND is a String.raw template, so "\${sz:-0}" reaches sh as \${sz:-0} and prints literally; every volume size is 0.
  test('VOLUMES_COMMAND expands the size variable', () => {
    expect(VOLUMES_COMMAND).toContain('"${sz:-0}"');
  });

  test('stopped user (hand-written line)', () => {
    const r = parseVolumes('V\tpgdata\t52428\tshop-db-1:exited shop-db-old:created \n__VOL_OK__');
    expect(r.volumes[0].containers).toEqual([
      { name: 'shop-db-1', running: false },
      { name: 'shop-db-old', running: false },
    ]);
  });

  test('empty', () => {
    expect(parseVolumes('__VOL_OK__\n')).toEqual({ volumes: [], backups: [] });
  });

  test('no marker: throws the last lines of the output', () => {
    expect(() =>
      parseVolumes(
        'permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock\n',
      ),
    ).toThrow('permission denied while trying to connect');
    expect(() => parseVolumes('')).toThrow('Сервер не вернул тома');
  });

  test('CRLF', () => {
    expect(parseVolumes(VOLUMES.replace(/\n/g, '\r\n'))).toEqual(parseVolumes(VOLUMES));
  });
});

// ---------- our proxy sites ----------

// Real CONTAINER_SITES_COMMAND output on debian:12 with config files carrying the
// header lines the app writes (nginx, host Caddy, Docker Caddy, Traefik).
const SITES = `nginx\t/etc/nginx/conf.d/sm-app.example.com.conf\t# ServerMonitor: app.example.com -> container on 127.0.0.1:18080
nginx\t/etc/nginx/conf.d/sm-xn--80ak6aa92e.xn--p1ai.conf\t# ServerMonitor: xn--80ak6aa92e.xn--p1ai -> container on 127.0.0.1:3000
caddy\t/etc/caddy/Caddyfile\t# ServerMonitor: shop.example.com -> container on 127.0.0.1:8081
caddy\t/etc/caddy/Caddyfile\t# ServerMonitor: blog.example.com -> container on 127.0.0.1:8082
caddy-docker\t/opt/caddy/Caddyfile\t# ServerMonitor: Docker.Example.NET -> container on 127.0.0.1:9090
traefik\t/opt/traefik/dynamic/sm-api.example.com.yml\t# ServerMonitor: api.example.com -> 127.0.0.1:7000
__SITES_OK__
`;

describe('parseContainerSites', () => {
  test('real: every kind', () => {
    expect(parseContainerSites(SITES)).toEqual([
      {
        kind: 'nginx',
        file: '/etc/nginx/conf.d/sm-app.example.com.conf',
        domain: 'app.example.com',
        port: 18080,
      },
      {
        kind: 'nginx',
        file: '/etc/nginx/conf.d/sm-xn--80ak6aa92e.xn--p1ai.conf',
        domain: 'xn--80ak6aa92e.xn--p1ai',
        port: 3000,
      },
      { kind: 'caddy', file: '/etc/caddy/Caddyfile', domain: 'shop.example.com', port: 8081 },
      { kind: 'caddy', file: '/etc/caddy/Caddyfile', domain: 'blog.example.com', port: 8082 },
      {
        kind: 'caddy-docker',
        file: '/opt/caddy/Caddyfile',
        domain: 'Docker.Example.NET',
        port: 9090,
      },
      {
        kind: 'traefik',
        file: '/opt/traefik/dynamic/sm-api.example.com.yml',
        domain: 'api.example.com',
        port: 7000,
      },
    ]);
  });

  test('header without a port is skipped', () => {
    expect(
      parseContainerSites(
        'traefik\t/opt/traefik/dynamic/sm-x.yml\t# ServerMonitor: Traefik with file-based routes in ./dynamic\n__SITES_OK__',
      ),
    ).toEqual([]);
  });

  test('empty, no marker, CRLF', () => {
    expect(parseContainerSites('__SITES_OK__\n')).toEqual([]);
    expect(() => parseContainerSites('')).toThrow('Сервер не ответил');
    expect(() => parseContainerSites(SITES.replace('__SITES_OK__', ''))).toThrow(
      'Сервер не ответил',
    );
    expect(parseContainerSites(SITES.replace(/\n/g, '\r\n'))).toEqual(parseContainerSites(SITES));
  });
});

// ---------- Caddy sites ----------

// Real CADDY_SITES_COMMAND (awk) output on debian:12 for a Caddyfile with a global
// options block, a snippet, an https and an http:// site, a two-name site with a
// port, a redirect block and a port-only block; plus /opt/caddy/Caddyfile.
const CADDY = `/etc/caddy/Caddyfile\tshop.example.com
/etc/caddy/Caddyfile\thttp://blog.example.com
/etc/caddy/Caddyfile\twww.example.org
/etc/caddy/Caddyfile\texample.org:443
/etc/caddy/Caddyfile\thttp://example.org
/etc/caddy/Caddyfile\t:8080
/opt/caddy/Caddyfile\tDocker.Example.NET
__CADDY_OK__
`;

describe('parseCaddySites', () => {
  test('real: https vs http, ports stripped, lower case', () => {
    expect(parseCaddySites(CADDY)).toEqual({
      'shop.example.com': { file: '/etc/caddy/Caddyfile', https: true },
      'blog.example.com': { file: '/etc/caddy/Caddyfile', https: false },
      'www.example.org': { file: '/etc/caddy/Caddyfile', https: true },
      // the plain block came first: the http:// redirect block does not override it
      'example.org': { file: '/etc/caddy/Caddyfile', https: true },
      'docker.example.net': { file: '/opt/caddy/Caddyfile', https: true },
    });
  });

  test('https wins when the http:// block comes first', () => {
    expect(
      parseCaddySites('/f\thttp://a.example.com\n/f\thttps://a.example.com/path\n__CADDY_OK__'),
    ).toEqual({ 'a.example.com': { file: '/f', https: true } });
  });

  test('wildcards, IPs and localhost are not domains', () => {
    expect(
      parseCaddySites(
        '/f\t*.example.com\n/f\t127.0.0.1\n/f\tlocalhost\n/f\t[::1]:80\n__CADDY_OK__',
      ),
    ).toEqual({});
  });

  test('empty and no marker', () => {
    expect(parseCaddySites('__CADDY_OK__')).toEqual({});
    expect(() => parseCaddySites('')).toThrow('Сервер не ответил');
  });

  // Was a bug (fixed): the address keeps a trailing "\r" with CRLF output, fails validDomain() and every site is dropped.
  test('CRLF', () => {
    expect(Object.keys(parseCaddySites(CADDY.replace(/\n/g, '\r\n')))).toHaveLength(5);
  });
});
