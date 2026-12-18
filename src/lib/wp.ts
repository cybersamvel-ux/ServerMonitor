/**
 * WordPress through WP-CLI on the server. Sites are found by
 * wp-includes/version.php (typical folders and web server document roots).
 * WP-CLI runs as the owner of the site's files (never root unless the files
 * are root's), with plugins and themes not loaded, so a broken plugin can't
 * stop the tools that fix it.
 */
import { logged } from './action-log';
import { base64Encode, runAgent, runShell, shq } from './agent';
import { tr } from './i18n';
import { runJob, type JobProgress } from './jobs';
import { installScript, svc, type PkgSpec } from './os-packages';
import { ensurePlatform, type ServerPlatform } from './platform';
import type { Server } from './servers';
import { IPS_COMMAND, lookup, serverIps } from './domains';
import { installCertbot, issueCert, validDomain } from './ssl';
import type { Site } from './sites';

export const WP_CLI = '/usr/local/bin/wp';
export const WP_BLUE = '#21759B';
export const WP_ICON = { ios: 'w.circle.fill', android: 'language', web: 'language' } as const;
export const WP_BACKUPS = '/var/backups/wordpress';

const RE_PATH = /^\/[A-Za-z0-9._\-/@+ ]{0,250}$/;
export const validWpPath = (p: string) =>
  RE_PATH.test(p) && !p.includes('/../') && !p.endsWith('/..');
const RE_SLUG = /^[A-Za-z0-9._-]{1,120}$/;
export const validSlug = (s: string) => RE_SLUG.test(s);

function checkPath(path: string) {
  if (!validWpPath(path)) throw new Error(tr('Некорректный путь к сайту', 'Invalid site path'));
}

/** Backup folder name for a site path. */
export const backupSlug = (path: string) =>
  path.replace(/^\/+|\/+$/g, '').replace(/[^A-Za-z0-9._-]+/g, '_') || 'root';

// Runs PHP code passed as base64 (no quoting games).
const evalB64 = (php: string) => `"$(printf %s ${base64Encode(php)} | base64 -d)"`;

/**
 * Defines W (WP-CLI without plugins/themes) and WF (full load) for site `path`
 * as the owner of its files. Prints __NOSITE__ / __NOWPCLI__ / __NOPHP__ and
 * exits when it can't.
 */
export function wpPrelude(path: string) {
  checkPath(path);
  return `export LC_ALL=C HOME="\${HOME:-/root}"
P=${shq(path)}
[ -f "$P/wp-includes/version.php" ] || { echo __NOSITE__; exit 0; }
command -v php >/dev/null 2>&1 || { echo __NOPHP__; exit 0; }
WPB=$(command -v wp 2>/dev/null || echo ${WP_CLI}); [ -f "$WPB" ] || WPB=${WP_CLI}
[ -f "$WPB" ] || { echo __NOWPCLI__; exit 0; }
CFG="$P/wp-config.php"; [ -f "$CFG" ] || CFG="$(dirname "$P")/wp-config.php"
OWN=$(stat -c %U "$CFG" 2>/dev/null || stat -c %U "$P" 2>/dev/null || echo root)
wprun() {
  if [ "$OWN" = root ] || [ "$OWN" = UNKNOWN ]; then php "$WPB" --path="$P" --allow-root "$@"
  elif command -v runuser >/dev/null 2>&1; then runuser -u "$OWN" -- env HOME=/tmp WP_CLI_CACHE_DIR="/tmp/wp-cli-$OWN" php "$WPB" --path="$P" "$@"
  else su -s /bin/sh "$OWN" -c 'HOME=/tmp php "$0" --path="$1" "$@"' "$WPB" "$P" "$@"; fi
}
W() { wprun --skip-plugins --skip-themes "$@"; }
WF() { wprun "$@"; }`;
}

const SIGNALS: [string, () => string][] = [
  [
    '__NOSITE__',
    () => tr('Сайт WordPress не найден по этому пути', 'No WordPress site at this path'),
  ],
  ['__NOPHP__', () => tr('На сервере нет PHP', 'PHP is not installed on the server')],
  ['__NOWPCLI__', () => tr('WP-CLI не установлен', 'WP-CLI is not installed')],
];
export class NoWpCliError extends Error {}
function signal(out: string) {
  for (const [s, msg] of SIGNALS)
    if (out.includes(s)) {
      if (s === '__NOWPCLI__') throw new NoWpCliError(msg());
      throw new Error(msg());
    }
}

// ---------- discovery ----------

export type WpSite = {
  path: string;
  version: string;
  owner: string;
  url: string;
  title: string;
  /** Newer core version offered (WordPress's own cached check), "" = none. */
  coreUpdate: string;
  pluginUpdates: number;
  themeUpdates: number;
  /** Search engines allowed. */
  public: boolean;
};

export type WpOverview = { sites: WpSite[]; php: string; wpcli: string };

const INFO_PHP = `$c=get_site_transient("update_core");$p=get_site_transient("update_plugins");$t=get_site_transient("update_themes");$core="";
if($c&&!empty($c->updates))foreach($c->updates as $u){if(isset($u->response)&&$u->response==="upgrade"){$core=$u->current;break;}}
$clean=function($s){return str_replace(array("\\t","\\n","\\r")," ",(string)$s);};
echo "@@INFO\\t".$clean(get_option("siteurl"))."\\t".$core."\\t".($p&&!empty($p->response)?count($p->response):0)."\\t".($t&&!empty($t->response)?count($t->response):0)."\\t".(int)get_option("blog_public")."\\t".$clean(get_bloginfo("name"))."\\n";`;

export const WP_LIST_COMMAND = `export LC_ALL=C
{ find /var/www /srv /usr/share/nginx /opt /home /root -maxdepth 6 -type f -path '*/wp-includes/version.php' 2>/dev/null
  for r in $(grep -rhoE '^[[:space:]]*(root|DocumentRoot)[[:space:]]+"?[^";[:space:]]+' /etc/nginx /etc/apache2 /etc/httpd /usr/local/etc/nginx 2>/dev/null | awk '{print $2}' | tr -d '"' | sort -u); do
    [ -f "$r/wp-includes/version.php" ] && echo "$r/wp-includes/version.php"
  done
} | grep -v '/wp-content/' | sort -u | head -n 40 > /tmp/sm-wp-list.$$
echo "php=$(php -r 'echo PHP_VERSION;' 2>/dev/null)"
WPB=$(command -v wp 2>/dev/null || echo ${WP_CLI}); [ -f "$WPB" ] && command -v php >/dev/null 2>&1 && echo "wpcli=$(php "$WPB" --version --allow-root 2>/dev/null)"
while read -r f; do
  P=$(dirname "$(dirname "$f")")
  V=$(sed -n "s/^.wp_version = '\\([^']*\\)'.*/\\1/p" "$f" | head -n 1)
  CFG="$P/wp-config.php"; [ -f "$CFG" ] || CFG="$(dirname "$P")/wp-config.php"
  OWN=$(stat -c %U "$CFG" 2>/dev/null || stat -c %U "$P")
  printf '@@SITE\\t%s\\t%s\\t%s\\n' "$P" "$V" "$OWN"
  if [ -f "$WPB" ] && command -v php >/dev/null 2>&1; then
    if [ "$OWN" = root ]; then timeout 25 php "$WPB" --path="$P" --allow-root --skip-plugins --skip-themes eval ${evalB64(INFO_PHP)} 2>/dev/null
    else timeout 25 runuser -u "$OWN" -- env HOME=/tmp WP_CLI_CACHE_DIR="/tmp/wp-cli-$OWN" php "$WPB" --path="$P" --skip-plugins --skip-themes eval ${evalB64(INFO_PHP)} 2>/dev/null; fi
  fi
done < /tmp/sm-wp-list.$$
rm -f /tmp/sm-wp-list.$$
echo @@END`;

export function parseWpList(out: string): WpOverview {
  out = out.replace(/\r/g, '');
  if (!out.includes('@@END')) throw new Error(tr('Сервер не ответил', 'The server did not answer'));
  const sites: WpSite[] = [];
  for (const line of out.split('\n')) {
    const f = line.split('\t');
    if (f[0] === '@@SITE')
      sites.push({
        path: f[1],
        version: f[2] ?? '',
        owner: f[3] ?? '',
        url: '',
        title: '',
        coreUpdate: '',
        pluginUpdates: 0,
        themeUpdates: 0,
        public: true,
      });
    else if (f[0] === '@@INFO' && sites.length) {
      const s = sites[sites.length - 1];
      s.url = f[1] ?? '';
      s.coreUpdate = f[2] ?? '';
      s.pluginUpdates = Number(f[3]) || 0;
      s.themeUpdates = Number(f[4]) || 0;
      s.public = f[5] !== '0';
      s.title = f[6] ?? '';
    }
  }
  return {
    sites,
    php: out.match(/^php=(.*)$/m)?.[1]?.trim() ?? '',
    wpcli: out.match(/^wpcli=WP-CLI (.*)$/m)?.[1]?.trim() ?? '',
  };
}

