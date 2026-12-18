import { tr } from './i18n';
import { isWindows, psCommand, type ServerPlatform } from './platform';
/**
 * Listening TCP ports on the server, with hints for well-known web panels.
 * ss; FreeBSD: sockstat; BusyBox: netstat; Windows: Get-NetTCPConnection.
 * Every source is printed as "address:port users:((\"process\"".
 */

export const PORTS_COMMAND = String.raw`export LC_ALL=C
if command -v ss >/dev/null 2>&1; then ss -ltnpH 2>/dev/null | awk '{print $4, $6}'
elif command -v sockstat >/dev/null 2>&1; then sockstat -46l -P tcp 2>/dev/null | awk 'NR > 1 { print $6, "users:((\"" $2 "\"" }'
else netstat -ltnp 2>/dev/null | awk '$1 ~ /^tcp/ { p = $NF; sub(/^[0-9]+\//, "", p); print $4, "users:((\"" p "\"" }'; fi
echo __PORTS_OK__
# Published container ports: the listener is docker-proxy (or nothing at all without the
# userland proxy), so the container tells what is really there.
command -v docker >/dev/null 2>&1 && { echo @@DOCKER; docker ps --format '{{.Names}}	{{.Image}}	{{.Ports}}' 2>/dev/null; }`;

const WIN_PORTS = String.raw`[Console]::OutputEncoding = [Text.Encoding]::UTF8
$n = @{}; Get-Process | ForEach-Object { $n[$_.Id] = $_.ProcessName }
Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | ForEach-Object {
  $a = $_.LocalAddress; if ($a -match ':') { $a = '[' + $a + ']' }
  $a + ':' + $_.LocalPort + ' users:(("' + $n[[int]$_.OwningProcess] + '"'
}
'__PORTS_OK__'`;

/** The listening-ports command for this server's OS (unknown → Unix). */
export function portsCommand(p?: ServerPlatform) {
  return isWindows(p) ? psCommand(WIN_PORTS) : PORTS_COMMAND;
}

export type ListenPort = {
  port: number;
  /** What it is: the app (by image/process), else the container or process name. */
  label: string;
  /** Container that published the port. */
  container?: string;
  image?: string;
  /** Only a guess from the port number ("usually Grafana here"). */
  guess?: string;
  /** Listens on loopback only: not reachable from outside, a tunnel is the way in. */
  local: boolean;
  process: string;
  /** Address to reach it at from the server: 127.0.0.1 for wildcard/loopback, else the bound IP. */
  target: string;
  hint?: { name: string; https?: boolean; path?: string };
};

const KNOWN: Record<number, { name: string; https?: boolean; path?: string }> = {
  80: { name: tr('Веб-сервер', 'Web server') },
  81: { name: 'Nginx Proxy Manager' },
  443: { name: tr('Веб-сервер (HTTPS)', 'Web server (HTTPS)'), https: true },
  2019: { name: 'Caddy admin API' },
  3000: { name: tr('Grafana / Node-приложение', 'Grafana / Node app') },
  3001: { name: 'Uptime Kuma' },
  5000: { name: tr('Веб-приложение', 'Web app') },
  5601: { name: 'Kibana' },
  7681: { name: 'ttyd' },
  8000: { name: tr('Веб-приложение', 'Web app') },
  8006: { name: 'Proxmox VE', https: true },
  8080: { name: tr('Веб-панель / приложение', 'Web panel / app') },
  8081: { name: tr('Веб-приложение', 'Web app') },
  8083: { name: 'Vesta / Hestia', https: true },
  8086: { name: 'InfluxDB' },
  8384: { name: 'Syncthing' },
  8443: { name: tr('Веб-панель (HTTPS)', 'Web panel (HTTPS)'), https: true },
  8888: { name: 'Jupyter / aaPanel' },
  9000: { name: 'Portainer / MinIO' },
  9090: { name: 'Prometheus / Cockpit' },
  9091: { name: 'Transmission' },
  9093: { name: 'Alertmanager' },
  9443: { name: 'Portainer (HTTPS)', https: true },
  10000: { name: 'Webmin', https: true },
  15672: { name: 'RabbitMQ' },
  19999: { name: 'Netdata' },
};

