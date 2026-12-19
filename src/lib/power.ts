/**
 * Powering a server off and rebooting it, on Linux (any init, BusyBox),
 * FreeBSD and Windows. A powered-off server can only be turned back on from
 * the hosting panel, so the app remembers it did this and shows that
 * instead of "no connection"; a later successful poll clears the mark.
 */
import { tr } from '@/lib/i18n';
import { logged } from './action-log';
import { agentChanged, runShell } from './agent';
import { muteForReboot, setMaintenance } from './maintenance';
import { refreshServer } from './monitor';
import { ensurePlatform, isFreeBSD, isWindows, psCommand, type ServerPlatform } from './platform';
import { setRebooting } from './reboot-state';
import { getServer, updateServer, type Server } from './servers';
import { closeServer } from './ssh/connection-manager';
import { REBOOT_PREFLIGHT, eachLimited, parseRebootPreflight, type BulkResult } from './updates';

/** Reboot pre-checks on several servers at once: the risky ones with their problems. */
export async function rebootPreflightMany(servers: Server[]) {
  const risky: { server: Server; problems: string[] }[] = [];
  await eachLimited(
    servers,
    async (server) => {
      try {
        const problems = await rebootPreflight(server);
        if (problems.length) risky.push({ server, problems });
      } catch (e) {
        risky.push({ server, problems: [e instanceof Error ? e.message : String(e)] });
      }
    },
    5,
  );
  return risky;
}

/** Reboots servers 3 at a time and waits for each to come back. */
export async function rebootMany(
  servers: Server[],
  onProgress?: (done: number, total: number) => void,
): Promise<BulkResult[]> {
  const results: BulkResult[] = [];
  await eachLimited(servers, async (server) => {
    try {
      const sec = await rebootAndWait(server);
      results.push({
        server,
        state: 'ok',
        message: tr(`снова в сети за ${sec} с`, `back in ${sec} s`),
      });
    } catch (e) {
      results.push({ server, state: 'error', message: e instanceof Error ? e.message : String(e) });
    }
    onProgress?.(results.length, servers.length);
  });
  return results;
}

/** Minutes until power-off; 0 = right now. */
export type ShutdownDelay = 0 | 5 | 15;

/** Non-systemd Unix: a detached sleeper does the delayed power-off; its pid is kept here. */
const PIDFILE = '/var/run/sm-poweroff.pid';
/** Starts a command detached from the SSH session (setsid where there is one). */
const detached = (cmd: string) =>
  `SS=; command -v setsid >/dev/null 2>&1 && SS=setsid; $SS nohup sh -c '${cmd}' > /dev/null 2>&1 < /dev/null &`;

function powerOffNow(p?: ServerPlatform) {
  return isFreeBSD(p) ? 'shutdown -p now' : 'systemctl poweroff || poweroff';
}

function shutdownCommand(p: ServerPlatform | undefined, delay: ShutdownDelay) {
  if (isWindows(p)) {
    const sec = delay ? delay * 60 : 5;
    return psCommand(
      `shutdown.exe /s /t ${sec} /c 'ServerMonitor' 2>&1; if ($LASTEXITCODE -eq 0) { '__OFF__' } else { exit 1 }`,
    );
  }
  if (!delay) return `${detached(`sleep 2; ${powerOffNow(p)}`)} echo __OFF__`;
  // systemd's shutdown returns at once and can be cancelled with -c.
  if (!p || p.init === 'systemd')
    return `shutdown -h +${delay} 'ServerMonitor: ${tr('сервер выключается', 'server is shutting down')}' >/dev/null 2>&1 && echo __OFF__`;
  // sysvinit's shutdown blocks until the time, BusyBox has none, FreeBSD's
  // can't be cancelled cleanly: a sleeper we can kill works everywhere.
  return `${detached(`sleep ${delay * 60}; ${powerOffNow(p)}`)} echo $! > ${PIDFILE}; echo __OFF__`;
}