export const siteHost = (s: Pick<WpSite, 'url' | 'path'>) =>
  s.url.replace(/^https?:\/\//, '').replace(/\/$/, '') ||
  s.path.split('/').filter(Boolean).pop() ||
  s.path;

// ---------- one site ----------

export type WpPlugin = {
  name: string;
  title: string;
  status: string;
  version: string;
  update: boolean;
  updateVersion: string;
  autoUpdate: boolean;
};
export type WpUser = {
  id: number;
  login: string;
  email: string;
  roles: string;
  registered: string;
};

export type WpDetails = {
  url: string;
  home: string;
  version: string;
  /** Offered core updates, newest first. */
  coreUpdates: { version: string; type: string }[];
  plugins: WpPlugin[];
  themes: WpPlugin[];
  users: WpUser[];
  debug: boolean;
  maintenance: boolean;
  owner: string;
  php: string;
  dbSize: string;
};

export function detailsCommand(path: string) {
  return `${wpPrelude(path)}
echo "owner=$OWN"; echo "php=$(php -r 'echo PHP_VERSION;')"
echo @@VER; W core version 2>&1
echo @@URL; W option get siteurl 2>/dev/null; W option get home 2>/dev/null
echo @@CORE; W core check-update --format=json 2>/dev/null
echo @@PLUGINS; W plugin list --format=json --fields=name,title,status,version,update,update_version,auto_update 2>/dev/null
echo @@THEMES; W theme list --format=json --fields=name,title,status,version,update,update_version,auto_update 2>/dev/null
echo @@USERS; W user list --format=json --fields=ID,user_login,user_email,roles,user_registered 2>/dev/null
echo @@DEBUG; W config get WP_DEBUG 2>/dev/null
echo @@MAINT; W maintenance-mode is-active >/dev/null 2>&1 && echo on
echo @@DB; W db size --human-readable --format=json 2>/dev/null
echo @@END`;
}

const sec = (out: string, name: string) => {
  const i = out.indexOf(`@@${name}\n`);
  if (i < 0) return '';
  const rest = out.slice(i + name.length + 3);
  const j = rest.search(/^@@[A-Z]+$/m);
  return (j < 0 ? rest : rest.slice(0, j)).trim();
};
const jsonArr = <T>(s: string): T[] => {
  const i = s.indexOf('[');
  if (i < 0) return [];
  try {
    return JSON.parse(s.slice(i, s.lastIndexOf(']') + 1)) as T[];
  } catch {
    return [];
  }
};

type RawPlugin = Record<string, string>;
const toPlugin = (p: RawPlugin): WpPlugin => ({
  name: p.name,
  title: p.title || p.name,
  status: p.status,
  version: p.version ?? '',
  update: p.update === 'available',
  updateVersion: p.update_version ?? '',
  autoUpdate: p.auto_update === 'on',
});

export function parseDetails(out: string): WpDetails {
  out = out.replace(/\r/g, '');
  signal(out);
  if (!out.includes('@@END')) throw new Error(tr('Сервер не ответил', 'The server did not answer'));
  const ver = sec(out, 'VER');
  if (!/^\d+\.\d+/.test(ver))
    throw new Error(
      ver.split('\n').slice(-4).join('\n') ||
        tr('WP-CLI не смог загрузить сайт', 'WP-CLI could not load the site'),
    );
  const [url = '', home = ''] = sec(out, 'URL').split('\n');
  const db = jsonArr<Record<string, string>>(sec(out, 'DB'))[0];
  return {
    url: url.trim(),
    home: home.trim(),
    version: ver.split('\n')[0].trim(),
    coreUpdates: jsonArr<Record<string, string>>(sec(out, 'CORE')).map((u) => ({
      version: u.version,
      type: u.update_type,
    })),
    plugins: jsonArr<RawPlugin>(sec(out, 'PLUGINS'))
      .filter((p) => p.status !== 'must-use' && p.status !== 'dropin')
      .map(toPlugin),
    themes: jsonArr<RawPlugin>(sec(out, 'THEMES')).map(toPlugin),
    users: jsonArr<Record<string, string>>(sec(out, 'USERS')).map((u) => ({
      id: Number(u.ID),
      login: u.user_login,
      email: u.user_email,
      roles: u.roles,
      registered: u.user_registered,
    })),
    debug: /^(1|true)$/i.test(sec(out, 'DEBUG')),
    maintenance: sec(out, 'MAINT') === 'on',
    owner: out.match(/^owner=(.*)$/m)?.[1] ?? '',
    php: out.match(/^php=(.*)$/m)?.[1] ?? '',
    dbSize: db?.Size ?? '',
  };
}

// ---------- simple WP-CLI actions ----------

const RE_NAME = /^[A-Za-z0-9._-]{1,200}$/;

async function wpRun(server: Server, path: string, title: string, cmd: string) {
  return logged(server, title, async () => {
    const r = await runShell(server, `${wpPrelude(path)}\n${cmd} 2>&1; echo "__RC__$?"`, {
      root: true,
    });
    signal(r.stdout);
    const text = r.stdout.replace(/__RC__\d+\s*$/, '').trim();
    if (!/__RC__0\s*$/.test(r.stdout))
      throw new Error(text.split('\n').slice(-4).join('\n') || tr('Не получилось', "Didn't work"));
    return text;
  });
}

export type ExtAction = 'activate' | 'deactivate' | 'delete' | 'auto-on' | 'auto-off';

export function extensionAction(
  server: Server,
  path: string,
  kind: 'plugin' | 'theme',
  name: string,
  action: ExtAction,
) {
  if (!RE_NAME.test(name)) throw new Error('bad name');
  const sub =
    action === 'auto-on'
      ? 'auto-updates enable'
      : action === 'auto-off'
        ? 'auto-updates disable'
        : action === 'activate'
          ? 'activate'
          : action === 'deactivate'
            ? 'deactivate'
            : 'delete';
  const label: Record<ExtAction, string> = {
    activate: tr('включён', 'activated'),
    deactivate: tr('выключен', 'deactivated'),
    delete: tr('удалён', 'deleted'),
    'auto-on': tr('автообновление вкл.', 'auto-update on'),
    'auto-off': tr('автообновление выкл.', 'auto-update off'),
  };
  return wpRun(
    server,
    path,
    `WordPress: ${kind} ${name} ${label[action]}`,
    `W ${kind} ${sub} ${name}`,
  );
}

/** Rescue for a white screen: every plugin off. */
export const deactivateAllPlugins = (server: Server, path: string) =>
  wpRun(
    server,
    path,
    tr('WordPress: все плагины выключены', 'WordPress: all plugins deactivated'),
    'W plugin deactivate --all',
  );

export type MaintenanceAction =
  | 'cache'
  | 'transients'
  | 'maint-on'
  | 'maint-off'
  | 'cron'
  | 'rewrite'
  | 'debug-off'
  | 'debug-on'
  | 'no-file-edit'
  | 'config-perms';
const MAINT_CMD: Record<MaintenanceAction, string> = {
  cache: 'W cache flush',
  transients: 'W transient delete --all',
  'maint-on': 'W maintenance-mode activate',
  'maint-off': 'W maintenance-mode deactivate',
  cron: 'WF cron event run --due-now',
  rewrite: 'W rewrite flush',
  'debug-off': 'W config set WP_DEBUG false --raw && W config set WP_DEBUG_DISPLAY false --raw',
  'debug-on':
    'W config set WP_DEBUG true --raw && W config set WP_DEBUG_LOG true --raw && W config set WP_DEBUG_DISPLAY false --raw',
  'no-file-edit': 'W config set DISALLOW_FILE_EDIT true --raw',
  'config-perms': 'chmod 640 "$CFG"',
};
export const MAINT_TITLES: Record<MaintenanceAction, () => string> = {
  cache: () => tr('Очистить кеш объектов', 'Flush the object cache'),
  transients: () => tr('Удалить транзиенты', 'Delete transients'),
  'maint-on': () => tr('Включить режим обслуживания', 'Turn maintenance mode on'),
  'maint-off': () => tr('Выключить режим обслуживания', 'Turn maintenance mode off'),
  cron: () => tr('Запустить WP-Cron сейчас', 'Run WP-Cron now'),
  rewrite: () => tr('Пересобрать ссылки (rewrite)', 'Flush rewrite rules'),
  'debug-off': () => tr('Выключить WP_DEBUG', 'Turn WP_DEBUG off'),
  'debug-on': () =>
    tr('Включить WP_DEBUG (в лог, не на экран)', 'Turn WP_DEBUG on (to the log, not the screen)'),
  'no-file-edit': () =>
    tr('Запретить редактор файлов в админке', 'Disable the file editor in the dashboard'),
  'config-perms': () =>
    tr('Закрыть wp-config.php от чужих (640)', 'Close wp-config.php to others (640)'),
};
export const maintenance = (server: Server, path: string, a: MaintenanceAction) =>
  wpRun(server, path, `WordPress: ${MAINT_TITLES[a]()}`, MAINT_CMD[a]);

const checkText = (s: string) => {
  if (!s || s.length > 300 || /[\n\r\0]/.test(s))
    throw new Error(tr('Некорректная строка', 'Invalid string'));
};

/** search-replace; dry run returns the number of changes. */
export async function searchReplace(
  server: Server,
  path: string,
  from: string,
  to: string,
  dry: boolean,
) {
  checkText(from);
  if (to.length > 300 || /[\n\r\0]/.test(to))
    throw new Error(tr('Некорректная строка', 'Invalid string'));
  if (dry) {
    const r = await runShell(
      server,
      `${wpPrelude(path)}\nW search-replace ${shq(from)} ${shq(to)} --dry-run --skip-columns=guid --format=count 2>&1; echo "__RC__$?"`,
      { root: true },
    );
    signal(r.stdout);
    const text = r.stdout.replace(/__RC__\d+\s*$/, '').trim();
    if (!/__RC__0\s*$/.test(r.stdout)) throw new Error(text.split('\n').slice(-3).join('\n'));
    return Number(text.split('\n').pop()) || 0;
  }
  const B = `${WP_BACKUPS}/${backupSlug(path)}`;
  await wpRun(
    server,
    path,
    tr(`WordPress: замена «${from}» → «${to}»`, `WordPress: replace "${from}" → "${to}"`),
    `mkdir -p ${shq(B)} && chmod 700 ${shq(B)} && W db export - | gzip > ${shq(B)}/"$(date +%Y%m%d-%H%M%S)-replace-db.sql.gz" && W search-replace ${shq(from)} ${shq(to)} --skip-columns=guid --report-changed-only && W cache flush`,
  );
  return 0;
}

// ---------- users ----------

const RE_LOGIN = /^[A-Za-z0-9._@-]{2,60}$/;
const RE_EMAIL = /^[^\s@'"`$\\]+@[^\s@'"`$\\]+\.[^\s@'"`$\\]+$/;
export const validLogin = (s: string) => RE_LOGIN.test(s);
export const validEmail = (s: string) => RE_EMAIL.test(s) && s.length <= 100;

/** A strong password generated on the server (shown once). */
const GEN_PASS = `PASS=$(head -c 24 /dev/urandom | base64 | tr -d '/+=\\n' | cut -c1-20)`;

export async function resetPassword(server: Server, path: string, user: WpUser) {
  const out = await wpRun(
    server,
    path,
    tr(`WordPress: новый пароль для ${user.login}`, `WordPress: new password for ${user.login}`),
    `${GEN_PASS}; printf '%s' "$PASS" | W user update ${Math.floor(user.id)} --prompt=user_pass --skip-email >/dev/null && echo "__PASS__$PASS"`,
  );
  const pass = out.match(/__PASS__(\S+)/)?.[1];
  if (!pass) throw new Error(tr('Пароль не изменился', 'The password was not changed'));
  return pass;
}

export async function addAdmin(server: Server, path: string, login: string, email: string) {
  if (!validLogin(login))
    throw new Error(tr('Логин: латиница, цифры, . _ - @', 'Login: Latin letters, digits, . _ - @'));
  if (!validEmail(email)) throw new Error(tr('Проверьте email', 'Check the email'));
  const out = await wpRun(
    server,
    path,
    tr(`WordPress: новый администратор ${login}`, `WordPress: new administrator ${login}`),
    `${GEN_PASS}; printf '%s' "$PASS" | W user create ${shq(login)} ${shq(email)} --role=administrator --prompt=user_pass --porcelain >/dev/null && echo "__PASS__$PASS"`,
  );
  const pass = out.match(/__PASS__(\S+)/)?.[1];
  if (!pass) throw new Error(tr('Пользователь не создан', 'The user was not created'));
  return pass;
}

// ---------- updates with a backup and rollback ----------

export type UpdatePlan = { core: boolean; plugins: string[] | 'all'; themes: string[] | 'all' };

export function updateScript(path: string, plan: UpdatePlan) {
  const list = (l: string[] | 'all') => {
    if (l === 'all') return '--all';
    l.forEach((n) => {
      if (!RE_NAME.test(n)) throw new Error('bad name');
    });
    return l.join(' ');
  };
  const B = `${WP_BACKUPS}/${backupSlug(path)}`;
  const steps: string[] = [];
  // Each step's output goes to a file first: a pipe would hide WP-CLI's exit code.
  const step = (title: string, cmd: string, lines: number) =>
    steps.push(
      `echo "==> ${title}"`,
      `${cmd} > /tmp/sm-wpu.$$ 2>&1 || echo "${tr('(с ошибками)', '(with errors)')}"`,
      `tail -n ${lines} /tmp/sm-wpu.$$`,
    );
  if (plan.core) {
    step(tr('Ядро WordPress', 'WordPress core'), 'W core update', 5);
    step(tr('Обновление базы', 'Database upgrade'), 'W core update-db', 2);
  }
  if (plan.plugins === 'all' || plan.plugins.length)
    step(tr('Плагины', 'Plugins'), `W plugin update ${list(plan.plugins)}`, 25);
  if (plan.themes === 'all' || plan.themes.length)
    step(tr('Темы', 'Themes'), `W theme update ${list(plan.themes)}`, 15);
  steps.push('rm -f /tmp/sm-wpu.$$');
  return `${wpPrelude(path)}
B=${shq(B)}; TS=$(date +%Y%m%d-%H%M%S); OK=1
mkdir -p "$B" && chmod 700 "$B"
echo "==> ${tr('Бэкап базы', 'Database backup')}"
W db export - 2>/dev/null | gzip > "$B/$TS-update-db.sql.gz"
[ -s "$B/$TS-update-db.sql.gz" ] && gzip -t "$B/$TS-update-db.sql.gz" || { echo "${tr('Не удалось сделать бэкап базы — обновление отменено', 'Database backup failed — update cancelled')}"; rm -f "$B/$TS-update-db.sql.gz"; exit 1; }
echo "==> ${tr('Бэкап файлов (без uploads)', 'Files backup (without uploads)')}"
tar -czf "$B/$TS-update-files.tar.gz" -C "$P" --exclude=wp-content/uploads --exclude=wp-content/cache --exclude='wp-content/*backup*' wp-content $( [ -f "$P/wp-config.php" ] && echo wp-config.php ) || { echo "${tr('Не удалось сделать бэкап файлов — обновление отменено', 'Files backup failed — update cancelled')}"; exit 1; }
OLD=$(W core version)
${steps.join('\n')}
echo "==> ${tr('Проверка сайта', 'Checking the site')}"
W core is-installed || OK=0
URL=$(W option get home 2>/dev/null); H=$(printf %s "$URL" | sed -E 's#^https?://##; s#/.*##')
CODE=$(curl -sk -o /dev/null -w '%{http_code}' --max-time 25 --resolve "$H:80:127.0.0.1" --resolve "$H:443:127.0.0.1" "$URL/" 2>/dev/null)
echo "HTTP $CODE"
case "$CODE" in 5*) OK=0 ;; esac
if [ "$OK" = 1 ]; then echo "__OK__"; find "$B" -name '*-update-*' -mtime +30 -delete 2>/dev/null; exit 0; fi
echo "==> ${tr('Откат', 'Rolling back')}"
for d in plugins themes mu-plugins languages; do [ -d "$P/wp-content/$d" ] && mv "$P/wp-content/$d" "$P/wp-content/.sm-failed-$d-$TS"; done
tar -xzf "$B/$TS-update-files.tar.gz" -C "$P" && rm -rf "$P"/wp-content/.sm-failed-*-"$TS"
gunzip -c "$B/$TS-update-db.sql.gz" | W db import - >/dev/null 2>&1
[ "$(W core version)" = "$OLD" ] || W core update --version="$OLD" --force 2>&1 | tail -n 2
echo "${tr('Сайт вернулся к состоянию до обновления', 'The site is back to its state before the update')}"
exit 1`;
}

export async function updateSite(
  server: Server,
  path: string,
  plan: UpdatePlan,
  onProgress?: (j: JobProgress) => void,
) {
  const job = await runJob(
    server,
    tr('WordPress: обновление', 'WordPress: update'),
    updateScript(path, plan),
    onProgress,
    {
      maxMinutes: 30,
    },
  );
  const text = job.lines.join('\n');
  signal(text);
  if (job.rc !== 0 || !text.includes('__OK__'))
    throw new Error(
      job.lines
        .filter((l) => !l.startsWith('==> ') && !l.startsWith('__'))
        .slice(-6)
        .join('\n') || tr('Обновление не удалось', 'Update failed'),
    );
  return job;
}

// ---------- security ----------

export type SecurityReport = {
  coreChecksums: { ok: boolean; text: string };
  pluginChecksums: { plugin: string; file: string; message: string }[];
  debug: boolean;
  debugDisplay: boolean;
  fileEdit: boolean;
  configMode: string;
  worldWritable: string[];
  weakAdmins: string[];
  phpInUploads: string[];
};

export function securityCommand(path: string) {
  return `${wpPrelude(path)}
echo @@CORE; W core verify-checksums 2>&1 | tail -n 12
echo @@PLUG; W plugin verify-checksums --all --format=json 2>/dev/null
echo @@DEBUG; W config get WP_DEBUG 2>/dev/null
echo @@DISPLAY; W config get WP_DEBUG_DISPLAY 2>/dev/null
echo @@EDIT; W config get DISALLOW_FILE_EDIT 2>/dev/null
echo @@MODE; stat -c '%a' "$CFG" 2>/dev/null
echo @@WORLD; find "$P" -xdev -perm -o+w ! -type l 2>/dev/null | head -n 15
echo @@ADMINS; W user list --role=administrator --field=user_login 2>/dev/null
echo @@UPHP; find "$P/wp-content/uploads" -xdev -type f -name '*.php' 2>/dev/null | head -n 10
echo @@END`;
}

const WEAK = /^(admin|administrator|root|test|user|wp|wordpress|demo|webmaster|manager)$/i;

export function parseSecurity(out: string, host: string): SecurityReport {
  signal(out);
  if (!out.includes('@@END')) throw new Error(tr('Сервер не ответил', 'The server did not answer'));
  const core = sec(out, 'CORE');
  const mode = sec(out, 'MODE');
  return {
    coreChecksums: { ok: /Success: WordPress installation verifies/i.test(core), text: core },
    pluginChecksums: jsonArr<Record<string, string>>(sec(out, 'PLUG')).map((p) => ({
      plugin: p.plugin_name,
      file: p.file,
      message: p.message,
    })),
    debug: /^(1|true)$/i.test(sec(out, 'DEBUG')),
    debugDisplay: !/^(0|false)$/i.test(sec(out, 'DISPLAY')),
    fileEdit: !/^(1|true)$/i.test(sec(out, 'EDIT')),
    configMode: mode,
    worldWritable: sec(out, 'WORLD').split('\n').filter(Boolean),
    weakAdmins: sec(out, 'ADMINS')
      .split('\n')
      .map((s) => s.trim())
      .filter((l) => l && (WEAK.test(l) || l.toLowerCase() === host.toLowerCase().split('.')[0])),
    phpInUploads: sec(out, 'UPHP').split('\n').filter(Boolean),
  };
}

/** wp-config.php readable by everybody (others bit set). */
export const configTooOpen = (mode: string) =>
  /^[0-7]{3,4}$/.test(mode) && Number(mode.slice(-1)) >= 4;

// ---------- known vulnerabilities (wpvulnerability.net, from the phone) ----------

export type Vuln = { title: string; fixedIn: string; severity: string; link: string };

/** -1, 0, 1 like a version compare (1.10 > 1.9). */
export function compareVersions(a: string, b: string) {
  const pa = a.split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const pb = b.split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

function opMatch(v: string, op: string | null, bound: string | null) {
  if (!op || !bound) return true;
  const c = compareVersions(v, bound);
  switch (op) {
    case 'lt':
      return c < 0;
    case 'le':
      return c <= 0;
    case 'gt':
      return c > 0;
    case 'ge':
      return c >= 0;
    case 'eq':
      return c === 0;
  }
  return true;
}

type RawVuln = {
  name: string;
  operator?: {
    min_version: string | null;
    min_operator: string | null;
    max_version: string | null;
    max_operator: string | null;
    unfixed?: string;
  };
  source?: { link: string }[];
  impact?: { cvss?: { severity?: string } };
};

/** Vulnerabilities that affect this exact version of a plugin or theme. */
export function affecting(version: string, list: RawVuln[] | null | undefined): Vuln[] {
  return (list ?? [])
    .filter((v) => {
      const o = v.operator;
      if (!o) return false;
      return (
        opMatch(version, o.min_operator, o.min_version) &&
        opMatch(version, o.max_operator, o.max_version)
      );
    })
    .map((v) => ({
      title: v.name.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'),
      fixedIn:
        v.operator?.unfixed === '1'
          ? ''
          : v.operator?.max_operator === 'lt'
            ? (v.operator.max_version ?? '')
            : '',
      severity:
        { c: 'critical', h: 'high', m: 'medium', l: 'low' }[v.impact?.cvss?.severity ?? ''] ?? '',
      link: v.source?.[0]?.link ?? '',
    }));
}

export async function fetchVulns(
  kind: 'plugin' | 'theme',
  slug: string,
  version: string,
): Promise<Vuln[]> {
  if (!RE_NAME.test(slug)) return [];
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 15000);
  try {
    const r = await fetch(`https://www.wpvulnerability.net/${kind}/${encodeURIComponent(slug)}/`, {
      signal: ctrl.signal,
    });
    if (!r.ok) return [];
    const j = (await r.json()) as { data?: { vulnerability?: RawVuln[] | null } };
    return affecting(version, j.data?.vulnerability);
  } finally {
    clearTimeout(t);
  }
}

