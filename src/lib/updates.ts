/**
 * Package updates over plain SSH (apt and dnf). Long operations run as a
 * detached job on the server (setsid + nohup), so a dropped connection or a
 * closed app never interrupts apt/dnf halfway; the app only polls the log.
 */
import { runShell } from './agent';
import { getServer, type Server } from './servers';
import { closeServer } from './ssh/connection-manager';

export type Pkg = {
  name: string;
  /** apt: suites ("jammy-updates,jammy-security"); dnf: repo. */
  source: string;
  version: string;
  from?: string;
  arch?: string;
  security: boolean;
  /** dnf advisory severity: Critical, Important, Moderate, Low. */
  severity?: string;
};

export type UpdatesInfo = {
  pm: 'apt' | 'dnf' | null;
  os: string;
  kernel: string;
  packages: Pkg[];
  /** When package lists were last refreshed (ms), if known. */
  listsAt: number | null;
  reboot: boolean;
  rebootPkgs: string[];
};

export const LIST_COMMAND = [
  'export LC_ALL=C',
  '( [ -r /etc/os-release ] && . /etc/os-release; echo "os=${PRETTY_NAME:-Linux}" )',
  'echo "kernel=$(uname -r)"',
  '{ [ -f /var/run/reboot-required ] || { command -v needs-restarting >/dev/null 2>&1 && ! needs-restarting -r >/dev/null 2>&1; }; } && echo reboot=1',
  '[ -f /var/run/reboot-required.pkgs ] && sort -u /var/run/reboot-required.pkgs | sed "s/^/R /"',
  'if command -v apt-get >/dev/null 2>&1; then',
  '  echo pm=apt',
  '  t=$(stat -c %Y /var/lib/apt/periodic/update-success-stamp 2>/dev/null || stat -c %Y /var/cache/apt/pkgcache.bin 2>/dev/null); [ -n "$t" ] && echo "lists_at=$t"',
  "  apt list --upgradable 2>/dev/null | grep -v '^Listing' | sed 's/^/P /'",
  'elif command -v dnf >/dev/null 2>&1; then',
  '  echo pm=dnf',
  '  dnf -q check-update 2>/dev/null | awk \'NF==3 && $1 ~ /\\./ {print "P " $0}\'',
  '  dnf -q updateinfo list --security 2>/dev/null | awk \'NF>=3 {print "S " $2 " " $3}\'',
  'fi',
  'echo __UPDATES_OK__',
].join('\n');

export function parseUpdates(stdout: string): UpdatesInfo {
  if (!stdout.includes('__UPDATES_OK__')) throw new Error('Сервер не вернул список обновлений');
  let pm: UpdatesInfo['pm'] = null;
  let os = '';
  let kernel = '';
  let listsAt: number | null = null;
  let reboot = false;
  const rebootPkgs: string[] = [];
  const packages: Pkg[] = [];
  const advisories: { severity: string; nevra: string }[] = [];

  for (const line of stdout.split('\n')) {
    if (line.startsWith('pm=')) pm = line.slice(3) === 'apt' ? 'apt' : 'dnf';
    else if (line.startsWith('os=')) os = line.slice(3).trim();
    else if (line.startsWith('kernel=')) kernel = line.slice(7).trim();
    else if (line.startsWith('lists_at=')) listsAt = Number(line.slice(9)) * 1000 || null;
    else if (line === 'reboot=1') reboot = true;
    else if (line.startsWith('R ')) rebootPkgs.push(line.slice(2).trim());
    else if (line.startsWith('S ')) {
      const [severity, nevra] = line.slice(2).trim().split(/\s+/);
      if (nevra) advisories.push({ severity: severity.split('/')[0], nevra });
    } else if (line.startsWith('P ')) {
      const p = line.slice(2).trim();
      // apt: "name/suite1,suite2 1.2-3 amd64 [upgradable from: 1.2-2]"
      const apt = p.match(
        /^([^/\s]+)\/(\S+)\s+(\S+)\s+(\S+)(?:\s+\[upgradable from:\s*([^\]]+)\])?/,
      );
      if (apt) {
        packages.push({
          name: apt[1],
          source: apt[2],
          version: apt[3],
          arch: apt[4],
          from: apt[5]?.trim(),
          security: /-security\b/.test(apt[2]),
        });
        continue;
      }
      // dnf: "name.arch  version  repo"
      const dnf = p.match(/^(\S+)\.(\S+?)\s+(\S+)\s+(\S+)$/);
      if (dnf) {
        packages.push({
          name: dnf[1],
          arch: dnf[2],
          version: dnf[3],
          source: dnf[4],
          security: false,
        });
      }
    }
  }
  if (pm === 'dnf') {
    for (const p of packages) {
      const adv = advisories.find(
        (a) => a.nevra.startsWith(`${p.name}-`) && (!p.arch || a.nevra.endsWith(`.${p.arch}`)),
      );
      if (adv) {
        p.security = true;
        p.severity = adv.severity;
      }
    }
  }
  packages.sort((a, b) => Number(b.security) - Number(a.security) || a.name.localeCompare(b.name));
  return { pm, os, kernel, packages, listsAt, reboot: reboot || rebootPkgs.length > 0, rebootPkgs };
}

