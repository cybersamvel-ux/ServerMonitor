/**
 * Editing a config file on the server: the new text is written next to the
 * file, a dated backup is kept, the program's own checker runs (nginx -t,
 * sshd -t, visudo -c…) and a failed check puts the old file back. Applying
 * (reload) is a separate step; for sshd the app logs in anew and rolls
 * back if it can't.
 */
import { logged } from './action-log';
import { base64Encode, runShell, shq } from './agent';
import { tr } from './i18n';
import { isWindowsPath, psq } from './os-packages';
import { psCommand } from './platform';
import { RELOAD_SSHD, verifyLogin } from './security';
import { getServer, type Server } from './servers';

export type Checker = {
  /** What validates the file, for the UI. */
  label: string;
  /** Shell run after the new file is in place ($F); non-zero = invalid. */
  check?: string;
  /** Checks the candidate ($N) before it replaces the file. */
  precheck?: string;
  reloadLabel?: string;
  reload?: string;
  sshd?: boolean;
  /** Extra warning shown above the editor. */
  warning?: string;
};

const has = (bin: string, cmd: string) =>
  `if command -v ${bin} >/dev/null 2>&1; then ${cmd}; else echo "(${bin} ${tr('не найден — проверка пропущена', 'not found — check skipped')})"; fi`;

/** Reload with whatever init the server has (systemd, OpenRC, FreeBSD rc.d, sysv). */
const reloadSvc = (name: string) =>
  `if [ -d /run/systemd/system ]; then systemctl reload ${name}; elif command -v rc-service >/dev/null 2>&1; then rc-service ${name} reload; elif [ "$(uname -s)" = FreeBSD ]; then service ${name} onereload; else service ${name} reload; fi`;

/** Debian's apache2ctl, everyone else's apachectl. */
const APACHE_TEST =
  'if command -v apache2ctl >/dev/null 2>&1; then apache2ctl configtest; else apachectl configtest; fi';

/** "Same file" stamp: GNU/BusyBox stat, then BSD stat. */
const STAT = (f: string) =>
  `stat -c '%Y %s' -- ${f} 2>/dev/null || stat -f '%m %z' -- ${f} 2>/dev/null || echo none`;