// ---------- backups ----------

export type WpBackup = {
  ts: string;
  kind: 'full' | 'update' | 'replace';
  db?: string;
  files?: string;
  kb: number;
  dbKb: number;
  filesKb: number;
};

export function backupsCommand(path: string) {
  checkPath(path);
  const B = `${WP_BACKUPS}/${backupSlug(path)}`;
  return `D=${shq(B)}; [ -d "$D" ] && for f in "$D"/*; do [ -f "$f" ] && printf '%s\\t%s\\n' "$(basename "$f")" "$(du -k "$f" | cut -f1)"; done; echo @@END`;
}

export function parseBackups(out: string): WpBackup[] {
  out = out.replace(/\r/g, '');
  const map = new Map<string, WpBackup>();
  for (const line of out.split('\n')) {
    const m = line.match(
      /^(\d{8}-\d{6})-(full|update|replace)-(db\.sql\.gz|files\.tar\.gz)\t(\d+)$/,
    );
    if (!m) continue;
    const key = `${m[1]}-${m[2]}`;
    const b = map.get(key) ?? {
      ts: m[1],
      kind: m[2] as WpBackup['kind'],
      kb: 0,
      dbKb: 0,
      filesKb: 0,
    };
    if (m[3].startsWith('db')) {
      b.db = `${m[1]}-${m[2]}-${m[3]}`;
      b.dbKb = Number(m[4]);
    } else {
      b.files = `${m[1]}-${m[2]}-${m[3]}`;
      b.filesKb = Number(m[4]);
    }
    b.kb += Number(m[4]);
    map.set(key, b);
  }
  return [...map.values()].sort((a, b) => b.ts.localeCompare(a.ts));
}

