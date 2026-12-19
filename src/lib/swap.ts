/**
 * Swap over plain SSH: what is on, what lies switched off, who sits in it and how busy it is,
 * plus the scripts that add, resize, empty and remove it.
 *
 * The scripts run as server jobs (src/lib/jobs.ts): writing gigabytes or moving them back to
 * memory takes minutes and must not stop halfway when the phone loses the connection.
 * Taking swap away is refused when its contents don't fit into memory: the kernel would
 * start killing processes, a database among them.
 */
import { tr } from './i18n';
import { runJob, type JobProgress } from './jobs';
import type { Server } from './servers';

const MB = 1024 ** 2;
const GB = 1024 ** 3;

export type SwapKind = 'file' | 'partition' | 'zram';

export type SwapDevice = {
  path: string;
  kind: SwapKind;
  size: number;
  used: number;
  /** zram: memory its compressed contents really take. */
  stored?: number;
};

/** Swap that exists but is off: a file with a swap header, or an /etc/fstab entry. */
export type IdleSwap = { path: string; kind: 'file' | 'partition'; size: number };

export type SwapInfo = {
  ram: { total: number; available: number };
  total: number;
  used: number;
  swappiness: number | null;
  devices: SwapDevice[];
  idle: IdleSwap[];
  /** Bytes per second moved out of and into swap right now. */
  rate: { out: number; in: number } | null;
  /** Processes the kernel killed for lack of memory since boot. */
  oomKills: number;
  disk: { free: number; fs: string } | null;
  /** Container type when swap belongs to the host (LXC, OpenVZ, Docker). */
  container: string;
  /** Programs with the most memory in swap, largest first. */
  top: { name: string; size: number }[];
};

/** Disk space that has to stay free after a new file. */
export const DISK_RESERVE = GB;

export const SWAP_SCAN = String.raw`export LC_ALL=C
grep -E '^(MemTotal|MemFree|MemAvailable|Cached|SwapTotal|SwapFree):' /proc/meminfo
echo "swappiness=$(cat /proc/sys/vm/swappiness 2>/dev/null)"
tail -n +2 /proc/swaps 2>/dev/null | while read -r dev type size used prio; do
  st=
  case "$dev" in /dev/zram*) st=$(awk '{ print $3 }' "/sys/block/$(basename "$dev")/mm_stat" 2>/dev/null);; esac
  echo "dev|$type|$size|$used|$st|$dev"
done
active() { awk -v d="$1" 'NR > 1 && $1 == d { f = 1 } END { exit !f }' /proc/swaps 2>/dev/null; }
{ awk '$1 !~ /^#/ && $3 == "swap" { print $1 }' /etc/fstab 2>/dev/null
  for f in /swapfile /swapfile2 /swap.img /swap /var/swapfile /var/swapfile2; do [ -f "$f" ] && echo "$f"; done
} | while read -r e; do
  case "$e" in
    UUID=*|LABEL=*|PARTUUID=*|PARTLABEL=*) e=$(findfs "$e" 2>/dev/null);;
    /dev/*) e=$(readlink -f "$e" 2>/dev/null);;
  esac
  case "$e" in /dev/zram*) continue;; esac
  [ -n "$e" ] && [ -e "$e" ] || continue
  active "$e" && continue
  if [ -b "$e" ]; then
    n=$(cat "/sys/class/block/$(basename "$e")/size" 2>/dev/null); echo "idle|partition|$(( ${'$'}{n:-0} * 512 ))|$e"
  elif [ -f "$e" ] && [ "$(dd if="$e" bs=1 skip=4086 count=10 2>/dev/null | tr -d '\0')" = SWAPSPACE2 ]; then
    echo "idle|file|$(stat -c %s "$e" 2>/dev/null)|$e"
  fi
done | awk '!seen[$0]++'
d=/; t=$(mktemp /.smswap.XXXXXX 2>/dev/null) && rm -f "$t" || d=/var
df -kPT "$d" 2>/dev/null | awk 'NR == 2 { print "disk|" $2 "|" $5 }'
v=; command -v systemd-detect-virt >/dev/null 2>&1 && v=$(systemd-detect-virt -c 2>/dev/null)
[ -z "$v" ] && { [ -f /.dockerenv ] && v=docker; [ -d /proc/vz ] && [ ! -d /proc/bc ] && v=openvz; }
case "$v" in none|wsl) v=;; esac
echo "container=$v"
pg=$(getconf PAGESIZE 2>/dev/null || echo 4096)
io() { awk '$1 == "pswpin" { i = $2 } $1 == "pswpout" { o = $2 } END { print i + 0, o + 0 }' /proc/vmstat 2>/dev/null; }
a=$(io); sleep 1; b=$(io)
echo "$a $b $pg" | awk 'NF == 5 { print "rate|" ($3 - $1) * $5 "|" ($4 - $2) * $5 }'
awk '$1 == "oom_kill" { print "oom=" $2 }' /proc/vmstat 2>/dev/null
cat /proc/[0-9]*/status 2>/dev/null | awk '/^Name:/ { n = substr($0, 7) } /^VmSwap:/ && $2 >= 1024 { print "proc|" $2 "|" n }' | sort -t '|' -k 2 -rn | head -n 60
echo __SWAP_OK__`;

