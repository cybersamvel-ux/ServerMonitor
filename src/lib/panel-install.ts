/**
 * Installing a hosting panel on a clean server with the panel's official
 * installer. Panels take over the web server, databases and mail, so the
 * installers want a server with nothing on it; the app checks for that first.
 */
import { base64Encode, runShell, shq } from './agent';
import { tr } from './i18n';
import { runJob, type JobProgress } from './jobs';
import type { ServerPlatform } from './platform';
import type { Server } from './servers';

export type InstallablePanel = 'hestia' | 'ispmanager' | 'fastpanel';

/** OS versions the panel's installer supports (from its docs). */
const SUPPORTED: Record<InstallablePanel, Record<string, string[]>> = {
  hestia: { debian: ['12', '13'], ubuntu: ['22.04', '24.04', '26.04'] },
  ispmanager: {
    almalinux: ['8', '9', '10'],
    debian: ['12', '13'],
    ubuntu: ['22.04', '24.04', '26.04'],
    rocky: ['8'],
  },
  fastpanel: {
    debian: ['9', '10', '11', '12'],
    ubuntu: ['18.04', '20.04', '22.04', '24.04'],
    almalinux: ['8'],
    rocky: ['8'],
    centos: ['7'],
  },
};

export const INSTALL_INFO: Record<
  InstallablePanel,
  { name: string; text: string; minutes: number }
> = {
  hestia: {
    name: 'Hestia',
    text: tr(
      'Бесплатная. Nginx + Apache, PHP, MariaDB, почта (Exim, Dovecot), DNS, файрвол. Только Debian и Ubuntu.',
      'Free. Nginx + Apache, PHP, MariaDB, mail (Exim, Dovecot), DNS, firewall. Debian and Ubuntu only.',
    ),
    minutes: 40,
  },
  ispmanager: {
    name: 'ISPmanager',
    text: tr(
      'Платная, нужен ключ активации (пробный — на ispmanager.com). Ставится редакция Lite с рекомендуемым набором программ.',
      'Paid, needs an activation key (a trial key is on ispmanager.com). Installs the Lite edition with the recommended software.',
    ),
    minutes: 40,
  },
  fastpanel: {
    name: 'FASTPANEL',
    text: tr(
      'Бесплатная. Nginx + Apache, PHP, MySQL, почта. Логин в панель — fastuser, пароль установщик покажет в конце.',
      'Free. Nginx + Apache, PHP, MySQL, mail. Panel login is fastuser; the installer prints the password at the end.',
    ),
    minutes: 30,
  },
};

const major = (v: string) => v.split('.')[0];

export function supportsInstall(panel: InstallablePanel, p?: ServerPlatform) {
  if (!p || p.family !== 'linux') return false;
  const versions = SUPPORTED[panel][p.distro];
  if (!versions) return false;
  return p.distro === 'ubuntu' ? versions.includes(p.version) : versions.includes(major(p.version));
}

export function supportedText(panel: InstallablePanel) {
  return Object.entries(SUPPORTED[panel])
    .map(([d, v]) => `${d} ${v.join(', ')}`)
    .join('; ');
}

/** Software a clean server shouldn't have yet: the installers replace or refuse it. */
export async function busyServer(server: Server): Promise<string[]> {
  const r = await runShell(
    server,
    `for b in nginx apache2 httpd mysqld mariadbd postgres php php-fpm exim postfix named docker; do command -v $b >/dev/null 2>&1 && echo "$b"; done; [ -d /var/www ] && [ "$(ls -A /var/www 2>/dev/null | grep -v '^html$')" ] && echo /var/www; true`,
    { root: true },
  );
  return r.stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/i;

function fetchScript(url: string, file: string) {
  return `if command -v curl >/dev/null 2>&1; then curl -fsSL ${shq(url)} -o ${file}; else wget -qO ${file} ${shq(url)}; fi`;
}

export async function installPanel(
  server: Server,
  panel: InstallablePanel,
  o: { hostname?: string; email?: string; password?: string; key?: string; username?: string },
  onProgress?: (j: JobProgress) => void,
) {
  let fetch: string;
  let run: string;
  if (panel === 'hestia') {
    if (!o.hostname || !HOST.test(o.hostname))
      throw new Error(
        tr(
          'Нужно полное имя сервера, например panel.example.com',
          'A full host name is needed, e.g. panel.example.com',
        ),
      );
    if (!o.email || !/^[^\s@'"]+@[^\s@'"]+\.[^\s@'"]+$/.test(o.email))
      throw new Error(tr('Проверьте e-mail', 'Check the e-mail'));
    if (!o.password || o.password.length < 8)
      throw new Error(tr('Пароль — от 8 символов', 'Password: 8+ characters'));
    // The installer's own rule; without a valid, unused name it loops asking for one.
    if (!o.username || !/^[a-z0-9][a-z0-9._-]{0,28}[a-z0-9]$/i.test(o.username))
      throw new Error(tr('Проверьте имя администратора', 'Check the administrator name'));
    fetch = fetchScript(
      'https://raw.githubusercontent.com/hestiacp/hestiacp/release/install/hst-install.sh',
      'hst-install.sh',
    );
    run = `U=${shq(o.username)}
if id -u "$U" >/dev/null 2>&1 || grep -q "^$U:" /etc/group; then echo "${tr('Пользователь $U уже есть в системе — выберите другое имя администратора', 'User $U already exists on the system — pick another administrator name')}"; exit 1; fi
P=$(printf %s ${base64Encode(o.password)} | base64 -d)
bash hst-install.sh --interactive no --hostname ${shq(o.hostname)} --email ${shq(o.email)} --username "$U" --password "$P" </dev/null 2>&1`;
  } else if (panel === 'ispmanager') {
    if (!o.key || !/^[A-Za-z0-9-]{8,128}$/.test(o.key))
      throw new Error(tr('Проверьте ключ активации', 'Check the activation key'));
    fetch = fetchScript('https://download.ispmanager.com/install.eu.sh', 'install.eu.sh');
    run = `K=$(printf %s ${base64Encode(o.key)} | base64 -d)
sh install.eu.sh --silent --ignore-hostname --release stable --activation-key "$K" ispmanager-lite 2>&1`;
  } else {
    // The installer asks which MySQL to use: Enter takes its default.
    fetch = fetchScript(
      'https://repo.fastpanel.direct/install_fastpanel.sh',
      'install_fastpanel.sh',
    );
    run = `yes '' | bash install_fastpanel.sh 2>&1`;
  }
  const script = `set -e
D=$(mktemp -d); cd "$D"; trap 'cd /; rm -rf "$D"' EXIT
echo "==> ${tr('Скачиваю установщик', 'Downloading the installer')}"
${fetch}
echo "==> ${tr('Установка (это долго)', 'Installing (this takes a while)')}"
${run}`;
  const job = await runJob(
    server,
    tr(`Установка ${INSTALL_INFO[panel].name}`, `Install ${INSTALL_INFO[panel].name}`),
    script,
    onProgress,
    {
      maxMinutes: INSTALL_INFO[panel].minutes + 20,
    },
  );
  if (job.rc !== 0)
    throw new Error(
      job.lines
        .filter((l) => !l.startsWith('==> '))
        .slice(-6)
        .join('\n') || tr('Установка не удалась', 'Install failed'),
    );
  return job;
}