/** "20261217-193000" → unix seconds (server local time read as the phone's). */
export const backupTime = (ts: string) => {
  const m = ts.match(/^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)$/);
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() / 1000 : 0;
};

export const backupFile = (path: string, file: string) =>
  `${WP_BACKUPS}/${backupSlug(path)}/${file}`;

export async function backupSite(
  server: Server,
  path: string,
  onProgress?: (j: JobProgress) => void,
) {
  const B = `${WP_BACKUPS}/${backupSlug(path)}`;
  const script = `${wpPrelude(path)}
B=${shq(B)}; TS=$(date +%Y%m%d-%H%M%S)
mkdir -p "$B" && chmod 700 "$B"
echo "==> ${tr('База данных', 'Database')}"
W db export - 2>/dev/null | gzip > "$B/$TS-full-db.sql.gz"
[ -s "$B/$TS-full-db.sql.gz" ] && gzip -t "$B/$TS-full-db.sql.gz" || { rm -f "$B/$TS-full-db.sql.gz"; echo "${tr('Не удалось выгрузить базу', 'Database export failed')}"; exit 1; }
echo "==> ${tr('Файлы (wp-content и wp-config.php)', 'Files (wp-content and wp-config.php)')}"
tar -czf "$B/$TS-full-files.tar.gz" -C "$P" --exclude=wp-content/cache wp-content $( [ -f "$P/wp-config.php" ] && echo wp-config.php ) || { rm -f "$B/$TS-full-"*; exit 1; }
du -h "$B/$TS-full-db.sql.gz" "$B/$TS-full-files.tar.gz" | sed "s#$B/##"`;
  const job = await runJob(
    server,
    tr('WordPress: бэкап', 'WordPress: backup'),
    script,
    onProgress,
    { maxMinutes: 60 },
  );
  signal(job.lines.join('\n'));
  if (job.rc !== 0)
    throw new Error(
      job.lines
        .filter((l) => !l.startsWith('==> '))
        .slice(-4)
        .join('\n') || tr('Бэкап не удался', 'Backup failed'),
    );
  return job;
}