const unescapePath = (s: string) =>
  s.replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)));

export function parseSwapInfo(stdout: string): SwapInfo {
  const out = stdout.replace(/\r/g, '');
  if (!out.includes('__SWAP_OK__'))
    throw new Error(tr('Сервер не ответил на запрос о swap', 'The server did not report its swap'));
  const mem = (k: string) =>
    Number(out.match(new RegExp(`^${k}:\\s+(\\d+)`, 'm'))?.[1] ?? Number.NaN) * 1024;
  const rows = (k: string) =>
    out
      .split('\n')
      .filter((l) => l.startsWith(`${k}|`))
      .map((l) => l.slice(k.length + 1).split('|'));
  const devices = rows('dev').map(([type, size, used, stored, ...path]): SwapDevice => {
    const p = unescapePath(path.join('|'));
    const kind = p.startsWith('/dev/zram') ? 'zram' : type === 'partition' ? 'partition' : 'file';
    return {
      path: p,
      kind,
      size: Number(size) * 1024 || 0,
      used: Number(used) * 1024 || 0,
      ...(kind === 'zram' && stored ? { stored: Number(stored) || 0 } : null),
    };
  });
  const byName = new Map<string, number>();
  for (const [kb, ...name] of rows('proc')) {
    const n = name.join('|').trim();
    byName.set(n, (byName.get(n) ?? 0) + (Number(kb) * 1024 || 0));
  }
  const total = mem('SwapTotal') || 0;
  const available = mem('MemAvailable');
  const [disk] = rows('disk');
  const [rate] = rows('rate');
  const sw = out.match(/^swappiness=(\d+)/m);
  return {
    ram: {
      total: mem('MemTotal') || 0,
      // Kernels before 3.14 don't report MemAvailable.
      available: Number.isNaN(available) ? mem('MemFree') + mem('Cached') || 0 : available,
    },
    total,
    used: Math.max(0, total - (mem('SwapFree') || 0)),
    swappiness: sw ? Number(sw[1]) : null,
    devices,
    idle: rows('idle').map(([kind, size, ...path]) => ({
      kind: kind === 'partition' ? 'partition' : 'file',
      size: Number(size) || 0,
      path: path.join('|'),
    })),
    rate: rate ? { in: Number(rate[0]) || 0, out: Number(rate[1]) || 0 } : null,
    oomKills: Number(out.match(/^oom=(\d+)/m)?.[1] ?? 0),
    disk: disk ? { fs: disk[0], free: Number(disk[1]) * 1024 || 0 } : null,
    container: out.match(/^container=(.*)$/m)?.[1].trim() ?? '',
    top: [...byName]
      .map(([name, size]) => ({ name, size }))
      .sort((a, b) => b.size - a.size)
      .slice(0, 5),
  };
}

/** Common advice: small servers get 2× RAM, mid ones as much as RAM, big ones 4 GB. */
export function recommendedGb(ram: number, sizes: number[]) {
  const g = ram / GB;
  const want = g <= 2 ? g * 2 : g <= 8 ? g : 4;
  return sizes.reduce((best, s) => (Math.abs(s - want) < Math.abs(best - want) ? s : best), 2);
}

