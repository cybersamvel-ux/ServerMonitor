/**
 * What the app can do inside each hosting panel, through the panel's own CLI
 * (so the panel keeps track of everything): lists of sites, databases, mail,
 * certificates, users and backups, a few safe actions, and logging into the
 * panel's web UI with a one-time link where the panel offers one.
 *
 * Every adapter talks to one panel; the screens are generic and render the
 * sections an adapter declares. Commands that change something go through
 * `logged` so they show up in the action log.
 */
import { logged } from './action-log';
import { base64Encode, runShell, shq } from './agent';
import { tr } from './i18n';
import type { Panel, PanelId } from './panels';
import type { Server } from './servers';

export type Field = {
  key: string;
  label: string;
  placeholder?: string;
  secret?: boolean;
  optional?: boolean;
  initial?: string;
};

export type ItemAction = {
  label: string;
  destructive?: boolean;
  /** Asked before running. */
  confirm?: string;
  /** Asked for before running (shown as a small form). */
  fields?: Field[];
  run?: (server: Server, values: Record<string, string>) => Promise<string | void>;
  /** Opens a panel page through the tunnel instead (cPanel account login). */
  login?: (server: Server) => Promise<LoginResult>;
  /** Shows text (logs, a report) on the screen instead of running anything. */
  view?: (server: Server) => Promise<string>;
};

export type PanelItem = {
  id: string;
  title: string;
  subtitle?: string;
  tone?: 'ok' | 'warn' | 'bad';
  actions?: ItemAction[];
};

export type PanelSection = {
  key: string;
  title: string;
  icon: { ios: string; android: string; web: string };
  color: string;
  footer?: string;
  load: (server: Server) => Promise<PanelItem[]>;
  add?: {
    label: string;
    fields: Field[];
    run: (server: Server, v: Record<string, string>) => Promise<string | void>;
  };
};

/** Where to go to log in: a path on the panel's port (one-time link), or text to show. */
export type LoginResult = { path: string; port?: number; https?: boolean } | { info: string };

export type Adapter = {
  sections: PanelSection[];
  /** One-time login, when the panel has one. */
  login?: (server: Server, panel: Panel) => Promise<LoginResult>;
  loginNote?: string;
  /** Extra overview lines: license, edition. */
  about?: (server: Server) => Promise<string[]>;
};

// ---------- helpers ----------

const ICON = {
  sites: { ios: 'globe', android: 'language', web: 'language' },
  db: { ios: 'cylinder.split.1x2.fill', android: 'database', web: 'database' },
  ssl: { ios: 'lock.shield.fill', android: 'lock', web: 'lock' },
  mail: { ios: 'envelope.fill', android: 'mail', web: 'mail' },
  users: { ios: 'person.2.fill', android: 'group', web: 'group' },
  backup: { ios: 'archivebox.fill', android: 'inventory_2', web: 'inventory_2' },
  cron: { ios: 'clock.fill', android: 'schedule', web: 'schedule' },
};

/** Runs as root, fails with the command's own last lines. */
export async function sh(server: Server, cmd: string): Promise<string> {
  const r = await runShell(server, `${cmd}\necho "__RC__$?"`, { root: true });
  const out = r.stdout.replace(/\r/g, '');
  const rc = Number(out.match(/__RC__(\d+)\s*$/)?.[1] ?? 1);
  const text = out.replace(/__RC__\d+\s*$/, '').trim();
  if (rc !== 0 && /Plesk is not configured/.test(text + r.stderr))
    throw new Error(
      tr(
        'Plesk ещё не настроен. Нажмите «Войти без пароля» на экране панели и пройдите первичную настройку: пароль администратора, e-mail и лицензия.',
        'Plesk isn’t set up yet. Tap “Log in without a password” on the panel screen and finish the first-run setup: admin password, e-mail and license.',
      ),
    );
  if (rc !== 0)
    throw new Error(
      (text + '\n' + r.stderr)
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(-4)
        .join('\n') || tr('Команда панели не выполнилась', 'The panel command failed'),
    );
  return text;
}

/** A value travels base64-encoded into a shell variable: no quoting, not in the app's command text. */
const secretVar = (name: string, value: string) =>
  `${name}=$(printf %s ${base64Encode(value)} | base64 -d)`;

const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/i;
const LOGIN = /^[a-z_][a-z0-9_.-]{0,31}$/i;
const DBNAME = /^[a-zA-Z0-9_]{1,64}$/;
const EMAIL = /^[^\s@'"]+@[^\s@'"]+\.[^\s@'"]+$/;

/**
 * Runs a command, keeps its exit status, and shows only a few lines: the last ones,
 * or on failure the lines that say why (CLIs often print their usage after the error).
 */
export const tailed = (cmd: string, n = 4) =>
  `out=$(${cmd} 2>&1); rc=$?
if [ $rc -ne 0 ] && printf '%s\n' "$out" | grep -qiE 'fail|error|already|cannot|invalid|not found|does not'; then
  printf '%s\n' "$out" | grep -iE 'fail|error|already|cannot|invalid|not found|does not' | grep -v '^ *\\[' | head -n ${n}
else printf '%s\n' "$out" | tail -n ${n}; fi
(exit $rc)`;

function need(ok: boolean, what: string) {
  if (!ok) throw new Error(tr(`Проверьте поле: ${what}`, `Check the field: ${what}`));
}

const F = {
  domain: { key: 'domain', label: tr('Домен', 'Domain'), placeholder: 'example.com' },
  owner: (initial: string) => ({
    key: 'owner',
    label: tr('Владелец (пользователь панели)', 'Owner (panel user)'),
    initial,
  }),
  email: { key: 'email', label: 'E-mail', placeholder: 'admin@example.com' },
  password: { key: 'password', label: tr('Пароль', 'Password'), secret: true },
};

export const join = (...parts: (string | number | null | undefined | false)[]) =>
  parts.filter(Boolean).join(' · ');

/** A text table (FastPanel, Plesk): header + rows, split on | or runs of spaces. */
export function parseTable(text: string): Record<string, string>[] {
  const lines = text
    .split('\n')
    .map((l) => l.replace(/\s+$/, ''))
    .filter((l) => l.trim() && !/^[\s+\-=|]+$/.test(l));
  if (lines.length < 2) return [];
  const split = (l: string) =>
    l.includes('|')
      ? l
          .split('|')
          .map((c) => c.trim())
          .filter((c, i, a) => c || (i > 0 && i < a.length - 1))
      : l.trim().split(/\s{2,}|\t/);
  const head = split(lines[0]).map((h) => h.toLowerCase());
  return lines.slice(1).map((l) => {
    const cells = split(l);
    const row: Record<string, string> = {};
    head.forEach((h, i) => (row[h] = cells[i] ?? ''));
    return row;
  });
}