export function checkerFor(path: string): Checker | null {
  // Windows files: no checkers (they're all Unix tools).
  if (isWindowsPath(path)) return null;
  const name = path.split('/').pop() ?? '';
  if (/^\/(usr\/local\/)?etc\/nginx\//.test(path))
    return {
      label: 'nginx -t',
      check: has('nginx', 'nginx -t'),
      reloadLabel: tr('Перезагрузить nginx', 'Reload nginx'),
      reload: `{ ${reloadSvc('nginx')}; } || nginx -s reload`,
    };
  if (/^\/etc\/ssh\/sshd_config(\.d\/.*)?$/.test(path))
    return {
      label: 'sshd -t',
      check: '"$(command -v sshd || echo /usr/sbin/sshd)" -t',
      reloadLabel: tr('Применить настройки SSH', 'Apply SSH settings'),
      reload: RELOAD_SSHD,
      sshd: true,
      warning: tr(
        'Ошибка в настройках SSH может закрыть доступ к серверу. После применения приложение войдёт заново и вернёт старый файл, если не получится.',
        'A mistake in SSH settings can lock you out of the server. After applying, the app signs in again and restores the old file if that fails.',
      ),
    };
  // /etc/apache2: Debian, Alpine and openSUSE (service apache2); /etc/httpd: RHEL, Arch; FreeBSD apache24.
  const apache = path.match(/^\/(?:etc\/(apache2|httpd)|usr\/local\/etc\/(apache24))\//);
  if (apache)
    return {
      label: 'apachectl configtest',
      check: APACHE_TEST,
      reloadLabel: tr('Перезагрузить Apache', 'Reload Apache'),
      reload: reloadSvc(apache[1] ?? apache[2]),
    };
  const caddy = path.match(/^\/(usr\/local\/)?etc\/caddy\//);
  if (caddy)
    return {
      label: 'caddy validate',
      check: has(
        'caddy',
        `caddy validate --config /${caddy[1] ?? ''}etc/caddy/Caddyfile --adapter caddyfile`,
      ),
      reloadLabel: tr('Перезагрузить Caddy', 'Reload Caddy'),
      reload: reloadSvc('caddy'),
    };
  // PostgreSQL: pg_reload_conf() re-reads both files with no downtime.
  if (/\/(postgresql\.conf|pg_hba\.conf)$/.test(path))
    return {
      label: 'PostgreSQL',
      reloadLabel: tr('Применить (без перезапуска)', 'Apply (no restart)'),
      reload: `su postgres -s /bin/sh -c "cd / && psql -AtXq -c 'select pg_reload_conf()'" | grep -q t && su postgres -s /bin/sh -c "cd / && psql -AtXq -c 'select count(*) from pg_hba_file_rules where error is not null'" 2>/dev/null | grep -qx 0`,
      warning: tr(
        'Большинство настроек применяются без перезапуска. listen_addresses, port, shared_buffers и max_connections — только после перезапуска базы (экран «Базы данных» → база → «Перезапустить»).',
        'Most settings apply without a restart. listen_addresses, port, shared_buffers and max_connections need a database restart (Databases → the database → Restart).',
      ),
    };
  // MySQL / MariaDB, Redis, MongoDB: settings apply on a restart.
  const dbRestart = (names: string) =>
    `sm_rs() { for u in ${names}; do if [ -d /run/systemd/system ]; then systemctl cat "$u" >/dev/null 2>&1 && { systemctl restart "$u"; return $?; }; elif command -v rc-service >/dev/null 2>&1; then [ -x "/etc/init.d/$u" ] && { rc-service "$u" restart; return $?; }; elif [ -x "/usr/local/etc/rc.d/$u" ]; then service "$u" restart; return $?; elif [ -x "/etc/init.d/$u" ]; then "/etc/init.d/$u" restart; return $?; fi; done; return 1; }; sm_rs`;
  if (/^\/(usr\/local\/)?etc\/(mysql\/|my\.cnf)/.test(path))
    return {
      label: 'MySQL / MariaDB',
      reloadLabel: tr('Перезапустить базу', 'Restart the database'),
      reload: dbRestart('mariadb mysql mysqld mysql-server'),
      warning: tr(
        'Настройки применяются перезапуском базы: подключения оборвутся на несколько секунд. Если в файле ошибка, база не запустится — тогда верните прошлую версию.',
        'Settings apply on a database restart: connections drop for a few seconds. With an error in the file the database won’t start — then restore the previous version.',
      ),
    };
  if (/^\/(usr\/local\/)?etc\/(redis\/|redis\.conf|valkey\/)/.test(path))
    return {
      label: 'Redis',
      reloadLabel: tr('Перезапустить Redis', 'Restart Redis'),
      reload: dbRestart('redis-server redis valkey'),
      warning: tr(
        'Настройки применяются перезапуском Redis. Данные в памяти сохранятся, только если включено сохранение на диск (save / appendonly).',
        'Settings apply on a Redis restart. In-memory data survives only if persistence is on (save / appendonly).',
      ),
    };
  if (/^\/(etc\/mongod\.conf|usr\/local\/etc\/mongodb\.conf)$/.test(path))
    return {
      label: 'MongoDB',
      reloadLabel: tr('Перезапустить MongoDB', 'Restart MongoDB'),
      reload: dbRestart('mongod mongodb'),
    };
  // Our Caddy container: /opt/caddy is mounted as /etc/caddy.
  if (/^\/opt\/caddy\//.test(path))
    return {
      label: 'caddy validate (Docker)',
      check:
        'docker exec sm-caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile',
      reloadLabel: tr('Перезагрузить Caddy', 'Reload Caddy'),
      reload: 'docker exec sm-caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile',
    };
  // Our Traefik container: routes in dynamic/ are picked up live; traefik.yml needs a restart.
  if (/^\/opt\/traefik\/dynamic\//.test(path))
    return {
      label: 'Traefik',
      warning: tr(
        'Traefik подхватывает маршруты из этой папки сам, через пару секунд после сохранения. Ошибку покажет журнал контейнера sm-traefik.',
        'Traefik picks up routes from this folder by itself a few seconds after saving. Errors show up in the sm-traefik container log.',
      ),
    };
  if (path === '/opt/traefik/traefik.yml')
    return {
      label: 'Traefik',
      reloadLabel: tr('Перезапустить Traefik', 'Restart Traefik'),
      reload:
        'docker restart sm-traefik >/dev/null && sleep 2 && docker ps --format "{{.Names}}" | grep -qx sm-traefik',
      warning: tr(
        'Основные настройки Traefik применяются перезапуском контейнера — сайты пропадут на пару секунд.',
        'Traefik’s main settings apply on a container restart — sites go down for a couple of seconds.',
      ),
    };
  if (/^\/etc\/haproxy\//.test(path))
    return {
      label: 'haproxy -c',
      check: has('haproxy', 'haproxy -c -f /etc/haproxy/haproxy.cfg'),
      reloadLabel: tr('Перезагрузить HAProxy', 'Reload HAProxy'),
      reload: reloadSvc('haproxy'),
    };
  if (/^\/(usr\/local\/)?etc\/sudoers(\.d\/.*)?$/.test(path))
    return {
      label: 'visudo -c',
      precheck: 'visudo -cf "$N"',
      check: 'visudo -c',
      warning: tr(
        'Ошибка в sudoers может отнять sudo у всех. Файл проверяется до замены.',
        'A mistake in sudoers can take sudo away from everyone. The file is checked before it is replaced.',
      ),
    };
  if (/^\/etc\/fail2ban\//.test(path))
    return {
      label: 'fail2ban-client -t',
      check: has('fail2ban-client', 'fail2ban-client -t'),
      reloadLabel: tr('Перезагрузить fail2ban', 'Reload fail2ban'),
      reload: 'fail2ban-client reload',
    };
  if (/^\/etc\/postfix\//.test(path))
    return {
      label: 'postfix check',
      check: has('postfix', 'postfix check'),
      reloadLabel: tr('Перезагрузить Postfix', 'Reload Postfix'),
      reload: 'postfix reload',
    };
  if (path === '/etc/fstab')
    return {
      label: 'findmnt --verify',
      check: has('findmnt', 'findmnt --verify --tab-file "$F"'),
      warning: tr(
        'Ошибка в fstab может помешать серверу загрузиться. Файл проверяется после сохранения.',
        'A mistake in fstab can keep the server from booting. The file is checked after saving.',
      ),
    };
  if (/^(docker-)?compose\.ya?ml$/.test(name))
    return {
      label: 'docker compose config',
      check: has('docker', 'docker compose -f "$F" config -q'),
      reloadLabel: tr('Пересоздать изменённые контейнеры', 'Recreate changed containers'),
      reload: 'cd "$(dirname "$F")" && docker compose -f "$F" up -d 2>&1 | tail -n 20',
    };
  if (/\.json$/.test(name))
    return {
      label: tr('проверка JSON', 'JSON check'),
      check:
        'if command -v python3 >/dev/null 2>&1; then python3 -m json.tool "$F" >/dev/null; elif command -v jq >/dev/null 2>&1; then jq empty "$F"; fi',
    };
  if (/^\/etc\/systemd\/system\/.+\.(service|timer|socket|mount|path)$/.test(path))
    return {
      label: 'systemd',
      reloadLabel: tr('Перечитать юниты (daemon-reload)', 'Reload units (daemon-reload)'),
      reload: 'systemctl daemon-reload',
    };
  return null;
}

/** Common config files, offered when they exist. */
export const COMMON_CONFIGS = [
  '/etc/nginx/nginx.conf',
  '/etc/nginx/sites-available',
  '/etc/nginx/conf.d',
  '/etc/nginx/http.d',
  '/usr/local/etc/nginx/nginx.conf',
  '/etc/ssh/sshd_config',
  '/etc/caddy/Caddyfile',
  '/etc/apache2/sites-available',
  '/etc/apache2/conf.d',
  '/etc/apache2/vhosts.d',
  '/etc/httpd/conf.d',
  '/usr/local/etc/apache24/httpd.conf',
  '/etc/fail2ban/jail.local',
  '/etc/hosts',
  '/etc/fstab',
  '/etc/crontab',
  '/etc/environment',
  '/etc/rc.conf',
];

export const EXISTING_COMMAND = `for f in ${COMMON_CONFIGS.join(' ')}; do [ -e "$f" ] && echo "$f"; done; echo __OK__`;

/** Windows: last write (unix seconds) and size, or none. */
const WIN_STAMP = (f: string) =>
  `$i = Get-Item -LiteralPath ${f} -ErrorAction SilentlyContinue; if ($i) { '{0} {1}' -f ([DateTimeOffset]$i.LastWriteTimeUtc).ToUnixTimeSeconds(), $i.Length } else { 'none' }`;

export async function fileStamp(server: Server, root: boolean, path: string) {
  const cmd = isWindowsPath(path) ? psCommand(WIN_STAMP(psq(path))) : STAT(shq(path));
  const r = await runShell(server, cmd, { root });
  return r.stdout.trim();
}

const B64_ARG = 90_000;

export type SaveResult = { backup: string | null; checkOutput: string };

async function saveRaw(
  server: Server,
  root: boolean,
  path: string,
  text: string,
  stamp: string,
  c: Checker | null,
): Promise<SaveResult> {
  if (isWindowsPath(path)) return saveWindows(server, root, path, text, stamp);
  const b64 = base64Encode(text);
  const F = shq(path);
  // Large files: the base64 goes in pieces into a side file first.
  let source: string;
  if (b64.length <= B64_ARG) source = `printf %s ${shq(b64)} | base64 -d > "$N"`;
  else {
    await runShell(server, `: > ${shq(`${path}.sm-b64`)}`, { root });
    for (let i = 0; i < b64.length; i += B64_ARG) {
      const r = await runShell(
        server,
        `printf %s ${shq(b64.slice(i, i + B64_ARG))} >> ${shq(`${path}.sm-b64`)} && echo __OK__`,
        { root },
      );
      if (!r.stdout.includes('__OK__'))
        throw new Error(r.stderr.trim() || tr('Ошибка записи', 'Write error'));
    }
    source = 'base64 -d "$F.sm-b64" > "$N"; rm -f "$F.sm-b64"';
  }
  const script = [
    'export LC_ALL=C',
    // Backups go outside config dirs: nginx's sites-enabled/* or similar would load a copy.
    `F=${F}; N="$F.sm-new"`,
    'if [ "$(id -u)" = 0 ]; then BD=/var/backups/servermonitor; else BD="$HOME/.servermonitor-backups"; fi',
    'mkdir -p "$BD" && chmod 700 "$BD"',
    'B="$BD/$(printf %s "$F" | sed \'s|^/||; s|/|__|g\').$(date +%Y%m%d-%H%M%S)-$$"',
    `cur=$(${STAT('"$F"')})`,
    `[ "$cur" = ${shq(stamp)} ] || { rm -f "$F.sm-b64"; echo __CHANGED__; exit 0; }`,
    'if [ -e "$F" ]; then cp -p -- "$F" "$B" && cp -p -- "$F" "$N" || { echo __NOWRITE__; exit 0; }; else B=; fi',
    `${source} || { rm -f "$N"; echo __NOWRITE__; exit 0; }`,
    c?.precheck
      ? `if ! out=$(${c.precheck} 2>&1); then rm -f "$N" "$B"; echo __PRECHECK__; printf '%s\\n' "$out" | tail -n 25; exit 0; fi`
      : '',
    'mv -f -- "$N" "$F"',
    c?.check
      ? `if ! out=$( { ${c.check}; } 2>&1); then if [ -n "$B" ]; then cp -p -- "$B" "$F"; rm -f "$B"; else rm -f "$F"; fi; echo __CHECKFAIL__; printf '%s\\n' "$out" | tail -n 25; exit 0; fi`
      : 'out=',
    // Keep the last 10 backups of this file.
    'if [ -n "$B" ]; then ls -1t "${B%.*}".[0-9]*-[0-9]* 2>/dev/null | tail -n +11 | while IFS= read -r o; do rm -f -- "$o"; done; fi',
    'echo "__SAVED__ $B"',
    `printf '%s\\n' "$out" | tail -n 15`,
  ]
    .filter(Boolean)
    .join('\n');
  const r = await runShell(server, script, { root });
  const out = r.stdout;
  const after = (tag: string) => out.slice(out.indexOf(tag) + tag.length).trim();
  if (out.includes('__CHANGED__'))
    throw new Error(
      tr(
        'Файл изменился на сервере, пока вы его редактировали. Откройте его заново.',
        'The file changed on the server while you were editing it. Open it again.',
      ),
    );
  if (out.includes('__NOWRITE__'))
    throw new Error(
      r.stderr.trim().split('\n').pop() || tr('Нет прав на запись', 'No write permission'),
    );
  if (out.includes('__PRECHECK__'))
    throw new CheckError(
      tr(
        `${c?.label} нашёл ошибку — файл не заменён:\n\n${after('__PRECHECK__')}`,
        `${c?.label} found an error — the file was not replaced:\n\n${after('__PRECHECK__')}`,
      ),
    );
  if (out.includes('__CHECKFAIL__'))
    throw new CheckError(
      tr(
        `${c?.label} нашёл ошибку — старый файл возвращён:\n\n${after('__CHECKFAIL__')}`,
        `${c?.label} found an error — the old file was restored:\n\n${after('__CHECKFAIL__')}`,
      ),
    );
  const m = out.match(/__SAVED__ ?(.*)\n?([\s\S]*)$/);
  if (!m)
    throw new Error(
      (r.stderr || out).trim().split('\n').slice(-2).join('\n') ||
        tr('Не сохранилось', 'Not saved'),
    );
  return { backup: m[1].trim() || null, checkOutput: m[2].trim() };
}

/**
 * cmd.exe takes 8191 characters per command line; -EncodedCommand makes
 * the script ~2.7× longer, so big files go over in pieces to a side file.
 */
const WIN_B64_CHUNK = 2400;

async function saveWindows(
  server: Server,
  root: boolean,
  path: string,
  text: string,
  stamp: string,
): Promise<SaveResult> {
  const b64 = base64Encode(text);
  const F = psq(path);
  const side = psq(`${path}.sm-b64`);
  let source: string;
  // The save script itself is ~1.3 KB: only small files ride along inline.
  if (b64.length <= 800) source = `'${b64}'`;
  else {
    await runShell(server, psCommand(`Set-Content -LiteralPath ${side} -Value '' -NoNewline`), {
      root,
    });
    for (let i = 0; i < b64.length; i += WIN_B64_CHUNK) {
      const r = await runShell(
        server,
        psCommand(
          `Add-Content -LiteralPath ${side} -Value '${b64.slice(i, i + WIN_B64_CHUNK)}' -NoNewline -ErrorAction Stop; '__OK__'`,
        ),
        { root },
      );
      if (!r.stdout.includes('__OK__'))
        throw new Error(r.stderr.trim() || tr('Ошибка записи', 'Write error'));
    }
    source = `(Get-Content -LiteralPath ${side} -Raw)`;
  }
  const script = [
    `$F = ${F}`,
    `$cur = & { ${WIN_STAMP('$F')} }`,
    `if ($cur -ne ${psq(stamp)}) { Remove-Item -LiteralPath ${side} -ErrorAction SilentlyContinue; '__CHANGED__'; exit }`,
    "$BD = Join-Path $env:ProgramData 'servermonitor\\backups'",
    'New-Item -ItemType Directory -Force -Path $BD | Out-Null',
    "$stem = ($F -replace '[:\\\\/]+', '__')",
    "$B = ''",
    "if (Test-Path -LiteralPath $F) { $B = Join-Path $BD ($stem + '.' + (Get-Date -Format 'yyyyMMdd-HHmmss')); try { Copy-Item -LiteralPath $F -Destination $B -ErrorAction Stop } catch { '__NOWRITE__'; $_.Exception.Message; exit } }",
    `try { [IO.File]::WriteAllBytes($F, [Convert]::FromBase64String(${source})) } catch { '__NOWRITE__'; $_.Exception.Message; exit }`,
    `Remove-Item -LiteralPath ${side} -ErrorAction SilentlyContinue`,
    // Keep the last 10 backups of this file.
    "Get-ChildItem -LiteralPath $BD -Filter ($stem + '.*') | Sort-Object LastWriteTime -Descending | Select-Object -Skip 10 | Remove-Item -ErrorAction SilentlyContinue",
    '"__SAVED__ $B"',
  ].join('\n');
  const r = await runShell(server, psCommand(script), { root });
  const out = r.stdout.replace(/\r/g, '');
  if (out.includes('__CHANGED__'))
    throw new Error(
      tr(
        'Файл изменился на сервере, пока вы его редактировали. Откройте его заново.',
        'The file changed on the server while you were editing it. Open it again.',
      ),
    );
  if (out.includes('__NOWRITE__'))
    throw new Error(
      out.split('__NOWRITE__')[1]?.trim().split('\n')[0] ||
        tr('Нет прав на запись', 'No write permission'),
    );
  const m = out.match(/__SAVED__ ?(.*)/);
  if (!m)
    throw new Error(
      (r.stderr || out).trim().split('\n').slice(-2).join('\n') ||
        tr('Не сохранилось', 'Not saved'),
    );
  return { backup: m[1].trim() || null, checkOutput: '' };
}

export class CheckError extends Error {}

export function saveFile(
  server: Server,
  root: boolean,
  path: string,
  text: string,
  stamp: string,
  checker: Checker | null,
) {
  return logged(server, tr(`Изменён файл ${path}`, `Edited file ${path}`), () =>
    saveRaw(server, root, path, text, stamp, checker),
  );
}

/** Runs the reload; for sshd proves a new login works, else restores the backup. */
export function applyFile(server: Server, path: string, c: Checker, backup: string | null) {
  return logged(server, `${c.reloadLabel ?? tr('Применено', 'Applied')}: ${path}`, async () => {
    const r = await runShell(
      server,
      `F=${shq(path)}\n{ ${c.reload}; } > /tmp/sm-rl.$$ 2>&1; rc=$?; tail -n 20 /tmp/sm-rl.$$; rm -f /tmp/sm-rl.$$; echo "__RC__ $rc"`,
      {
        root: true,
      },
    );
    const out = r.stdout.replace(/__RC__.*$/s, '').trim();
    if (!c.sshd) {
      // A reload that failed (service didn't come back, config rejected) is an error, not "Applied".
      if (!/__RC__ 0\b/.test(r.stdout))
        throw new Error(
          out ||
            tr('Не применилось — посмотрите журнал сервиса', 'Not applied — check the service log'),
        );
      return out;
    }
    try {
      await verifyLogin(getServer(server.id) ?? server);
      return '';
    } catch (e) {
      if (backup)
        await runShell(
          server,
          `cp -p -- ${shq(backup)} ${shq(path)}\n${RELOAD_SSHD}\necho __OK__`,
          {
            root: true,
          },
        ).catch(() => {});
      throw new Error(
        tr(
          `После применения приложение не смогло войти заново (${e instanceof Error ? e.message : String(e)}), поэтому старый файл возвращён.`,
          `After applying, the app couldn’t sign in again (${e instanceof Error ? e.message : String(e)}), so the old file was restored.`,
        ),
      );
    }
  });
}