type App = { name: string; https?: boolean };

/** Container images (substring of the repo name) → app. */
const IMAGES: [RegExp, App][] = [
  [/grafana/, { name: 'Grafana' }],
  [/portainer/, { name: 'Portainer' }],
  [/uptime-kuma/, { name: 'Uptime Kuma' }],
  [/nginx-proxy-manager/, { name: 'Nginx Proxy Manager' }],
  [/adminer/, { name: 'Adminer' }],
  [/pgadmin/, { name: 'pgAdmin' }],
  [/phpmyadmin/, { name: 'phpMyAdmin' }],
  [/minio/, { name: 'MinIO' }],
  [/netdata/, { name: 'Netdata' }],
  [/prometheus/, { name: 'Prometheus' }],
  [/alertmanager/, { name: 'Alertmanager' }],
  [/node-exporter/, { name: 'Node Exporter' }],
  [/cadvisor/, { name: 'cAdvisor' }],
  [/jenkins/, { name: 'Jenkins' }],
  [/gitea|forgejo/, { name: 'Gitea / Forgejo' }],
  [/gitlab/, { name: 'GitLab' }],
  [/nextcloud/, { name: 'Nextcloud' }],
  [/vaultwarden|bitwarden/, { name: 'Vaultwarden' }],
  [/n8n/, { name: 'n8n' }],
  [/code-server/, { name: 'code-server (VS Code)' }],
  [/jupyter/, { name: 'Jupyter' }],
  [/kibana/, { name: 'Kibana' }],
  [/rabbitmq/, { name: 'RabbitMQ' }],
  [/traefik/, { name: 'Traefik' }],
  [/caddy/, { name: 'Caddy' }],
  [/home-assistant|homeassistant/, { name: 'Home Assistant' }],
  [/jellyfin/, { name: 'Jellyfin' }],
  [/plex/, { name: 'Plex' }],
  [/syncthing/, { name: 'Syncthing' }],
  [/qbittorrent/, { name: 'qBittorrent' }],
  [/transmission/, { name: 'Transmission' }],
  [/dozzle/, { name: 'Dozzle' }],
  [/filebrowser/, { name: 'File Browser' }],
  [/wordpress/, { name: 'WordPress' }],
  [/ghost/, { name: 'Ghost' }],
  [/metabase/, { name: 'Metabase' }],
  [/sonarqube/, { name: 'SonarQube' }],
  [/keycloak/, { name: 'Keycloak' }],
  [/ollama/, { name: 'Ollama API' }],
  [/open-webui/, { name: 'Open WebUI' }],
  [/influxdb/, { name: 'InfluxDB' }],
  [/elasticsearch/, { name: 'Elasticsearch' }],
  [/mailpit|mailhog/, { name: 'Mailpit' }],
  [/wg-easy/, { name: 'wg-easy' }],
  [/pihole|pi-hole/, { name: 'Pi-hole' }],
  [/adguard/, { name: 'AdGuard Home' }],
  [/nginx|httpd|apache/, { name: tr('Веб-сервер', 'Web server') }],
];