const pick = (row: Record<string, string>, re: RegExp) =>
  Object.entries(row).find(([k]) => re.test(k))?.[1] ?? '';

/** A table row as an item: the name-like column as the title, the rest below. */
function rowItem(row: Record<string, string>, nameRe: RegExp): PanelItem {
  const title = pick(row, nameRe) || Object.values(row)[0] || '?';
  return {
    id: title,
    title,
    subtitle: Object.entries(row)
      .filter(([k, v]) => v && v !== title && !/^id$/i.test(k))
      .map(([k, v]) => `${k}: ${v}`)
      .join(' · '),
  };
}

// ---------- ISPmanager (mgrctl) ----------

const MGR = '/usr/local/mgr5/sbin/mgrctl -m ispmgr';

type Elem = Record<string, string>;

/** mgrctl -o json: values come either plain or wrapped as {"$": "…"}. */
export function mgrElems(stdout: string): Elem[] {
  let doc: unknown;
  try {
    doc = JSON.parse(stdout);
  } catch {
    // Text output: one element per line, key=value tokens.
    return stdout
      .split('\n')
      .filter((l) => l.includes('='))
      .map((l) => {
        const e: Elem = {};
        for (const m of l.matchAll(/(\w[\w.]*)=((?:(?! \w[\w.]*=).)*)/g)) e[m[1]] = m[2].trim();
        return e;
      });
  }
  const val = (v: unknown): string =>
    v == null
      ? ''
      : typeof v === 'object'
        ? val((v as Record<string, unknown>).$ ?? (v as Record<string, unknown>).v ?? '')
        : String(v);
  const root = (doc as { doc?: Record<string, unknown> })?.doc ?? (doc as Record<string, unknown>);
  const err = root?.error as unknown;
  if (err) {
    const e = err as Record<string, unknown>;
    throw new Error(
      val(e.msg) || val(e) || val(e.$object) || tr('Ошибка ISPmanager', 'ISPmanager error'),
    );
  }
  const elems = (root?.elem ?? []) as unknown;
  const list = Array.isArray(elems) ? elems : [elems];
  return list
    .filter((x) => x && typeof x === 'object')
    .map((x) => {
      const e: Elem = {};
      for (const [k, v] of Object.entries(x as Record<string, unknown>)) e[k] = val(v);
      return e;
    });
}

async function mgr(server: Server, func: string, args: string[] = [], env: string[] = []) {
  const out = await sh(
    server,
    `${env.join('; ')}${env.length ? '; ' : ''}${MGR} -o json ${func} ${args.join(' ')}`,
  );
  return mgrElems(out);
}

const arg = (k: string, v: string) => `${k}=${shq(v)}`;