async function shutdownRaw(server: Server, delay: ShutdownDelay) {
  const at = Date.now() + delay * 60_000;
  const p = (await ensurePlatform(server)) ?? undefined;
  // Agent alerts would fire while services stop; the agent dies with the server anyway.
  await setMaintenance(server, at + 30 * 60_000).catch(() => {});
  const r = await runShell(server, shutdownCommand(p, delay), { root: true });
  if (!r.stdout.includes('__OFF__'))
    throw new Error(
      `${r.stdout}\n${r.stderr}`.trim().split('\n').slice(-2).join('\n') ||
        tr('Не удалось выключить сервер', "Couldn't shut down the server"),
    );
  updateServer(server.id, { poweredOffAt: at });
  if (!delay) closeServer(server.id);
}

export function shutdownServer(server: Server, delay: ShutdownDelay) {
  return logged(
    server,
    delay
      ? tr(`Выключение через ${delay} мин`, `Shutdown in ${delay} min`)
      : tr('Сервер выключен', 'Server shut down'),
    () => shutdownRaw(server, delay),
  );
}

async function cancelRaw(server: Server) {
  const p = (await ensurePlatform(server)) ?? undefined;
  const cmd = isWindows(p)
    ? psCommand("shutdown.exe /a 2>&1 | Out-Null; '__OK__'")
    : `shutdown -c >/dev/null 2>&1; if [ -f ${PIDFILE} ]; then kill "$(cat ${PIDFILE})" 2>/dev/null; rm -f ${PIDFILE}; fi; echo __OK__`;
  const r = await runShell(server, cmd, { root: true });
  if (!r.stdout.includes('__OK__')) throw new Error(tr('Не удалось отменить', "Couldn't cancel"));
  updateServer(server.id, { poweredOffAt: undefined });
  await setMaintenance(getServer(server.id) ?? server, null).catch(() => {});
  refreshServer(server.id).catch(() => {});
}

export function cancelShutdown(server: Server) {
  return logged(server, tr('Выключение отменено', 'Shutdown cancelled'), () => cancelRaw(server));
}

/** Called after a successful poll: the server is up, so it isn't "powered off" any more. */
export function clearPoweredOff(serverId: string, now = Date.now()) {
  const s = getServer(serverId);
  // A scheduled power-off that hasn't happened yet stays.
  if (s?.poweredOffAt && s.poweredOffAt < now - 30_000)
    updateServer(serverId, { poweredOffAt: undefined });
}

// ---------- reboot ----------

/** Something that changes with every boot. */
function bootIdCommand(p?: ServerPlatform) {
  if (isWindows(p))
    return psCommand(
      "(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString('o')",
    );
  if (isFreeBSD(p) || p?.family === 'darwin') return 'sysctl -n kern.boottime';
  return 'cat /proc/sys/kernel/random/boot_id 2>/dev/null || cut -d" " -f1 /proc/uptime';
}

function rebootCommand(p?: ServerPlatform) {
  if (isWindows(p))
    return psCommand(
      "shutdown.exe /r /t 5 /c 'ServerMonitor' 2>&1; if ($LASTEXITCODE -eq 0) { '__REBOOTING__' } else { exit 1 }",
    );
  const cmd = isFreeBSD(p) ? 'shutdown -r now' : 'systemctl reboot || reboot';
  return `${detached(`sleep 2; ${cmd}`)} echo __REBOOTING__`;
}

/** Windows: OpenSSH starts at boot and its config is valid. */
const WIN_PREFLIGHT = `$p = @()
$s = Get-Service sshd -ErrorAction SilentlyContinue
if (-not $s) { $p += '${tr('Служба sshd не найдена', 'The sshd service was not found')}' }
elseif ($s.StartType -ne 'Automatic') { $p += '${tr('Служба sshd не запускается автоматически — после перезагрузки SSH не поднимется', 'The sshd service does not start automatically — SSH will not come back after a reboot')}' }
$exe = Join-Path $env:WINDIR 'System32\\OpenSSH\\sshd.exe'
if (Test-Path $exe) { & $exe -t 2>&1 | Out-Null; if ($LASTEXITCODE -ne 0) { $p += '${tr('В конфиге sshd ошибка (sshd -t) — после перезагрузки SSH может не запуститься', 'The sshd config has an error (sshd -t) — SSH may not start after a reboot')}' } }
'__RB__' + ($p -join '|')`;

