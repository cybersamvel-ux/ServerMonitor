/**
 * Package updates over plain SSH (apt and dnf). Long operations run as a
 * detached job on the server (setsid + nohup), so a dropped connection or a
 * closed app never interrupts apt/dnf halfway; the app only polls the log.
 */
import { agentChanged, runShell } from './agent';
import { pl, tr } from './i18n';
import { refreshServer } from './monitor';
import { muteForReboot } from './maintenance';
import { setRebooting } from './reboot-state';
import { loadSecret } from './secrets';
import { getServer, type Server } from './servers';
import { closeServer, connectTo } from './ssh/connection-manager';
import { logged } from './action-log';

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
  /** Latest safe-mode backup, for «Откатить». fs: its filesystem snapshot, if one was made. */
  backup: { at: number; kind: string; rolledBack: boolean; fs?: FsSnapshot } | null;
  /** /etc/os-release ID and VERSION_ID. */
  osId: string;
  osVersion: string;
  /** What can snapshot the root filesystem before updates. */
  fsSnap: FsSnapKind | null;
};

export type FsSnapKind = 'snapper' | 'btrfs' | 'zfs' | 'lvm';
export type FsSnapshot = { kind: FsSnapKind; ref: string };

const FS_DETECT = [
  'fst=$(findmnt -no FSTYPE / 2>/dev/null); src=$(findmnt -no SOURCE / 2>/dev/null)',
  'sk=',
  "if command -v snapper >/dev/null 2>&1 && snapper list-configs 2>/dev/null | grep -qE '^[[:space:]]*root[[:space:]]'; then sk=snapper",
  'elif [ "$fst" = btrfs ] && command -v btrfs >/dev/null 2>&1; then sk=btrfs',
  'elif [ "$fst" = zfs ] && command -v zfs >/dev/null 2>&1; then sk=zfs',
  'elif command -v lvs >/dev/null 2>&1 && lv=$(lvs --noheadings -o vg_name,lv_name "$src" 2>/dev/null | awk \'NF==2{print $1 "/" $2}\') && [ -n "$lv" ]; then sk=lvm',
  'fi',
].join('\n');

const FS_SNAP_KIND = `(\n${FS_DETECT}\n[ -n "$sk" ] && echo "fs_snap=$sk"\n) 2>/dev/null`;

export const LIST_COMMAND = [
  'export LC_ALL=C',
  '( [ -r /etc/os-release ] && . /etc/os-release; echo "os=${PRETTY_NAME:-Linux}"; echo "osid=${ID:-} ${VERSION_ID:-}" )',
  FS_SNAP_KIND,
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
  'b=$(ls -1d /var/backups/servermonitor/2* 2>/dev/null | sort | tail -1)',
  'if [ -n "$b" ]; then echo "backup=$(stat -c %Y "$b") $(cat "$b/kind" 2>/dev/null)$([ -f "$b/rolled-back" ] && echo " rb")"; [ -f "$b/fs-snapshot" ] && echo "backup_fs=$(cat "$b/fs-snapshot")"; fi',
  'echo __UPDATES_OK__',
].join('\n');