/** More than this moving through swap: the server is short of memory right now. */
const BUSY_RATE = 1 * MB;
export const swapBusy = (s: SwapInfo) => !!s.rate && s.rate.in + s.rate.out >= BUSY_RATE;

/** Memory that has to stay free after taking data back from swap. */
const ramReserve = (s: SwapInfo) => Math.max(64 * MB, s.ram.total * 0.05);

/** Does everything in swap fit back into memory? */
export const canEmpty = (s: SwapInfo) => s.used + ramReserve(s) <= s.ram.available;

/** Can this one be turned off: its data goes to memory and to the other swap. */
export function canTurnOff(s: SwapInfo, d: SwapDevice) {
  const others = s.devices
    .filter((x) => x.path !== d.path)
    .reduce((sum, x) => sum + x.size - x.used, 0);
  return d.used + ramReserve(s) <= s.ram.available + others;
}

/** File systems where the kernel refuses a swap file. */
export const NO_SWAP_FILE_FS = /^(zfs|overlay|tmpfs|nfs4?|cifs|9p|squashfs|fuse.*|aufs|bcachefs)$/;

/** Files the app creates, resizes and deletes: a plain absolute path, no surprises in sh. */
export const safeSwapPath = (p: string) =>
  /^\/[\w./-]+$/.test(p) && !p.includes('..') && !p.startsWith('/dev/');