// ---------- background jobs ----------

export type JobKind = 'refresh' | 'upgrade-security' | 'upgrade-all';

export const JOB_LABEL: Record<JobKind, string> = {
  refresh: 'Проверка обновлений',
  'upgrade-security': 'Установка обновлений безопасности',
  'upgrade-all': 'Обновление всех пакетов',
};

const DIR = '/var/lib/servermonitor';

const APT_ENV = [
  'export DEBIAN_FRONTEND=noninteractive',
  // Ubuntu's needrestart: only list services, never restart them by itself.
  'export NEEDRESTART_MODE=l',
  'APT="apt-get -y -q -o DPkg::Lock::Timeout=300 -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold"',
].join('\n');

function jobScript(pm: 'apt' | 'dnf', kind: JobKind) {
  if (pm === 'apt') {
    switch (kind) {
      case 'refresh':
        return [APT_ENV, '$APT update'].join('\n');
      case 'upgrade-all':
        return [
          'set -e',
          APT_ENV,
          'dpkg --configure -a',
          '$APT update',
          '$APT upgrade --with-new-pkgs',
          '$APT autoclean',
        ].join('\n');
      case 'upgrade-security':
        return [
          'set -e',
          APT_ENV,
          'dpkg --configure -a',
          '$APT update',
          "pk=$(apt list --upgradable 2>/dev/null | grep -- '-security' | cut -d/ -f1 | tr '\\n' ' ')",
          'if [ -z "$pk" ]; then echo "Обновлений безопасности нет"; exit 0; fi',
          'echo "Пакеты: $pk"',
          '$APT install --only-upgrade $pk',
        ].join('\n');
    }
  }
  switch (kind) {
    case 'refresh':
      return 'dnf -y makecache --refresh';
    case 'upgrade-all':
      return 'dnf -y upgrade';
    case 'upgrade-security':
      return 'dnf -y upgrade --security';
  }
}

/** Starts a job unless one is running. Returns false if one already is. */
export async function startJob(server: Server, pm: 'apt' | 'dnf', kind: JobKind) {
  const script = jobScript(pm, kind);
  const command = [
    'set -e',
    `d=${DIR}`,
    'mkdir -p "$d"; chmod 700 "$d"',
    'if [ -f "$d/job.pid" ] && [ ! -f "$d/job.exit" ] && kill -0 "$(cat "$d/job.pid")" 2>/dev/null; then echo __BUSY__; exit 0; fi',
    'rm -f "$d/job.exit" "$d/job.log" "$d/job.pid"',
    `printf '%s' ${kind} > "$d/job.kind"`,
    'date +%s > "$d/job.start"',
    'cat > "$d/job.sh" <<\'__SM_JOB__\'',
    script,
    '__SM_JOB__',
    'SS=; command -v setsid >/dev/null 2>&1 && SS=setsid',
    `$SS nohup sh -c 'echo $$ > ${DIR}/job.pid; sh ${DIR}/job.sh > ${DIR}/job.log 2>&1; echo $? > ${DIR}/job.exit' > /dev/null 2>&1 < /dev/null &`,
    'echo __STARTED__',
  ].join('\n');
  const r = await runShell(server, command, { root: true });
  if (r.stdout.includes('__BUSY__')) return false;
  if (!r.stdout.includes('__STARTED__'))
    throw new Error(
      (r.stderr || r.stdout).trim().split('\n').slice(-2).join('\n') || 'Не запустилось',
    );
  return true;
}