const ispmanager: Adapter = {
  loginNote: tr(
    'Вход по одноразовой ссылке под root, без пароля. Ссылка срабатывает один раз.',
    'Logs in as root with a one-time link, no password. The link works once.',
  ),
  login: async (server, panel) => {
    const out = await sh(
      server,
      `K=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \\n')\n${MGR} session.newkey username=root key="$K" >/dev/null && echo "key=$K"`,
    );
    const key = out.match(/key=([0-9a-f]{32,})/)?.[1];
    if (!key) throw new Error(tr('Панель не выдала ключ входа', 'The panel gave no login key'));
    return { path: `${panel.path}?func=auth&username=root&key=${key}&checkcookie=no` };
  },
  about: async (server) => {
    const e = (await mgr(server, 'license.info').catch(() => []))[0] ?? {};
    return Object.entries(e)
      .filter(([k, v]) => v && /panel_info|core_info|expire|lic|status|name/i.test(k))
      .slice(0, 6)
      .map(([k, v]) => `${k}: ${v}`);
  },
  sections: [
    {
      key: 'sites',
      title: tr('Сайты (WWW-домены)', 'Sites (WWW domains)'),
      icon: ICON.sites,
      color: '#5856D6',
      load: async (s) =>
        (await mgr(s, 'webdomain')).map((e) => ({
          id: e.name,
          title: e.name,
          subtitle: join(e.owner, e.php || e.php_mode, e.docroot),
          tone: e.active === 'off' || e.suspended === 'on' ? 'warn' : undefined,
          actions: [
            {
              label: tr("Выпустить Let's Encrypt", "Issue Let's Encrypt"),
              fields: [{ ...F.email, initial: `admin@${e.name}` }],
              run: async (srv, v) => {
                need(EMAIL.test(v.email), 'e-mail');
                await logged(
                  srv,
                  tr(`ISPmanager: сертификат ${e.name}`, `ISPmanager: certificate ${e.name}`),
                  () =>
                    mgr(srv, 'letsencrypt.generate', [
                      arg('domain_name', e.name),
                      arg('domain', `${e.name} www.${e.name}`),
                      arg('email', v.email),
                      arg('crtname', `${e.name}_le`),
                      arg('name', `${e.name}_csr`),
                      arg('username', e.owner || 'www-root'),
                      'keylen=3072',
                      'wildcard=off',
                      'dns_check=off',
                      'enable_cert=on',
                      'sok=ok',
                    ]),
                );
                return tr(
                  'Запрос отправлен. Сертификат появится в разделе SSL через минуту-две.',
                  'Requested. The certificate shows up under SSL in a minute or two.',
                );
              },
            },
          ],
        })),
      add: {
        label: tr('Новый сайт', 'New site'),
        fields: [F.domain, F.owner('www-root'), F.email],
        run: async (s, v) => {
          need(DOMAIN.test(v.domain), tr('домен', 'domain'));
          need(LOGIN.test(v.owner), tr('владелец', 'owner'));
          need(EMAIL.test(v.email), 'e-mail');
          await logged(s, tr(`ISPmanager: сайт ${v.domain}`, `ISPmanager: site ${v.domain}`), () =>
            mgr(s, 'webdomain.edit', [
              arg('name', v.domain),
              arg('owner', v.owner),
              arg('email', v.email),
              'sok=ok',
            ]),
          );
        },
      },
    },
    {
      key: 'db',
      title: tr('Базы данных', 'Databases'),
      icon: ICON.db,
      color: '#FF9500',
      load: async (s) =>
        (await mgr(s, 'db')).map((e) => ({
          id: e.name,
          title: e.name,
          subtitle: join(e.type || e.db_server, e.owner, e.size && `${e.size}`),
        })),
      add: {
        label: tr('Новая база', 'New database'),
        fields: [
          { key: 'name', label: tr('Имя базы', 'Database name') },
          F.owner('www-root'),
          { key: 'user', label: tr('Пользователь базы', 'Database user') },
          F.password,
        ],
        run: async (s, v) => {
          need(DBNAME.test(v.name), tr('имя базы', 'database name'));
          need(LOGIN.test(v.owner), tr('владелец', 'owner'));
          need(DBNAME.test(v.user), tr('пользователь', 'user'));
          need(v.password.length >= 8, tr('пароль (от 8 символов)', 'password (8+ characters)'));
          await logged(s, tr(`ISPmanager: база ${v.name}`, `ISPmanager: database ${v.name}`), () =>
            mgr(
              s,
              'db.edit',
              [
                arg('name', v.name),
                arg('owner', v.owner),
                'type=mysql',
                'charset=utf8mb4',
                arg('user', '*'),
                arg('username', v.user),
                "-e 'password=$P'",
                "-e 'confirm=$P'",
                'sok=ok',
              ],
              [`export ${secretVar('P', v.password)}`],
            ),
          );
        },
      },
    },
    {
      key: 'ssl',
      title: tr('SSL-сертификаты', 'SSL certificates'),
      icon: ICON.ssl,
      color: '#34C759',
      load: async (s) =>
        (await mgr(s, 'sslcert')).map((e) => ({
          id: e.name || e.key,
          title: e.name || e.key,
          subtitle: join(
            e.type,
            e.owner,
            e.valid_after && tr(`до ${e.valid_after}`, `until ${e.valid_after}`),
          ),
          tone: /expir|err|bad/i.test(e.state ?? '') ? 'bad' : undefined,
        })),
    },
    {
      key: 'maildomains',
      title: tr('Почтовые домены', 'Mail domains'),
      icon: ICON.mail,
      color: '#007AFF',
      load: async (s) =>
        (await mgr(s, 'emaildomain')).map((e) => ({
          id: e.name,
          title: e.name,
          subtitle: join(
            e.owner,
            e.mailboxes && tr(`ящиков: ${e.mailboxes}`, `mailboxes: ${e.mailboxes}`),
          ),
        })),
      add: {
        label: tr('Новый почтовый домен', 'New mail domain'),
        fields: [F.domain, F.owner('www-root')],
        run: async (s, v) => {
          need(DOMAIN.test(v.domain), tr('домен', 'domain'));
          need(LOGIN.test(v.owner), tr('владелец', 'owner'));
          await logged(s, tr(`ISPmanager: почта ${v.domain}`, `ISPmanager: mail ${v.domain}`), () =>
            mgr(s, 'emaildomain.edit', [arg('name', v.domain), arg('owner', v.owner), 'sok=ok']),
          );
        },
      },
    },
    {
      key: 'mailboxes',
      title: tr('Почтовые ящики', 'Mailboxes'),
      icon: ICON.mail,
      color: '#007AFF',
      load: async (s) =>
        (await mgr(s, 'email')).map((e) => ({
          id: e.name,
          title: e.name,
          subtitle: join(e.size, e.maxsize && tr(`лимит ${e.maxsize}`, `limit ${e.maxsize}`)),
        })),
      add: {
        label: tr('Новый ящик', 'New mailbox'),
        fields: [
          {
            key: 'box',
            label: tr('Имя ящика (до @)', 'Mailbox name (before @)'),
            placeholder: 'info',
          },
          F.domain,
          F.password,
        ],
        run: async (s, v) => {
          need(/^[a-z0-9._-]{1,64}$/i.test(v.box), tr('имя ящика', 'mailbox name'));
          need(DOMAIN.test(v.domain), tr('домен', 'domain'));
          need(v.password.length >= 8, tr('пароль (от 8 символов)', 'password (8+ characters)'));
          await logged(
            s,
            tr(`ISPmanager: ящик ${v.box}@${v.domain}`, `ISPmanager: mailbox ${v.box}@${v.domain}`),
            () =>
              mgr(
                s,
                'email.edit',
                [
                  arg('name', v.box),
                  arg('domainname', v.domain),
                  "-e 'passwd=$P'",
                  "-e 'confirm=$P'",
                  'sok=ok',
                ],
                [`export ${secretVar('P', v.password)}`],
              ),
          );
        },
      },
    },
    {
      key: 'users',
      title: tr('Пользователи панели', 'Panel users'),
      icon: ICON.users,
      color: '#AF52DE',
      load: async (s) =>
        (await mgr(s, 'user')).map((e) => ({
          id: e.name,
          title: e.name,
          subtitle: join(e.fullname, e.preset, e.quota),
          tone: e.active === 'off' ? 'warn' : undefined,
        })),
    },
    {
      key: 'backup-plans',
      title: tr('Бэкапы: планы', 'Backups: plans'),
      icon: ICON.backup,
      color: '#8E8E93',
      load: async (s) =>
        (await mgr(s, 'backup.plan')).map((e) => ({
          id: e.id || e.name,
          title: e.name || e.id,
          subtitle: join(e.type, e.storage, e.schedule, e.last_backup),
          actions: [
            {
              label: tr('Запустить сейчас', 'Run now'),
              run: async (srv) => {
                await logged(
                  srv,
                  tr(
                    `ISPmanager: бэкап «${e.name || e.id}»`,
                    `ISPmanager: backup “${e.name || e.id}”`,
                  ),
                  () => mgr(srv, 'backup.plan.run', [arg('elid', e.id || e.name)]),
                );
                return tr(
                  'Бэкап запущен — копия появится в списке копий.',
                  'Backup started — the copy will appear in the list of copies.',
                );
              },
            },
          ],
        })),
    },
    {
      key: 'backups',
      title: tr('Бэкапы: копии', 'Backups: copies'),
      icon: ICON.backup,
      color: '#8E8E93',
      load: async (s) =>
        (await mgr(s, 'backups')).map((e) => ({
          id: e.id || `${e.plan}-${e.date}`,
          title: join(e.plan, e.date) || e.id,
          subtitle: join(e.backup_type, e.size, e.storage),
          actions: [
            {
              label: tr('Восстановить', 'Restore'),
              destructive: true,
              confirm: tr(
                'Данные из этой копии заменят текущие (сайты, базы, почта из копии). Продолжить?',
                'Data from this copy replaces the current data (sites, databases, mail in the copy). Continue?',
              ),
              run: async (srv) => {
                await logged(
                  srv,
                  tr('ISPmanager: восстановление из бэкапа', 'ISPmanager: restore from backup'),
                  () => mgr(srv, 'backups.restore', [arg('elid', e.id), 'sok=ok']),
                );
                return tr('Восстановление запущено в панели.', 'Restore started in the panel.');
              },
            },
          ],
        })),
    },
    {
      key: 'scheduler',
      title: tr('Планировщик панели', 'Panel scheduler'),
      icon: ICON.cron,
      color: '#FF9F0A',
      footer: tr(
        'Задания планировщика ISPmanager. Он хранит их в crontab, поэтому они видны и в разделе «Расписание».',
        'ISPmanager scheduler jobs. It keeps them in crontab, so they also show under Schedule.',
      ),
      load: async (s) =>
        (await mgr(s, 'scheduler')).map((e) => ({
          id: e.id || e.command,
          title: e.description || e.command,
          subtitle: join(
            e.description ? e.command : '',
            e.schedule || e.time,
            e.active === 'off' && tr('выключено', 'off'),
          ),
          tone: e.active === 'off' ? 'warn' : undefined,
        })),
    },
  ],
};

