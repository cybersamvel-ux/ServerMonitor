/**
 * Other ways apps run on a server, next to Docker: PM2 and Supervisor process
 * managers, Podman, system containers (LXD, Incus, LXC), Proxmox VE, Laravel
 * and Django projects, and self-hosted PaaS (Dokku, Coolify, CapRover).
 *
 * Each runtime is an adapter of sections (lists with actions), rendered by the
 * same generic screens as the hosting panels. Everything goes through the
 * runtime's own CLI, run as the user that owns the processes or the project.
 */
import { logged } from './action-log';
import { shq } from './agent';
import { tr } from './i18n';
import {
  join,
  sh,
  tailed,
  type ItemAction,
  type PanelItem,
  type PanelSection,
} from './panel-adapters';
import type { Server } from './servers';

export type RuntimeId =
  | 'pm2'
  | 'supervisor'
  | 'podman'
  | 'incus'
  | 'lxd'
  | 'lxc'
  | 'proxmox'
  | 'laravel'
  | 'django'
  | 'dokku'
  | 'coolify'
  | 'caprover';

export type Runtime = { id: RuntimeId; detail: string };

export type RuntimeAdapter = {
  name: string;
  about: string;
  sections: PanelSection[];
  /** Its own web UI, opened through the SSH tunnel. */
  ui?: { port: number; https: boolean; path?: string };
};

// ---------- detection ----------

export const RUNTIMES_COMMAND = String.raw`export LC_ALL=C
export PATH="/usr/local/sbin:/usr/local/bin:$PATH"
c() { command -v "$1" >/dev/null 2>&1; }
# Every probe that talks to a daemon is capped: one stuck daemon used to leave the whole
# screen loading forever.
if c timeout && timeout 1 true 2>/dev/null; then t() { timeout "$@"; }; else t() { shift; "$@"; }; fi
# pgrep is missing on minimal images: ps is the fallback.
if c pgrep; then n=$(pgrep -f 'PM2 v[0-9.]*: God Daemon' | wc -l); else n=$(ps -eo args 2>/dev/null | grep -c '^PM2 v[0-9.]*: God Daemon'); fi
# ls with several paths fails when any is missing: count what it found instead.
if [ "$n" -gt 0 ] || c pm2 || ls -d /root/.pm2 /home/*/.pm2 2>/dev/null | grep -q .; then echo "rt=pm2	$n"; fi
if c supervisorctl; then echo "rt=supervisor	"; fi
if c podman; then s=0; t 5 docker --version 2>/dev/null | grep -qi podman && s=1; d=0; c docker && d=1; echo "rt=podman	docker=$d shim=$s"; fi
if c incus; then echo "rt=incus	"; # Never run "lxc" to find out: on Ubuntu the lxd-installer stub installs the LXD snap
# on first use, which takes minutes. Look for LXD itself instead.
elif c lxc && { [ -x /snap/bin/lxd ] || c lxd || [ -S /var/lib/lxd/unix.socket ]; }; then echo "rt=lxd	"; fi
if c lxc-ls; then echo "rt=lxc	"; fi
if c pvesh; then echo "rt=proxmox	$(t 5 pveversion 2>/dev/null | head -n 1)"; fi
P=$(t 10 find /var/www /srv /opt /home -maxdepth 4 \( -name node_modules -o -name vendor -o -name .git -o -name venv -o -name .venv \) -prune -o \( -name artisan -o -name manage.py \) -type f -print 2>/dev/null | head -n 200)
l=0; dj=0
# Line by line: project paths may have spaces.
while IFS= read -r f; do
  [ -n "$f" ] || continue
  d=$(dirname "$f")
  case "$f" in
    */artisan) grep -q laravel/framework "$d/composer.json" 2>/dev/null && l=$((l+1)) ;;
    */manage.py) grep -q DJANGO_SETTINGS_MODULE "$f" 2>/dev/null && dj=$((dj+1)) ;;
  esac
done <<EOF
$P
EOF
[ "$l" -gt 0 ] && echo "rt=laravel	$l"
[ "$dj" -gt 0 ] && echo "rt=django	$dj"
if c dokku; then echo "rt=dokku	"; fi
if c docker; then
  names=$(t 5 docker ps --format '{{.Names}}' 2>/dev/null)
  echo "$names" | grep -qx coolify && echo "rt=coolify	"
  echo "$names" | grep -q '^captain-captain' && echo "rt=caprover	"
fi
echo __RT_OK__`;

export function parseRuntimes(stdout: string): Runtime[] {
  if (!stdout.includes('__RT_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server did not answer'));
  const out: Runtime[] = [];
  for (const l of stdout.replace(/\r/g, '').split('\n')) {
    const m = l.match(/^rt=([a-z0-9]+)\t?(.*)$/);
    if (m && m[1] in RUNTIMES) out.push({ id: m[1] as RuntimeId, detail: m[2].trim() });
  }
  return out;
}

// ---------- helpers ----------

const ICON = {
  proc: { ios: 'gearshape.2.fill', android: 'settings', web: 'settings' },
  box: { ios: 'shippingbox.fill', android: 'inventory_2', web: 'inventory_2' },
  vm: { ios: 'desktopcomputer', android: 'computer', web: 'computer' },
  backup: { ios: 'archivebox.fill', android: 'archive', web: 'archive' },
  app: { ios: 'app.badge.fill', android: 'apps', web: 'apps' },
  boot: { ios: 'power', android: 'power_settings_new', web: 'power_settings_new' },
};

const mb = (bytes: number) =>
  bytes >= 1 << 30 ? `${(bytes / (1 << 30)).toFixed(1)} GB` : `${Math.round(bytes / (1 << 20))} MB`;

function ago(ms: number) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return tr('<1 мин', '<1 min');
  if (s < 3600) return tr(`${Math.round(s / 60)} мин`, `${Math.round(s / 60)} min`);
  if (s < 86400) return tr(`${Math.round(s / 3600)} ч`, `${Math.round(s / 3600)} h`);
  return tr(`${Math.round(s / 86400)} дн`, `${Math.round(s / 86400)} d`);
}

/** A simple action: runs a command, logs it, says what happened. */
function act(
  label: string,
  logTitle: string,
  cmd: string,
  opts: { confirm?: string; destructive?: boolean; done?: string } = {},
): ItemAction {
  return {
    label,
    confirm: opts.confirm,
    destructive: opts.destructive,
    run: async (s) => {
      const out = await logged(s, logTitle, () => sh(s, cmd));
      return opts.done ?? (out.split('\n').slice(-6).join('\n') || tr('Готово.', 'Done.'));
    },
  };
}

const view = (label: string, cmd: string): ItemAction => ({
  label,
  view: async (s) => (await sh(s, cmd)) || tr('(пусто)', '(empty)'),
});

/** Runs a command as a user (root runs it directly), in a directory. */
const asUser = (user: string, cmd: string, dir?: string) => {
  const c = dir ? `cd ${shq(dir)} && ${cmd}` : cmd;
  return user === 'root'
    ? `sh -c ${shq(c)}`
    : `if command -v runuser >/dev/null 2>&1; then runuser -u ${shq(user)} -- sh -c ${shq(c)}; else su -s /bin/sh ${shq(user)} -c ${shq(c)}; fi`;
};