/** Process names (as ss/netstat show them, cut to 15 chars) → app. */
const PROCESSES: Record<string, App> = {
  grafana: { name: 'Grafana' },
  'grafana-server': { name: 'Grafana' },
  'cockpit-ws': { name: 'Cockpit', https: true },
  'cockpit-tls': { name: 'Cockpit', https: true },
  'miniserv.pl': { name: 'Webmin', https: true },
  netdata: { name: 'Netdata' },
  prometheus: { name: 'Prometheus' },
  alertmanager: { name: 'Alertmanager' },
  node_exporter: { name: 'Node Exporter' },
  syncthing: { name: 'Syncthing' },
  'code-server': { name: 'code-server (VS Code)' },
  ttyd: { name: 'ttyd' },
  'transmission-da': { name: 'Transmission' },
  'qbittorrent-nox': { name: 'qBittorrent' },
  influxd: { name: 'InfluxDB' },
  caddy: { name: 'Caddy' },
  traefik: { name: 'Traefik' },
  nginx: { name: 'nginx' },
  apache2: { name: 'Apache' },
  httpd: { name: 'Apache' },
  lighttpd: { name: 'lighttpd' },
  haproxy: { name: 'HAProxy' },
  'php-fpm': { name: 'PHP-FPM' },
  pveproxy: { name: 'Proxmox VE', https: true },
  'pveproxy worker': { name: 'Proxmox VE', https: true },
  ollama: { name: 'Ollama API' },
  gitea: { name: 'Gitea' },
  forgejo: { name: 'Forgejo' },
  jellyfin: { name: 'Jellyfin' },
  adguardhome: { name: 'AdGuard Home' },
  AdGuardHome: { name: 'AdGuard Home' },
  'pihole-FTL': { name: 'Pi-hole' },
  smagent: { name: 'smagent' },
};

/** Programs that are never a web page, whatever port they sit on. */
const NOT_WEB_PROCESS =
  /^(sshd|sshd-session|dropbear|master|smtpd|exim4?|postfix|dovecot|mysqld|mariadbd|postgres|postmaster|redis-server|valkey-server|mongod|memcached|named|dnsmasq|systemd-resolve|unbound|chronyd|ntpd|rpcbind|rpc\.\w+|cupsd|containerd|smbd|nmbd|vsftpd|proftpd|pure-ftpd|xrdp(-sesman)?|epmd|beam\.smp|etcd|kube-apiserver|kubelet|k3s-server|k3s-agent|openvpn|wireguard|zabbix_agentd|zabbix_server|snmpd|sendmail|opendkim|clamd|spamd)$/;

// Not web: no point opening these in a browser.
const NOT_WEB = new Set([
  22, 25, 53, 110, 111, 143, 323, 465, 587, 631, 853, 993, 995, 1194, 1433, 1883, 2181, 2375, 2376,
  2379, 2380, 3306, 3389, 4369, 5432, 5672, 5900, 5901, 6379, 6380, 8883, 9042, 9092, 10250, 10256,
  11211, 25672, 27017,
]);

/** Host port → container that published it. */
function dockerPorts(stdout: string) {
  const out = new Map<number, { name: string; image: string; host: string }>();
  const part = stdout.split('@@DOCKER\n')[1];
  if (!part) return out;
  for (const line of part.split('\n')) {
    const [name, image = '', ports = ''] = line.split('\t');
    if (!name) continue;
    for (const m of ports.matchAll(/(?:^|,\s*)\[?([0-9a-fA-F.:]*?)\]?:(\d+)->\d+\/tcp/g)) {
      const port = Number(m[2]);
      const host = m[1];
      const prev = out.get(port);
      // 127.0.0.1 publishing beats a later [::] duplicate of the same port.
      if (!prev || (prev.host !== '127.0.0.1' && host === '127.0.0.1'))
        out.set(port, { name, image, host });
    }
  }
  return out;
}

const imageApp = (image: string) => {
  const repo = image
    .split('@')[0]
    .replace(/:[^/]*$/, '')
    .toLowerCase();
  return IMAGES.find(([re]) => re.test(repo))?.[1];
};

