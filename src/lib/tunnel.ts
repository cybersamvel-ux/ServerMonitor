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
echo __PORTS_OK__`;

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

// Not web: no point opening these in a browser.
const NOT_WEB = new Set([
  22, 25, 53, 110, 143, 465, 587, 993, 995, 3306, 5432, 6379, 11211, 27017, 2375, 2376, 111, 631,
  323,
]);

export function parsePorts(stdout: string): ListenPort[] {
  if (!stdout.includes('__PORTS_OK__'))
    throw new Error(tr('Сервер не вернул список портов', 'The server didn’t return the port list'));
  const map = new Map<number, ListenPort>();
  for (const line of stdout.split('\n')) {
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
    const prev = map.get(port);
    if (prev) {
      prev.local = prev.local && local;
      // IPv4 loopback or wildcard wins over ::1 / a single address.
      if (target === '127.0.0.1') prev.target = target;
      continue;
    }
    map.set(port, { port, local, process, target, hint: KNOWN[port] });
  }
  return [...map.values()].sort((a, b) => Number(b.local) - Number(a.local) || a.port - b.port);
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