// ---------- PM2 ----------

type Pm2Owner = { user: string; home: string; bin: string };

/** Every PM2 owner: running daemons (user, PM2_HOME, node's bin dir) and saved lists. */
const PM2_OWNERS = String.raw`export PATH="/usr/local/bin:$PATH"
seen=""
pids=$(pgrep -f 'PM2 v[0-9.]*: God Daemon' 2>/dev/null || ps -eo pid,args 2>/dev/null | awk '$2 ~ /^PM2/ && $0 ~ /God Daemon/ {print $1}')
for pid in $pids; do
  u=$(stat -c %U /proc/$pid 2>/dev/null) || continue
  h=$(tr '\0' ' ' < /proc/$pid/cmdline | sed -n 's/.*(\(.*\)).*/\1/p')
  b=$(dirname "$(readlink /proc/$pid/exe)")
  [ -x "$b/pm2" ] || b=$(dirname "$(command -v pm2 2>/dev/null || echo /usr/local/bin/pm2)")
  echo "o	$u	$h	$b"; seen="$seen $h "
done
for h in /root/.pm2 /home/*/.pm2; do
  [ -d "$h" ] || continue
  case "$seen" in *" $h "*) continue ;; esac
  u=$(stat -c %U "$h"); b=$(dirname "$(command -v pm2 2>/dev/null || echo /usr/local/bin/pm2)")
  echo "o	$u	$h	$b	stopped"
done`;

const pm2 = (o: Pm2Owner, args: string) =>
  asUser(
    o.user,
    `HOME=${shq(o.home.replace(/\/\.pm2$/, ''))} PM2_HOME=${shq(o.home)} PATH=${shq(o.bin)}:$PATH ${shq(`${o.bin}/pm2`)} ${args}`,
  );

async function pm2Owners(s: Server): Promise<(Pm2Owner & { stopped: boolean })[]> {
  return (await sh(s, PM2_OWNERS))
    .split('\n')
    .map((l) => l.split('\t'))
    .filter((f) => f[0] === 'o' && f[1] && f[2])
    .map((f) => ({
      user: f[1],
      home: f[2],
      bin: f[3] || '/usr/local/bin',
      stopped: f[4] === 'stopped',
    }));
}

type Pm2Proc = {
  name: string;
  pm_id: number;
  pid: number;
  monit?: { cpu?: number; memory?: number };
  pm2_env?: {
    status?: string;
    restart_time?: number;
    pm_uptime?: number;
    exec_mode?: string;
    unstable_restarts?: number;
  };
};

const PM2: RuntimeAdapter = {
  name: 'PM2',
  about: tr(
    'Процессы Node.js под PM2 — у каждого пользователя свой список.',
    'Node.js processes under PM2 — each user has their own list.',
  ),
  sections: [
    {
      key: 'procs',
      title: tr('Процессы', 'Processes'),
      icon: ICON.proc,
      color: '#2B037A',
      load: async (s) => {
        const items: PanelItem[] = [];
        for (const o of await pm2Owners(s)) {
          if (o.stopped) continue;
          let list: Pm2Proc[] = [];
          try {
            const out = await sh(s, pm2(o, 'jlist'));
            list = JSON.parse(out.slice(out.indexOf('['))) as Pm2Proc[];
          } catch (e) {
            items.push({
              id: `${o.home}/err`,
              title: o.user,
              subtitle: e instanceof Error ? e.message : String(e),
              tone: 'bad',
            });
            continue;
          }
          // Cluster instances share a name: one row, actions by name act on all of them.
          const groups = new Map<string, Pm2Proc[]>();
          for (const p of list) groups.set(p.name, [...(groups.get(p.name) ?? []), p]);
          for (const [name, ps] of groups) {
            const online = ps.filter((p) => p.pm2_env?.status === 'online');
            const sts = [...new Set(ps.map((p) => p.pm2_env?.status ?? '?'))];
            const st = sts.length === 1 ? sts[0] : sts.join('/');
            const restarts = ps.reduce((n, p) => n + (p.pm2_env?.restart_time ?? 0), 0);
            const unstable = ps.some((p) => (p.pm2_env?.unstable_restarts ?? 0) > 0);
            const cpu = online.reduce((n, p) => n + (p.monit?.cpu ?? 0), 0);
            const mem = online.reduce((n, p) => n + (p.monit?.memory ?? 0), 0);
            const up = Math.max(0, ...online.map((p) => p.pm2_env?.pm_uptime ?? 0));
            const target = shq(name);
            items.push({
              id: `${o.home}/${name}`,
              title: name,
              subtitle: join(
                o.user,
                st,
                ps.length > 1 && `×${ps.length}`,
                online.length && `CPU ${Math.round(cpu * 10) / 10}%`,
                mem && mb(mem),
                tr(`рестартов ${restarts}`, `restarts ${restarts}`),
                up && tr(`работает ${ago(up)}`, `up ${ago(up)}`),
                ps[0].pm2_env?.exec_mode === 'cluster_mode' && 'cluster',
              ),
              tone:
                online.length === ps.length
                  ? unstable
                    ? 'warn'
                    : 'ok'
                  : sts.every((x) => x === 'stopped')
                    ? undefined
                    : 'bad',
              actions: [
                view(
                  tr('Логи', 'Logs'),
                  pm2(o, `logs ${target} --lines 150 --nostream --raw 2>&1 | tail -n 300`),
                ),
                ...(online.length
                  ? [
                      act(
                        tr('Перезапустить', 'Restart'),
                        `PM2: restart ${name}`,
                        pm2(o, `restart ${target}`),
                        { done: tr('Перезапущен.', 'Restarted.') },
                      ),
                      act(
                        ps[0].pm2_env?.exec_mode === 'cluster_mode'
                          ? tr('Reload без простоя', 'Zero-downtime reload')
                          : 'Reload',
                        `PM2: reload ${name}`,
                        pm2(o, `reload ${target}`),
                        {
                          done:
                            ps[0].pm2_env?.exec_mode === 'cluster_mode'
                              ? tr(
                                  'Экземпляры перезапущены по одному — без простоя.',
                                  'Instances restarted one by one — no downtime.',
                                )
                              : tr(
                                  'Перезапущен. Без простоя reload работает только в режиме cluster.',
                                  'Restarted. Reload has no downtime only in cluster mode.',
                                ),
                        },
                      ),
                      act(tr('Остановить', 'Stop'), `PM2: stop ${name}`, pm2(o, `stop ${target}`), {
                        destructive: true,
                        confirm: tr(`Остановить ${name}?`, `Stop ${name}?`),
                        done: tr(
                          'Остановлен. Чтобы после перезагрузки он тоже не запускался, сохраните список.',
                          'Stopped. To keep it stopped after a reboot, save the list.',
                        ),
                      }),
                    ]
                  : []),
                ...(online.length < ps.length
                  ? [
                      act(
                        tr('Запустить', 'Start'),
                        `PM2: start ${name}`,
                        pm2(o, `restart ${target}`),
                        {
                          done: tr('Запущен.', 'Started.'),
                        },
                      ),
                    ]
                  : []),
                act(
                  tr('Сбросить счётчик рестартов', 'Reset restart count'),
                  `PM2: reset ${name}`,
                  pm2(o, `reset ${target}`),
                  { done: tr('Сброшен.', 'Reset.') },
                ),
              ],
            });
          }
        }
        return items;
      },
    },
    {
      key: 'boot',
      title: tr('Сохранение и автозапуск', 'Save and start on boot'),
      icon: ICON.boot,
      color: '#34C759',
      footer: tr(
        'PM2 после перезагрузки поднимает сохранённый список (pm2 save), если включён автозапуск (pm2 startup). Сохраняйте список после каждого изменения процессов.',
        'After a reboot PM2 brings back the saved list (pm2 save) if start on boot is on (pm2 startup). Save the list after every change to the processes.',
      ),
      load: async (s) => {
        const owners = await pm2Owners(s);
        const info = await sh(
          s,
          owners
            .map(
              (o) =>
                `printf '%s\\t' ${shq(o.home)}; (systemctl is-enabled pm2-${o.user} 2>/dev/null || echo off) | tr -d '\\n'; printf '\\t'; [ -f ${shq(o.home)}/dump.pm2 ] && date -r ${shq(o.home)}/dump.pm2 +%s || echo 0`,
            )
            .join('\n') || 'true',
        );
        const map = new Map(
          info.split('\n').map((l) => {
            const [h, en, t] = l.split('\t');
            return [h, { en, t: Number(t) }] as const;
          }),
        );
        return owners.map((o) => {
          const i = map.get(o.home);
          const boot = i?.en === 'enabled';
          return {
            id: o.home,
            title: o.user,
            subtitle: join(
              o.stopped
                ? tr('PM2 не запущен', 'PM2 not running')
                : tr('PM2 работает', 'PM2 running'),
              boot
                ? tr('автозапуск включён', 'starts on boot')
                : tr('автозапуск выключен', 'not started on boot'),
              i?.t
                ? tr(
                    `список сохранён ${ago(i.t * 1000)} назад`,
                    `list saved ${ago(i.t * 1000)} ago`,
                  )
                : tr('список не сохранён', 'list not saved'),
            ),
            tone: boot && i?.t ? 'ok' : 'warn',
            actions: [
              ...(o.stopped
                ? [
                    act(
                      tr('Поднять сохранённый список', 'Bring back the saved list'),
                      `PM2: resurrect (${o.user})`,
                      pm2(o, 'resurrect'),
                    ),
                  ]
                : [
                    act(
                      tr('Сохранить список процессов', 'Save the process list'),
                      `PM2: save (${o.user})`,
                      pm2(o, 'save'),
                      {
                        done: tr(
                          'Сохранено: после перезагрузки поднимутся эти процессы.',
                          'Saved: these processes come back after a reboot.',
                        ),
                      },
                    ),
                  ]),
              ...(boot
                ? []
                : [
                    act(
                      tr('Включить автозапуск', 'Start on boot'),
                      `PM2: startup (${o.user})`,
                      `out=$(env PATH=${shq(o.bin)}:$PATH ${shq(`${o.bin}/pm2`)} startup systemd -u ${shq(o.user)} --hp ${shq(o.home.replace(/\/\.pm2$/, ''))} 2>&1) || { printf '%s\n' "$out" | tail -n 8; exit 1; }
systemctl is-enabled pm2-${o.user} >/dev/null 2>&1 || { printf '%s\n' "$out" | tail -n 8; exit 1; }`,
                      {
                        done: tr(
                          `Включено: служба pm2-${o.user} поднимет сохранённый список после перезагрузки.`,
                          `On: the pm2-${o.user} service brings back the saved list after a reboot.`,
                        ),
                      },
                    ),
                  ]),
            ],
          };
        });
      },
    },
  ],
};