export function parseUpdates(stdout: string): UpdatesInfo {
  if (!stdout.includes('__UPDATES_OK__'))
    throw new Error(
      tr('Сервер не вернул список обновлений', 'The server did not return the update list'),
    );
  let pm: UpdatesInfo['pm'] = null;
  let os = '';
  let kernel = '';
  let listsAt: number | null = null;
  let reboot = false;
  let backup: UpdatesInfo['backup'] = null;
  let backupFs: FsSnapshot | undefined;
  let osId = '';
  let osVersion = '';
  let fsSnap: FsSnapKind | null = null;
  const rebootPkgs: string[] = [];
  const packages: Pkg[] = [];
  const advisories: { severity: string; nevra: string }[] = [];

  for (const line of stdout.split('\n')) {
    if (line.startsWith('pm=')) pm = line.slice(3) === 'apt' ? 'apt' : 'dnf';
    else if (line.startsWith('os=')) os = line.slice(3).trim();
    else if (line.startsWith('kernel=')) kernel = line.slice(7).trim();
    else if (line.startsWith('osid='))
      [osId = '', osVersion = ''] = line.slice(5).trim().split(/\s+/);
    else if (line.startsWith('fs_snap=')) fsSnap = (line.slice(8).trim() as FsSnapKind) || null;
    else if (line.startsWith('backup_fs=')) {
      const [kind, ...ref] = line.slice(10).trim().split(' ');
      if (ref.length) backupFs = { kind: kind as FsSnapKind, ref: ref.join(' ') };
    } else if (line.startsWith('lists_at=')) listsAt = Number(line.slice(9)) * 1000 || null;
    else if (line === 'reboot=1') reboot = true;
    else if (line.startsWith('backup=')) {
      const [at, kind, rb] = line.slice(7).trim().split(/\s+/);
      if (Number(at)) backup = { at: Number(at) * 1000, kind: kind ?? '', rolledBack: rb === 'rb' };
    } else if (line.startsWith('R ')) rebootPkgs.push(line.slice(2).trim());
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
  return {
    pm,
    os,
    kernel,
    packages,
    listsAt,
    reboot: reboot || rebootPkgs.length > 0,
    rebootPkgs,
    backup: backup && backupFs ? { ...backup, fs: backupFs } : backup,
    osId,
    osVersion,
    fsSnap,
  };
}

// ---------- background jobs ----------

export type JobKind = 'refresh' | 'upgrade-security' | 'upgrade-all' | 'rollback';

export const JOB_LABEL: Record<JobKind, string> = {
  refresh: tr('Проверка обновлений', 'Update check'),
  'upgrade-security': tr('Установка обновлений безопасности', 'Install security updates'),
  'upgrade-all': tr('Обновление всех пакетов', 'Upgrade all packages'),
  rollback: tr('Откат последнего обновления', 'Roll back last update'),
};

/** Short «what's going on» text for cards and the server screen. */
export const JOB_ACTIVITY: Record<string, string> = {
  refresh: tr('Проверяет обновления…', 'Checking for updates…'),
  'upgrade-security': tr('Ставит обновления безопасности…', 'Installing security updates…'),
  'upgrade-all': tr('Обновляет пакеты…', 'Upgrading packages…'),
  rollback: tr('Откатывает обновление…', 'Rolling back the update…'),
};

const DIR = '/var/lib/servermonitor';
export const JOB_MARK = '/run/servermonitor-job';
/** Last finished job: "<kind> <exit> <epoch> <reboot 0|1>"; gone after reboot. */
export const JOB_DONE = '/run/servermonitor-job-done';
const BACKUPS = '/var/backups/servermonitor';

const APT_ENV = [
  'export DEBIAN_FRONTEND=noninteractive',
  // Ubuntu's needrestart: only list services, never restart them by itself.
  'export NEEDRESTART_MODE=l',
  'APT="apt-get -y -q -o DPkg::Lock::Timeout=300 -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold"',
].join('\n');

const SSHD = 'S=$(command -v sshd 2>/dev/null || echo /usr/sbin/sshd)';

/** Safe mode, before: refuse to start on a server that is already in trouble. */
const PREFLIGHT = [
  tr('echo "== Проверка перед обновлением"', 'echo "== Pre-update check"'),
  SSHD,
  "free=$(df -Pk / | awk 'NR==2{print $4}')",
  tr(
    'if [ "${free:-0}" -lt 1048576 ]; then echo "__PREFLIGHT__ На диске меньше 1 ГБ свободного места"; exit 10; fi',
    'if [ "${free:-0}" -lt 1048576 ]; then echo "__PREFLIGHT__ Less than 1 GB of free disk space"; exit 10; fi',
  ),
  tr(
    'if mountpoint -q /boot 2>/dev/null; then bf=$(df -Pk /boot | awk \'NR==2{print $4}\'); if [ "${bf:-0}" -lt 102400 ]; then echo "__PREFLIGHT__ В /boot меньше 100 МБ — новое ядро может не поместиться"; exit 10; fi; fi',
    'if mountpoint -q /boot 2>/dev/null; then bf=$(df -Pk /boot | awk \'NR==2{print $4}\'); if [ "${bf:-0}" -lt 102400 ]; then echo "__PREFLIGHT__ Less than 100 MB free in /boot — a new kernel may not fit"; exit 10; fi; fi',
  ),
  tr(
    'if [ -x "$S" ] && ! "$S" -t >/dev/null 2>&1; then echo "__PREFLIGHT__ В конфиге sshd уже есть ошибка (sshd -t) — сначала исправьте её"; exit 10; fi',
    'if [ -x "$S" ] && ! "$S" -t >/dev/null 2>&1; then echo "__PREFLIGHT__ The sshd config already has an error (sshd -t) — fix it first"; exit 10; fi',
  ),
  tr('echo "место на диске и конфиг sshd в порядке"', 'echo "disk space and sshd config are fine"'),
].join('\n');

/** Safe mode, before: copy /etc and the list of package versions. */
function snapshot(pm: 'apt' | 'dnf', kind: JobKind) {
  return [
    tr('echo "== Резервная копия"', 'echo "== Backup"'),
    `mkdir -p ${BACKUPS}; chmod 700 ${BACKUPS}`,
    `b=${BACKUPS}/$(date +%Y%m%d-%H%M%S)`,
    'mkdir -p "$b"',
    'tar -czf "$b/etc.tar.gz" -C / etc 2>/dev/null || [ -s "$b/etc.tar.gz" ]',
    pm === 'apt'
      ? 'dpkg-query -W -f=\'${Package}:${Architecture}=${Version}\\n\' > "$b/packages.txt"'
      : 'rpm -qa --qf \'%{NAME}.%{ARCH}=%{EPOCHNUM}:%{VERSION}-%{RELEASE}\\n\' > "$b/packages.txt"',
    pm === 'dnf'
      ? 'dnf -q history list 2>/dev/null | awk \'$1 ~ /^[0-9]+$/ {print $1; exit}\' > "$b/dnf-history-id" || true'
      : ':',
    `echo ${kind} > "$b/kind"`,
    // Keep the three newest copies.
    `ls -1d ${BACKUPS}/2* 2>/dev/null | sort -r | tail -n +4 | while read -r old; do rm -rf "$old"; done`,
    tr(
      'echo "сохранено: $b (/etc и версии пакетов)"',
      'echo "saved: $b (/etc and package versions)"',
    ),
  ].join('\n');
}

/** Restores /etc/ssh from the copy in "$b" if sshd's config got broken. */
const RESTORE_SSH = [
  SSHD,
  'if [ -n "$b" ] && [ -f "$b/etc.tar.gz" ] && [ -x "$S" ] && ! "$S" -t >/dev/null 2>&1; then',
  tr(
    '  echo "конфиг sshd сломан — восстанавливаю /etc/ssh из копии"',
    '  echo "sshd config is broken — restoring /etc/ssh from the backup"',
  ),
  '  t=$(mktemp -d)',
  '  tar -xzf "$b/etc.tar.gz" -C "$t" etc/ssh && cp -a "$t/etc/ssh/." /etc/ssh/',
  '  rm -rf "$t"',
  '  "$S" -t && echo "__SSH_RESTORED__"',
  'fi',
  'if command -v systemctl >/dev/null 2>&1; then',
  '  if ! systemctl is-active --quiet ssh && ! systemctl is-active --quiet sshd && ! systemctl is-active --quiet ssh.socket; then',
  '    systemctl start ssh 2>/dev/null || systemctl start sshd 2>/dev/null || true',
  tr(
    '    echo "служба SSH была остановлена — запущена снова"',
    '    echo "the SSH service was stopped — started it again"',
  ),
  '  fi',
  '  systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true',
  'fi',
].join('\n');

/** Safe mode, after: SSH must still accept logins. */
const POSTCHECK = [
  tr('echo "== Проверка доступа после обновления"', 'echo "== Post-update access check"'),
  RESTORE_SSH,
  'echo "__POSTCHECK_OK__"',
].join('\n');

/** Snapshot of / before updating (needs "$b"); records it in "$b/fs-snapshot". */
const FS_SNAPSHOT = [
  tr('echo "== Снимок файловой системы"', 'echo "== Filesystem snapshot"'),
  FS_DETECT,
  'ts=$(basename "$b")',
  'case "$sk" in',
  'snapper)',
  tr(
    '  n=$(snapper -c root create -c number --description "ServerMonitor: перед обновлением" --print-number) && echo "snapper $n" > "$b/fs-snapshot" && echo "snapper: снимок №$n" ;;',
    '  n=$(snapper -c root create -c number --description "ServerMonitor: before update" --print-number) && echo "snapper $n" > "$b/fs-snapshot" && echo "snapper: snapshot #$n" ;;',
  ),
  'btrfs)',
  '  d=/.servermonitor-snapshots; mkdir -p "$d"',
  tr(
    '  btrfs subvolume snapshot -r / "$d/$ts" >/dev/null && echo "btrfs $d/$ts" > "$b/fs-snapshot" && echo "Btrfs: снимок $d/$ts"',
    '  btrfs subvolume snapshot -r / "$d/$ts" >/dev/null && echo "btrfs $d/$ts" > "$b/fs-snapshot" && echo "Btrfs: snapshot $d/$ts"',
  ),
  '  ls -1d "$d"/2* 2>/dev/null | sort -r | tail -n +3 | while read -r o; do btrfs subvolume delete "$o" >/dev/null 2>&1; done ;;',
  'zfs)',
  tr(
    '  zfs snapshot "$src@servermonitor-$ts" && echo "zfs $src@servermonitor-$ts" > "$b/fs-snapshot" && echo "ZFS: снимок $src@servermonitor-$ts"',
    '  zfs snapshot "$src@servermonitor-$ts" && echo "zfs $src@servermonitor-$ts" > "$b/fs-snapshot" && echo "ZFS: snapshot $src@servermonitor-$ts"',
  ),
  '  zfs list -H -t snapshot -o name -s creation 2>/dev/null | grep -F "$src@servermonitor-" | sort -r | tail -n +3 | while read -r o; do zfs destroy "$o"; done ;;',
  'lvm)',
  '  vg=${lv%/*}',
  '  lvremove -f "$vg/sm-pre-update" >/dev/null 2>&1 || true',
  '  free=$(vgs --noheadings --units m --nosuffix -o vg_free "$vg" 2>/dev/null | tr -d \' \' | cut -d. -f1)',
  '  if [ "${free:-0}" -ge 1024 ]; then',
  '    sz=$(( free * 8 / 10 )); [ "$sz" -gt 10240 ] && sz=10240',
  tr(
    '    lvcreate -s -n sm-pre-update -L "${sz}m" "$lv" >/dev/null && echo "lvm $vg/sm-pre-update" > "$b/fs-snapshot" && echo "LVM: снимок $vg/sm-pre-update (${sz} МБ под изменения)"',
    '    lvcreate -s -n sm-pre-update -L "${sz}m" "$lv" >/dev/null && echo "lvm $vg/sm-pre-update" > "$b/fs-snapshot" && echo "LVM: snapshot $vg/sm-pre-update (${sz} MB for changes)"',
  ),
  tr(
    '  else echo "LVM: в группе $vg нет свободного места для снимка"; fi ;;',
    '  else echo "LVM: no free space in group $vg for a snapshot"; fi ;;',
  ),
  tr(
    '*) echo "снимки не поддерживаются: нет snapper, Btrfs, ZFS или LVM" ;;',
    '*) echo "snapshots not supported: no snapper, Btrfs, ZFS or LVM" ;;',
  ),
  'esac',
].join('\n');

/** Removes an LVM snapshot (it slows writes while it exists). */
export function removeLvmSnapshot(server: Server, ref: string) {
  if (!/^[\w.+-]+\/sm-pre-update$/.test(ref))
    throw new Error(tr('Некорректный снимок', 'Invalid snapshot'));
  return logged(server, tr(`Удалён LVM-снимок ${ref}`, `Deleted LVM snapshot ${ref}`), async () => {
    const r = await runShell(server, `lvremove -f ${ref} 2>&1 && echo __OK__`, { root: true });
    if (!r.stdout.includes('__OK__'))
      throw new Error(
        r.stdout.trim() || tr('Не удалось удалить снимок', 'Could not delete the snapshot'),
      );
  });
}

/** How to roll the whole filesystem back by hand (needs a reboot). */
export function fsRollbackHint(s: FsSnapshot) {
  switch (s.kind) {
    case 'snapper':
      return {
        text: tr(
          'Откат всей системы через snapper, затем перезагрузка:',
          'Roll back the whole system with snapper, then reboot:',
        ),
        cmd: `snapper rollback ${s.ref} && reboot`,
      };
    case 'lvm':
      return {
        text: tr(
          'Откат тома LVM к снимку (применится при перезагрузке):',
          'Roll the LVM volume back to the snapshot (applied on reboot):',
        ),
        cmd: `lvconvert --merge ${s.ref} && reboot`,
      };
    case 'zfs':
      return {
        text: tr(
          'Откат набора данных ZFS (лучше из консоли восстановления):',
          'Roll back the ZFS dataset (best from a recovery console):',
        ),
        cmd: `zfs rollback -r ${s.ref}`,
      };
    case 'btrfs':
      return {
        text: tr(
          'Файлы до обновления лежат в снимке только для чтения — оттуда их можно скопировать:',
          'The pre-update files are in a read-only snapshot — you can copy them from there:',
        ),
        cmd: `ls ${s.ref}`,
      };
  }
}

const LATEST = `b=$(ls -1d ${BACKUPS}/2* 2>/dev/null | sort | tail -1)`;

function upgradeSteps(pm: 'apt' | 'dnf', kind: 'upgrade-security' | 'upgrade-all') {
  if (pm === 'dnf') return kind === 'upgrade-all' ? 'dnf -y upgrade' : 'dnf -y upgrade --security';
  return kind === 'upgrade-all'
    ? ['dpkg --configure -a', '$APT update', '$APT upgrade --with-new-pkgs'].join('\n')
    : [
        'dpkg --configure -a',
        '$APT update',
        "pk=$(apt list --upgradable 2>/dev/null | grep -- '-security' | cut -d/ -f1 | tr '\\n' ' ')",
        tr(
          'if [ -z "$pk" ]; then echo "Обновлений безопасности нет"; exit 0; fi',
          'if [ -z "$pk" ]; then echo "No security updates"; exit 0; fi',
        ),
        tr('echo "Пакеты: $pk"', 'echo "Packages: $pk"'),
        '$APT install --only-upgrade $pk',
      ].join('\n');
}

function rollbackSteps(pm: 'apt' | 'dnf') {
  if (pm === 'dnf') {
    return [
      'id=$(cat "$b/dnf-history-id" 2>/dev/null)',
      tr(
        'if [ -z "$id" ]; then echo "В копии нет номера транзакции dnf"; exit 1; fi',
        'if [ -z "$id" ]; then echo "The backup has no dnf transaction ID"; exit 1; fi',
      ),
      'dnf -y history rollback "$id"',
    ].join('\n');
  }
  return [
    "dpkg-query -W -f='${Package}:${Architecture}=${Version}\\n' > /tmp/sm-now.txt",
    "changed=$(awk -F= 'NR==FNR {old[$1]=$2; next} ($1 in old) && old[$1] != $2 {print $1 \"=\" old[$1]}' \"$b/packages.txt\" /tmp/sm-now.txt | tr '\\n' ' ')",
    'rm -f /tmp/sm-now.txt',
    tr(
      'if [ -z "$changed" ]; then echo "Версии пакетов не менялись — откатывать нечего"; exit 0; fi',
      'if [ -z "$changed" ]; then echo "Package versions have not changed — nothing to roll back"; exit 0; fi',
    ),
    tr('echo "Возвращаю: $changed"', 'echo "Restoring: $changed"'),
    'if ! $APT install --allow-downgrades $changed; then',
    tr(
      '  echo "не все старые версии есть в репозитории — пробую по одному"',
      '  echo "not all old versions are in the repository — trying one by one"',
    ),
    '  fail=""',
    '  for p in $changed; do $APT install --allow-downgrades "$p" >/dev/null 2>&1 || fail="$fail $p"; done',
    '  [ -n "$fail" ] && echo "__ROLLBACK_PARTIAL__$fail"',
    'fi',
  ].join('\n');
}

function jobScript(pm: 'apt' | 'dnf', kind: JobKind, safe: boolean) {
  const env = pm === 'apt' ? APT_ENV : ':';
  if (kind === 'refresh')
    return pm === 'apt' ? [APT_ENV, '$APT update'].join('\n') : 'dnf -y makecache --refresh';
  if (kind === 'rollback') {
    return [
      env,
      LATEST,
      tr(
        'if [ -z "$b" ]; then echo "Резервной копии нет"; exit 1; fi',
        'if [ -z "$b" ]; then echo "No backup"; exit 1; fi',
      ),
      tr(
        'echo "Откат к состоянию до $(basename "$b")"',
        'echo "Rolling back to the state before $(basename "$b")"',
      ),
      '( set -e',
      rollbackSteps(pm),
      ')',
      'rc=$?',
      'touch "$b/rolled-back"',
      POSTCHECK,
      'exit $rc',
    ].join('\n');
  }
  if (!safe) return ['set -e', env, upgradeSteps(pm, kind)].join('\n');
  return [
    env,
    // Not `( … ) || …`: set -e is ignored inside a subshell on the left of ||.
    '( set -e',
    PREFLIGHT,
    ')',
    'rc=$?; if [ $rc -ne 0 ]; then exit $rc; fi',
    '( set -e',
    snapshot(pm, kind),
    ')',
    tr(
      'if [ $? -ne 0 ]; then echo "__PREFLIGHT__ Не удалось сделать резервную копию"; exit 10; fi',
      'if [ $? -ne 0 ]; then echo "__PREFLIGHT__ Could not make a backup"; exit 10; fi',
    ),
    LATEST,
    // A filesystem snapshot is a bonus: no snapshot never stops the update.
    '(',
    FS_SNAPSHOT,
    tr(') || echo "снимок файловой системы не сделан"', ') || echo "filesystem snapshot not made"'),
    tr('echo "== Обновление"', 'echo "== Update"'),
    '( set -e',
    upgradeSteps(pm, kind),
    ')',
    'rc=$?',
    POSTCHECK,
    'exit $rc',
  ].join('\n');
}

/** Starts a job unless one is running. Returns false if one already is. */
async function startJobRaw(
  server: Server,
  pm: 'apt' | 'dnf',
  kind: JobKind,
  opts: { safe?: boolean } = {},
) {
  const script = jobScript(pm, kind, opts.safe ?? true);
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
    // /run/servermonitor-job (readable by anyone, gone after reboot) lets the
    // metrics poll of any user see that a job runs: "<kind> <pid>".
    // When it ends, /run/servermonitor-job-done keeps the outcome and whether
    // a reboot is needed (Debian flag file, or dnf's needs-restarting -r).
    `$SS nohup sh -c 'echo $$ > ${DIR}/job.pid; rm -f ${JOB_DONE}; (umask 022; echo "${kind} $$" > ${JOB_MARK}) 2>/dev/null; sh ${DIR}/job.sh > ${DIR}/job.log 2>&1; rc=$?; echo $rc > ${DIR}/job.exit; rb=0; [ -f /var/run/reboot-required ] && rb=1; command -v needs-restarting >/dev/null 2>&1 && ! needs-restarting -r >/dev/null 2>&1 && rb=1; (umask 022; echo "${kind} $rc $(date +%s) $rb" > ${JOB_DONE}) 2>/dev/null; rm -f ${JOB_MARK}' > /dev/null 2>&1 < /dev/null &`,
    'echo __STARTED__',
  ].join('\n');
  const r = await runShell(server, command, { root: true });
  if (r.stdout.includes('__BUSY__')) return false;
  if (!r.stdout.includes('__STARTED__'))
    throw new Error(
      (r.stderr || r.stdout).trim().split('\n').slice(-2).join('\n') ||
        tr('Не запустилось', 'Did not start'),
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
  /** Safe mode refused to start: the reason. */
  preflight?: string;
  sshRestored: boolean;
  /** Rollback: packages whose old version wasn't available. */
  partial?: string[];
};

export const STATUS_COMMAND = [
  `d=${DIR}`,
  '[ -f "$d/job.kind" ] || { echo __NOJOB__; exit 0; }',
  'echo "kind=$(cat "$d/job.kind")"',
  'echo "start=$(cat "$d/job.start" 2>/dev/null)"',
  'if [ -f "$d/job.exit" ]; then echo "exit=$(cat "$d/job.exit")"; elif [ -f "$d/job.pid" ] && kill -0 "$(cat "$d/job.pid")" 2>/dev/null; then echo running=1; else sleep 1; if [ -f "$d/job.exit" ]; then echo "exit=$(cat "$d/job.exit")"; elif [ -f "$d/job.pid" ] || [ $(( $(date +%s) - $(cat "$d/job.start" 2>/dev/null || echo 0) )) -gt 15 ]; then echo exit=lost; else echo running=1; fi; fi',
  '[ -f /var/run/reboot-required ] && echo reboot=1',
  'grep -h "^__PREFLIGHT__\\|^__SSH_RESTORED__\\|^__ROLLBACK_PARTIAL__" "$d/job.log" 2>/dev/null',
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
  const partial = head.match(/^__ROLLBACK_PARTIAL__(.*)$/m)?.[1];
  return {
    kind,
    startedAt: Number(get('start')) * 1000 || 0,
    running: get('running') === '1',
    exit: exitRaw == null ? null : exitRaw === 'lost' ? -1 : Number(exitRaw),
    log: stdout
      .slice(i + 7)
      .replace(/\r/g, '\n')
      .replace(/^__[A-Z_]+__.*$/gm, '')
      .replace(/\n{2,}/g, '\n')
      .replace(/^\n/, ''),
    reboot: get('reboot') === '1',
    preflight: head.match(/^__PREFLIGHT__ (.*)$/m)?.[1]?.trim(),
    sshRestored: /^__SSH_RESTORED__/m.test(head),
    partial: partial ? partial.trim().split(/\s+/) : undefined,
  };
}

export async function jobStatus(server: Server) {
  const r = await runShell(server, STATUS_COMMAND, { root: true });
  return parseStatus(r.stdout);
}

/** Waits for the running job to finish (polling), up to `timeoutMs`. */
export async function waitForJob(server: Server, timeoutMs = 45 * 60_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    await sleep(4000);
    try {
      const st = await jobStatus(server);
      if (st && !st.running) return st;
    } catch {
      // transient: keep waiting
    }
  }
  return null;
}

