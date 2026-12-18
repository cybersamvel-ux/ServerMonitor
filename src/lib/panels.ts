/**
 * Hosting control panels: which one runs the server, its web UI port, and
 * which of the app's screens it owns. When a panel manages sites, certificates
 * or the firewall, editing their files directly gets overwritten by the panel
 * (or breaks it), so those screens warn and point to the panel's own tools.
 */
import { tr } from './i18n';

export type PanelId =
  | 'ispmanager'
  | 'fastpanel'
  | 'hestia'
  | 'vesta'
  | 'aapanel'
  | 'cpanel'
  | 'plesk'
  | 'cyberpanel'
  | 'webmin';

export type Panel = {
  id: PanelId;
  name: string;
  version: string;
  port: number;
  https: boolean;
  /** Path of the login page ("/ispmgr", aaPanel's secret entrance). */
  path: string;
  /** Its web UI port is listening. */
  running: boolean;
};

/** What a panel takes over: the app's screens for it warn. */
export type PanelArea = 'sites' | 'webserver' | 'ssl' | 'firewall' | 'databases' | 'mail';

const META: Record<PanelId, { name: string; owns: PanelArea[] }> = {
  ispmanager: {
    name: 'ISPmanager',
    owns: ['sites', 'webserver', 'ssl', 'firewall', 'databases', 'mail'],
  },
  fastpanel: { name: 'FASTPANEL', owns: ['sites', 'webserver', 'ssl', 'databases'] },
  hestia: {
    name: 'Hestia',
    owns: ['sites', 'webserver', 'ssl', 'firewall', 'databases', 'mail'],
  },
  vesta: { name: 'Vesta', owns: ['sites', 'webserver', 'ssl', 'firewall', 'databases', 'mail'] },
  aapanel: { name: 'aaPanel', owns: ['sites', 'webserver', 'ssl', 'firewall', 'databases'] },
  cpanel: { name: 'cPanel / WHM', owns: ['sites', 'webserver', 'ssl', 'databases', 'mail'] },
  plesk: { name: 'Plesk', owns: ['sites', 'webserver', 'ssl', 'firewall', 'databases', 'mail'] },
  cyberpanel: {
    name: 'CyberPanel',
    owns: ['sites', 'webserver', 'ssl', 'firewall', 'databases', 'mail'],
  },
  // Webmin edits the system's own files like the app does: nothing to protect.
  webmin: { name: 'Webmin', owns: [] },
};

export const panelName = (id: PanelId) => META[id].name;

/** The panels that own this area of the server (usually one). */
export const panelsOwning = (panels: Panel[] | null | undefined, area: PanelArea) =>
  (panels ?? []).filter((p) => META[p.id].owns.includes(area));

/**
 * One line per installed panel: panel=id \t version \t port \t https(0/1) \t path \t running(0/1).
 * Only reads files; versions come from the panels' own version files.
 */
export const PANELS_COMMAND = String.raw`export LC_ALL=C
listening() {
  if command -v ss >/dev/null 2>&1; then ss -ltnH | awk '{print $4}' | grep -qE "[:.]$1$"
  elif command -v netstat >/dev/null 2>&1; then netstat -ltn | awk '{print $4}' | grep -qE "[:.]$1$"
  else h=$(printf ':%04X' "$1"); cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | awk -v h="$h" '$4 == "0A" && substr($2, length($2) - 4) == h' | grep -q .
  fi
}
out() { r=0; listening "$3" && r=1; printf 'panel=%s\t%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4" "$5" "$r"; }
cfg() { sed -n "s/^$2=['\"]\{0,1\}\([^'\"]*\)['\"]\{0,1\}$/\1/p" "$1" 2>/dev/null | head -n 1; }
if [ -x /usr/local/mgr5/sbin/mgrctl ] && [ -e /usr/local/mgr5/etc/ispmgr.conf -o -d /usr/local/mgr5/etc/ispmgr.conf.d -o -x /usr/local/mgr5/bin/core ]; then
  v=$(/usr/local/mgr5/bin/core ispmgr -V 2>/dev/null | head -n 1)
  pt=$(grep -oE 'port[[:space:]]+[0-9]+' /usr/local/mgr5/etc/ihttpd.conf 2>/dev/null | grep -oE '[0-9]+' | head -n 1)
  out ispmanager "$v" "${'$'}{pt:-1500}" 1 /ispmgr
fi
if [ -d /usr/local/fastpanel2 ]; then
  v=$(cat /usr/local/fastpanel2/version 2>/dev/null | head -n 1)
  out fastpanel "$v" 8888 1 /
fi
if [ -d /usr/local/hestia ]; then
  c=/usr/local/hestia/conf/hestia.conf
  pt=$(cfg $c BACKEND_PORT)
  out hestia "$(cfg $c VERSION)" "${'$'}{pt:-8083}" 1 /
elif [ -d /usr/local/vesta ]; then
  c=/usr/local/vesta/conf/vesta.conf
  pt=$(cfg $c BACKEND_PORT)
  out vesta "$(cfg $c VERSION)" "${'$'}{pt:-8083}" 1 /
fi
if [ -d /www/server/panel ]; then
  pt=$(cat /www/server/panel/data/port.pl 2>/dev/null | tr -dc 0-9)
  ap=$(cat /www/server/panel/data/admin_path.pl 2>/dev/null | head -n 1 | tr -dc 'A-Za-z0-9/_-')
  v=$(grep -oE "version = ['\"][0-9.]+" /www/server/panel/class/common.py 2>/dev/null | grep -oE '[0-9.]+$' | head -n 1)
  s=0; [ -f /www/server/panel/data/ssl.pl ] && s=1
  out aapanel "$v" "${'$'}{pt:-7800}" "$s" "${'$'}{ap:-/}"
fi
if [ -f /usr/local/cpanel/version ]; then
  out cpanel "$(head -n 1 /usr/local/cpanel/version)" 2087 1 /
fi
if [ -f /usr/local/psa/version ]; then
  out plesk "$(awk '{print $1; exit}' /usr/local/psa/version)" 8443 1 /
fi
if [ -d /usr/local/CyberCP ]; then
  v=$(cat /usr/local/CyberCP/version.txt 2>/dev/null | head -n 1)
  out cyberpanel "$v" 8090 1 /
fi
if [ -f /etc/webmin/miniserv.conf ]; then
  pt=$(cfg /etc/webmin/miniserv.conf port)
  s=$(cfg /etc/webmin/miniserv.conf ssl)
  out webmin "$(cat /etc/webmin/version 2>/dev/null)" "${'$'}{pt:-10000}" "${'$'}{s:-1}" /
fi
echo __PANELS_OK__`;

export function parsePanels(stdout: string): Panel[] {
  if (!stdout.includes('__PANELS_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server did not answer'));
  const out: Panel[] = [];
  for (const line of stdout.replace(/\r/g, '').split('\n')) {
    const m = line.match(/^panel=([a-z]+)\t([^\t]*)\t(\d+)\t([01])\t([^\t]*)\t([01])$/);
    if (!m || !(m[1] in META)) continue;
    const id = m[1] as PanelId;
    out.push({
      id,
      name: META[id].name,
      // Version files sometimes hold more than the number.
      version: (m[2].match(/\d+(\.\d+)+(-\S+)?/) ?? [''])[0],
      port: Number(m[3]),
      https: m[4] === '1',
      path: m[5].startsWith('/') ? m[5] : `/${m[5]}`,
      running: m[6] === '1',
    });
  }
  return out;
}