// ---------- Supervisor ----------

const SUP = 'supervisorctl';

const SUPERVISOR: RuntimeAdapter = {
  name: 'Supervisor',
  about: tr(
    'Программы под supervisord: воркеры очередей, боты, демоны.',
    'Programs under supervisord: queue workers, bots, daemons.',
  ),
  sections: [
    {
      key: 'programs',
      title: tr('Программы', 'Programs'),
      icon: ICON.proc,
      color: '#5856D6',
      load: async (s) =>
        (await sh(s, `${SUP} status 2>&1; true`))
          .split('\n')
          .map((l) => l.match(/^(\S+)\s+([A-Z]+)\s*(.*)$/))
          .filter(
            (m): m is RegExpMatchArray =>
              !!m &&
              /^(RUNNING|STOPPED|STARTING|BACKOFF|STOPPING|EXITED|FATAL|UNKNOWN)$/.test(m[2]),
          )
          .map((m) => {
            const [, name, state, rest] = m;
            return {
              id: name,
              title: name,
              subtitle: join(state, rest.replace(/^pid \d+,\s*/, '')),
              tone:
                state === 'RUNNING'
                  ? ('ok' as const)
                  : /FATAL|BACKOFF|EXITED/.test(state)
                    ? ('bad' as const)
                    : undefined,
              actions: [
                view(tr('Лог (stdout)', 'Log (stdout)'), `${SUP} tail -16000 ${shq(name)}`),
                view(
                  tr('Лог ошибок (stderr)', 'Error log (stderr)'),
                  `${SUP} tail -16000 ${shq(name)} stderr`,
                ),
                act(
                  tr('Перезапустить', 'Restart'),
                  `Supervisor: restart ${name}`,
                  `${SUP} restart ${shq(name)}`,
                ),
                state === 'RUNNING'
                  ? act(
                      tr('Остановить', 'Stop'),
                      `Supervisor: stop ${name}`,
                      `${SUP} stop ${shq(name)}`,
                      {
                        destructive: true,
                        confirm: tr(
                          `Остановить ${name}? С autostart=true он снова запустится после перезагрузки.`,
                          `Stop ${name}? With autostart=true it starts again after a reboot.`,
                        ),
                      },
                    )
                  : act(
                      tr('Запустить', 'Start'),
                      `Supervisor: start ${name}`,
                      `${SUP} start ${shq(name)}`,
                    ),
              ],
            };
          }),
      add: {
        label: tr('Применить изменения конфигов', 'Apply config changes'),
        fields: [],
        run: async (s) =>
          logged(s, 'Supervisor: reread + update', () =>
            sh(s, `${SUP} reread && ${SUP} update`),
          ).then((out) => out || tr('Конфиги не менялись.', 'No config changes.')),
      },
      footer: tr(
        '«Применить изменения конфигов» — supervisorctl reread и update: подхватывает новые и изменённые файлы в /etc/supervisor/conf.d и перезапускает только затронутые программы.',
        '“Apply config changes” runs supervisorctl reread and update: picks up new and changed files in /etc/supervisor/conf.d and restarts only the affected programs.',
      ),
    },
  ],
};

// ---------- Podman ----------

