/** Listening TCP ports on the server, with hints for well-known web panels. */

export const PORTS_COMMAND = String.raw`export LC_ALL=C
ss -ltnpH 2>/dev/null | awk '{print $4, $6}'
echo __PORTS_OK__`;

export type ListenPort = {
  port: number;
  /** Listens on loopback only: not reachable from outside, a tunnel is the way in. */
  local: boolean;
  process: string;
  hint?: { name: string; https?: boolean; path?: string };
};

const KNOWN: Record<number, { name: string; https?: boolean; path?: string }> = {
  80: { name: 'Веб-сервер' },
  81: { name: 'Nginx Proxy Manager' },
  443: { name: 'Веб-сервер (HTTPS)', https: true },
  2019: { name: 'Caddy admin API' },
  3000: { name: 'Grafana / Node-приложение' },
  3001: { name: 'Uptime Kuma' },
  5000: { name: 'Веб-приложение' },
  5601: { name: 'Kibana' },
  7681: { name: 'ttyd' },
  8000: { name: 'Веб-приложение' },
  8006: { name: 'Proxmox VE', https: true },
  8080: { name: 'Веб-панель / приложение' },
  8081: { name: 'Веб-приложение' },
  8083: { name: 'Vesta / Hestia', https: true },
  8086: { name: 'InfluxDB' },
  8384: { name: 'Syncthing' },
  8443: { name: 'Веб-панель (HTTPS)', https: true },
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
  if (!stdout.includes('__PORTS_OK__')) throw new Error('Сервер не вернул список портов');
  const map = new Map<number, ListenPort>();
  for (const line of stdout.split('\n')) {
    const [addr, proc = ''] = line.trim().split(/\s+/);
    const m = addr?.match(/^(.*):(\d+)$/);
    if (!m) continue;
    const port = Number(m[2]);
    if (NOT_WEB.has(port)) continue;
    const host = m[1].replace(/^\[|\]$/g, '').replace(/%.*$/, '');
    const local = host === '127.0.0.1' || host === '::1' || host.startsWith('127.');
    const process = proc.match(/\(\("([^"]+)"/)?.[1] ?? '';
    const prev = map.get(port);
    if (prev) {
      prev.local = prev.local && local;
      continue;
    }
    map.set(port, { port, local, process, hint: KNOWN[port] });
  }
  return [...map.values()].sort((a, b) => Number(b.local) - Number(a.local) || a.port - b.port);
}