export type JobStatus = {
  kind: JobKind;
  startedAt: number;
  running: boolean;
  /** Exit code when finished; null while running; -1 if the job vanished. */
  exit: number | null;
  log: string;
  reboot: boolean;
};

export const STATUS_COMMAND = [
  `d=${DIR}`,
  '[ -f "$d/job.kind" ] || { echo __NOJOB__; exit 0; }',
  'echo "kind=$(cat "$d/job.kind")"',
  'echo "start=$(cat "$d/job.start" 2>/dev/null)"',
  'if [ -f "$d/job.exit" ]; then echo "exit=$(cat "$d/job.exit")"; elif [ -f "$d/job.pid" ] && kill -0 "$(cat "$d/job.pid")" 2>/dev/null; then echo running=1; else sleep 1; if [ -f "$d/job.exit" ]; then echo "exit=$(cat "$d/job.exit")"; elif [ -f "$d/job.pid" ] || [ $(( $(date +%s) - $(cat "$d/job.start" 2>/dev/null || echo 0) )) -gt 15 ]; then echo exit=lost; else echo running=1; fi; fi',
  '[ -f /var/run/reboot-required ] && echo reboot=1',
  'echo __LOG__',
  'tail -c 6000 "$d/job.log" 2>/dev/null',
].join('\n');

export function parseStatus(stdout: string): JobStatus | null {
  if (stdout.includes('__NOJOB__')) return null;
  const i = stdout.indexOf('__LOG__');
  if (i < 0) return null;
  const head = stdout.slice(0, i);
  const get = (k: string) => head.match(new RegExp(`^${k}=(.*)$`, 'm'))?.[1]?.trim();
  const kind = get('kind') as JobKind | undefined;
  if (!kind || !(kind in JOB_LABEL)) return null;
  const exitRaw = get('exit');
  return {
    kind,
    startedAt: Number(get('start')) * 1000 || 0,
    running: get('running') === '1',
    exit: exitRaw == null ? null : exitRaw === 'lost' ? -1 : Number(exitRaw),
    log: stdout
      .slice(i + 7)
      .replace(/\r/g, '\n')
      .replace(/^\n/, ''),
    reboot: get('reboot') === '1',
  };
}

export async function jobStatus(server: Server) {
  const r = await runShell(server, STATUS_COMMAND, { root: true });
  return parseStatus(r.stdout);
}

// ---------- reboot ----------

const BOOT_ID = 'cat /proc/sys/kernel/random/boot_id';

/**
 * Reboots the server and waits until it is back (a new boot id). The app's
 * connection is closed first so the next command reconnects.
 */
export async function rebootAndWait(
  server: Server,
  onProgress?: (text: string) => void,
  timeoutMs = 6 * 60_000,
) {
  const before = (await runShell(server, BOOT_ID)).stdout.trim();
  const r = await runShell(
    server,
    "setsid nohup sh -c 'sleep 2; systemctl reboot || reboot' > /dev/null 2>&1 < /dev/null & echo __REBOOTING__",
    { root: true },
  );
  if (!r.stdout.includes('__REBOOTING__'))
    throw new Error(r.stderr.trim() || 'Не удалось перезагрузить');
  closeServer(server.id);
  onProgress?.('Перезагружается…');
  const started = Date.now();
  await sleep(15_000);
  while (Date.now() - started < timeoutMs) {
    const s = getServer(server.id) ?? server;
    try {
      const now = (await runShell(s, BOOT_ID)).stdout.trim();
      if (now && now !== before) return Math.round((Date.now() - started) / 1000);
    } catch {
      // still down
    }
    onProgress?.(`Жду, пока сервер вернётся… ${Math.round((Date.now() - started) / 1000)} с`);
    await sleep(5_000);
  }
  throw new Error('Сервер не вернулся за 6 минут. Проверьте его в панели хостинга.');
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