/** Makes `docker` and /var/run/docker.sock point at Podman: the app's Docker section then works with it. */
const PODMAN_COMPAT = String.raw`set -e
if command -v apt-get >/dev/null 2>&1; then
  DEBIAN_FRONTEND=noninteractive apt-get install -y -q podman-docker >/dev/null
  DEBIAN_FRONTEND=noninteractive apt-get install -y -q podman-compose >/dev/null 2>&1 || true
elif command -v dnf >/dev/null 2>&1; then
  dnf -y -q install podman-docker
  dnf -y -q install podman-compose >/dev/null 2>&1 || true
elif command -v zypper >/dev/null 2>&1; then
  zypper -n -q install podman-docker
elif command -v apk >/dev/null 2>&1; then
  apk add -q podman-docker
else
  echo "no package manager"; exit 1
fi
mkdir -p /etc/containers && touch /etc/containers/nodocker
if command -v systemctl >/dev/null 2>&1; then systemctl enable --now podman.socket >/dev/null 2>&1 || true; fi
if [ ! -e /var/run/docker.sock ] && [ -S /run/podman/podman.sock ]; then ln -s /run/podman/podman.sock /var/run/docker.sock; fi
docker --version`;

const PODMAN: RuntimeAdapter = {
  name: 'Podman',
  about: tr('Контейнеры без демона Docker.', 'Containers without the Docker daemon.'),
  sections: [
    {
      key: 'compat',
      title: tr('Совместимость с Docker', 'Docker compatibility'),
      icon: ICON.box,
      color: '#892CA0',
      footer: tr(
        'Пакет podman-docker даёт команду docker и сокет Docker поверх Podman. После этого раздел «Docker» приложения работает с контейнерами Podman: список, логи, запуск, compose (через podman-compose).',
        'The podman-docker package provides the docker command and Docker socket on top of Podman. Then the app’s Docker section works with Podman containers: list, logs, run, compose (via podman-compose).',
      ),
      load: async (s) => {
        const out = await sh(
          s,
          `podman --version; echo "ctr=$(podman ps -aq 2>/dev/null | wc -l) run=$(podman ps -q 2>/dev/null | wc -l)"; docker --version 2>/dev/null | grep -qi podman && echo shim=1; [ -S /var/run/docker.sock ] && echo sock=1; command -v docker >/dev/null 2>&1 && ! docker --version 2>/dev/null | grep -qi podman && echo realdocker=1; true`,
        );
        const shim = /shim=1/.test(out);
        const real = /realdocker=1/.test(out);
        const ctr = out.match(/ctr=(\d+) run=(\d+)/);
        return [
          {
            id: 'podman',
            title: out.split('\n')[0] || 'Podman',
            subtitle: join(
              ctr &&
                tr(
                  `контейнеров ${ctr[1]}, работает ${ctr[2]}`,
                  `${ctr[1]} containers, ${ctr[2]} running`,
                ),
              shim
                ? tr('команда docker → Podman', 'docker command → Podman')
                : real
                  ? tr('стоит и настоящий Docker', 'real Docker is installed too')
                  : tr('совместимость не включена', 'compatibility off'),
              /sock=1/.test(out) && tr('сокет есть', 'socket present'),
            ),
            tone: shim ? 'ok' : real ? undefined : 'warn',
            actions:
              shim || real
                ? []
                : [
                    act(
                      tr('Включить совместимость с Docker', 'Turn on Docker compatibility'),
                      'Podman: podman-docker',
                      PODMAN_COMPAT,
                      {
                        confirm: tr(
                          'Поставить пакет podman-docker (и podman-compose, если он есть в репозитории) и включить podman.socket?',
                          'Install podman-docker (and podman-compose when available) and enable podman.socket?',
                        ),
                      },
                    ),
                  ],
          },
        ];
      },
    },
  ],
};

// ---------- LXD / Incus ----------

type LxInst = {
  name: string;
  status: string;
  type: string;
  state?: {
    memory?: { usage?: number };
    cpu?: { usage?: number };
    network?: Record<string, { addresses?: { family: string; address: string; scope?: string }[] }>;
  } | null;
  snapshots?: { name: string; created_at?: string }[] | null;
};

function lxAdapter(kind: 'incus' | 'lxd'): RuntimeAdapter {
  const X = kind === 'incus' ? 'incus' : 'lxc';
  const snapCreate = (n: string, sn: string) =>
    kind === 'incus'
      ? `incus snapshot create ${shq(n)} ${shq(sn)}`
      : `lxc snapshot ${shq(n)} ${shq(sn)}`;
  const snapRestore = (n: string, sn: string) =>
    kind === 'incus'
      ? `incus snapshot restore ${shq(n)} ${shq(sn)}`
      : `lxc restore ${shq(n)} ${shq(sn)}`;
  return {
    name: kind === 'incus' ? 'Incus' : 'LXD',
    about: tr(
      'Системные контейнеры и виртуальные машины.',
      'System containers and virtual machines.',
    ),
    sections: [
      {
        key: 'instances',
        title: tr('Контейнеры и ВМ', 'Containers and VMs'),
        icon: ICON.vm,
        color: '#E95420',
        load: async (s) =>
          (JSON.parse((await sh(s, `${X} list --format json`)) || '[]') as LxInst[]).map((i) => {
            const ip = Object.entries(i.state?.network ?? {})
              .filter(([k]) => k !== 'lo')
              .flatMap(([, v]) => v.addresses ?? [])
              .find((a) => a.family === 'inet')?.address;
            const snaps = (i.snapshots ?? []).slice(-5).reverse();
            const running = i.status === 'Running';
            const stamp = () => `sm-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')}`;
            return {
              id: i.name,
              title: i.name,
              subtitle: join(
                i.status,
                i.type === 'virtual-machine' ? tr('ВМ', 'VM') : tr('контейнер', 'container'),
                ip,
                running && i.state?.memory?.usage ? mb(i.state.memory.usage) : '',
                snaps.length &&
                  tr(
                    `снапшотов ${(i.snapshots ?? []).length}`,
                    `${(i.snapshots ?? []).length} snapshots`,
                  ),
              ),
              tone: running ? ('ok' as const) : undefined,
              actions: [
                running
                  ? act(
                      tr('Перезапустить', 'Restart'),
                      `${X}: restart ${i.name}`,
                      `${X} restart ${shq(i.name)}`,
                    )
                  : act(
                      tr('Запустить', 'Start'),
                      `${X}: start ${i.name}`,
                      `${X} start ${shq(i.name)}`,
                    ),
                ...(running
                  ? [
                      act(
                        tr('Остановить', 'Stop'),
                        `${X}: stop ${i.name}`,
                        `${X} stop ${shq(i.name)}`,
                        {
                          destructive: true,
                          confirm: tr(`Остановить ${i.name}?`, `Stop ${i.name}?`),
                        },
                      ),
                    ]
                  : []),
                {
                  label: tr('Сделать снапшот', 'Take a snapshot'),
                  run: async (srv: Server) => {
                    const sn = stamp();
                    await logged(srv, `${X}: snapshot ${i.name}/${sn}`, () =>
                      sh(srv, snapCreate(i.name, sn)),
                    );
                    return tr(`Снапшот ${sn} создан.`, `Snapshot ${sn} created.`);
                  },
                },
                ...snaps.map((sn) =>
                  act(
                    tr(`Откатить к ${sn.name}`, `Roll back to ${sn.name}`),
                    `${X}: restore ${i.name}/${sn.name}`,
                    snapRestore(i.name, sn.name),
                    {
                      destructive: true,
                      confirm: tr(
                        `${i.name} вернётся к состоянию снапшота ${sn.name}${sn.created_at ? ` (${sn.created_at.slice(0, 16).replace('T', ' ')})` : ''}. Всё, что изменилось после него, пропадёт.`,
                        `${i.name} goes back to snapshot ${sn.name}. Everything changed since is lost.`,
                      ),
                      done: tr('Откат выполнен.', 'Rolled back.'),
                    },
                  ),
                ),
              ],
            };
          }),
      },
    ],
  };
}