// ---------- access check ----------

/** A brand-new connection with the saved login: proves the app still gets in. */
export async function verifyLogin(server: Server) {
  const s = getServer(server.id) ?? server;
  const conn = await connectTo(s, await loadSecret(s.id));
  try {
    const r = await conn.exec('echo __LOGIN_OK__');
    if (!r.stdout.includes('__LOGIN_OK__'))
      throw new Error(tr('Сервер не ответил', 'The server did not respond'));
  } finally {
    await conn.disconnect().catch(() => {});
  }
}

/**
 * After a safe-mode job: log in anew; if that fails, restore /etc/ssh from
 * the latest copy over the still-open connection and try again.
 * Returns a note for the user, or throws if access is still broken.
 */
export async function ensureAccess(server: Server): Promise<string | null> {
  try {
    await verifyLogin(server);
    return null;
  } catch {
    await runShell(server, [LATEST, RESTORE_SSH].join('\n'), { root: true }).catch(() => {});
    try {
      await verifyLogin(server);
      return tr(
        'После обновления не удавалось войти по SSH — настройки SSH восстановлены из резервной копии, вход снова работает.',
        'SSH login failed after the update — SSH settings were restored from the backup and login works again.',
      );
    } catch (e) {
      throw new Error(
        tr(
          `После обновления приложение не может войти заново (${e instanceof Error ? e.message : String(e)}). Текущее подключение ещё открыто — не закрывайте приложение и попробуйте «Откатить», либо проверьте сервер через консоль хостинга.`,
          `After the update the app cannot log in again (${e instanceof Error ? e.message : String(e)}). The current connection is still open — keep the app open and try Roll back, or check the server from your hosting console.`,
        ),
      );
    }
  }
}