// ---------- Hestia / Vesta (v-* commands) ----------

function vAdapter(kind: 'hestia' | 'vesta'): Adapter {
  const BIN = `/usr/local/${kind}/bin`;
  // Vesta's scripts need $VESTA; Hestia's read it from /etc/hestiacp.
  const ENV =
    kind === 'vesta' ? 'export VESTA=/usr/local/vesta; ' : 'export HESTIA=/usr/local/hestia; ';
  const v = (cmd: string) => `${ENV}${BIN}/${cmd}`;
  const name = kind === 'hestia' ? 'Hestia' : 'Vesta';

  /** "USER<TAB>json" for every panel user. */
  const perUser = async (s: Server, cmd: (u: string) => string) => {
    const out = await sh(
      s,
      `${ENV}for u in $(${BIN}/v-list-users plain | cut -f1); do printf '%s\\t' "$u"; ${BIN}/${cmd('"$u"')} | tr -d '\\n'; echo; done`,
    );
    const rows: { user: string; data: Record<string, Record<string, string>> }[] = [];
    for (const l of out.split('\n')) {
      const i = l.indexOf('\t');
      if (i < 0) continue;
      try {
        rows.push({ user: l.slice(0, i), data: JSON.parse(l.slice(i + 1) || '{}') });
      } catch {
        // a user without objects prints nothing
      }
    }
    return rows;
  };
  const user = {
    key: 'user',
    label: tr('Пользователь панели (владелец)', 'Panel user (owner)'),
    placeholder: 'admin',
  };

  return {
    loginNote: tr(
      `У ${name} нет входа по одноразовой ссылке: войдите своим логином и паролем панели (обычно admin).`,
      `${name} has no one-time login link: sign in with your panel login and password (usually admin).`,
    ),
    sections: [
      {
        key: 'sites',
        title: tr('Сайты', 'Sites'),
        icon: ICON.sites,
        color: '#5856D6',
        load: async (s) =>
          (await perUser(s, (u) => `v-list-web-domains ${u} json`)).flatMap(({ user: u, data }) =>
            Object.entries(data).map(([d, e]) => ({
              id: `${u}/${d}`,
              title: d,
              subtitle: join(
                u,
                e.SSL === 'yes'
                  ? e.LETSENCRYPT === 'yes'
                    ? "SSL · Let's Encrypt"
                    : 'SSL'
                  : tr('без SSL', 'no SSL'),
                // BACKEND is the PHP-FPM template: "PHP-8_2", or "default".
                /^php-\d/i.test(e.BACKEND ?? '') && `PHP ${e.BACKEND.slice(4).replace(/_/g, '.')}`,
                e.SUSPENDED === 'yes' && tr('приостановлен', 'suspended'),
              ),
              tone: e.SUSPENDED === 'yes' ? 'warn' : e.SSL === 'yes' ? 'ok' : undefined,
              actions:
                e.LETSENCRYPT === 'yes'
                  ? []
                  : [
                      {
                        label: tr("Выпустить Let's Encrypt", "Issue Let's Encrypt"),
                        run: async (srv: Server) => {
                          const aliases = (e.ALIAS ?? '').split(',').filter((a) => DOMAIN.test(a));
                          await logged(
                            srv,
                            tr(`${name}: сертификат ${d}`, `${name}: certificate ${d}`),
                            () =>
                              sh(
                                srv,
                                v(
                                  `v-add-letsencrypt-domain ${shq(u)} ${shq(d)}${aliases.length ? ` ${shq(aliases.join(','))}` : ''}`,
                                ),
                              ),
                          );
                          return tr('Сертификат выпущен.', 'Certificate issued.');
                        },
                      },
                    ],
            })),
          ),
        add: {
          label: tr('Новый сайт', 'New site'),
          fields: [user, F.domain],
          run: async (s, val) => {
            need(LOGIN.test(val.user), tr('пользователь', 'user'));
            need(DOMAIN.test(val.domain), tr('домен', 'domain'));
            await logged(s, tr(`${name}: сайт ${val.domain}`, `${name}: site ${val.domain}`), () =>
              sh(s, v(`v-add-web-domain ${shq(val.user)} ${shq(val.domain)}`)),
            );
          },
        },
      },
      {
        key: 'db',
        title: tr('Базы данных', 'Databases'),
        icon: ICON.db,
        color: '#FF9500',
        load: async (s) =>
          (await perUser(s, (u) => `v-list-databases ${u} json`)).flatMap(({ user: u, data }) =>
            Object.entries(data).map(([db, e]) => ({
              id: `${u}/${db}`,
              title: db,
              subtitle: join(
                u,
                e.TYPE,
                e.DBUSER && tr(`польз. ${e.DBUSER}`, `user ${e.DBUSER}`),
                e.U_DISK && `${e.U_DISK} MB`,
              ),
            })),
          ),
        footer: tr(
          'Панель добавляет к именам базы и пользователя префикс «пользователь_».',
          'The panel prefixes database and user names with “user_”.',
        ),
        add: {
          label: tr('Новая база', 'New database'),
          fields: [
            user,
            { key: 'name', label: tr('Имя базы (без префикса)', 'Database name (no prefix)') },
            {
              key: 'dbuser',
              label: tr('Пользователь базы (без префикса)', 'Database user (no prefix)'),
            },
            F.password,
          ],
          run: async (s, val) => {
            need(LOGIN.test(val.user), tr('пользователь', 'user'));
            need(DBNAME.test(val.name), tr('имя базы', 'database name'));
            need(DBNAME.test(val.dbuser), tr('пользователь базы', 'database user'));
            need(
              val.password.length >= 8,
              tr('пароль (от 8 символов)', 'password (8+ characters)'),
            );
            await logged(s, tr(`${name}: база ${val.name}`, `${name}: database ${val.name}`), () =>
              sh(
                s,
                `${secretVar('P', val.password)}\n${v(`v-add-database ${shq(val.user)} ${shq(val.name)} ${shq(val.dbuser)} "$P" mysql`)}`,
              ),
            );
          },
        },
      },
      {
        key: 'mail',
        title: tr('Почта', 'Mail'),
        icon: ICON.mail,
        color: '#007AFF',
        load: async (s) => {
          const out = await sh(
            s,
            `${ENV}for u in $(${BIN}/v-list-users plain | cut -f1); do for d in $(${BIN}/v-list-mail-domains "$u" plain | cut -f1); do printf '%s\\t%s\\t' "$u" "$d"; ${BIN}/v-list-mail-accounts "$u" "$d" json | tr -d '\\n'; echo; done; done`,
          );
          const items: PanelItem[] = [];
          for (const l of out.split('\n')) {
            const [u, d, json] = l.split('\t');
            if (!d) continue;
            let boxes: Record<string, Record<string, string>> = {};
            try {
              boxes = JSON.parse(json || '{}');
            } catch {}
            items.push({
              id: `${u}/${d}`,
              title: d,
              subtitle: join(
                u,
                tr(
                  `ящиков: ${Object.keys(boxes).length}`,
                  `mailboxes: ${Object.keys(boxes).length}`,
                ),
              ),
            });
            for (const [b, e] of Object.entries(boxes))
              items.push({
                id: `${u}/${d}/${b}`,
                title: `  ${b}@${d}`,
                subtitle: join(
                  e.U_DISK && `${e.U_DISK} MB`,
                  e.QUOTA &&
                    e.QUOTA !== 'unlimited' &&
                    tr(`лимит ${e.QUOTA} MB`, `limit ${e.QUOTA} MB`),
                ),
              });
          }
          return items;
        },
        add: {
          label: tr('Новый ящик', 'New mailbox'),
          fields: [
            user,
            F.domain,
            {
              key: 'box',
              label: tr('Имя ящика (до @)', 'Mailbox name (before @)'),
              placeholder: 'info',
            },
            F.password,
          ],
          run: async (s, val) => {
            need(LOGIN.test(val.user), tr('пользователь', 'user'));
            need(DOMAIN.test(val.domain), tr('домен', 'domain'));
            need(/^[a-z0-9._-]{1,64}$/i.test(val.box), tr('имя ящика', 'mailbox name'));
            need(
              val.password.length >= 8,
              tr('пароль (от 8 символов)', 'password (8+ characters)'),
            );
            await logged(
              s,
              tr(
                `${name}: ящик ${val.box}@${val.domain}`,
                `${name}: mailbox ${val.box}@${val.domain}`,
              ),
              () =>
                sh(
                  s,
                  // A domain without mail yet gets its mail domain first, as the panel's own form does.
                  `${secretVar('P', val.password)}\n${v(`v-list-mail-domain ${shq(val.user)} ${shq(val.domain)} >/dev/null 2>&1 || ${BIN}/v-add-mail-domain ${shq(val.user)} ${shq(val.domain)}`)}\n${v(`v-add-mail-account ${shq(val.user)} ${shq(val.domain)} ${shq(val.box)} "$P"`)}`,
                ),
            );
          },
        },
      },
      {
        key: 'users',
        title: tr('Пользователи панели', 'Panel users'),
        icon: ICON.users,
        color: '#AF52DE',
        load: async (s) => {
          const data = JSON.parse((await sh(s, v('v-list-users json'))) || '{}') as Record<
            string,
            Record<string, string>
          >;
          return Object.entries(data).map(([u, e]) => ({
            id: u,
            title: u,
            subtitle: join(
              e.CONTACT,
              e.PACKAGE,
              e.U_WEB_DOMAINS && tr(`сайтов: ${e.U_WEB_DOMAINS}`, `sites: ${e.U_WEB_DOMAINS}`),
            ),
            tone: e.SUSPENDED === 'yes' ? 'warn' : undefined,
          }));
        },
      },
      {
        key: 'backups',
        title: tr('Бэкапы', 'Backups'),
        icon: ICON.backup,
        color: '#8E8E93',
        load: async (s) =>
          (await perUser(s, (u) => `v-list-user-backups ${u} json`)).flatMap(({ user: u, data }) =>
            Object.entries(data).map(([f, e]) => ({
              id: `${u}/${f}`,
              title: f,
              subtitle: join(
                u,
                e.SIZE && `${e.SIZE} MB`,
                e.DATE && `${e.DATE} ${e.TIME ?? ''}`.trim(),
              ),
              actions: [
                {
                  label: tr('Восстановить', 'Restore'),
                  destructive: true,
                  confirm: tr(
                    `Сайты, базы, почта и файлы пользователя ${u} будут заменены данными из ${f}. Восстановление встанет в очередь панели. Продолжить?`,
                    `${u}’s sites, databases, mail and files will be replaced with the data in ${f}. The restore is queued in the panel. Continue?`,
                  ),
                  run: async (srv: Server) => {
                    await logged(
                      srv,
                      tr(`${name}: восстановление ${u} из ${f}`, `${name}: restore ${u} from ${f}`),
                      () => sh(srv, v(`v-schedule-user-restore ${shq(u)} ${shq(f)}`)),
                    );
                    return tr(
                      'Восстановление поставлено в очередь, панель пришлёт письмо по окончании.',
                      'Restore queued; the panel emails when it’s done.',
                    );
                  },
                },
              ],
            })),
          ),
        add: {
          label: tr('Сделать бэкап', 'Back up now'),
          fields: [user],
          run: async (s, val) => {
            need(LOGIN.test(val.user), tr('пользователь', 'user'));
            await logged(s, tr(`${name}: бэкап ${val.user}`, `${name}: backup ${val.user}`), () =>
              sh(s, v(`v-schedule-user-backup ${shq(val.user)}`)),
            );
            return tr(
              'Бэкап поставлен в очередь панели — он появится в списке через несколько минут.',
              'Backup queued in the panel — it appears in the list in a few minutes.',
            );
          },
        },
      },
      {
        key: 'cron',
        title: tr('Задания cron', 'Cron jobs'),
        icon: ICON.cron,
        color: '#FF9F0A',
        load: async (s) =>
          (await perUser(s, (u) => `v-list-cron-jobs ${u} json`)).flatMap(({ user: u, data }) =>
            Object.entries(data).map(([id, e]) => ({
              id: `${u}/${id}`,
              title: e.CMD ?? id,
              subtitle: join(
                u,
                [e.MIN, e.HOUR, e.DAY, e.MONTH, e.WDAY].join(' '),
                e.SUSPENDED === 'yes' && tr('выключено', 'off'),
              ),
              tone: e.SUSPENDED === 'yes' ? 'warn' : undefined,
            })),
          ),
      },
    ],
  };
}