const LXC: RuntimeAdapter = {
  name: 'LXC',
  about: tr('Классические контейнеры LXC (lxc-*).', 'Classic LXC containers (lxc-*).'),
  sections: [
    {
      key: 'containers',
      title: tr('Контейнеры', 'Containers'),
      icon: ICON.vm,
      color: '#E95420',
      load: async (s) =>
        (await sh(s, 'lxc-ls -f -F NAME,STATE,IPV4,AUTOSTART 2>/dev/null | tail -n +2'))
          .split('\n')
          .map((l) => l.trim().split(/\s+/))
          .filter((f) => f[0])
          .map(([name, state, ip, auto]) => ({
            id: name,
            title: name,
            subtitle: join(state, ip !== '-' && ip, auto === '1' && tr('автозапуск', 'autostart')),
            tone: state === 'RUNNING' ? ('ok' as const) : undefined,
            actions:
              state === 'RUNNING'
                ? [
                    act(tr('Остановить', 'Stop'), `lxc-stop ${name}`, `lxc-stop -n ${shq(name)}`, {
                      destructive: true,
                      confirm: tr(`Остановить ${name}?`, `Stop ${name}?`),
                    }),
                  ]
                : [
                    act(tr('Запустить', 'Start'), `lxc-start ${name}`, `lxc-start -n ${shq(name)}`),
                    act(
                      tr('Сделать снапшот', 'Take a snapshot'),
                      `lxc-snapshot ${name}`,
                      `lxc-snapshot -n ${shq(name)}`,
                    ),
                  ],
          })),
      footer: tr(
        'Снапшот LXC делается у остановленного контейнера.',
        'An LXC snapshot needs the container stopped.',
      ),
    },
  ],
};

// ---------- Proxmox VE ----------

type PveRes = {
  vmid: number;
  name?: string;
  type: 'qemu' | 'lxc';
  status: string;
  node: string;
  cpu?: number;
  maxcpu?: number;
  mem?: number;
  maxmem?: number;
  uptime?: number;
};

const PROXMOX: RuntimeAdapter = {
  name: 'Proxmox VE',
  about: tr('Виртуальные машины и контейнеры Proxmox.', 'Proxmox virtual machines and containers.'),
  ui: { port: 8006, https: true },
  sections: [
    {
      key: 'guests',
      title: tr('ВМ и контейнеры', 'VMs and containers'),
      icon: ICON.vm,
      color: '#E57000',
      load: async (s) => {
        const host = (await sh(s, 'hostname')).trim();
        return (
          JSON.parse(
            await sh(s, 'pvesh get /cluster/resources --type vm --output-format json'),
          ) as PveRes[]
        )
          .sort((a, b) => a.vmid - b.vmid)
          .map((g) => {
            const tool = g.type === 'qemu' ? 'qm' : 'pct';
            const label = `${g.vmid}${g.name ? ` ${g.name}` : ''}`;
            const running = g.status === 'running';
            const local = g.node === host;
            const cmd = (c: string) =>
              local ? c : `ssh -o BatchMode=yes root@${shq(g.node)} ${shq(c)}`;
            return {
              id: String(g.vmid),
              title: label,
              subtitle: join(
                g.type === 'qemu' ? tr('ВМ', 'VM') : 'LXC',
                g.status,
                g.node !== host && g.node,
                running && g.cpu != null && `CPU ${Math.round(g.cpu * 100)}%`,
                running && g.mem && g.maxmem ? `${mb(g.mem)} / ${mb(g.maxmem)}` : '',
                running && g.uptime
                  ? tr(
                      `работает ${ago(Date.now() - g.uptime * 1000)}`,
                      `up ${ago(Date.now() - g.uptime * 1000)}`,
                    )
                  : '',
              ),
              tone: running ? ('ok' as const) : undefined,
              actions: [
                ...(running
                  ? [
                      act(
                        tr('Выключить (корректно)', 'Shut down (clean)'),
                        `Proxmox: shutdown ${label}`,
                        cmd(`${tool} shutdown ${g.vmid}`),
                        {
                          confirm: tr(`Корректно выключить ${label}?`, `Shut down ${label}?`),
                          done: tr('Выключается.', 'Shutting down.'),
                        },
                      ),
                      act(
                        tr('Перезагрузить', 'Reboot'),
                        `Proxmox: reboot ${label}`,
                        cmd(`${tool} reboot ${g.vmid}`),
                        { confirm: tr(`Перезагрузить ${label}?`, `Reboot ${label}?`) },
                      ),
                      act(
                        tr('Остановить принудительно', 'Force stop'),
                        `Proxmox: stop ${label}`,
                        cmd(`${tool} stop ${g.vmid}`),
                        {
                          destructive: true,
                          confirm: tr(
                            `Это как выдернуть питание: несохранённые данные внутри ${label} пропадут. Остановить?`,
                            `Like pulling the plug: unsaved data inside ${label} is lost. Stop?`,
                          ),
                        },
                      ),
                    ]
                  : [
                      act(
                        tr('Запустить', 'Start'),
                        `Proxmox: start ${label}`,
                        cmd(`${tool} start ${g.vmid}`),
                        { done: tr('Запускается.', 'Starting.') },
                      ),
                    ]),
                {
                  label: tr('Сделать бэкап (vzdump)', 'Back up (vzdump)'),
                  confirm: tr(
                    `Бэкап ${label} в режиме snapshot (без остановки) на первое хранилище для бэкапов. Пойдёт в фоне, займёт от минут до часов.`,
                    `Back up ${label} in snapshot mode (no downtime) to the first backup storage. Runs in the background, minutes to hours.`,
                  ),
                  run: async (srv: Server) => {
                    await logged(srv, `Proxmox: vzdump ${label}`, () =>
                      sh(
                        srv,
                        cmd(
                          `st=$(pvesh get /nodes/$(hostname)/storage --content backup --output-format json | grep -o '"storage":"[^"]*"' | head -n 1 | cut -d'"' -f4); [ -n "$st" ] || { echo "no backup storage"; exit 1; }; nohup vzdump ${g.vmid} --mode snapshot --compress zstd --storage "$st" > /var/log/sm-vzdump-${g.vmid}.log 2>&1 & echo "storage=$st"`,
                        ),
                      ),
                    );
                    return tr(
                      'Бэкап запущен. Он появится в разделе «Бэкапы», ход — в журнале задач Proxmox.',
                      'Backup started. It appears under Backups; progress is in the Proxmox task log.',
                    );
                  },
                },
              ],
            };
          });
      },
    },
    {
      key: 'backups',
      title: tr('Бэкапы', 'Backups'),
      icon: ICON.backup,
      color: '#8E8E93',
      footer: tr(
        'Восстановление — в веб-интерфейсе Proxmox (кнопка «Открыть веб-интерфейс»): там выбирается хранилище и номер новой машины.',
        'Restore in the Proxmox web UI (“Open web UI”): it asks for the storage and the new guest’s number.',
      ),
      load: async (s) => {
        const out = await sh(
          s,
          `N=$(hostname); for st in $(pvesh get /nodes/$N/storage --content backup --output-format json | grep -o '"storage":"[^"]*"' | cut -d'"' -f4); do pvesh get /nodes/$N/storage/$st/content --content backup --output-format json; echo; done`,
        );
        const items: PanelItem[] = [];
        for (const l of out.split('\n')) {
          if (!l.trim().startsWith('[')) continue;
          for (const b of JSON.parse(l) as {
            volid: string;
            size?: number;
            ctime?: number;
            vmid?: number;
          }[])
            items.push({
              id: b.volid,
              title: b.volid.split('/').pop() ?? b.volid,
              subtitle: join(
                b.vmid != null && `VMID ${b.vmid}`,
                b.size ? mb(b.size) : '',
                b.ctime ? new Date(b.ctime * 1000).toLocaleString() : '',
                b.volid.split(':')[0],
              ),
            });
        }
        return items.sort((a, b) => b.title.localeCompare(a.title));
      },
    },
  ],
};