// ---------- several servers ----------

export type BulkResult = {
  server: Server;
  state: 'ok' | 'skipped' | 'error' | 'running';
  message: string;
  reboot?: boolean;
};

async function eachLimited<T>(items: T[], fn: (item: T) => Promise<void>, limit = 3) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await fn(items[next++]);
    }),
  );
}

export async function upgradeMany(
  servers: Server[],
  kind: 'upgrade-security' | 'upgrade-all',
  opts: { safe: boolean; onProgress?: (done: number, total: number) => void },
): Promise<BulkResult[]> {
  const list = servers.filter((s) => s.host !== 'demo');
  const results: BulkResult[] = [];
  const push = (r: BulkResult) => {
    results.push(r);
    opts.onProgress?.(results.length, list.length);
  };
  await eachLimited(list, async (server) => {
    try {
      const info = parseUpdates((await runShell(server, LIST_COMMAND, { root: true })).stdout);
      if (!info.pm)
        return push({
          server,
          state: 'skipped',
          message: tr('неизвестный менеджер пакетов', 'unknown package manager'),
        });
      const n =
        kind === 'upgrade-all'
          ? info.packages.length
          : info.packages.filter((p) => p.security).length;
      if (!n)
        return push({
          server,
          state: 'skipped',
          message: tr(
            'нечего обновлять (по последней проверке)',
            'nothing to update (as of last check)',
          ),
          reboot: info.reboot,
        });
      if (!(await startJob(server, info.pm, kind, { safe: opts.safe })))
        return push({
          server,
          state: 'skipped',
          message: tr('там уже идёт операция с пакетами', 'a package operation is already running'),
        });
      const st = await waitForJob(server);
      if (!st)
        return push({
          server,
          state: 'running',
          message: tr('всё ещё обновляется на сервере', 'still updating on the server'),
        });
      if (st.preflight)
        return push({
          server,
          state: 'skipped',
          message: tr(`не начато: ${st.preflight}`, `not started: ${st.preflight}`),
        });
      const note = opts.safe ? await ensureAccess(server) : null;
      if (st.exit !== 0)
        return push({
          server,
          state: 'error',
          message:
            tr(`ошибка (код ${st.exit})`, `error (code ${st.exit})`) + (note ? `. ${note}` : ''),
          reboot: st.reboot,
        });
      push({
        server,
        state: 'ok',
        message: `${n} ${pl(n, 'пакет', 'пакета', 'пакетов', 'package', 'packages')}${st.sshRestored || note ? tr(', SSH восстановлен из копии', ', SSH restored from backup') : ''}`,
        reboot: st.reboot,
      });
    } catch (e) {
      push({ server, state: 'error', message: e instanceof Error ? e.message : String(e) });
    }
  });
  return results;
}