// ---------- FastPanel (mogwai) ----------

const MOG = '/usr/local/bin/mogwai';

const fastpanel: Adapter = {
  loginNote: tr(
    'У FASTPANEL нет входа по ссылке: логин и пароль панели (по умолчанию fastuser).',
    'FASTPANEL has no login link: use the panel login and password (fastuser by default).',
  ),
  sections: [
    {
      key: 'sites',
      title: tr('Сайты', 'Sites'),
      icon: ICON.sites,
      color: '#5856D6',
      load: async (s) =>
        parseTable(await sh(s, `${MOG} sites list`)).map((r) =>
          rowItem(r, /server.?name|domain|name/i),
        ),
      add: {
        label: tr('Новый сайт', 'New site'),
        fields: [F.domain, F.owner('fastuser')],
        run: async (s, v) => {
          need(DOMAIN.test(v.domain), tr('домен', 'domain'));
          need(LOGIN.test(v.owner), tr('владелец', 'owner'));
          await logged(s, tr(`FASTPANEL: сайт ${v.domain}`, `FASTPANEL: site ${v.domain}`), () =>
            sh(
              s,
              `${MOG} sites create --server-name=${shq(v.domain)} --owner=${shq(v.owner)} --alias=${shq(`www.${v.domain}`)}`,
            ),
          );
        },
      },
    },
    {
      key: 'db',
      title: tr('Базы данных', 'Databases'),
      icon: ICON.db,
      color: '#FF9500',
      load: async (s) =>
        parseTable(await sh(s, `${MOG} databases list`)).map((r) => rowItem(r, /^name|database/i)),
    },
    {
      key: 'mail',
      title: tr('Почтовые домены', 'Mail domains'),
      icon: ICON.mail,
      color: '#007AFF',
      load: async (s) =>
        parseTable(await sh(s, `${MOG} emails domains list`)).map((r) =>
          rowItem(r, /domain|name/i),
        ),
    },
  ],
};