// ---------- Laravel / Django ----------

type Project = { dir: string; owner: string; meta: string };

const FIND_PROJECTS = (name: string, grepFile: string, needle: string) =>
  String.raw`find /var/www /srv /opt /home -maxdepth 4 \( -name node_modules -o -name vendor -o -name .git -o -name venv -o -name .venv \) -prune -o -name ${name} -type f -print 2>/dev/null | head -n 50 | while read -r f; do
  d=$(dirname "$f"); grep -q ${needle} "${grepFile}" 2>/dev/null || continue
  printf 'p\t%s\t%s\t' "$d" "$(stat -c %U "$d")"
  META
  echo
done`;

const LARAVEL_LIST = FIND_PROJECTS('artisan', '$d/composer.json', 'laravel/framework').replace(
  'META',
  String.raw`v=$(grep -A4 '"name": "laravel/framework"' "$d/composer.lock" 2>/dev/null | grep -m1 '"version"' | cut -d'"' -f4)
  e=$(grep -m1 '^APP_ENV=' "$d/.env" 2>/dev/null | cut -d= -f2); g=$(grep -m1 '^APP_DEBUG=' "$d/.env" 2>/dev/null | cut -d= -f2)
  dn=0; [ -f "$d/storage/framework/down" ] && dn=1
  printf 'v=%s env=%s debug=%s down=%s' "$v" "$e" "$g" "$dn"`,
);

const metaOf = (m: string, k: string) => m.match(new RegExp(`(?:^| )${k}=(\\S*)`))?.[1] ?? '';

function projects(out: string): Project[] {
  return out
    .split('\n')
    .map((l) => l.split('\t'))
    .filter((f) => f[0] === 'p' && f[1])
    .map((f) => ({ dir: f[1], owner: f[2] || 'root', meta: f[3] ?? '' }));
}

const LARAVEL: RuntimeAdapter = {
  name: 'Laravel',
  about: tr(
    'Проекты Laravel: команды artisan от имени владельца файлов проекта.',
    'Laravel projects: artisan commands as the owner of the project files.',
  ),
  sections: [
    {
      key: 'projects',
      title: tr('Проекты', 'Projects'),
      icon: ICON.app,
      color: '#FF2D20',
      footer: tr(
        'Ищутся в /var/www, /srv, /opt и /home (до 4 уровней вглубь).',
        'Looked up in /var/www, /srv, /opt and /home (up to 4 levels deep).',
      ),
      load: async (s) =>
        projects(await sh(s, LARAVEL_LIST)).map((p) => {
          const a = (c: string) => asUser(p.owner, `php artisan ${c} 2>&1`, p.dir);
          const down = metaOf(p.meta, 'down') === '1';
          const env = metaOf(p.meta, 'env');
          const debug = metaOf(p.meta, 'debug') === 'true';
          const name = p.dir.split('/').filter(Boolean).slice(-2).join('/');
          return {
            id: p.dir,
            title: p.dir,
            subtitle: join(
              metaOf(p.meta, 'v') && `Laravel ${metaOf(p.meta, 'v').replace(/^v/, '')}`,
              p.owner,
              env,
              debug &&
                env === 'production' &&
                tr('⚠️ APP_DEBUG=true на проде', '⚠️ APP_DEBUG=true in production'),
              down && tr('режим обслуживания', 'maintenance mode'),
            ),
            tone: down || (debug && env === 'production') ? ('warn' as const) : ('ok' as const),
            actions: [
              view(tr('Статус миграций', 'Migration status'), a('migrate:status')),
              act(
                tr('Применить миграции', 'Run migrations'),
                `Laravel ${name}: migrate`,
                a('migrate --force'),
                {
                  confirm: tr(
                    'Изменит структуру базы данных проекта. Сделайте бэкап базы, если не уверены. Применить?',
                    'Changes the project’s database structure. Back up the database if unsure. Run?',
                  ),
                },
              ),
              act(
                tr('Очистить кеши', 'Clear caches'),
                `Laravel ${name}: optimize:clear`,
                a('optimize:clear'),
              ),
              act(
                tr('Закешировать конфиг и маршруты', 'Cache config and routes'),
                `Laravel ${name}: optimize`,
                a('optimize'),
              ),
              act(
                tr('Перезапустить воркеры очередей', 'Restart queue workers'),
                `Laravel ${name}: queue:restart`,
                a('queue:restart'),
                {
                  done: tr(
                    'Воркеры перезапустятся после текущих задач (если ими управляет Supervisor или systemd).',
                    'Workers restart after their current jobs (when Supervisor or systemd runs them).',
                  ),
                },
              ),
              view(tr('Неудачные задания', 'Failed jobs'), a('queue:failed')),
              down
                ? act(
                    tr('Выключить режим обслуживания', 'Leave maintenance mode'),
                    `Laravel ${name}: up`,
                    a('up'),
                  )
                : act(
                    tr('Включить режим обслуживания', 'Enter maintenance mode'),
                    `Laravel ${name}: down`,
                    a('down'),
                    {
                      destructive: true,
                      confirm: tr(
                        'Сайт начнёт отвечать 503 «Ведутся работы», пока режим не выключат. Включить?',
                        'The site answers 503 “Under maintenance” until it’s turned off. Enter?',
                      ),
                    },
                  ),
              view(tr('Сведения о проекте', 'About the project'), a('about')),
            ],
          };
        }),
    },
  ],
};

const DJANGO_LIST = FIND_PROJECTS('manage.py', '$f', 'DJANGO_SETTINGS_MODULE').replace(
  'META',
  String.raw`py=""; for c in "$d/venv" "$d/.venv" "$d/env" "$d/../venv" "$d/../.venv"; do [ -x "$c/bin/python" ] && { py=$(cd "$c" && pwd)/bin/python; break; }; done
  printf 'py=%s' "${'$'}{py:-python3}"`,
);