export function describeBulk(results: BulkResult[]) {
  const icon = { ok: '✅', skipped: '➖', error: '⚠️', running: '⏳' } as const;
  return results
    .map(
      (r) =>
        `${icon[r.state]} ${r.server.name}: ${r.message}${r.reboot ? tr(' · нужна перезагрузка', ' · reboot required') : ''}`,
    )
    .join('\n');
}

// ---------- reboot ----------

const BOOT_ID = 'cat /proc/sys/kernel/random/boot_id';

/** Checks that SSH will come back after a reboot. Returns problems found. */
export const REBOOT_PREFLIGHT = [
  SSHD,
  'p=""',
  tr(
    'if [ -x "$S" ] && ! "$S" -t >/dev/null 2>&1; then p="$p|В конфиге sshd ошибка (sshd -t) — после перезагрузки SSH может не запуститься"; fi',
    'if [ -x "$S" ] && ! "$S" -t >/dev/null 2>&1; then p="$p|The sshd config has an error (sshd -t) — SSH may not start after a reboot"; fi',
  ),
  'if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then',
  '  en=0; for u in ssh.service sshd.service ssh.socket sshd.socket; do [ "$(systemctl is-enabled $u 2>/dev/null)" = enabled ] && en=1; done',
  tr(
    '  [ $en = 1 ] || p="$p|Служба SSH не включена в автозапуск — после перезагрузки она не запустится"',
    '  [ $en = 1 ] || p="$p|The SSH service is not enabled at boot — it will not start after a reboot"',
  ),
  'fi',
  'if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then',
  '  port=$("$S" -T 2>/dev/null | awk \'$1=="port"{print $2; exit}\'); port=${port:-22}',
  tr(
    '  ufw status 2>/dev/null | grep -Eiq "^($port(/tcp)?|OpenSSH)[[:space:]].*ALLOW" || p="$p|Файрвол ufw не разрешает порт SSH $port — после перезагрузки доступа может не быть"',
    '  ufw status 2>/dev/null | grep -Eiq "^($port(/tcp)?|OpenSSH)[[:space:]].*ALLOW" || p="$p|The ufw firewall does not allow SSH port $port — you may lose access after a reboot"',
  ),
  'fi',
  tr(
    `if [ -f ${DIR}/job.pid ] && [ ! -f ${DIR}/job.exit ] && kill -0 "$(cat ${DIR}/job.pid)" 2>/dev/null; then p="$p|Сейчас идёт обновление пакетов — перезагрузка его прервёт"; fi`,
    `if [ -f ${DIR}/job.pid ] && [ ! -f ${DIR}/job.exit ] && kill -0 "$(cat ${DIR}/job.pid)" 2>/dev/null; then p="$p|A package update is running — a reboot will interrupt it"; fi`,
  ),
  tr(
    'if pgrep -x apt-get >/dev/null 2>&1 || pgrep -x dpkg >/dev/null 2>&1 || pgrep -x dnf >/dev/null 2>&1; then p="$p|Сейчас работает менеджер пакетов (apt/dpkg/dnf)"; fi',
    'if pgrep -x apt-get >/dev/null 2>&1 || pgrep -x dpkg >/dev/null 2>&1 || pgrep -x dnf >/dev/null 2>&1; then p="$p|The package manager (apt/dpkg/dnf) is running"; fi',
  ),
  'echo "__RB__$p"',
].join('\n');