// ---------- aaPanel (bt) ----------

const aapanel: Adapter = {
  loginNote: tr(
    'У aaPanel нет входа по ссылке. Кнопка «Данные для входа» покажет адрес, логин и пароль по умолчанию (команда bt 14). Сайты и базы aaPanel меняет только через свой веб-интерфейс.',
    'aaPanel has no login link. “Login details” shows the address, login and default password (bt 14). aaPanel changes sites and databases only through its web UI.',
  ),
  login: async (server) => {
    const out = (await sh(server, 'bt 14 2>&1 | sed "s/\\x1b\\[[0-9;]*m//g"')).trim();
    // Only the login and password: its addresses are the server's public ones,
    // the app opens the panel through the tunnel instead.
    const keep = out
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => /^(username|password):/i.test(l))
      .map((l) =>
        l
          .replace(/^username:/i, tr('Логин:', 'Login:'))
          .replace(/^password:/i, tr('Пароль:', 'Password:')),
      );
    return {
      info: keep.length
        ? [
            ...keep,
            '',
            tr(
              'Если пароль меняли в панели, здесь будет старый — новый можно задать командой bt 5 на сервере.',
              'If the password was changed in the panel, this one is outdated; set a new one with bt 5 on the server.',
            ),
          ].join('\n')
        : out,
    };
  },
  sections: [],
};

// ---------- cPanel / WHM ----------

const whm = async (s: Server, cmd: string) => {
  const out = await sh(s, `whmapi1 --output=json ${cmd}`);
  const j = JSON.parse(out) as {
    data?: Record<string, unknown>;
    metadata?: { result?: number; reason?: string };
  };
  if (j.metadata?.result === 0) throw new Error(j.metadata.reason || 'WHM');
  return j.data ?? {};
};

/** cPanel gives a full URL; through the tunnel only its path matters. */
const urlPath = (url: string) => {
  const m = url.match(/^https?:\/\/[^/]+:(\d+)(\/.*)$/);
  if (!m) throw new Error(tr('Панель не выдала ссылку входа', 'The panel gave no login link'));
  return { port: Number(m[1]), path: m[2] };
};

const cpanel: Adapter = {
  loginNote: tr(
    'Вход в WHM под root по одноразовой ссылке.',
    'Logs in to WHM as root with a one-time link.',
  ),
  login: async (s) =>
    urlPath(String((await whm(s, 'create_user_session user=root service=whostmgrd')).url ?? '')),
  sections: [
    {
      key: 'accounts',
      title: tr('Аккаунты', 'Accounts'),
      icon: ICON.users,
      color: '#FF6C2C',
      load: async (s) => {
        const acct = ((await whm(s, 'listaccts')).acct ?? []) as Record<string, string | number>[];
        return acct.map((a) => ({
          id: String(a.user),
          title: String(a.domain),
          subtitle: join(
            String(a.user),
            String(a.plan ?? ''),
            a.diskused ? `${a.diskused}` : '',
            a.suspended ? tr('приостановлен', 'suspended') : '',
          ),
          tone: a.suspended ? ('warn' as const) : undefined,
          actions: [
            {
              label: tr('Войти в cPanel этого аккаунта', 'Log in to this account’s cPanel'),
              login: (srv: Server) => cpanelUserLogin(srv, String(a.user)),
            },
            {
              label: tr('Проверить AutoSSL сейчас', 'Run AutoSSL now'),
              run: async (srv: Server) => {
                await logged(
                  srv,
                  tr(`cPanel: AutoSSL ${a.user}`, `cPanel: AutoSSL ${a.user}`),
                  () =>
                    whm(
                      srv,
                      `start_autossl_check_for_one_user username=${encodeURIComponent(String(a.user))}`,
                    ),
                );
                return tr(
                  'AutoSSL запущен: сертификаты обновятся в течение нескольких минут.',
                  'AutoSSL started: certificates update within minutes.',
                );
              },
            },
          ],
        }));
      },
    },
    {
      key: 'backups',
      title: tr('Бэкапы', 'Backups'),
      icon: ICON.backup,
      color: '#8E8E93',
      footer: tr(
        'Даты, за которые есть бэкапы. Восстановление аккаунта — в WHM → Backup Restoration.',
        'Dates with backups. To restore an account use WHM → Backup Restoration.',
      ),
      load: async (s) =>
        (((await whm(s, 'backup_date_list')).backup_set ?? []) as string[]).map((d) => ({
          id: d,
          title: d,
        })),
    },
  ],
};