const DJANGO: RuntimeAdapter = {
  name: 'Django',
  about: tr(
    'Проекты Django: manage.py через виртуальное окружение проекта.',
    'Django projects: manage.py with the project’s virtualenv.',
  ),
  sections: [
    {
      key: 'projects',
      title: tr('Проекты', 'Projects'),
      icon: ICON.app,
      color: '#0C4B33',
      footer: tr(
        'Python берётся из venv, .venv или env рядом с manage.py, иначе системный python3. Если настройки проекта читают переменные из systemd или .env — команды увидят только .env.',
        'Python comes from venv, .venv or env next to manage.py, else the system python3. Settings read from systemd variables aren’t seen — only .env.',
      ),
      load: async (s) =>
        projects(await sh(s, DJANGO_LIST)).map((p) => {
          const py = metaOf(p.meta, 'py') || 'python3';
          const m = (c: string) => asUser(p.owner, `${shq(py)} manage.py ${c} 2>&1`, p.dir);
          const name = p.dir.split('/').filter(Boolean).slice(-2).join('/');
          return {
            id: p.dir,
            title: p.dir,
            subtitle: join(
              p.owner,
              py === 'python3'
                ? tr('системный python3', 'system python3')
                : py.replace(`${p.dir}/`, ''),
            ),
            actions: [
              view(
                tr('Миграции (что не применено)', 'Migrations (unapplied)'),
                `${m('showmigrations --plan')} | grep -v '\\[X\\]' | tail -n 80`,
              ),
              act(
                tr('Применить миграции', 'Run migrations'),
                `Django ${name}: migrate`,
                m('migrate --noinput'),
                {
                  confirm: tr(
                    'Изменит структуру базы данных проекта. Сделайте бэкап базы, если не уверены. Применить?',
                    'Changes the project’s database structure. Back up the database if unsure. Run?',
                  ),
                },
              ),
              act(
                tr('Собрать статику', 'Collect static files'),
                `Django ${name}: collectstatic`,
                m('collectstatic --noinput'),
              ),
              view(tr('Проверка для продакшена', 'Production check'), m('check --deploy')),
              act(
                tr('Удалить истёкшие сессии', 'Clear expired sessions'),
                `Django ${name}: clearsessions`,
                m('clearsessions'),
                { done: tr('Готово.', 'Done.') },
              ),
            ],
          };
        }),
    },
  ],
};

// ---------- Dokku, Coolify, CapRover ----------

const DOKKU: RuntimeAdapter = {
  name: 'Dokku',
  about: tr('Приложения Dokku (git push → деплой).', 'Dokku apps (git push → deploy).'),
  sections: [
    {
      key: 'apps',
      title: tr('Приложения', 'Apps'),
      icon: ICON.app,
      color: '#1F6FEB',
      load: async (s) => {
        const out = await sh(
          s,
          `for a in $(dokku --quiet apps:list 2>/dev/null); do printf '%s\\t' "$a"; dokku ps:report "$a" 2>/dev/null | grep -iE 'Deployed:|Running:|Processes:' | awk -F: '{gsub(/ /,"",$2); printf "%s=%s ", tolower($1), $2}' ; echo; done`,
        );
        return out
          .split('\n')
          .filter((l) => l.includes('\t'))
          .map((l) => {
            const [app, rest] = l.split('\t');
            const running = /running=true/i.test(rest);
            const deployed = /deployed=true/i.test(rest);
            return {
              id: app,
              title: app,
              subtitle: join(
                deployed
                  ? running
                    ? tr('работает', 'running')
                    : tr('остановлено', 'stopped')
                  : tr('не задеплоено', 'not deployed'),
                rest.match(/processes=(\d+)/i)?.[1] &&
                  tr(
                    `процессов ${rest.match(/processes=(\d+)/i)![1]}`,
                    `${rest.match(/processes=(\d+)/i)![1]} processes`,
                  ),
              ),
              tone: running ? ('ok' as const) : deployed ? ('bad' as const) : undefined,
              actions: [
                view(tr('Логи', 'Logs'), `dokku logs ${shq(app)} -n 200 2>&1`),
                act(
                  tr('Перезапустить', 'Restart'),
                  `Dokku: restart ${app}`,
                  tailed(`dokku ps:restart ${shq(app)}`, 5),
                ),
                act(
                  tr('Пересобрать и задеплоить', 'Rebuild and deploy'),
                  `Dokku: rebuild ${app}`,
                  tailed(`dokku ps:rebuild ${shq(app)}`, 8),
                  {
                    confirm: tr(
                      `Пересобрать ${app} из последнего кода? Это может занять несколько минут.`,
                      `Rebuild ${app} from the latest code? It can take minutes.`,
                    ),
                  },
                ),
                running
                  ? act(
                      tr('Остановить', 'Stop'),
                      `Dokku: stop ${app}`,
                      tailed(`dokku ps:stop ${shq(app)}`, 3),
                      { destructive: true, confirm: tr(`Остановить ${app}?`, `Stop ${app}?`) },
                    )
                  : act(
                      tr('Запустить', 'Start'),
                      `Dokku: start ${app}`,
                      tailed(`dokku ps:start ${shq(app)}`, 3),
                    ),
                act(
                  tr("Включить Let's Encrypt", "Enable Let's Encrypt"),
                  `Dokku: letsencrypt ${app}`,
                  tailed(`dokku letsencrypt:enable ${shq(app)}`, 6),
                ),
                view(
                  tr('Отчёт', 'Report'),
                  `dokku ps:report ${shq(app)} 2>&1; dokku domains:report ${shq(app)} 2>&1`,
                ),
              ],
            };
          });
      },
    },
  ],
};

/** Containers as list items with logs, restart and start/stop (Docker CLI). */
function containerItems(out: string, label: (name: string, extra: string[]) => string) {
  return out
    .split('\n')
    .filter((l) => l.includes('\t'))
    .map((l) => {
      const [name, state, status, ...extra] = l.split('\t');
      const running = state === 'running';
      const title = label(name, extra);
      return {
        id: name,
        title,
        subtitle: join(status, title !== name && name),
        tone: running ? ('ok' as const) : ('bad' as const),
        actions: [
          view(tr('Логи', 'Logs'), `docker logs --tail 200 ${shq(name)} 2>&1`),
          act(
            tr('Перезапустить', 'Restart'),
            `Docker: restart ${name}`,
            tailed(`docker restart ${shq(name)}`, 3),
          ),
          running
            ? act(
                tr('Остановить', 'Stop'),
                `Docker: stop ${name}`,
                tailed(`docker stop ${shq(name)}`, 3),
                { destructive: true, confirm: tr(`Остановить ${name}?`, `Stop ${name}?`) },
              )
            : act(
                tr('Запустить', 'Start'),
                `Docker: start ${name}`,
                tailed(`docker start ${shq(name)}`, 3),
              ),
        ],
      };
    });
}

const PS_FMT = `'{{.Names}}\t{{.State}}\t{{.Status}}\t{{.Label "coolify.projectName"}}\t{{.Label "coolify.resourceName"}}'`;