const msg = (ru: string, en: string) => tr(ru, en).replace(/["`$\\]/g, '');

const NO_FIT = () =>
  msg(
    'Данные из swap не поместятся в память: ядро начало бы завершать процессы. Ничего не изменено',
    'The data in swap does not fit into memory: the kernel would start killing processes. Nothing was changed',
  );

/** Shared by the scripts below. Sizes in KiB unless named otherwise. */
function prelude() {
  return [
    'export LC_ALL=C',
    'die() { echo "$1"; exit 1; }',
    'active() { awk -v d="$1" \'NR > 1 && $1 == d { f = 1 } END { exit !f }\' /proc/swaps; }',
    'used_of() { awk -v d="$1" \'NR > 1 && $1 == d { print $4 }\' /proc/swaps; }',
    'ram_free() { awk \'/^MemAvailable:/ { a = $2 } /^(MemFree|Cached):/ { f += $2 } /^MemTotal:/ { t = $2 } END { if (a == "") a = f; r = t / 20; if (r < 65536) r = 65536; print int(a - r) }\' /proc/meminfo; }',
    'others_free() { awk -v d="$1" \'NR > 1 && $1 != d { s += $3 - $4 } END { print s + 0 }\' /proc/swaps; }',
    // Edits a copy and swaps it in: a half-written fstab would not boot.
    'fstab_edit() {',
    '  [ -e /etc/fstab ] || : > /etc/fstab',
    '  [ -L /etc/fstab ] && { echo "/etc/fstab is a link, not changed"; return 1; }',
    '  cp -p /etc/fstab /etc/fstab.servermonitor.bak 2>/dev/null',
    '  cp -p /etc/fstab /etc/fstab.servermonitor.new 2>/dev/null || : > /etc/fstab.servermonitor.new',
    '  if awk -v p="$1" -v add="$2" \'!($1 == p && $3 == "swap") { print } END { if (add) print p " none swap sw 0 0" }\' /etc/fstab > /etc/fstab.servermonitor.new; then',
    '    mv -f /etc/fstab.servermonitor.new /etc/fstab; else rm -f /etc/fstab.servermonitor.new; return 1; fi',
    '  [ -d /run/systemd/system ] && systemctl daemon-reload 2>/dev/null; return 0',
    '}',
    'in_fstab() { awk -v p="$1" \'$1 == p && $3 == "swap" { f = 1 } END { exit !f }\' /etc/fstab 2>/dev/null; }',
    'at_boot() {',
    `  in_fstab "$1" || fstab_edit "$1" 1 || echo "${msg('Swap включён, но не записан в /etc/fstab', 'Swap is on but not in /etc/fstab')}"`,
    '  [ ! -d /run/systemd/system ] && command -v rc-update >/dev/null 2>&1 && rc-update add swap boot >/dev/null 2>&1; return 0',
    '}',
    // Only a regular file that really is swap: in use as such, or with its header.
    'is_swap_file() { [ -f "$1" ] && [ ! -L "$1" ] && { active "$1" || [ "$(dd if="$1" bs=1 skip=4086 count=10 2>/dev/null | tr -d \'\\0\')" = SWAPSPACE2 ]; }; }',
    'turn_off() {',
    '  active "$1" || return 0',
    `  echo "==> ${msg('Возвращаю данные из swap в память', 'Moving data from swap back to memory')}"`,
    '  [ "$(used_of "$1")" -le $(( $(ram_free) + $2 )) ] ||',
    `    die "${NO_FIT()}"`,
    '  swapoff "$1" || die "swapoff: $1"',
    '}',
    'make_file() {',
    '  f="$1"; mb="$2"; dir=$(dirname "$f")',
    '  fs=$(df -PT "$dir" 2>/dev/null | awk \'NR == 2 { print $2 }\')',
    '  case "$fs" in zfs|overlay|tmpfs|nfs*|cifs|9p|squashfs|fuse*|aufs|bcachefs)',
    `    die "${msg('На этой файловой системе swap-файл не работает', 'A swap file does not work on this file system')}: $fs";; esac`,
    `  echo "==> ${msg('Создаю файл', 'Creating')} $f"`,
    '  blank() { rm -f "$f"; ( umask 077; : > "$f" ) && chmod 600 "$f"; [ "$fs" = btrfs ] && chattr +C "$f" 2>/dev/null; return 0; }',
    '  label() { command -v chcon >/dev/null 2>&1 && [ -e /sys/fs/selinux/enforce ] && chcon -t swapfile_t "$f" 2>/dev/null; return 0; }',
    '  blank',
    '  if fallocate -l "${mb}M" "$f" 2>/dev/null && label && mkswap "$f" >/dev/null 2>&1 && swapon "$f" 2>/dev/null; then return 0; fi',
    // Some file systems refuse a preallocated file: write it out in full.
    `  echo "==> ${msg('Записываю файл целиком, это дольше', 'Writing the file out, this takes longer')}"`,
    '  blank; nice=; command -v ionice >/dev/null 2>&1 && nice="ionice -c 3"',
    '  if $nice dd if=/dev/zero of="$f" bs=1048576 count="$mb" 2>/dev/null && label && mkswap "$f" >/dev/null && swapon "$f"; then return 0; fi',
    '  rm -f "$f"; return 1',
    '}',
    'base=/; t=$(mktemp /.smswap.XXXXXX 2>/dev/null) && rm -f "$t" || base=/var/',
    'free_name() { for n in "${base}swapfile" "${base}swapfile2" "${base}swapfile3"; do [ -e "$n" ] || { echo "$n"; return; }; done; }',
    'disk_free() { df -kP "$1" | awk \'NR == 2 { print $4 }\'; }',
  ];
}

const reserveKb = DISK_RESERVE / 1024;
const noSpace = () => `die "${msg('На диске не хватает места', 'Not enough disk space')}"`;
const failed = () =>
  `die "${msg('Не удалось включить swap-файл', 'Could not turn the swap file on')}"`;

function checkSize(mb: number) {
  if (!Number.isInteger(mb) || mb < 64 || mb > 65536)
    throw new Error(tr('Размер swap: от 64 МБ до 64 ГБ', 'Swap size: 64 MB to 64 GB'));
}
function checkPath(path: string) {
  if (!safeSwapPath(path))
    throw new Error(
      tr('С этим файлом приложение не работает', 'The app does not work with this file'),
    );
}

export function createScript(mb: number) {
  checkSize(mb);
  return [
    ...prelude(),
    `new=$(free_name); [ -n "$new" ] || ${failed()}`,
    `[ "$(disk_free "$base")" -ge ${mb * 1024 + reserveKb} ] || ${noSpace()}`,
    `make_file "$new" ${mb} || ${failed()}`,
    'at_boot "$new"',
  ].join('\n');
}

/**
 * A new file first, then the old one goes: there is swap all the time, and a failure leaves
 * the old one working. Only when the disk can't hold both is the old one removed first.
 */
export function resizeScript(path: string, mb: number) {
  checkSize(mb);
  checkPath(path);
  const need = mb * 1024 + reserveKb;
  return [
    ...prelude(),
    `old='${path}'; is_swap_file "$old" || die "${msg('Это не swap-файл', 'Not a swap file')}"`,
    `[ "$(used_of "$old" | grep . || echo 0)" -le $(( $(ram_free) + $(others_free "$old") + ${mb * 1024} )) ] || die "${NO_FIT()}"`,
    'room=$(disk_free "$base"); new=$(free_name)',
    `if [ -n "$new" ] && [ "$room" -ge ${need} ]; then`,
    `  make_file "$new" ${mb} || ${failed()}`,
    '  at_boot "$new"',
    '  turn_off "$old" "$(others_free "$old")"',
    '  rm -f "$old"; fstab_edit "$old" ""',
    'else',
    '  had=$(du -k "$old" | awk \'{ print $1 }\')',
    `  [ "$(dirname "$old")/" = "$base" ] || [ "$(dirname "$old")" = "$base" ] || ${noSpace()}`,
    `  [ $(( room + had )) -ge ${need} ] || ${noSpace()}`,
    '  turn_off "$old" "$(others_free "$old")"',
    '  rm -f "$old"',
    `  make_file "$old" ${mb} || { fstab_edit "$old" ""; die "${msg('Новый swap-файл не создался, старый уже удалён: swap сейчас выключен', 'The new swap file could not be created and the old one is gone: swap is off now')}"; }`,
    '  at_boot "$old"',
    'fi',
  ].join('\n');
}

export function removeScript(path: string) {
  checkPath(path);
  return [
    ...prelude(),
    `old='${path}'; is_swap_file "$old" || die "${msg('Это не swap-файл', 'Not a swap file')}"`,
    'turn_off "$old" "$(others_free "$old")"',
    'rm -f "$old" || exit 1',
    'fstab_edit "$old" ""',
  ].join('\n');
}

/** Turns on swap that is there but off. */
export function enableScript(s: IdleSwap) {
  if (!/^\/[\w./-]+$/.test(s.path) || s.path.includes('..'))
    throw new Error(
      tr('С этим файлом приложение не работает', 'The app does not work with this file'),
    );
  return [
    ...prelude(),
    `dev='${s.path}'`,
    ...(s.kind === 'file' ? ['chmod 600 "$dev"'] : []),
    'swapon "$dev" || exit 1',
    // A partition is only offered when /etc/fstab already names it.
    ...(s.kind === 'file' ? ['at_boot "$dev"'] : []),
  ].join('\n');
}

/** Moves everything back to memory; the swap itself stays on. */
export function emptyScript() {
  return [
    ...prelude(),
    "total=$(awk 'NR > 1 && $1 !~ /zram/ { s += $4 } END { print s + 0 }' /proc/swaps)",
    '[ "$total" -le "$(ram_free)" ] ||',
    `  die "${NO_FIT()}"`,
    "awk 'NR > 1 && $1 !~ /zram/ && $4 > 0 { print $1 }' /proc/swaps > /run/smswap.$$ 2>/dev/null || exit 1",
    'bad=0',
    'while read -r d; do',
    `  echo "==> ${msg('Возвращаю данные из swap в память', 'Moving data from swap back to memory')}"`,
    '  swapoff "$d" || { bad=1; continue; }',
    '  swapon "$d" || bad=1',
    'done < /run/smswap.$$',
    'rm -f /run/smswap.$$; exit $bad',
  ].join('\n');
}

export function runSwapJob(
  server: Server,
  title: string,
  script: string,
  onProgress?: (p: JobProgress) => void,
) {
  return runJob(server, title, script, onProgress, { maxMinutes: 60 });
}

/** Until the next boot; src/lib/swap-boot.ts then saves it. */
export function swappinessCommand(v: number) {
  if (!Number.isInteger(v) || v < 0 || v > 100) throw new Error('swappiness 0–100');
  return `echo ${v} > /proc/sys/vm/swappiness && echo __OK__`;
}
