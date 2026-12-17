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

export function checkerFor(path: string): Checker | null {
  const name = path.split('/').pop() ?? '';
  if (/^\/etc\/nginx\//.test(path))
    return {
      label: 'nginx -t',
      check: has('nginx', 'nginx -t'),
      reloadLabel: tr('Перезагрузить nginx', 'Reload nginx'),
      reload: 'systemctl reload nginx || nginx -s reload',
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
  if (/^\/etc\/apache2\//.test(path))
    return {
      label: 'apache2ctl configtest',
      check: has('apache2ctl', 'apache2ctl configtest'),
      reloadLabel: tr('Перезагрузить Apache', 'Reload Apache'),
      reload: 'systemctl reload apache2',
    };
  if (/^\/etc\/httpd\//.test(path))
    return {
      label: 'apachectl configtest',
      check: has('apachectl', 'apachectl configtest'),
      reloadLabel: tr('Перезагрузить Apache', 'Reload Apache'),
      reload: 'systemctl reload httpd',
    };
  if (/^\/etc\/caddy\//.test(path))
    return {
      label: 'caddy validate',
      check: has('caddy', 'caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile'),
      reloadLabel: tr('Перезагрузить Caddy', 'Reload Caddy'),
      reload: 'systemctl reload caddy',
    };
  if (/^\/etc\/haproxy\//.test(path))
    return {
      label: 'haproxy -c',
      check: has('haproxy', 'haproxy -c -f /etc/haproxy/haproxy.cfg'),
      reloadLabel: tr('Перезагрузить HAProxy', 'Reload HAProxy'),
      reload: 'systemctl reload haproxy',
    };
  if (/^\/etc\/sudoers(\.d\/.*)?$/.test(path))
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
  '/etc/ssh/sshd_config',
  '/etc/caddy/Caddyfile',
  '/etc/apache2/sites-available',
  '/etc/httpd/conf.d',
  '/etc/fail2ban/jail.local',
  '/etc/hosts',
  '/etc/fstab',
  '/etc/crontab',
  '/etc/environment',
];

export const EXISTING_COMMAND = `for f in ${COMMON_CONFIGS.join(' ')}; do [ -e "$f" ] && echo "$f"; done; echo __OK__`;

export async function fileStamp(server: Server, root: boolean, path: string) {
  const r = await runShell(server, `stat -c '%Y %s' -- ${shq(path)} 2>/dev/null || echo none`, {
    root,
  });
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
    `cur=$(stat -c '%Y %s' -- "$F" 2>/dev/null || echo none)`,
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
      `F=${shq(path)}\n{ ${c.reload}; } 2>&1 | tail -n 20; echo "__RC__ $?"`,
      {
        root: true,
      },
    );
    if (!c.sshd) return r.stdout.replace(/__RC__.*$/s, '').trim();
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