export async function restoreSite(
  server: Server,
  path: string,
  b: WpBackup,
  onProgress?: (j: JobProgress) => void,
) {
  const B = `${WP_BACKUPS}/${backupSlug(path)}`;
  if ((b.db && !/^[\w.-]+$/.test(b.db)) || (b.files && !/^[\w.-]+$/.test(b.files)))
    throw new Error('bad backup');
  const script = `${wpPrelude(path)}
B=${shq(B)}; TS=$(date +%Y%m%d-%H%M%S)
echo "==> ${tr('Страховочный бэкап базы', 'Safety database backup')}"
W db export - 2>/dev/null | gzip > "$B/$TS-update-db.sql.gz"
${
  b.files
    ? `echo "==> ${tr('Файлы', 'Files')}"
tar -tzf "$B/${b.files}" >/dev/null || { echo "${tr('Архив файлов повреждён', 'The files archive is damaged')}"; exit 1; }
${b.kind === 'full' ? 'mv "$P/wp-content" "$P/.sm-old-wp-content-$TS"' : 'for d in plugins themes mu-plugins languages; do [ -d "$P/wp-content/$d" ] && mv "$P/wp-content/$d" "$P/wp-content/.sm-old-$d-$TS"; done'}
if tar -xzf "$B/${b.files}" -C "$P"; then rm -rf "$P/.sm-old-wp-content-$TS" "$P"/wp-content/.sm-old-*-"$TS"; else
  ${b.kind === 'full' ? 'rm -rf "$P/wp-content"; mv "$P/.sm-old-wp-content-$TS" "$P/wp-content"' : 'true'}; echo "${tr('Файлы не распаковались — оставлены прежние', 'Files did not extract — the old ones are kept')}"; exit 1; fi`
    : ''
}
${
  b.db
    ? `echo "==> ${tr('База данных', 'Database')}"
gunzip -c "$B/${b.db}" | W db import - 2>&1 | tail -n 2 || exit 1`
    : ''
}
W cache flush >/dev/null 2>&1
echo __OK__`;
  const job = await runJob(
    server,
    tr('WordPress: восстановление', 'WordPress: restore'),
    script,
    onProgress,
    {
      maxMinutes: 60,
    },
  );
  if (job.rc !== 0 || !job.lines.join('\n').includes('__OK__'))
    throw new Error(
      job.lines
        .filter((l) => !l.startsWith('==> '))
        .slice(-4)
        .join('\n') || tr('Не восстановилось', 'Restore failed'),
    );
  return job;
}

export function deleteBackup(server: Server, path: string, b: WpBackup) {
  const files = [b.db, b.files].filter((f): f is string => !!f && /^[\w.-]+$/.test(f));
  return logged(
    server,
    tr(`WordPress: удалён бэкап ${b.ts}`, `WordPress: deleted backup ${b.ts}`),
    async () => {
      await runShell(server, `rm -f ${files.map((f) => shq(backupFile(path, f))).join(' ')}`, {
        root: true,
      });
    },
  );
}

// ---------- WP-CLI install ----------

const PHP_CLI: PkgSpec = {
  apt: ['php-cli', 'php-mysql'],
  dnf: ['php-cli', 'php-mysqlnd'],
  yum: ['php-cli', 'php-mysqlnd'],
  apk: ['php83', 'php83-phar', 'php83-mysqli', 'php83-mbstring', 'php83-openssl'],
  pacman: 'php',
  zypper: ['php8', 'php8-mysql'],
};

function wpCliInstallLines(p: ServerPlatform | undefined) {
  return `command -v php >/dev/null 2>&1 || { echo "==> PHP"; ${installScript(p, PHP_CLI, { what: 'PHP', epel: true })} || exit 1; }
command -v php >/dev/null 2>&1 || { [ -x /usr/bin/php83 ] && ln -sf /usr/bin/php83 /usr/bin/php; }
if [ ! -x ${WP_CLI} ]; then
  echo "==> WP-CLI"
  curl -fsSL https://raw.githubusercontent.com/wp-cli/builds/gh-pages/phar/wp-cli.phar -o /tmp/sm-wp.phar || exit 1
  S=$(curl -fsSL https://raw.githubusercontent.com/wp-cli/builds/gh-pages/phar/wp-cli.phar.sha512) || exit 1
  echo "$S  /tmp/sm-wp.phar" | sha512sum -c - >/dev/null 2>&1 || { echo "${tr('Контрольная сумма WP-CLI не совпала', 'WP-CLI checksum mismatch')}"; rm -f /tmp/sm-wp.phar; exit 1; }
  php /tmp/sm-wp.phar --info --allow-root >/dev/null || { echo "${tr('WP-CLI не запускается этим PHP', 'WP-CLI does not run on this PHP')}"; exit 1; }
  install -m 755 /tmp/sm-wp.phar ${WP_CLI}; rm -f /tmp/sm-wp.phar
fi`;
}

export async function installWpCli(server: Server, onProgress?: (j: JobProgress) => void) {
  const p = (await ensurePlatform(server)) ?? undefined;
  const job = await runJob(
    server,
    tr('Установка WP-CLI', 'Install WP-CLI'),
    `${wpCliInstallLines(p)}\nphp ${WP_CLI} --version --allow-root`,
    onProgress,
    { maxMinutes: 10 },
  );
  if (job.rc !== 0)
    throw new Error(
      job.lines
        .filter((l) => !l.startsWith('==> '))
        .slice(-4)
        .join('\n') || 'WP-CLI',
    );
  return job;
}

// ---------- site monitoring (agent) ----------

/** Adds the site's URL to the agent's website checks (site_down alerts). */
export async function monitorSite(server: Server, url: string) {
  const list = await runAgent<{ sites: Site[] }>(server, ['sites', 'list'], { root: true });
  const sites = (list.sites ?? []).map((s) => ({
    id: s.id,
    url: s.url,
    ...(s.keyword ? { keyword: s.keyword } : {}),
  }));
  const norm = (u: string) => u.replace(/\/+$/, '').toLowerCase();
  if (sites.some((s) => norm(s.url) === norm(url))) return false;
  const { newSiteId, saveSites } = await import('./sites');
  await saveSites(server, [...sites, { id: newSiteId(), url }]);
  return true;
}

// ---------- new site ----------

export type NewWpOpts = {
  domain: string;
  title: string;
  admin: string;
  email: string;
  locale: 'ru_RU' | 'en_US';
  web: 'nginx' | 'apache' | 'caddy';
  https: boolean;
};

export const PHP_FPM: PkgSpec = {
  apt: [
    'php-fpm',
    'php-mysql',
    'php-curl',
    'php-gd',
    'php-mbstring',
    'php-xml',
    'php-zip',
    'php-intl',
    'php-cli',
    'php-imagick',
  ],
  dnf: [
    'php-fpm',
    'php-mysqlnd',
    'php-gd',
    'php-mbstring',
    'php-xml',
    'php-intl',
    'php-cli',
    'php-opcache',
  ],
  yum: ['php-fpm', 'php-mysqlnd', 'php-gd', 'php-mbstring', 'php-xml', 'php-intl', 'php-cli'],
};
const MARIADB: PkgSpec = { apt: 'mariadb-server', dnf: 'mariadb-server', yum: 'mariadb-server' };
const NGINX: PkgSpec = { apt: 'nginx', dnf: 'nginx', yum: 'nginx' };
const APACHE: PkgSpec = { apt: 'apache2', dnf: 'httpd', yum: 'httpd' };
const CADDY: PkgSpec = { apt: 'caddy', dnf: 'caddy', yum: 'caddy' };

const nginxWp = (d: string) => `server {
    listen 80;
    listen [::]:80;
    server_name ${d};
    root /var/www/${d};
    index index.php index.html;
    client_max_body_size 64m;
    location / { try_files $uri $uri/ /index.php?$args; }
    location ~ \\.php$ {
        include fastcgi_params;
        fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;
        fastcgi_pass unix:__SOCK__;
    }
    location ~ /\\.(ht|git) { deny all; }
    location = /xmlrpc.php { deny all; }
}
`;
const apacheWp = (d: string) => `<VirtualHost *:80>
    ServerName ${d}
    DocumentRoot /var/www/${d}
    <Directory /var/www/${d}>
        AllowOverride All
        Require all granted
    </Directory>
    <FilesMatch \\.php$>
        SetHandler "proxy:unix:__SOCK__|fcgi://localhost"
    </FilesMatch>
</VirtualHost>
`;
const caddyWp = (d: string, https: boolean) => `
${https ? '' : 'http://'}${d} {
    root * /var/www/${d}
    encode gzip
    php_fastcgi unix/__SOCK__
    file_server
    @blocked path /xmlrpc.php /.git/* /wp-config.php
    respond @blocked 403
}
`;