export function parseRebootPreflight(stdout: string) {
  const line = stdout.split('\n').find((l) => l.startsWith('__RB__'));
  if (line == null)
    throw new Error(
      tr(
        'Не удалось проверить сервер перед перезагрузкой',
        'Could not check the server before rebooting',
      ),
    );
  return line.slice(6).split('|').filter(Boolean);
}

export async function rebootPreflight(server: Server) {
  return parseRebootPreflight((await runShell(server, REBOOT_PREFLIGHT, { root: true })).stdout);
}

/**
 * Reboots the server and waits until it is back (a new boot id). The app's
 * connection is closed first so the next command reconnects.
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
  // No «server down» / «container down» pushes while it boots.
  await muteForReboot(server);
  try {
    const before = (await runShell(server, BOOT_ID)).stdout.trim();
    const r = await runShell(
      server,
      "SS=; command -v setsid >/dev/null 2>&1 && SS=setsid; $SS nohup sh -c 'sleep 2; systemctl reboot || reboot' > /dev/null 2>&1 < /dev/null & echo __REBOOTING__",
      { root: true },
    );
    if (!r.stdout.includes('__REBOOTING__'))
      throw new Error(r.stderr.trim() || tr('Не удалось перезагрузить', 'Could not reboot'));
    closeServer(server.id);
    progress(tr('Перезагружается…', 'Rebooting…'));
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
        'Сервер не вернулся за 6 минут. Проверьте его в панели хостинга.',
        'The server did not come back within 6 minutes. Check it in your hosting panel.',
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

// ---------- journalled entry points ----------

export function startJob(
  server: Server,
  pm: 'apt' | 'dnf',
  kind: JobKind,
  opts: { safe?: boolean } = {},
) {
  return logged(server, JOB_LABEL[kind], () => startJobRaw(server, pm, kind, opts));
}

export function rebootAndWait(
  server: Server,
  onProgress?: (text: string) => void,
  timeoutMs = 6 * 60_000,
) {
  return logged(server, tr('Перезагрузка сервера', 'Server reboot'), () =>
    rebootAndWaitRaw(server, onProgress, timeoutMs),
  );
}
