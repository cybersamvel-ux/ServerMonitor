/**
 * Disk space over plain SSH: filesystems, what takes the space (du with
 * drill-down) and one-tap cleanup with a size preview.
 */
import { shq } from './agent';
import type { Server } from './servers';
import { tr } from './i18n';
import { JOB_RUNNING } from './job-marker';
import { runJob, type JobProgress } from './jobs';

// ---------- filesystems ----------

export type Filesystem = {
  device: string;
  type: string;
  total: number; // bytes
  used: number;
  avail: number;
  mount: string;
  inodesPct?: number;
};

const SKIP_TYPES = ['tmpfs', 'devtmpfs', 'overlay', 'squashfs', 'efivarfs', 'nsfs'];
const SKIP_FS = SKIP_TYPES.map((t) => `-x ${t}`).join(' ');
/** Pseudo filesystems hidden in the fallback (BusyBox, FreeBSD): no -x/-T there. */
const SKIP_AWK = [
  ...SKIP_TYPES,
  'devfs',
  'fdescfs',
  'procfs',
  'linprocfs',
  'linsysfs',
  'nullfs',
  'proc',
  'sysfs',
  'cgroup',
  'cgroup2',
  'autofs',
]
  .map((t) => `s["${t}"]=1`)
  .join('; ');

export const FS_COMMAND = [
  'export LC_ALL=C',
  // GNU df; else plain POSIX df + types from the mount table (BusyBox, FreeBSD).
  // (GNU df may exit 1 over one unreadable mount and still print the rest.)
  `out=$(df -kPT ${SKIP_FS} 2>/dev/null); if [ -n "$out" ]; then`,
  `  echo "$out" | tail -n +2 | sed 's/^/F /'`,
  'else',
  `  { if [ -r /proc/mounts ]; then awk '{print "M", $2, $3}' /proc/mounts; else mount -p 2>/dev/null | awk '{print "M", $2, $3}'; fi; df -kP 2>/dev/null | tail -n +2 | sed 's/^/D /'; } |`,
  `  awk 'BEGIN { ${SKIP_AWK} } $1=="M" {t[$2]=$3; next} $1=="D" {m=$7; for (i=8;i<=NF;i++) m=m " " $i; ty=t[m]; if (ty=="") ty="-"; if (s[ty]) next; print "F", $2, ty, $3, $4, $5, $6, m}'`,
  'fi',
  '# inodes',
  'if [ "$(uname -s)" = FreeBSD ]; then',
  // FreeBSD: fs blocks used avail cap iused ifree %iused mount
  `  df -ik 2>/dev/null | awk 'NR>1 {print "I", $1, $6+$7, $6, $7, $8, $9}'`,
  'else',
  `  { df -iP ${SKIP_FS} 2>/dev/null || df -iP 2>/dev/null; } | tail -n +2 | sed 's/^/I /'`,
  'fi',
  'echo __FS_OK__',
].join('\n');