export function parsePorts(stdout: string): ListenPort[] {
  stdout = stdout.replace(/\r/g, '');
  if (!stdout.includes('__PORTS_OK__'))
    throw new Error(tr('Сервер не вернул список портов', 'The server didn’t return the port list'));
  const map = new Map<number, ListenPort>();
  const docker = dockerPorts(stdout);
  for (const line of stdout.split('@@DOCKER')[0].split('\n')) {
    const [addr, proc = ''] = line.trim().split(/\s+/);
    const m = addr?.match(/^(.*):(\d+)$/);
    if (!m) continue;
    const port = Number(m[2]);
    if (NOT_WEB.has(port)) continue;
    const host = m[1].replace(/^\[|\]$/g, '').replace(/%.*$/, '');
    const local = host === '127.0.0.1' || host === '::1' || host.startsWith('127.');
    const wildcard = host === '*' || host === '0.0.0.0' || host === '::' || host === '';
    // Bound to one address: the tunnel has to go there, 127.0.0.1 would be refused.
    const target = wildcard || host === '127.0.0.1' ? '127.0.0.1' : host;
    const process = proc.match(/\(\("([^"]+)"/)?.[1] ?? '';
    if (NOT_WEB_PROCESS.test(process)) continue;
    const prev = map.get(port);
    if (prev) {
      prev.local = prev.local && local;
      // IPv4 loopback or wildcard wins over ::1 / a single address.
      if (target === '127.0.0.1') prev.target = target;
      continue;
    }
    map.set(port, describe({ port, local, process, target }, docker.get(port)));
  }
  // Published without docker-proxy (userland-proxy off): no listener, but the port works.
  for (const [port, c] of docker) {
    if (map.has(port) || NOT_WEB.has(port)) continue;
    const local = c.host === '127.0.0.1' || c.host === '::1';
    map.set(
      port,
      describe(
        {
          port,
          local,
          process: '',
          target:
            local || !c.host || c.host === '0.0.0.0' || c.host === '::' ? '127.0.0.1' : c.host,
        },
        c,
      ),
    );
  }
  return [...map.values()].sort((a, b) => Number(b.local) - Number(a.local) || a.port - b.port);
}

/** Names the port by what really listens there; the port number is only a fallback guess. */
function describe(
  p: Pick<ListenPort, 'port' | 'local' | 'process' | 'target'>,
  c?: { name: string; image: string },
): ListenPort {
  const known = KNOWN[p.port];
  const app = (c && imageApp(c.image)) ?? PROCESSES[p.process] ?? undefined;
  const generic =
    !p.process ||
    /^(docker-proxy|node|python\d?(\.\d+)?|java|ruby|php|dotnet|bun|deno|gunicorn|uvicorn|beam\.smp)$/.test(
      p.process,
    );
  const label = app?.name ?? c?.name ?? p.process ?? '';
  return {
    ...p,
    label: label || tr('неизвестная программа', 'unknown program'),
    container: c?.name,
    image: c?.image,
    // "Usually X here" only when nothing better is known about the program.
    guess: !app && generic && known ? known.name : undefined,
    hint: app
      ? { name: app.name, https: app.https ?? known?.https }
      : known && generic
        ? known
        : known?.https
          ? { name: label, https: true }
          : undefined,
  };
}

/** Host part of a URL: IPv6 in brackets. */
export const urlHost = (h: string) => (h.includes(':') ? `[${h}]` : h);

/**
 * Asks the server whether the port speaks TLS: "https", "http" or "" (unknown).
 * The port number alone lies (Cockpit on 9090 is https, many panels on 8443 aren't).
 */
export function schemeProbe(host: string, port: number) {
  const h = urlHost(host);
  return `H='${h}'; P=${port}
if command -v curl >/dev/null 2>&1; then
  if curl -sk -o /dev/null --max-time 4 "https://$H:$P/"; then echo __S__https
  elif curl -s -o /dev/null --max-time 4 "http://$H:$P/"; then echo __S__http; fi
elif command -v openssl >/dev/null 2>&1; then
  if echo | timeout 4 openssl s_client -connect "$H:$P" >/dev/null 2>&1; then echo __S__https; else echo __S__http; fi
elif command -v wget >/dev/null 2>&1; then
  if wget -q -O /dev/null -T 4 --no-check-certificate "https://$H:$P/"; then echo __S__https; else echo __S__http; fi
fi
true`;
}

export const parseScheme = (stdout: string): 'http' | 'https' | '' =>
  (stdout.match(/__S__(https?)/)?.[1] as 'http' | 'https' | undefined) ?? '';