export function newSiteScript(p: ServerPlatform | undefined, o: NewWpOpts) {
  const d = o.domain;
  const db = `wp_${d.replace(/[^a-z0-9]/g, '_')}`.slice(0, 48);
  const url = `${o.https && o.web === 'caddy' ? 'https' : 'http'}://${d}`;
  const web =
    o.web === 'nginx'
      ? `command -v nginx >/dev/null 2>&1 || { echo "==> nginx"; ${installScript(p, NGINX, { what: 'nginx', epel: true })} || exit 1; }
if [ -d /etc/nginx/sites-available ]; then F=/etc/nginx/sites-available/sm-wp-${d}.conf; else F=/etc/nginx/conf.d/sm-wp-${d}.conf; fi
printf %s ${base64Encode(nginxWp(d))} | base64 -d | sed "s#__SOCK__#$SOCK#" > "$F"; MADE_CONF="$F /etc/nginx/sites-enabled/sm-wp-${d}.conf"
[ -d /etc/nginx/sites-enabled ] && ln -sf "$F" /etc/nginx/sites-enabled/
nginx -t 2>&1 | tail -n 2; nginx -t >/dev/null 2>&1 || { rm -f "$F" /etc/nginx/sites-enabled/sm-wp-${d}.conf; echo "${tr('Конфиг nginx не прошёл проверку', 'The nginx config failed the test')}"; exit 1; }
(${svc(p, 'enable-now', 'nginx')}) >/dev/null 2>&1; (${svc(p, 'reload', 'nginx')}) 2>&1`
      : o.web === 'apache'
        ? `command -v apache2 >/dev/null 2>&1 || command -v httpd >/dev/null 2>&1 || { echo "==> Apache"; ${installScript(p, APACHE, { what: 'Apache', epel: true })} || exit 1; }
if [ -d /etc/apache2/sites-available ]; then F=/etc/apache2/sites-available/sm-wp-${d}.conf; CTL=apache2ctl; SV=apache2; else F=/etc/httpd/conf.d/sm-wp-${d}.conf; CTL=apachectl; SV=httpd; fi
printf %s ${base64Encode(apacheWp(d))} | base64 -d | sed "s#__SOCK__#$SOCK#" > "$F"; MADE_CONF="$F /etc/apache2/sites-enabled/sm-wp-${d}.conf"
command -v a2enmod >/dev/null 2>&1 && { a2enmod -q proxy_fcgi setenvif rewrite >/dev/null 2>&1; a2ensite -q sm-wp-${d} >/dev/null 2>&1; }
$CTL configtest 2>&1 | tail -n 2; $CTL configtest >/dev/null 2>&1 || { rm -f "$F"; echo "${tr('Конфиг Apache не прошёл проверку', 'The Apache config failed the test')}"; exit 1; }
systemctl enable --now $SV >/dev/null 2>&1; systemctl reload $SV 2>&1`
        : `command -v caddy >/dev/null 2>&1 || { echo "==> Caddy"; ${installScript(p, CADDY, { what: 'Caddy', epel: true })} || exit 1; }
C=/etc/caddy/Caddyfile; [ -f "$C" ] || { mkdir -p /etc/caddy; touch "$C"; }
grep -qE "^${d.replace(/\./g, '\\.')}[[:space:]]*\\{" "$C" && { echo "${tr('Домен уже есть в Caddyfile', 'The domain is already in the Caddyfile')}"; exit 1; }
cp "$C" "$C.sm-bak"; printf %s ${base64Encode(caddyWp(d, o.https))} | base64 -d | sed "s#__SOCK__#$SOCK#" >> "$C"
caddy validate --config "$C" --adapter caddyfile >/dev/null 2>&1 || { mv "$C.sm-bak" "$C"; echo "${tr('Caddyfile не прошёл проверку', 'The Caddyfile failed validation')}"; exit 1; }
usermod -aG "$WU" caddy 2>/dev/null; systemctl enable --now caddy >/dev/null 2>&1; systemctl reload caddy 2>&1`;
  return `export LC_ALL=C HOME="\${HOME:-/root}"
D=${shq(d)}; P=/var/www/$D; DB=${db}
command -v apt-get >/dev/null 2>&1 || command -v dnf >/dev/null 2>&1 || command -v yum >/dev/null 2>&1 || { echo "${tr('Новый сайт WordPress умеем ставить на Debian/Ubuntu и RHEL-подобные системы', 'A new WordPress site can be set up on Debian/Ubuntu and RHEL-like systems')}"; exit 1; }
[ -e "$P/wp-config.php" ] && { echo "${tr('В /var/www/$D уже есть сайт', 'There is already a site in /var/www/$D')}"; exit 1; }
# Anything this run created is removed if it fails halfway, so a retry starts clean.
MADE_DB=0; MADE_DIR=0; MADE_CONF=""
sm_undo() {
  rc=$?
  [ $rc = 0 ] && return
  echo "==> ${tr('Откатываю незавершённую установку', 'Rolling back the unfinished install')}"
  if [ $MADE_DB = 1 ]; then M=$(command -v mariadb || command -v mysql); $M -e "DROP DATABASE IF EXISTS \\\`$DB\\\`; DROP USER IF EXISTS '$DB'@'localhost';" 2>/dev/null; fi
  [ $MADE_DIR = 1 ] && [ -n "$D" ] && rm -rf "/var/www/$D"
  [ -n "$MADE_CONF" ] && rm -f $MADE_CONF
  exit $rc
}
trap sm_undo EXIT
# Leftovers of an earlier failed run (folder without wp-config.php): start over.
if [ -d "$P" ] && [ ! -e "$P/wp-config.php" ]; then
  if [ -z "$(ls -A "$P")" ] || { [ -f "$P/wp-includes/version.php" ] && [ -z "$(find "$P/wp-content/uploads" -type f 2>/dev/null | head -n 1)" ]; }; then rm -rf "$P"
  else echo "${tr('В /var/www/$D уже лежат другие файлы — не трогаю. Уберите их или выберите другой домен.', '/var/www/$D already holds other files — leaving them. Remove them or pick another domain.')}"; exit 1; fi
fi
echo "==> PHP-FPM"
ls /run/php/php*-fpm.sock /run/php-fpm/www.sock >/dev/null 2>&1 || { ${installScript(p, PHP_FPM, { what: 'PHP-FPM', epel: true })} || exit 1; }
for s in $(systemctl list-unit-files 'php*-fpm.service' --no-legend 2>/dev/null | awk '{print $1}'); do systemctl enable --now "$s" >/dev/null 2>&1; done
sleep 1
SOCK=$(ls /run/php/php*-fpm.sock /run/php-fpm/www.sock 2>/dev/null | sort -V | tail -n 1)
[ -S "$SOCK" ] || { echo "${tr('Не нашёл сокет PHP-FPM', 'PHP-FPM socket not found')}"; exit 1; }
# ZipArchive: WP-CLI unpacks the localized build with it, WordPress installs plugins with it.
if command -v php >/dev/null 2>&1 && ! php -m 2>/dev/null | grep -qi '^zip$'; then
  echo "==> ${tr('PHP-модуль zip', 'PHP zip module')}"
  V=$(php -r 'echo PHP_MAJOR_VERSION.".".PHP_MINOR_VERSION;' 2>/dev/null)
  if command -v apt-get >/dev/null 2>&1; then DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "php$V-zip" >/dev/null 2>&1 || DEBIAN_FRONTEND=noninteractive apt-get install -y -qq php-zip >/dev/null 2>&1
  else PM=$(command -v dnf || command -v yum); $PM install -y -q php-pecl-zip >/dev/null 2>&1 || $PM install -y -q php-zip >/dev/null 2>&1; fi
  php -m 2>/dev/null | grep -qi '^zip$' && for s in $(systemctl list-units 'php*-fpm.service' --no-legend 2>/dev/null | awk '{print $1}'); do systemctl restart "$s" >/dev/null 2>&1; done
  php -m 2>/dev/null | grep -qi '^zip$' || echo "${tr('Модуль zip не поставился — распакую архив через tar', 'The zip module did not install — will unpack with tar')}"
fi
# mysqli: WP-CLI (config create, core install) and the site both need it. PHP that was
# already on the server (a panel, several versions) may lack it for the version in use.
FV=$(echo "$SOCK" | sed -n 's#.*/php\\([0-9][0-9.]*\\)-fpm\\.sock$#\\1#p')
if command -v php >/dev/null 2>&1 && ! php -m 2>/dev/null | grep -qi '^mysqli$' || { [ -n "$FV" ] && [ -d "/etc/php/$FV" ] && [ ! -e "/etc/php/$FV/mods-available/mysqli.ini" ]; }; then
  echo "==> ${tr('PHP-модуль mysqli', 'PHP mysqli module')}"
  V=$(php -r 'echo PHP_MAJOR_VERSION.".".PHP_MINOR_VERSION;' 2>/dev/null)
  if command -v apt-get >/dev/null 2>&1; then
    for v in $(printf '%s\\n' "$V" "$FV" | sort -u); do [ -n "$v" ] && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "php$v-mysql" >/dev/null 2>&1; done
    php -m 2>/dev/null | grep -qi '^mysqli$' || DEBIAN_FRONTEND=noninteractive apt-get install -y -qq php-mysql >/dev/null 2>&1
  else PM=$(command -v dnf || command -v yum); $PM install -y -q php-mysqlnd >/dev/null 2>&1; fi
  for s in $(systemctl list-units 'php*-fpm.service' --no-legend 2>/dev/null | awk '{print $1}'); do systemctl restart "$s" >/dev/null 2>&1; done
  php -m 2>/dev/null | grep -qi '^mysqli$' || { echo "${tr('В PHP нет модуля mysqli, и он не поставился — без него WordPress не работает с базой', 'PHP has no mysqli module and it did not install — WordPress cannot reach its database without it')}"; exit 1; }
fi
${wpCliInstallLines(p)}
echo "==> ${tr('База данных', 'Database')}"
if ! command -v mysql >/dev/null 2>&1 && ! command -v mariadb >/dev/null 2>&1; then ${installScript(p, MARIADB, { what: 'MariaDB', epel: true })} || exit 1; fi
systemctl enable --now mariadb >/dev/null 2>&1 || systemctl enable --now mysql >/dev/null 2>&1
M=$(command -v mariadb || command -v mysql)
$M -e 'SELECT 1' >/dev/null 2>&1 || { echo "${tr('Нет доступа к MySQL от root (нужен вход через сокет)', 'No root access to MySQL (socket login needed)')}"; exit 1; }
if $M -N -e "SHOW DATABASES LIKE '$DB'" | grep -q .; then
  # Left by an earlier failed run when it holds no tables; a real site's database is never touched.
  if [ -z "$($M -N -e "SHOW TABLES FROM \\\`$DB\\\`" 2>/dev/null)" ]; then $M -e "DROP DATABASE \\\`$DB\\\`; DROP USER IF EXISTS '$DB'@'localhost';"
  else echo "${tr('База $DB уже существует и в ней есть таблицы — не трогаю', 'Database $DB already exists and has tables — leaving it alone')}"; exit 1; fi
fi
$M -N -e "SELECT 1 FROM mysql.user WHERE user='$DB'" 2>/dev/null | grep -q . && $M -e "DROP USER IF EXISTS '$DB'@'localhost';"
DBP=$(head -c 24 /dev/urandom | base64 | tr -d '/+=\\n' | cut -c1-24)
$M -e "CREATE DATABASE \\\`$DB\\\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci; CREATE USER '$DB'@'localhost' IDENTIFIED BY '$DBP'; GRANT ALL PRIVILEGES ON \\\`$DB\\\`.* TO '$DB'@'localhost'; FLUSH PRIVILEGES;" || exit 1
MADE_DB=1
echo "==> WordPress"
WU=www-data; id -u www-data >/dev/null 2>&1 || { id -u nginx >/dev/null 2>&1 && WU=nginx; } || WU=apache; id -u "$WU" >/dev/null 2>&1 || WU=apache
${o.web === 'apache' ? 'id -u apache >/dev/null 2>&1 && ! id -u www-data >/dev/null 2>&1 && WU=apache' : ''}
mkdir -p "$P" && chown "$WU:$WU" "$P" && MADE_DIR=1
AS() { runuser -u "$WU" -- env HOME=/tmp WP_CLI_CACHE_DIR=/tmp/wp-cli-$WU php ${WP_CLI} --path="$P" "$@"; }
AS core download --locale=${o.locale} 2>&1 | tail -n 2
# WP-CLI couldn't fetch or unpack it (no PHP zip/phar, /tmp limits): the official tarball with tar.
if [ ! -f "$P/wp-includes/version.php" ]; then
  echo "==> ${tr('Скачиваю архив WordPress напрямую', 'Downloading the WordPress archive directly')}"
  U=${o.locale === 'ru_RU' ? 'https://ru.wordpress.org/latest-ru_RU.tar.gz' : 'https://wordpress.org/latest.tar.gz'}
  T=$(mktemp -d)
  if command -v curl >/dev/null 2>&1; then curl -fsSL -o "$T/wp.tgz" "$U"; else wget -qO "$T/wp.tgz" "$U"; fi || { rm -rf "$T"; echo "${tr('Не скачался WordPress — проверьте интернет на сервере', 'WordPress did not download — check the server’s internet access')}"; exit 1; }
  command -v tar >/dev/null 2>&1 || ${installScript(p, { apt: 'tar', dnf: 'tar', yum: 'tar' }, { what: 'tar' })}
  tar -xzf "$T/wp.tgz" -C "$T" 2>&1 | tail -n 2
  [ -f "$T/wordpress/wp-includes/version.php" ] || { rm -rf "$T"; echo "${tr('Архив WordPress не распаковался', 'The WordPress archive did not unpack')}"; exit 1; }
  cp -a "$T/wordpress/." "$P/" && chown -R "$WU:$WU" "$P"; rm -rf "$T"
fi
[ -f "$P/wp-includes/version.php" ] || { echo "${tr('Файлы WordPress не появились в папке сайта', 'WordPress files did not appear in the site folder')}"; exit 1; }
# --prompt echoes the whole command with the password: that line never reaches the log.
printf '%s' "$DBP" | AS config create --dbname="$DB" --dbuser="$DB" --dbhost=localhost --prompt=dbpass > /tmp/sm-wpcfg.$$ 2>&1
# Its own connection test can fail where WordPress would connect fine (no mysql client
# binary, socket path): the database was just checked, so try once more without it.
[ -f "$P/wp-config.php" ] || printf '%s' "$DBP" | AS config create --dbname="$DB" --dbuser="$DB" --dbhost=localhost --skip-check --prompt=dbpass >> /tmp/sm-wpcfg.$$ 2>&1
grep -v -e '--dbpass=' /tmp/sm-wpcfg.$$ | grep -v '^[[:space:]]*$' | tail -n 4; rm -f /tmp/sm-wpcfg.$$
[ -f "$P/wp-config.php" ] || { echo "wp-config.php ${tr('не создан', 'was not created')}"; exit 1; }
chmod 640 "$P/wp-config.php"
PASS=$(head -c 24 /dev/urandom | base64 | tr -d '/+=\\n' | cut -c1-20)
printf '%s' "$PASS" | AS core install --url=${shq(url)} --title=${shq(o.title)} --admin_user=${shq(o.admin)} --admin_email=${shq(o.email)} --prompt=admin_password --skip-email 2>&1 | tail -n 2
AS core is-installed || { echo "${tr('WordPress не установился', 'WordPress did not install')}"; exit 1; }
AS rewrite structure '/%postname%/' >/dev/null 2>&1
echo "==> ${tr('Веб-сервер', 'Web server')}: ${o.web}"
${web}
echo "__PATH__$P"
echo "__PASS__$PASS"`;
}

