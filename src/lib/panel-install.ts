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

export type InstallablePanel =
  | 'hestia'
  | 'fastpanel'
  | 'aapanel'
  | 'cyberpanel'
  | 'virtualmin'
  | 'webmin'
  | 'ispmanager'
  | 'plesk'
  | 'cpanel';

/** What the install form asks for, per panel. */
export type InstallField = 'hostname' | 'email' | 'username' | 'password' | 'key' | 'bundle';

export const INSTALL_FIELDS: Record<InstallablePanel, InstallField[]> = {
  hestia: ['hostname', 'email', 'username', 'password'],
  fastpanel: [],
  aapanel: ['username', 'password'],
  cyberpanel: ['password'],
  virtualmin: ['hostname', 'bundle'],
  webmin: ['password'],
  ispmanager: ['key'],
  plesk: [],
  cpanel: [],
};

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
  aapanel: {
    debian: ['12', '13'],
    ubuntu: ['22.04', '24.04', '26.04'],
    almalinux: ['8', '9', '10'],
    rocky: ['8', '9', '10'],
    centos: ['9', '10'],
  },
  cyberpanel: {
    ubuntu: ['20.04', '22.04', '24.04', '26.04'],
    almalinux: ['8', '9', '10'],
    rocky: ['8', '9'],
  },
  virtualmin: {
    debian: ['10', '11', '12'],
    ubuntu: ['20.04', '22.04', '24.04'],
    almalinux: ['8', '9'],
    rocky: ['8', '9'],
    rhel: ['8', '9'],
  },
  webmin: {
    debian: ['10', '11', '12', '13'],
    ubuntu: ['20.04', '22.04', '24.04', '26.04'],
    almalinux: ['8', '9', '10'],
    rocky: ['8', '9', '10'],
    rhel: ['8', '9', '10'],
    centos: ['9', '10'],
    fedora: ['40', '41', '42', '43', '44'],
    'opensuse-leap': ['15', '16'],
  },
  plesk: {
    debian: ['11', '12'],
    ubuntu: ['22.04', '24.04'],
    almalinux: ['8', '9'],
    rocky: ['8', '9'],
  },
  cpanel: {
    almalinux: ['8', '9'],
    rocky: ['8', '9'],
    ubuntu: ['22.04'],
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
  aapanel: {
    name: 'aaPanel',
    text: tr(
      'Бесплатная. Ставится сама панель; веб-сервер, PHP и базы выбираются потом в её интерфейсе (LNMP или LAMP).',
      'Free. Installs the panel itself; the web server, PHP and databases are picked later in its UI (LNMP or LAMP).',
    ),
    minutes: 15,
  },
  cyberpanel: {
    name: 'CyberPanel',
    text: tr(
      'Бесплатная. OpenLiteSpeed, PHP, MariaDB, почта (Postfix), DNS (PowerDNS), FTP. Логин в панель — admin.',
      'Free. OpenLiteSpeed, PHP, MariaDB, mail (Postfix), DNS (PowerDNS), FTP. Panel login is admin.',
    ),
    minutes: 40,
  },
  virtualmin: {
    name: 'Virtualmin',
    text: tr(
      'Бесплатная (GPL). Webmin + хостинг: Apache или Nginx, PHP, MariaDB, почта, DNS. Вход в панель — по одноразовой ссылке из приложения.',
      'Free (GPL). Webmin plus hosting: Apache or Nginx, PHP, MariaDB, mail, DNS. Log in with a one-time link from the app.',
    ),
    minutes: 30,
  },
  webmin: {
    name: 'Webmin',
    text: tr(
      'Бесплатная. Администрирование сервера в браузере, без хостинга сайтов — ничего на сервере не перенастраивает. Вход — root и пароль ниже.',
      'Free. Server administration in the browser, no site hosting — reconfigures nothing on the server. Log in as root with the password below.',
    ),
    minutes: 5,
  },
  plesk: {
    name: 'Plesk',
    text: tr(
      'Платная, после установки — пробный период 15 дней (лицензию покупают у Plesk). Рекомендуемый набор: веб-сервер, PHP, базы, почта, DNS. Вход — по одноразовой ссылке из приложения.',
      'Paid; a 15-day trial after install (licenses are sold by Plesk). Recommended set: web server, PHP, databases, mail, DNS. Log in with a one-time link from the app.',
    ),
    minutes: 40,
  },
  cpanel: {
    name: 'cPanel & WHM',
    text: tr(
      'Платная, после установки — пробный период 15 дней. Нужны чистый сервер, полное имя хоста (server.example.com) и от 2 ГБ памяти; в контейнерах (LXC, OpenVZ) не ставится. Установка идёт около часа.',
      'Paid; a 15-day trial after install. Needs a clean server, a full host name (server.example.com) and 2 GB+ memory; doesn’t install in containers (LXC, OpenVZ). Takes about an hour.',
    ),
    minutes: 90,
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

export type InstallOptions = {
  hostname?: string;
  email?: string;
  password?: string;
  key?: string;
  username?: string;
  bundle?: 'LAMP' | 'LEMP';
};

const needHost = (h?: string) => {
  if (!h || !HOST.test(h))
    throw new Error(
      tr(
        'Нужно полное имя сервера, например panel.example.com',
        'A full host name is needed, e.g. panel.example.com',
      ),
    );
};
const needPassword = (pw?: string) => {
  if (!pw || pw.length < 8)
    throw new Error(tr('Пароль — от 8 символов', 'Password: 8+ characters'));
};
/** The password reaches the server base64-encoded, never as plain text in the script. */
const pwVar = (pw: string) => `P=$(printf %s ${base64Encode(pw)} | base64 -d)`;

export async function installPanel(
  server: Server,
  panel: InstallablePanel,
  o: InstallOptions,
  onProgress?: (j: JobProgress) => void,
) {
  let fetch: string;
  let run: string;
  if (panel === 'hestia') {
    needHost(o.hostname);
    if (!o.email || !/^[^\s@'"]+@[^\s@'"]+\.[^\s@'"]+$/.test(o.email))
      throw new Error(tr('Проверьте e-mail', 'Check the e-mail'));
    needPassword(o.password);
    // The installer's own rule; without a valid, unused name it loops asking for one.
    if (!o.username || !/^[a-z0-9][a-z0-9._-]{0,28}[a-z0-9]$/i.test(o.username))
      throw new Error(tr('Проверьте имя администратора', 'Check the administrator name'));
    fetch = fetchScript(
      'https://raw.githubusercontent.com/hestiacp/hestiacp/release/install/hst-install.sh',
      'hst-install.sh',
    );
    run = `U=${shq(o.username)}
if id -u "$U" >/dev/null 2>&1 || grep -q "^$U:" /etc/group; then echo "${tr('Пользователь $U уже есть в системе — выберите другое имя администратора', 'User $U already exists on the system — pick another administrator name')}"; exit 1; fi
${pwVar(o.password!)}
bash hst-install.sh --interactive no --hostname ${shq(o.hostname!)} --email ${shq(o.email)} --username "$U" --password "$P" </dev/null 2>&1`;
  } else if (panel === 'ispmanager') {
    if (!o.key || !/^[A-Za-z0-9-]{8,128}$/.test(o.key))
      throw new Error(tr('Проверьте ключ активации', 'Check the activation key'));
    fetch = fetchScript('https://download.ispmanager.com/install.eu.sh', 'install.eu.sh');
    run = `K=$(printf %s ${base64Encode(o.key)} | base64 -d)
sh install.eu.sh --silent --ignore-hostname --release stable --activation-key "$K" ispmanager-lite 2>&1`;
  } else if (panel === 'aapanel') {
    if (!o.username || !/^[a-z0-9_]{3,32}$/i.test(o.username))
      throw new Error(
        tr('Логин — 3–32 латинских буквы или цифры', 'Login: 3–32 Latin letters or digits'),
      );
    needPassword(o.password);
    fetch = fetchScript('https://www.aapanel.com/script/install_7.0_en.sh', 'install.sh');
    // -y answers its only question; stdin closed so a "force?" prompt (web server
    // already there) cancels instead of hanging.
    run = `${pwVar(o.password!)}
bash install.sh -y -u ${shq(o.username)} -p "$P" </dev/null 2>&1`;
  } else if (panel === 'cyberpanel') {
    needPassword(o.password);
    fetch = fetchScript('https://cyberpanel.net/install.sh', 'install.sh');
    // The admin password goes through a root-only file, never the command line.
    run = `# umask only for the password file: the installer's own files need normal modes.
(umask 077; ${pwVar(o.password!)}; printf '%s\n' "$P" > "$D/pw")
# Its MariaDB step runs "sudo bash", missing on bare root-only images.
command -v sudo >/dev/null 2>&1 || { if command -v apt-get >/dev/null 2>&1; then DEBIAN_FRONTEND=noninteractive apt-get install -y -qq sudo >/dev/null; else dnf -y -q install sudo >/dev/null; fi; }
# With no one to answer, dpkg must keep config files the installer already wrote
# (PowerDNS asks about pdns.conf); the setting lives only for the install.
A=/etc/apt/apt.conf.d/99sm-panel-install
[ -d /etc/apt/apt.conf.d ] && printf 'Dpkg::Options { "--force-confdef"; "--force-confold"; };\n' > "$A"
if CP_ADMIN_PASSWORD_FILE="$D/pw" bash install.sh -v ols </dev/null 2>&1; then rc=0; else rc=$?; fi
rm -f "$A"; exit $rc`;
  } else if (panel === 'virtualmin') {
    needHost(o.hostname);
    fetch = fetchScript(
      'https://software.virtualmin.com/gpl/scripts/virtualmin-install.sh',
      'virtualmin-install.sh',
    );
    // It finds the server's address with `ip route`, missing on minimal images.
    run = `command -v ip >/dev/null 2>&1 || { if command -v apt-get >/dev/null 2>&1; then DEBIAN_FRONTEND=noninteractive apt-get install -y -qq iproute2 >/dev/null; else dnf -y -q install iproute >/dev/null; fi; }
sh virtualmin-install.sh --force --hostname ${shq(o.hostname!)} --bundle ${o.bundle === 'LEMP' ? 'LEMP' : 'LAMP'} </dev/null 2>&1 || { echo; echo "==> ${tr('Конец журнала установщика', 'End of the installer log')}"; tail -n 25 virtualmin-install.log 2>/dev/null | sed 's/\x1b\[[0-9;]*[A-Za-z]//g'; exit 1; }`;
  } else if (panel === 'webmin') {
    needPassword(o.password);
    fetch = fetchScript(
      'https://raw.githubusercontent.com/webmin/webmin/master/webmin-setup-repo.sh',
      'webmin-setup-repo.sh',
    );
    run = `sh webmin-setup-repo.sh --force </dev/null 2>&1
if command -v apt-get >/dev/null 2>&1; then DEBIAN_FRONTEND=noninteractive apt-get install -y --install-recommends webmin 2>&1
elif command -v dnf >/dev/null 2>&1; then dnf -y install webmin 2>&1
else zypper -n install webmin 2>&1; fi
echo "==> ${tr('Пароль для root в Webmin', 'Webmin root password')}"
${pwVar(o.password!)}
for c in /usr/share/webmin/changepass.pl /usr/libexec/webmin/changepass.pl; do [ -x "$c" ] && { "$c" /etc/webmin root "$P" >/dev/null; break; }; done
unset P`;
  } else if (panel === 'plesk') {
    fetch = fetchScript('https://autoinstall.plesk.com/one-click-installer', 'plesk-installer.sh');
    run = `sh plesk-installer.sh </dev/null 2>&1`;
  } else if (panel === 'cpanel') {
    fetch = fetchScript('https://securedownloads.cpanel.net/latest', 'latest');
    // cPanel installs from /home, as its docs say.
    run = `cp latest /home/cpanel-latest && cd /home && if sh cpanel-latest </dev/null 2>&1; then rc=0; else rc=$?; fi; rm -f /home/cpanel-latest; exit $rc`;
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
      maxMinutes: INSTALL_INFO[panel].minutes + 30,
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