/** cPanel login for one account: its own port (2083). */
export async function cpanelUserLogin(s: Server, user: string) {
  return urlPath(
    String(
      (await whm(s, `create_user_session user=${encodeURIComponent(user)} service=cpaneld`)).url ??
        '',
    ),
  );
}

// ---------- Plesk ----------

const pleskSql = (s: Server, sql: string) => sh(s, `plesk db -N -B -e ${shq(sql)}`);

const plesk: Adapter = {
  loginNote: tr(
    'Вход под администратором по одноразовой ссылке (действует 24 часа).',
    'Logs in as administrator with a one-time link (valid 24 hours).',
  ),
  login: async (s) => {
    const urls = (await sh(s, 'plesk login')).match(/https?:\/\/\S+/g) ?? [];
    const u = urls.find((x) => /^https:\/\/\d+\.\d+\.\d+\.\d+/.test(x)) ?? urls[0];
    if (!u) throw new Error(tr('Plesk не выдал ссылку входа', 'Plesk gave no login link'));
    const m = u.match(/^https?:\/\/[^/]+?(?::(\d+))?(\/.*)$/);
    return { port: Number(m?.[1] ?? 8443), path: m?.[2] ?? '/' };
  },
  about: async (s) =>
    (
      await sh(
        s,
        'plesk bin keyinfo --list 2>/dev/null | grep -iE "^(plesk_key_id|lim_date|key_type|plesk_edition|name):" | head -n 6',
      ).catch(() => '')
    )
      .split('\n')
      .filter(Boolean),
  sections: [
    {
      key: 'sites',
      title: tr('Сайты', 'Sites'),
      icon: ICON.sites,
      color: '#5856D6',
      load: async (s) =>
        (await pleskSql(s, 'SELECT name, htype, status FROM domains ORDER BY name'))
          .split('\n')
          .filter(Boolean)
          .map((l) => {
            const [name, htype, status] = l.split('\t');
            return {
              id: name,
              title: name,
              subtitle: join(htype, status !== '0' && tr('приостановлен', 'suspended')),
              tone: status !== '0' ? ('warn' as const) : undefined,
              actions: [
                {
                  label: tr("Выпустить Let's Encrypt", "Issue Let's Encrypt"),
                  fields: [{ ...F.email, initial: `admin@${name}` }],
                  run: async (srv: Server, v: Record<string, string>) => {
                    need(EMAIL.test(v.email), 'e-mail');
                    await logged(
                      srv,
                      tr(`Plesk: сертификат ${name}`, `Plesk: certificate ${name}`),
                      () =>
                        sh(
                          srv,
                          `plesk ext sslit --certificate -issue -domain ${shq(name)} -registrationEmail ${shq(v.email)} -secure-domain -secure-www`,
                        ),
                    );
                    return tr('Сертификат выпущен.', 'Certificate issued.');
                  },
                },
              ],
            };
          }),
    },
    {
      key: 'db',
      title: tr('Базы данных', 'Databases'),
      icon: ICON.db,
      color: '#FF9500',
      load: async (s) =>
        (
          await pleskSql(
            s,
            'SELECT d.name, d.type, m.name FROM data_bases d LEFT JOIN domains m ON m.id = d.dom_id ORDER BY d.name',
          )
        )
          .split('\n')
          .filter(Boolean)
          .map((l) => {
            const [name, type, dom] = l.split('\t');
            return { id: name, title: name, subtitle: join(type, dom) };
          }),
    },
    {
      key: 'mail',
      title: tr('Почтовые ящики', 'Mailboxes'),
      icon: ICON.mail,
      color: '#007AFF',
      load: async (s) =>
        (await sh(s, 'plesk bin mail --list'))
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l.includes('@'))
          .map((l) => ({
            id: l,
            title: l.split(/\s+/).find((x) => x.includes('@')) ?? l,
            subtitle: l,
          })),
    },
  ],
};

// ---------- CyberPanel ----------

const cyberJson = async <T>(s: Server, cmd: string): Promise<T[]> => {
  const out = await sh(s, `cyberpanel ${cmd}`);
  if (out.trim() === '0')
    throw new Error(tr('CyberPanel вернул ошибку', 'CyberPanel returned an error'));
  let j: unknown = JSON.parse(out);
  if (typeof j === 'string') j = JSON.parse(j);
  return (Array.isArray(j) ? j : []) as T[];
};

const cyberpanel: Adapter = {
  loginNote: tr(
    'У CyberPanel нет входа по ссылке: логин admin и пароль панели.',
    'CyberPanel has no login link: admin and the panel password.',
  ),
  sections: [
    {
      key: 'sites',
      title: tr('Сайты', 'Sites'),
      icon: ICON.sites,
      color: '#5856D6',
      load: async (s) =>
        (await cyberJson<Record<string, string>>(s, 'listWebsitesJson')).map((w) => ({
          id: w.domain,
          title: w.domain,
          subtitle: join(w.admin, w.package, w.state !== 'Active' && w.state),
          tone: w.state !== 'Active' ? ('warn' as const) : undefined,
          actions: [
            {
              label: tr("Выпустить Let's Encrypt", "Issue Let's Encrypt"),
              run: async (srv: Server) => {
                const out = await logged(
                  srv,
                  tr(`CyberPanel: сертификат ${w.domain}`, `CyberPanel: certificate ${w.domain}`),
                  () =>
                    sh(srv, `cyberpanel issueSSL --domainName ${shq(w.domain)} 2>&1 | tail -n 40`),
                );
                // The CLI says "success": 1 even when issuance failed; SSL_RESULT tells the truth.
                const res = out.match(/^SSL_RESULT=(\{.*\})\s*$/m)?.[1];
                let r: { SSL?: number; error_message?: string } = {};
                try {
                  r = res ? JSON.parse(res) : {};
                } catch {}
                const dns = out.match(/DNS problem: [^;\n]*/)?.[0];
                if (r.SSL !== 1 && (res || /fail/i.test(out)))
                  throw new Error(
                    [r.error_message ?? tr('Сертификат не выпущен', 'No certificate issued'), dns]
                      .filter(Boolean)
                      .join('\n'),
                  );
                return tr('Сертификат выпущен.', 'Certificate issued.');
              },
            },
            {
              label: tr('Сделать бэкап сайта', 'Back up the site'),
              run: async (srv: Server) => {
                const d = shq(`/home/${w.domain}/backup`);
                const out = await logged(
                  srv,
                  tr(`CyberPanel: бэкап ${w.domain}`, `CyberPanel: backup ${w.domain}`),
                  () =>
                    sh(
                      srv,
                      `cyberpanel createBackup --domainName ${shq(w.domain)} >/dev/null 2>&1
st=$(cat ${d}/status 2>/dev/null)
f=$(ls -t ${d}/backup-*.tar.gz 2>/dev/null | head -n 1)
if [ -n "$f" ] && printf '%s' "$st" | grep -q Completed; then ls -lh "$f" | awk '{print $5, $9}'; else echo "$st"; false; fi`,
                    ),
                );
                return tr(`Бэкап готов: ${out.trim()}`, `Backup done: ${out.trim()}`);
              },
            },
          ],
        })),
      add: {
        label: tr('Новый сайт', 'New site'),
        fields: [F.domain, F.email, { key: 'php', label: 'PHP', initial: '8.2' }],
        run: async (s, v) => {
          need(DOMAIN.test(v.domain), tr('домен', 'domain'));
          need(EMAIL.test(v.email), 'e-mail');
          need(/^\d\.\d$/.test(v.php), 'PHP');
          await logged(s, tr(`CyberPanel: сайт ${v.domain}`, `CyberPanel: site ${v.domain}`), () =>
            sh(
              s,
              `cyberpanel createWebsite --package Default --owner admin --domainName ${shq(v.domain)} --email ${shq(v.email)} --php ${shq(v.php)}`,
            ),
          );
        },
      },
    },
    {
      key: 'db',
      title: tr('Базы данных', 'Databases'),
      icon: ICON.db,
      color: '#FF9500',
      load: async (s) => {
        const sites = await cyberJson<Record<string, string>>(s, 'listWebsitesJson');
        const out: PanelItem[] = [];
        for (const w of sites)
          for (const d of await cyberJson<Record<string, string>>(
            s,
            `listDatabasesJson --databaseWebsite ${shq(w.domain)}`,
          ).catch(() => []))
            out.push({
              id: `${w.domain}/${d.dbName ?? d.name}`,
              title: d.dbName ?? d.name ?? '?',
              subtitle: join(w.domain, d.dbUser ?? d.user),
            });
        return out;
      },
    },
  ],
};