/** Non-systemd Unix: is sshd started at boot? */
function initPreflight(p: ServerPlatform) {
  const off = tr(
    'Служба SSH не включена в автозапуск — после перезагрузки она не запустится',
    'The SSH service is not enabled at boot — it will not start after a reboot',
  );
  if (p.init === 'bsdrc')
    return `p=""; case "$(sysrc -n sshd_enable 2>/dev/null)" in [Yy][Ee][Ss]) ;; *) p="|${off}";; esac; echo "__RB__$p"`;
  if (p.init === 'openrc')
    return `p=""; rc-update show 2>/dev/null | grep -Eq '^ *sshd +\\|.*(boot|default)' || p="|${off}"; echo "__RB__$p"`;
  return null;
}

/** Checks that SSH will come back after a reboot. Returns problems found. */
export async function rebootPreflight(server: Server) {
  const p = (await ensurePlatform(server)) ?? undefined;
  if (isWindows(p))
    return parseRebootPreflight(
      (await runShell(server, psCommand(WIN_PREFLIGHT), { root: true })).stdout,
    );
  const problems = parseRebootPreflight(
    (await runShell(server, REBOOT_PREFLIGHT, { root: true })).stdout,
  );
  const extra = p && initPreflight(p);
  if (extra)
    problems.push(...parseRebootPreflight((await runShell(server, extra, { root: true })).stdout));
  return problems;
}

/**
 * Reboots the server and waits until it is back (a new boot id / boot
 * time). The app's connection is closed first so the next command reconnects.
 */
async function rebootAndWaitRaw(
  server: Server,
  onProgress?: (text: string) => void,
  timeoutMs = 6 * 60_000,
) {
  const progress = (text: string) => {
    setRebooting(server.id, text);
    onProgress?.(text);
  };
  progress(tr('Отправляю команду…', 'Sending the command…'));
  const p = (await ensurePlatform(server)) ?? undefined;
  // No «server down» / «container down» pushes while it boots.
  await muteForReboot(server);
  try {
    const bootId = bootIdCommand(p);
    const before = (await runShell(server, bootId)).stdout.trim();
    const r = await runShell(server, rebootCommand(p), { root: true });
    if (!r.stdout.includes('__REBOOTING__'))
      throw new Error(
        `${r.stdout}\n${r.stderr}`.trim() || tr('Не удалось перезагрузить', 'Could not reboot'),
      );
    closeServer(server.id);
    progress(tr('Перезагружается…', 'Rebooting…'));
    const started = Date.now();
    // Windows waits 5 s before it starts and takes longer to stop its services.
    await sleep(isWindows(p) ? 25_000 : 15_000);
    while (Date.now() - started < timeoutMs) {
      const s = getServer(server.id) ?? server;
      try {
        const now = (await runShell(s, bootId)).stdout.trim();
        if (now && now !== before) {
          if (s.rebootAdvised) updateServer(s.id, { rebootAdvised: undefined });
          return Math.round((Date.now() - started) / 1000);
        }
      } catch {
        // still down
      }
      const secs = Math.round((Date.now() - started) / 1000);
      progress(
        tr(
          `Жду, пока сервер вернётся… ${secs} с`,
          `Waiting for the server to come back… ${secs} s`,
        ),
      );
      await sleep(5_000);
    }
    throw new Error(
      tr(
        `Сервер не вернулся за ${Math.round(timeoutMs / 60_000)} мин. Проверьте его в панели хостинга.`,
        `The server did not come back within ${Math.round(timeoutMs / 60_000)} min. Check it in your hosting panel.`,
      ),
    );
  } finally {
    setRebooting(server.id, null);
    // Everything on screen polled a dead server: poll again right away
    // (skipping the offline backoff) and reload agent/shell screens.
    refreshServer(server.id).catch(() => {});
    agentChanged(server.id);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Reboot on any OS and wait for the server to come back; resolves to seconds taken. */
export function rebootAndWait(
  server: Server,
  onProgress?: (text: string) => void,
  timeoutMs?: number,
) {
  return ensurePlatform(server).then((p) =>
    logged(server, tr('Перезагрузка сервера', 'Server reboot'), () =>
      rebootAndWaitRaw(
        server,
        onProgress,
        timeoutMs ?? (isWindows(p ?? undefined) ? 10 : 6) * 60_000,
      ),
    ),
  );
}