export type NewWpResult = { path: string; password: string; url: string; httpsError?: string };

export async function createWpSite(
  server: Server,
  o: NewWpOpts,
  onProgress?: (j: JobProgress) => void,
): Promise<NewWpResult> {
  const domain = o.domain.trim().toLowerCase();
  if (!validDomain(domain)) throw new Error(tr('Проверьте домен', 'Check the domain'));
  if (!validLogin(o.admin))
    throw new Error(tr('Логин: латиница, цифры, . _ - @', 'Login: Latin letters, digits, . _ - @'));
  if (!validEmail(o.email)) throw new Error(tr('Проверьте email', 'Check the email'));
  if (!o.title.trim() || o.title.length > 100 || /[\n\r]/.test(o.title))
    throw new Error(tr('Укажите название', 'Enter a title'));
  const p = (await ensurePlatform(server)) ?? undefined;
  // HTTPS only when the domain already points here: otherwise Let's Encrypt fails (and counts
  // the failure against its rate limit), and Caddy would force https with no certificate.
  const dns = o.https ? await pointsHere(server, domain) : null;
  const noDns =
    dns === false
      ? tr(
          'домен ещё не указывает на этот сервер — сайт работает по http. Когда DNS обновится, включите HTTPS на экране сайта.',
          'the domain doesn’t point to this server yet — the site runs over http. Once DNS updates, turn on HTTPS on the site screen.',
        )
      : undefined;
  const opts = { ...o, domain, title: o.title.trim(), https: o.https && dns !== false };
  const job = await runJob(
    server,
    tr(`WordPress ${domain}`, `WordPress ${domain}`),
    newSiteScript(p, opts),
    onProgress,
    {
      maxMinutes: 30,
    },
  );
  const text = job.lines.join('\n');
  const path = text.match(/__PATH__(\S+)/)?.[1];
  const password = text.match(/__PASS__(\S+)/)?.[1];
  if (job.rc !== 0 || !path || !password)
    throw new Error(
      job.lines
        .filter((l) => !l.startsWith('==> ') && !l.startsWith('__'))
        .slice(-6)
        .join('\n') || tr('Сайт не создан', 'The site was not created'),
    );
  const url = `${opts.https && o.web === 'caddy' ? 'https' : 'http'}://${domain}`;
  if (noDns) return { path, password, url, httpsError: noDns };
  if (!opts.https || o.web === 'caddy') return { path, password, url };
  // The site already works over http; a failed certificate leaves it exactly that way.
  try {
    return { path, password, url: await enableWpHttps(server, path, domain, o.web, o.email) };
  } catch (e) {
    return { path, password, url, httpsError: e instanceof Error ? e.message : String(e) };
  }
}

/** true: the domain's A/AAAA records lead to this server; false: they don't (or none); null: can't tell. */
export async function pointsHere(server: Server, domain: string): Promise<boolean | null> {
  try {
    const ips = await serverIps(server, (await runShell(server, IPS_COMMAND)).stdout);
    const v = await lookup(domain, ips);
    if (v.failed) return null;
    if (!v.a.length && !v.aaaa.length) return false;
    return v.here;
  } catch {
    return null;
  }
}

/**
 * Let's Encrypt for a WordPress site on nginx/Apache, then home/siteurl → https
 * (without that WordPress keeps redirecting to http). Nothing changes if the
 * certificate fails: certbot only edits the vhost after it got one.
 */