// ---------- Webmin / Virtualmin ----------

const webmin: Adapter = {
  loginNote: tr(
    'Webmin правит системные файлы так же, как приложение, поэтому они друг другу не мешают. Если стоит Virtualmin, вход — по одноразовой ссылке.',
    'Webmin edits the system files the same way the app does, so they don’t conflict. With Virtualmin installed, login is a one-time link.',
  ),
  login: async (s) => {
    const out = await sh(
      s,
      'command -v virtualmin >/dev/null 2>&1 && virtualmin create-login-link --root || echo __NOVM__',
    );
    if (out.includes('__NOVM__'))
      return {
        info: tr(
          'Virtualmin не установлен: войдите в Webmin логином и паролем root (или пользователя Webmin).',
          'Virtualmin isn’t installed: sign in to Webmin with root (or a Webmin user).',
        ),
      };
    const u = out.match(/https?:\/\/\S+/)?.[0] ?? '';
    const m = u.match(/^https?:\/\/[^/]+?(?::(\d+))?(\/.*)$/);
    if (!m) throw new Error(tr('Virtualmin не выдал ссылку', 'Virtualmin gave no link'));
    return { path: m[2], port: m[1] ? Number(m[1]) : undefined };
  },
  sections: [
    {
      key: 'domains',
      title: tr('Домены Virtualmin', 'Virtualmin domains'),
      icon: ICON.sites,
      color: '#5856D6',
      footer: tr('Только если установлен Virtualmin.', 'Only when Virtualmin is installed.'),
      load: async (s) =>
        (
          await sh(
            s,
            'command -v virtualmin >/dev/null 2>&1 && virtualmin list-domains --name-only || true',
          )
        )
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => DOMAIN.test(l))
          .map((d) => ({
            id: d,
            title: d,
            actions: [
              {
                label: tr("Выпустить Let's Encrypt", "Issue Let's Encrypt"),
                run: (srv: Server) =>
                  logged(srv, `Virtualmin: Let's Encrypt ${d}`, () =>
                    sh(srv, tailed(`virtualmin generate-letsencrypt-cert --domain ${shq(d)}`)),
                  ),
              },
              {
                label: tr('Сделать бэкап', 'Back up'),
                run: async (srv: Server) => {
                  const file = `/backup/virtualmin/${d}-$(date +%Y%m%d-%H%M).tar.gz`;
                  const out = await logged(srv, `Virtualmin: backup ${d}`, () =>
                    sh(
                      srv,
                      `mkdir -p /backup/virtualmin && chmod 700 /backup/virtualmin && F="${file}" && virtualmin backup-domain --domain ${shq(d)} --all-features --dest "$F" >/dev/null 2>&1 && ls -lh "$F" | awk '{print $5, $9}'`,
                    ),
                  );
                  return tr(`Бэкап готов: ${out.trim()}`, `Backup done: ${out.trim()}`);
                },
              },
              {
                label: tr('Удалить домен', 'Delete the domain'),
                destructive: true,
                confirm: tr(
                  `Удалить ${d} вместе с сайтом, базами, почтой и пользователем домена? Это не отменить — сначала сделайте бэкап.`,
                  `Delete ${d} with its site, databases, mail and domain user? This can’t be undone — back up first.`,
                ),
                run: (srv: Server) =>
                  logged(srv, `Virtualmin: delete ${d}`, () =>
                    sh(srv, tailed(`virtualmin delete-domain --domain ${shq(d)}`)),
                  ),
              },
            ],
          })),
      add: {
        label: tr('Новый домен', 'New domain'),
        fields: [
          F.domain,
          {
            ...F.password,
            label: tr('Пароль владельца домена', 'Domain owner password'),
          },
        ],
        run: async (srv, v) => {
          need(DOMAIN.test(v.domain ?? ''), tr('домен', 'domain'));
          need(
            (v.password ?? '').length >= 8,
            tr('пароль (от 8 символов)', 'password (8+ characters)'),
          );
          return logged(srv, `Virtualmin: create ${v.domain}`, () =>
            sh(
              srv,
              `${secretVar('P', v.password)}\n${tailed(`virtualmin create-domain --domain ${shq(v.domain)} --pass "$P" --default-features`)}`,
            ),
          );
        },
      },
    },
  ],
};

export const ADAPTERS: Record<PanelId, Adapter> = {
  ispmanager,
  hestia: vAdapter('hestia'),
  vesta: vAdapter('vesta'),
  fastpanel,
  aapanel,
  cpanel,
  plesk,
  cyberpanel,
  webmin,
};

/** Panels whose commands were run against a live install (the others follow their docs). */
export const TESTED: Partial<Record<PanelId, true>> = {
  hestia: true,
  webmin: true,
  aapanel: true,
  cyberpanel: true,
};