const COOLIFY: RuntimeAdapter = {
  name: 'Coolify',
  about: tr(
    'Приложения, базы и сервисы Coolify. Деплой, переменные и домены — в веб-интерфейсе Coolify.',
    'Coolify apps, databases and services. Deploys, variables and domains live in the Coolify web UI.',
  ),
  ui: { port: 8000, https: false },
  sections: [
    {
      key: 'apps',
      title: tr('Приложения и базы', 'Apps and databases'),
      icon: ICON.app,
      color: '#6B16ED',
      load: async (s) =>
        containerItems(
          await sh(s, `docker ps -a --filter label=coolify.managed=true --format ${PS_FMT}`),
          (name, [project, resource]) =>
            resource ? (project ? `${project} / ${resource}` : resource) : name,
        ).filter((it) => !/^coolify(-|$)/.test(it.id)),
    },
    {
      key: 'system',
      title: tr('Сам Coolify', 'Coolify itself'),
      icon: ICON.proc,
      color: '#8E8E93',
      footer: tr(
        'Служебные контейнеры: панель, её база, Redis, realtime и прокси.',
        'Its own containers: the panel, its database, Redis, realtime and the proxy.',
      ),
      load: async (s) =>
        containerItems(
          await sh(s, `docker ps -a --filter name=^coolify --format ${PS_FMT}`),
          (name) => name,
        ),
    },
  ],
};

/** CapRover apps are swarm services named srv-captain--<app>. */
function serviceItems(out: string, strip: string) {
  return out
    .split('\n')
    .filter((l) => l.includes('\t'))
    .map((l) => {
      const [name, replicas, image] = l.split('\t');
      const [up, want] = replicas.split('/').map((x) => parseInt(x, 10));
      const app = name.startsWith(strip) ? name.slice(strip.length) : name;
      return {
        id: name,
        title: app,
        subtitle: join(
          want === 0
            ? tr('остановлено', 'stopped')
            : tr(`экземпляров ${replicas}`, `instances ${replicas}`),
          image,
        ),
        tone: want === 0 ? undefined : up >= want ? ('ok' as const) : ('bad' as const),
        actions: [
          view(tr('Логи', 'Logs'), `docker service logs --tail 200 --raw ${shq(name)} 2>&1`),
          act(
            tr('Перезапустить', 'Restart'),
            `CapRover: restart ${app}`,
            tailed(`docker service update --force --detach ${shq(name)}`, 3),
          ),
          want === 0
            ? act(
                tr('Запустить', 'Start'),
                `CapRover: start ${app}`,
                tailed(`docker service scale --detach ${shq(name)}=1`, 3),
              )
            : act(
                tr('Остановить', 'Stop'),
                `CapRover: stop ${app}`,
                tailed(`docker service scale --detach ${shq(name)}=0`, 3),
                { destructive: true, confirm: tr(`Остановить ${app}?`, `Stop ${app}?`) },
              ),
        ],
      };
    });
}

const SVC_FMT = `'{{.Name}}\t{{.Replicas}}\t{{.Image}}'`;

const CAPROVER: RuntimeAdapter = {
  name: 'CapRover',
  about: tr(
    'Приложения CapRover. Деплой, домены и HTTPS — в веб-интерфейсе CapRover.',
    'CapRover apps. Deploys, domains and HTTPS live in the CapRover web UI.',
  ),
  ui: { port: 3000, https: false },
  sections: [
    {
      key: 'apps',
      title: tr('Приложения', 'Apps'),
      icon: ICON.app,
      color: '#1C7CD6',
      load: async (s) =>
        serviceItems(
          await sh(s, `docker service ls --filter name=srv-captain-- --format ${SVC_FMT}`),
          'srv-captain--',
        ),
    },
    {
      key: 'system',
      title: tr('Сам CapRover', 'CapRover itself'),
      icon: ICON.proc,
      color: '#8E8E93',
      load: async (s) =>
        serviceItems(
          await sh(s, `docker service ls --filter name=captain- --format ${SVC_FMT}`),
          'captain-',
        ),
    },
  ],
};

export const RUNTIMES: Record<RuntimeId, RuntimeAdapter> = {
  pm2: PM2,
  supervisor: SUPERVISOR,
  podman: PODMAN,
  incus: lxAdapter('incus'),
  lxd: lxAdapter('lxd'),
  lxc: LXC,
  proxmox: PROXMOX,
  laravel: LARAVEL,
  django: DJANGO,
  dokku: DOKKU,
  coolify: COOLIFY,
  caprover: CAPROVER,
};

/** Runtimes whose commands ran against a live install here. */
export const RUNTIMES_TESTED: Partial<Record<RuntimeId, true>> = {
  pm2: true,
  supervisor: true,
  podman: true,
  lxc: true,
  laravel: true,
  django: true,
};

// ---------- installing a PaaS ----------

export type PaasId = 'coolify' | 'caprover';

export const PAAS: Record<PaasId, { name: string; text: string; minutes: number; script: string }> =
  {
    coolify: {
      name: 'Coolify',
      text: tr(
        'Бесплатный self-hosted аналог Heroku/Vercel: деплой из Git, базы, HTTPS. Ставит Docker и свой прокси на порты 80 и 443. Нужны 2 ГБ памяти и чистый сервер (без nginx и Apache).',
        'A free self-hosted Heroku/Vercel: deploys from Git, databases, HTTPS. Installs Docker and its own proxy on ports 80 and 443. Needs 2 GB memory and a clean server (no nginx or Apache).',
      ),
      minutes: 10,
      // The official installer (coolify.io/docs/get-started/installation).
      script: `set -e
curl -fsSL https://cdn.coollabs.io/coolify/install.sh -o /tmp/coolify-install.sh
bash /tmp/coolify-install.sh
rm -f /tmp/coolify-install.sh`,
    },
    caprover: {
      name: 'CapRover',
      text: tr(
        'Бесплатная PaaS на Docker Swarm: приложения в один клик, деплой из Git, HTTPS. Занимает порты 80, 443 и 3000. Нужен чистый сервер (без nginx и Apache). Пароль по умолчанию — captain42, смените его сразу.',
        'A free PaaS on Docker Swarm: one-click apps, deploys from Git, HTTPS. Takes ports 80, 443 and 3000. Needs a clean server (no nginx or Apache). The default password is captain42, change it right away.',
      ),
      minutes: 5,
      // The official one-liner (caprover.com/docs/get-started.html); Docker first if missing.
      script: `set -e
if ! command -v docker >/dev/null 2>&1; then curl -fsSL https://get.docker.com -o /tmp/get-docker.sh && sh /tmp/get-docker.sh && rm -f /tmp/get-docker.sh; fi
docker run -d -p 80:80 -p 443:443 -p 3000:3000 -e ACCEPTED_TERMS=true -v /var/run/docker.sock:/var/run/docker.sock -v /captain:/captain caprover/caprover
echo "Waiting for CapRover to start…"
for i in $(seq 1 60); do docker service ls --format '{{.Name}}' 2>/dev/null | grep -q '^captain-captain$' && break; sleep 5; done
docker service ls --filter name=captain- --format '{{.Name}} {{.Replicas}}'`,
    },
  };