export function parseFilesystems(stdout: string): Filesystem[] {
  if (!stdout.includes('__FS_OK__'))
    throw new Error(tr('Сервер не вернул список дисков', 'The server returned no disk list'));
  const inodes = new Map<string, number>();
  const out: Filesystem[] = [];
  for (const line of stdout.split('\n')) {
    const p = line.trim().split(/\s+/);
    if (p[0] === 'I' && p.length >= 7) {
      const pct = Number(p[5].replace('%', ''));
      if (Number.isFinite(pct)) inodes.set(p.slice(6).join(' '), pct);
    } else if (p[0] === 'F' && p.length >= 8) {
      const total = Number(p[3]) * 1024;
      if (!total) continue;
      out.push({
        device: p[1],
        type: p[2],
        total,
        used: Number(p[4]) * 1024,
        avail: Number(p[5]) * 1024,
        mount: p.slice(7).join(' '),
      });
    }
  }
  const seen = new Set<string>();
  return out
    .sort((a, b) => a.mount.length - b.mount.length)
    .filter((f) => {
      // Bind mounts of one device: keep the shortest mount point.
      const k = `${f.device}|${f.total}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .map((f) => ({ ...f, inodesPct: inodes.get(f.mount) }))
    .sort((a, b) => (a.mount === '/' ? -1 : b.mount === '/' ? 1 : b.total - a.total));
}

// ---------- what takes the space ----------

export type DuEntry = { path: string; name: string; size: number; dir: boolean };
export type DuResult = { path: string; total: number; entries: DuEntry[]; partial: boolean };

export function duCommand(path: string) {
  return [
    'export LC_ALL=C',
    `P=${shq(path)}`,
    '[ -d "$P" ] || { echo __NODIR__; exit 0; }',
    'NI=; command -v ionice >/dev/null 2>&1 && NI="ionice -c3"',
    'TO=; command -v timeout >/dev/null 2>&1 && TO="timeout 100"',
    // One filesystem only (-x): other mounts are listed separately.
    'T=$(mktemp) || exit 1; trap \'rm -f "$T"\' EXIT',
    'if du --version >/dev/null 2>&1; then',
    '  $TO nice -n 19 $NI du -akx --max-depth=1 -- "$P" 2>/dev/null > "$T"; rc=$?',
    'else',
    // BusyBox and BSD du: -d 1 for folders (BSD refuses -a with -d), files listed separately.
    '  $TO nice -n 19 $NI du -kx -d 1 "$P" 2>/dev/null > "$T"; rc=$?',
    '  find "$P" -mindepth 1 -maxdepth 1 ! -type d -exec du -k {} + 2>/dev/null >> "$T"',
    'fi',
    'sort -rn "$T" | head -61 | while IFS="$(printf \'\\t\')" read -r k p; do t=f; [ -d "$p" ] && t=d; printf "%s\\t%s\\t%s\\n" "$t" "$k" "$p"; done',
    '[ "$rc" = 124 ] && echo __PARTIAL__',
    'echo __DU_OK__',
  ].join('\n');
}

export function parseDu(path: string, stdout: string): DuResult {
  stdout = stdout.replace(/\r/g, '');
  if (stdout.includes('__NODIR__'))
    throw new Error(tr('Такой папки больше нет', 'This folder no longer exists'));
  if (!stdout.includes('__DU_OK__'))
    throw new Error(tr('Не удалось посчитать размер', 'Couldn’t calculate the size'));
  const norm = path.length > 1 ? path.replace(/\/+$/, '') : path;
  let total = 0;
  const entries: DuEntry[] = [];
  for (const line of stdout.split('\n')) {
    const [t, k, ...rest] = line.split('\t');
    const p = rest.join('\t');
    if ((t !== 'd' && t !== 'f') || !p) continue;
    const size = Number(k) * 1024;
    if (p.replace(/\/+$/, '') === norm || (norm === '/' && p === '/')) {
      total = size;
      continue;
    }
    entries.push({ path: p, name: p.split('/').pop() || p, size, dir: t === 'd' });
  }
  if (!total) total = entries.reduce((s, e) => s + e.size, 0);
  return { path: norm, total, entries, partial: stdout.includes('__PARTIAL__') };
}

// ---------- cleanup ----------

export type CleanupId =
  | 'journal'
  | 'pkgcache'
  | 'oldlogs'
  | 'cores'
  | 'autoremove'
  | 'docker-images'
  | 'docker-build'
  | 'docker-logs';

export type CleanupItem = {
  id: CleanupId;
  title: string;
  hint: string;
  /** Bytes it should free (estimate). */
  size: number;
  /** Package names (autoremove). */
  names?: string[];
  /** Deletes something someone might need: never preselected, and this is said before ticking. */
  warn?: string;
};

export type CleanupPm = 'apt' | 'dnf' | 'yum' | 'zypper' | 'pacman' | 'apk' | 'pkg';
const CLEANUP_PMS: CleanupPm[] = ['apt', 'dnf', 'yum', 'zypper', 'pacman', 'apk', 'pkg'];

/** A deleted file some program still holds open: its space comes back when that one restarts. */
export type HeldFile = {
  program: string;
  pid: number;
  path: string;
  size: number;
  service?: string;
};

export type CleanupScan = {
  items: CleanupItem[];
  pm: CleanupPm | null;
  docker: boolean;
  held: HeldFile[];
};

/** Container logs under this stay: only the big ones are worth emptying. */
const DOCKER_LOG_MIN_KB = 10_240;
const DOCKER_LOGS = `R=$(docker info -f '{{.DockerRootDir}}' 2>/dev/null); find "\${R:-/var/lib/docker}/containers" -maxdepth 2 -type f -name '*-json.log*' -size +${DOCKER_LOG_MIN_KB}k`;

/** journald keeps this much after cleanup. */
const JOURNAL_KEEP_MB = 200;
/**
 * Cleanup never touches data: no volumes, no containers, no database packages, no backups.
 * Programs whose packages hold or serve data. Should the package manager call one of them
 * unneeded (the old PostgreSQL after a system upgrade, say), its whole list is left alone.
 */
const DATA_PROGRAM =
  'postgres|pgsql|mysql|mariadb|percona|mongo|redis|valkey|keydb|memcached|clickhouse|influxdb|elasticsearch|opensearch|cassandra|couchdb|rabbitmq|etcd|minio|docker|containerd|moby|podman|lxd|incus';
const DATA_HELPER = '^(lib|php|python|perl|ruby|golang)|client|common|-doc';

export const isDataPackage = (name: string) =>
  new RegExp(DATA_PROGRAM, 'i').test(name) && !new RegExp(DATA_HELPER, 'i').test(name);

/** Stops the step when the list on stdin has such a package: it may have changed since the scan. */
const NO_DATA_PACKAGES = `| grep -viE '${DATA_HELPER}' | grep -iE '${DATA_PROGRAM}' | head -n 3 | { l=$(cat); [ -z "$l" ] || { echo ${shq(tr('Среди пакетов есть база данных или Docker, ничего не удалено', 'There is a database or Docker among the packages, nothing was removed'))}: $l; exit 1; }; }`;

// Never logs, whatever their names end with: dumps, archives, database files and journals.
const NOT_LOGS = [
  '*.sql*',
  '*dump*',
  '*backup*',
  '*.tar*',
  '*.tgz*',
  '*.db*',
  '*.sqlite*',
  '*.rdb*',
  '*.aof*',
  '*-bin.*',
  '*-relay*',
]
  .map((n) => `! -iname '${n}'`)
  .join(' ');
// Rotated logs: *.1 … *.99 by name (BSD find has no ERE -regex by default).
const OLD_LOGS =
  "find /var/log -xdev -type f \\( -name '*.gz' -o -name '*.xz' -o -name '*.bz2' -o -name '*.zst' -o -name '*.old' -o -name '*.[0-9]' -o -name '*.[0-9][0-9]' \\) ! -ipath '*backup*' " +
  NOT_LOGS;

export const CLEANUP_SCAN = [
  'export LC_ALL=C',
  'sz() { du -skx "$@" 2>/dev/null | awk \'{s+=$1} END {print s+0}\'; }',
  // journald only where systemd runs.
  'command -v journalctl >/dev/null 2>&1 && [ -d /run/systemd/system ] && echo "journal $(sz /var/log/journal /run/log/journal)"',
  'if command -v apt-get >/dev/null 2>&1; then',
  '  echo "pm apt"; echo "pkgcache $(sz /var/cache/apt/archives)"',
  "  pk=$(apt-get -s autoremove 2>/dev/null | awk '/^Remv /{print $2}' | head -80 | tr '\\n' ' ')",
  '  [ -n "$pk" ] && echo "autoremove $(dpkg-query -W -f=\'${Installed-Size}\\n\' $pk 2>/dev/null | awk \'{s+=$1} END {print s+0}\') $pk"',
  'elif command -v dnf >/dev/null 2>&1; then',
  '  echo "pm dnf"; echo "pkgcache $(sz /var/cache/dnf /var/cache/yum)"',
  "  pk=$(dnf -q repoquery --installonly --latest-limit=-2 2>/dev/null | grep -v \"$(uname -r)\" | head -40 | tr '\\n' ' ')",
  '  [ -n "$pk" ] && echo "autoremove $(rpm -q --qf \'%{SIZE}\\n\' $pk 2>/dev/null | awk \'{s+=$1} END {print int(s/1024)}\') $pk"',
  'elif command -v yum >/dev/null 2>&1; then',
  '  echo "pm yum"; echo "pkgcache $(sz /var/cache/yum)"',
  'elif command -v zypper >/dev/null 2>&1; then',
  '  echo "pm zypper"; echo "pkgcache $(sz /var/cache/zypp/packages)"',
  'elif command -v pacman >/dev/null 2>&1; then',
  '  echo "pm pacman"; echo "pkgcache $(sz /var/cache/pacman/pkg)"',
  // Orphans: installed as dependencies, needed by nothing.
  "  pk=$(pacman -Qdtq 2>/dev/null | head -80 | tr '\\n' ' ')",
  '  [ -n "$pk" ] && echo "autoremove $(LC_ALL=C pacman -Qi $pk 2>/dev/null | awk -F: \'/^Installed Size/ {split($2, a, \" \"); v=a[1]; u=a[2]; m=(u ~ /^M/) ? 1024 : (u ~ /^G/) ? 1048576 : (u ~ /^K/) ? 1 : 1/1024; s+=v*m} END {print int(s)}\') $pk"',
  'elif command -v apk >/dev/null 2>&1; then',
  // Only with a local package cache (diskless setups and /etc/apk/cache).
  '  echo "pm apk"; [ -e /etc/apk/cache ] && echo "pkgcache $(sz /etc/apk/cache/)"',
  'elif [ "$(uname -s)" = FreeBSD ] && command -v pkg >/dev/null 2>&1; then',
  '  echo "pm pkg"; echo "pkgcache $(sz /var/cache/pkg)"',
  "  pk=$(pkg query -e '%a == 1 && %#r == 0' '%n' 2>/dev/null | head -80 | tr '\\n' ' ')",
  "  [ -n \"$pk\" ] && echo \"autoremove $(pkg query -e '%a == 1 && %#r == 0' '%sb' 2>/dev/null | awk '{s+=$1} END {print int(s/1024)}') $pk\"",
  'fi',
  // No -printf outside GNU find: sum du -k of the files.
  `echo "oldlogs $(${OLD_LOGS} -exec du -k {} + 2>/dev/null | awk '{s+=$1} END {print s+0}')"`,
  'echo "cores $(sz /var/lib/systemd/coredump /var/crash)"',
  'if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then',
  '  echo docker=1',
  "  docker system df --format '{{.Type}}|{{.Reclaimable}}' 2>/dev/null | sed 's/^/D /'",
  `  echo "dlogs $(${DOCKER_LOGS} -exec du -k {} + 2>/dev/null | awk '{s+=$1} END {print s+0}')"`,
  'fi',
  // Deleted but still open (GNU find): one line per file, not per descriptor.
  "find /proc/[0-9]*/fd -maxdepth 1 -lname '/*(deleted)' ! -lname '/memfd:*' ! -lname '/dev/*' ! -lname '/proc/*' ! -lname '/SYSV*' ! -lname '/tmp/#*' 2>/dev/null | head -400 | while read -r f; do",
  '  s=$(stat -L -c "%s %d:%i" "$f" 2>/dev/null) || continue; [ "${s%% *}" -gt 10485760 ] || continue',
  '  p=${f#/proc/}; p=${p%%/*}; printf "H\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n" "${s%% *}" "${s#* }" "$p" "$(cat /proc/$p/comm 2>/dev/null)" "$(sed -n "s#.*/\\([^/]*\\.service\\).*#\\1#p" /proc/$p/cgroup 2>/dev/null | head -n 1)" "$(readlink "$f" | sed "s/ (deleted)$//")"',
  'done',
  'echo __CLEAN_OK__',
].join('\n');

/** Docker sizes: "1.23GB (45%)", "512.5MB", "0B" (decimal units). */
export function parseDockerSize(s: string) {
  const m = s.trim().match(/^([\d.]+)\s*([kKMGT]?B)/);
  if (!m) return 0;
  const mult: Record<string, number> = { B: 1, kB: 1e3, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12 };
  return Math.round(Number(m[1]) * (mult[m[2]] ?? 1));
}

export function parseCleanup(stdout: string): CleanupScan {
  if (!stdout.includes('__CLEAN_OK__'))
    throw new Error(tr('Сервер не ответил на проверку', 'The server didn’t answer the scan'));
  const scan: CleanupScan = { items: [], pm: null, docker: false, held: [] };
  const inodes = new Set<string>();
  let logsKb = 0;
  const kb = (v: string | undefined) => (Number(v) || 0) * 1024;
  const docker: Record<string, number> = {};
  for (const raw of stdout.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('H\t')) {
      const [, size, inode, pid, program, service, ...path] = line.split('\t');
      if (!inodes.has(inode) && Number(size))
        scan.held.push({
          program,
          pid: Number(pid),
          path: path.join('\t'),
          size: Number(size),
          ...(service ? { service } : {}),
        });
      inodes.add(inode);
      continue;
    }
    const [key, ...rest] = line.split(' ');
    switch (key) {
      case 'pm':
        scan.pm = CLEANUP_PMS.includes(rest[0] as CleanupPm) ? (rest[0] as CleanupPm) : null;
        break;
      case 'dlogs':
        logsKb = Number(rest[0]) || 0;
        break;
      case 'docker=1':
        scan.docker = true;
        break;
      case 'journal': {
        const size = Math.max(0, kb(rest[0]) - JOURNAL_KEEP_MB * 1024 * 1024);
        scan.items.push({
          id: 'journal',
          title: tr('Системный журнал', 'System journal'),
          hint: tr(
            `journald: оставить последние ${JOURNAL_KEEP_MB} МБ`,
            `journald: keep the last ${JOURNAL_KEEP_MB} MB`,
          ),
          size,
        });
        break;
      }
      case 'pkgcache':
        scan.items.push({
          id: 'pkgcache',
          title: tr('Кэш пакетов', 'Package cache'),
          hint: tr(
            'Скачанные установщики пакетов, скачаются снова при надобности',
            'Downloaded package files; they’ll be downloaded again if needed',
          ),
          size: kb(rest[0]),
        });
        break;
      case 'autoremove':
        scan.items.push({
          id: 'autoremove',
          title: tr('Старые ядра и ненужные пакеты', 'Old kernels and unused packages'),
          hint: '',
          size: kb(rest[0]),
          names: rest.slice(1).filter(Boolean),
        });
        break;
      case 'oldlogs':
        scan.items.push({
          id: 'oldlogs',
          title: tr('Старые архивы логов', 'Old log archives'),
          hint: tr(
            'Сжатые и ротированные файлы в /var/log (*.gz, *.1…)',
            'Compressed and rotated files in /var/log (*.gz, *.1…)',
          ),
          size: kb(rest[0]),
        });
        break;
      case 'cores':
        scan.items.push({
          id: 'cores',
          title: tr('Дампы падений программ', 'Crash dumps'),
          hint: '/var/lib/systemd/coredump, /var/crash',
          size: kb(rest[0]),
        });
        break;
      case 'D': {
        const [type, rec] = rest.join(' ').split('|');
        docker[type] = parseDockerSize(rec ?? '');
        break;
      }
    }
  }
  scan.held.sort((a, b) => b.size - a.size);
  scan.items = scan.items.filter((i) => !i.names?.some(isDataPackage));
  const auto = scan.items.find((i) => i.id === 'autoremove');
  if (auto) {
    const kernels = auto.names?.filter((n) => /^(linux-(image|modules|headers)|kernel)/.test(n));
    auto.title = kernels?.length
      ? tr('Старые ядра и ненужные пакеты', 'Old kernels and unused packages')
      : tr('Ненужные пакеты', 'Unused packages');
    auto.hint =
      scan.pm === 'dnf'
        ? tr(
            'Старые ядра, кроме двух последних и текущего',
            'Old kernels, except the two latest and the running one',
          )
        : scan.pm === 'pacman'
          ? tr(
              'Установлены как зависимости и больше ничему не нужны (pacman -Rns)',
              'Installed as dependencies and no longer needed (pacman -Rns)',
            )
          : scan.pm === 'pkg'
            ? tr(
                'Установлены как зависимости и больше ничему не нужны (pkg autoremove)',
                'Installed as dependencies and no longer needed (pkg autoremove)',
              )
            : tr(
                'Установлены как зависимости и больше ничему не нужны (apt autoremove). Текущее ядро не трогается',
                'Installed as dependencies and no longer needed (apt autoremove). The running kernel is kept',
              );
  }
  if (scan.docker) {
    scan.items.push({
      id: 'docker-images',
      title: tr('Docker: неиспользуемые образы', 'Docker: unused images'),
      hint: tr(
        'Образы, которые не нужны ни одному контейнеру (даже остановленному)',
        'Images not used by any container, even a stopped one',
      ),
      size: docker.Images ?? 0,
      warn: tr(
        'Данные и контейнеры не пострадают. Но образы, собранные на этом сервере, заново не скачать, и откатиться на прошлую версию приложения будет не из чего.',
        'Data and containers are safe. But images built on this server can’t be downloaded again, and there will be no previous version of an app to go back to.',
      ),
    });
    scan.items.push({
      id: 'docker-build',
      title: tr('Docker: кэш сборки', 'Docker: build cache'),
      hint: tr('Промежуточные слои docker build', 'Intermediate docker build layers'),
      size: docker['Build Cache'] ?? 0,
    });
    if (logsKb)
      scan.items.push({
        id: 'docker-logs',
        title: tr('Docker: логи контейнеров', 'Docker: container logs'),
        hint: tr(
          'Файлы логов больше 10 МБ, контейнеры продолжат работать',
          'Log files over 10 MB; the containers keep running',
        ),
        size: logsKb * 1024,
        warn: tr(
          'Большие логи контейнеров станут пустыми, старые записи пропадут. Сами контейнеры не остановятся.',
          'The big container logs become empty and the old records are gone. The containers do not stop.',
        ),
      });
  }
  return scan;
}

const SAFE_NAME = /^[\w.+:~@-]+$/;

function cleanupCommand(item: CleanupItem, pm: CleanupScan['pm']): string {
  const names = (item.names ?? []).filter((n) => SAFE_NAME.test(n));
  switch (item.id) {
    case 'journal':
      // Vacuuming leaves the files being written alone: close them first.
      return `journalctl --rotate >/dev/null 2>&1; journalctl --vacuum-size=${JOURNAL_KEEP_MB}M`;
    case 'pkgcache':
      switch (pm) {
        case 'apt':
          return 'apt-get clean';
        case 'yum':
          return 'yum clean all';
        case 'zypper':
          return 'zypper --non-interactive clean -a';
        case 'pacman':
          // Keeps the installed versions: a downgrade stays possible.
          return 'pacman -Sc --noconfirm';
        case 'apk':
          return 'apk cache clean';
        case 'pkg':
          return 'pkg clean -ay';
        default:
          return 'dnf clean all';
      }
    case 'oldlogs':
      return `${OLD_LOGS} -delete`;
    case 'cores':
      return 'rm -rf /var/lib/systemd/coredump/* /var/crash/* 2>/dev/null; true';
    case 'autoremove':
      if (pm === 'apt')
        // Without --purge: purging a database package can take its data along.
        return `apt-get -s autoremove | awk '/^Remv /{print $2}' ${NO_DATA_PACKAGES} && DEBIAN_FRONTEND=noninteractive apt-get -y -q -o DPkg::Lock::Timeout=120 autoremove`;
      if (pm === 'pkg')
        return `pkg query -e '%a == 1 && %#r == 0' '%n' ${NO_DATA_PACKAGES} && pkg autoremove -y`;
      if (names.some(isDataPackage)) return 'false';
      if (!names.length) return 'true';
      if (pm === 'pacman') return `pacman -Rns --noconfirm ${names.join(' ')}`;
      if (pm !== 'dnf') return 'true';
      return `dnf -y -q remove ${names.join(' ')}`;
    case 'docker-images':
      return 'docker image prune -af';
    case 'docker-build':
      return 'docker builder prune -af';
    case 'docker-logs':
      return `${DOCKER_LOGS} -exec truncate -s 0 {} +`;
  }
}

/** Free space on all local filesystems, KB (BusyBox df has no -l). */
const FREE_KB =
  "{ df -kPl 2>/dev/null || df -kP 2>/dev/null; } | awk 'NR>1 {s+=$4} END {print s+0}'";

/**
 * The cleanups one by one. Runs as a server job: emptying tens of gigabytes takes minutes,
 * and a dropped connection must not stop apt halfway. Ends with what was freed and which
 * steps failed ("__FAIL__ n" and the last lines of its output).
 */
export function cleanupScript(items: CleanupItem[], pm: CleanupScan['pm']): string {
  return [
    'export LC_ALL=C',
    `if ${JOB_RUNNING}; then echo __BUSY__; exit 0; fi`,
    'O=$(mktemp) && E=$(mktemp) || exit 1',
    `b=$(${FREE_KB})`,
    ...items.flatMap((it, i) => [
      `printf '==> %s\\n' ${shq(it.title)}`,
      `sh -c ${shq(cleanupCommand(it, pm))} > "$O" 2>&1 < /dev/null || { echo "__FAIL__ ${i}"; grep -v '^[[:space:]]*$' "$O" | tail -n 2; } >> "$E"`,
    ]),
    `a=$(${FREE_KB})`,
    'cat "$E"; rm -f "$O" "$E"',
    'echo "__FREED__ $((a - b))"',
  ].join('\n');
}

export type CleanupResult = { freed: number; failed: { title: string; error: string }[] };

export function parseCleanupResult(out: string, items: CleanupItem[]): CleanupResult {
  if (out.includes('__BUSY__'))
    throw new Error(
      tr(
        'На сервере идёт обновление пакетов, дождитесь его окончания',
        'A package update is running on the server, wait for it to finish',
      ),
    );
  const m = out.match(/__FREED__ (-?\d+)/);
  if (!m)
    throw new Error(
      out.trim().split('\n').slice(-3).join('\n') ||
        tr('Очистка не завершилась', 'Cleanup didn’t finish'),
    );
  const failed: CleanupResult['failed'] = [];
  for (const part of out.split(/^__FAIL__ /m).slice(1)) {
    const [idx, ...lines] = part.split('\n');
    const it = items[Number(idx)];
    if (!it) continue;
    const error = lines
      .filter((l) => l.trim() && !l.startsWith('__'))
      .slice(0, 2)
      .join('\n');
    failed.push({ title: it.title, error: error || tr('ошибка', 'error') });
  }
  return { freed: Math.max(0, Number(m[1]) * 1024), failed };
}

/** Runs the chosen cleanups: the bytes really freed (by df) and the steps that failed. */
export async function runCleanup(
  server: Server,
  items: CleanupItem[],
  pm: CleanupScan['pm'],
  onProgress?: (p: JobProgress) => void,
): Promise<CleanupResult> {
  const job = await runJob(
    server,
    tr('Очистка диска', 'Disk cleanup'),
    cleanupScript(items, pm),
    onProgress,
  );
  return parseCleanupResult(job.lines.join('\n'), items);
}

// ---------- folders ----------

/**
 * Folders with databases, Docker's volumes and containers: not deleted from the sizes
 * screen, nor is anything above or inside them.
 */
const DATA_DIRS = [
  '/var/lib/docker',
  '/var/lib/containerd',
  '/var/lib/containers',
  '/var/snap/docker',
  '/var/lib/mysql',
  '/var/lib/mariadb',
  '/var/lib/postgresql',
  '/var/lib/postgres',
  '/var/lib/pgsql',
  '/var/lib/mongodb',
  '/var/lib/mongo',
  '/var/lib/redis',
  '/var/lib/valkey',
  '/var/lib/clickhouse',
  '/var/lib/influxdb',
  '/var/lib/elasticsearch',
  '/var/lib/rabbitmq',
  '/var/db/postgres',
  '/var/db/mysql',
  '/var/db/mongodb',
  '/var/db/redis',
];
export function holdsData(path: string) {
  const p = `${path.replace(/\/+$/, '')}/`;
  return DATA_DIRS.some((d) => p.startsWith(`${d}/`) || `${d}/`.startsWith(p));
}

/** Folders changed by deleting from the sizes screen: the ones above it count again. */
const changed = new Map<string, number>();
export const markDeleted = (serverId: string, at = Date.now()) => changed.set(serverId, at);
export const deletedSince = (serverId: string, at: number) => (changed.get(serverId) ?? 0) > at;