export async function enableWpHttps(
  server: Server,
  path: string,
  domain: string,
  web: 'nginx' | 'apache',
  email?: string,
) {
  if (!validDomain(domain)) throw new Error(tr('Проверьте домен', 'Check the domain'));
  if ((await pointsHere(server, domain)) === false)
    throw new Error(
      tr(
        `${domain} ещё не указывает на этот сервер. Проверьте A-запись у DNS-провайдера и повторите позже.`,
        `${domain} doesn’t point to this server yet. Check the A record at your DNS provider and try later.`,
      ),
    );
  await installCertbot(server, null, web);
  await issueCert(server, { domains: [domain], email: email ?? '', plugin: web, redirect: true });
  const url = `https://${domain}`;
  await setWpUrl(server, path, url);
  return url;
}

/** WordPress home and siteurl (the address it builds links and redirects with). */
export async function setWpUrl(server: Server, path: string, url: string) {
  if (!/^https?:\/\/[A-Za-z0-9.-]+$/.test(url)) throw new Error('bad url');
  await runShell(
    server,
    `${wpPrelude(path)}\nW option update home ${shq(url)} >/dev/null; W option update siteurl ${shq(url)} >/dev/null`,
    { root: true },
  );
}

// ---------- removal ----------

/** Removes WP-CLI (our /usr/local/bin/wp) and its cache. Sites are untouched. */
export function uninstallWpCli(server: Server) {
  return logged(server, tr('WP-CLI удалён', 'WP-CLI removed'), async () => {
    const r = await runShell(
      server,
      `rm -f ${WP_CLI}; rm -rf /root/.wp-cli /tmp/wp-cli-*
command -v wp >/dev/null 2>&1 && { echo "${tr('Остался', 'Still present:')} $(command -v wp)"; exit 1; }
echo __RM_OK__`,
      { root: true },
    );
    if (!r.stdout.includes('__RM_OK__')) throw new Error(r.stdout.trim().split('\n').pop() || 'wp');
  });
}

export type WpRemoval = {
  /** Values read from wp-config.php; db is dropped only if requested. */
  dbName: string;
  dbUser: string;
  dbHost: string;
  vhosts: string[];
};

/** What removing a site touches: its database and the web server configs that point at it. */
export const removalInfoCommand = (path: string) => {
  if (!validWpPath(path)) throw new Error('bad path');
  return String.raw`P=${shq(path)}; CFG="$P/wp-config.php"; [ -f "$CFG" ] || CFG="$(dirname "$P")/wp-config.php"
v() { grep -oE "define\( *['\"]$1['\"] *, *['\"][^'\"]*" "$CFG" | head -n 1 | sed -E "s/.*['\"]//"; }
echo "db=$(v DB_NAME)"; echo "user=$(v DB_USER)"; echo "host=$(v DB_HOST)"
for f in /etc/nginx/sites-available/* /etc/nginx/conf.d/*.conf /etc/nginx/http.d/*.conf /etc/apache2/sites-available/*.conf /etc/httpd/conf.d/*.conf; do
  [ -f "$f" ] || continue
  awk -v p="$P" '($1=="root"||$1=="DocumentRoot"){v=$2; gsub(/[";]/,"",v); sub(/\/$/,"",v); if (v==p) {f=1}} END{exit !f}' "$f" && echo "vhost=$f"
done
[ -f /etc/caddy/Caddyfile ] && awk -v p="$P" '$1=="root"{v=$NF; sub(/\/$/,"",v); if (v==p) f=1} END{exit !f}' /etc/caddy/Caddyfile && echo "vhost=/etc/caddy/Caddyfile"
echo __INFO_OK__`;
};

export function parseRemovalInfo(out: string): WpRemoval {
  if (!out.includes('__INFO_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server did not answer'));
  const get = (k: string) => out.match(new RegExp(`^${k}=(.*)$`, 'm'))?.[1]?.trim() ?? '';
  return {
    dbName: get('db'),
    dbUser: get('user'),
    dbHost: get('host'),
    vhosts: [...out.matchAll(/^vhost=(.+)$/gm)].map((m) => m[1].trim()),
  };
}

const RE_DB_ID = /^[A-Za-z0-9_$-]{1,64}$/;

/**
 * Removes a WordPress site: a final backup first (unless skipped), then the
 * web server config, the files and (optionally) the database and its user.
 */
export async function removeSite(
  server: Server,
  path: string,
  o: { info: WpRemoval; dropDb: boolean; backup: boolean },
  onProgress?: (j: JobProgress) => void,
) {
  if (!validWpPath(path) || /^\/(var\/www|srv|home|opt|root|usr\/share\/nginx)?\/?$/.test(path))
    throw new Error(tr('Эту папку удалять нельзя', 'This folder cannot be removed'));
  const local = !o.info.dbHost || /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(o.info.dbHost);
  if (o.dropDb && (!local || !RE_DB_ID.test(o.info.dbName) || !RE_DB_ID.test(o.info.dbUser)))
    throw new Error(
      tr(
        'База не на этом сервере — её удалять не буду',
        'The database is not on this server — not dropping it',
      ),
    );
  const slug = backupSlug(path);
  const vhostLines = o.info.vhosts
    .filter((f) => /^\/etc\/[A-Za-z0-9._\-/]+$/.test(f) && f !== '/etc/caddy/Caddyfile')
    .map(
      (f) =>
        `rm -f ${shq(f)} "/etc/nginx/sites-enabled/$(basename ${shq(f)})" "/etc/apache2/sites-enabled/$(basename ${shq(f)})"`,
    );
  const script = `${wpPrelude(path)}
set -e
${
  o.backup
    ? `echo "==> ${tr('Последний бэкап', 'Final backup')}"
B=${WP_BACKUPS}/${slug}; mkdir -p "$B"; chmod 700 ${WP_BACKUPS} "$B"; TS=$(date +%Y%m%d-%H%M%S)
W db export - 2>/dev/null | gzip > "$B/$TS-full-db.sql.gz" || true
tar -czf "$B/$TS-full-files.tar.gz" -C "$P" . 2>/dev/null || tar -czf "$B/$TS-full-files.tar.gz" -C "$P" --ignore-failed-read . || true
[ -f "$CFG" ] && [ "$CFG" != "$P/wp-config.php" ] && cp "$CFG" "$B/$TS-wp-config.php"
echo "${tr('Бэкап', 'Backup')}: $B"`
    : ''
}
${
  o.dropDb
    ? `echo "==> ${tr('База данных', 'Database')}"
M=$(command -v mariadb || command -v mysql)
"$M" -e ${shq(`DROP DATABASE IF EXISTS \`${o.info.dbName}\`; DROP USER IF EXISTS '${o.info.dbUser}'@'localhost'; DROP USER IF EXISTS '${o.info.dbUser}'@'127.0.0.1'; FLUSH PRIVILEGES;`)}`
    : ''
}
echo "==> ${tr('Настройки веб-сервера', 'Web server config')}"
${vhostLines.join('\n') || 'true'}
${
  o.info.vhosts.includes('/etc/caddy/Caddyfile')
    ? String.raw`C=/etc/caddy/Caddyfile; cp "$C" "$C.sm-bak"
awk -v p="$P" 'function flush(){ if (!drop) printf "%s", buf; buf=""; drop=0 }
  inb==0 && /\{[[:space:]]*$/ && $0 !~ /^[[:space:]]/ { flush(); inb=1 }
  { buf = buf $0 "\n" }
  inb && $1=="root" { v=$NF; sub(/\/$/,"",v); if (v==p) drop=1 }
  inb && /^}/ { inb=0; flush() }
  END { flush() }' "$C.sm-bak" > "$C"
if caddy validate --config "$C" --adapter caddyfile >/dev/null 2>&1; then systemctl reload caddy 2>/dev/null || caddy reload --config "$C" --adapter caddyfile >/dev/null 2>&1 || true
else cat "$C.sm-bak" > "$C"; echo "${tr('Caddyfile после правки не прошёл проверку — оставлен прежний, уберите блок сайта вручную', 'The edited Caddyfile failed validation — kept the old one, remove the site block by hand')}"; fi`
    : ''
}
if command -v nginx >/dev/null 2>&1; then nginx -t >/dev/null 2>&1 && (systemctl reload nginx 2>/dev/null || nginx -s reload) || true; fi
for s in apache2 httpd; do systemctl reload $s 2>/dev/null && break; done || true
echo "==> ${tr('Файлы', 'Files')}"
rm -rf --one-file-system "$P"
if [ "$CFG" != "$P/wp-config.php" ]; then rm -f "$CFG"; fi
echo "${tr('Сайт удалён', 'Site removed')}"`;
  const job = await runJob(
    server,
    tr('Удаление сайта WordPress', 'Remove WordPress site'),
    script,
    onProgress,
    {
      maxMinutes: 30,
    },
  );
  if (job.rc !== 0)
    throw new Error(
      job.lines
        .filter((l) => !l.startsWith('==> '))
        .slice(-4)
        .join('\n') || tr('Удалить не получилось', 'Removal failed'),
    );
  return job;
}
