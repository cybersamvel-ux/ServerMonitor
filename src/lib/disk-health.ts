/**
 * Drive health over SSH: SMART (smartctl JSON), mdadm RAID (/proc/mdstat,
 * Linux) and ZFS pools. Virtual disks of a VPS usually have no SMART - that's
 * shown as such, not as a problem. Disks: lsblk, /sys/block (BusyBox),
 * kern.disks + diskinfo (FreeBSD).
 */
import { logged } from './action-log';
import { runShell } from './agent';
import { tr } from './i18n';
import type { Server } from './servers';

export const HEALTH_COMMAND = String.raw`export LC_ALL=C
command -v smartctl >/dev/null 2>&1 && echo smartctl=1
for p in apt-get dnf yum apk pacman zypper pkg; do if command -v $p >/dev/null 2>&1; then [ $p = pkg ] && [ "$(uname -s)" != FreeBSD ] && continue; echo "pm=$p" | sed 's/apt-get/apt/'; break; fi; done
hs() { awk -v b="$1" 'BEGIN { split("B K M G T P", u, " "); i = 1; while (b >= 1024 && i < 6) { b /= 1024; i++ } f = (b < 10 && i > 1) ? "%.1f%s" : "%d%s"; printf f, b, u[i] }'; }
if command -v lsblk >/dev/null 2>&1; then
  lsblk -dn -o NAME,TYPE,SIZE,ROTA,MODEL 2>/dev/null | awk '$2=="disk"' | sed 's/^/D /'
elif [ -d /sys/block ]; then
  for b in /sys/block/*; do n=${'$'}{b##*/}; [ -e "$b/device" ] || continue
    echo "D $n disk $(hs $(( $(cat "$b/size" 2>/dev/null || echo 0) * 512 ))) $(cat "$b/queue/rotational" 2>/dev/null || echo 0) $(cat "$b/device/model" 2>/dev/null)"; done
elif command -v diskinfo >/dev/null 2>&1; then
  for n in $(sysctl -n kern.disks 2>/dev/null); do
    sz=$(diskinfo "$n" 2>/dev/null | awk '{ print $3 }')
    v=$(diskinfo -v "$n" 2>/dev/null)
    rpm=$(printf '%s\n' "$v" | awk '/Rotation rate/ { print $1 }')
    model=$(printf '%s\n' "$v" | awk -F'\t' '/Disk descr/ { gsub(/^[ \t]+/, "", $2); print $2 }')
    case "$rpm" in ''|0|*[!0-9]*) rota=0;; *) rota=1;; esac
    echo "D $n disk $(hs "${'$'}{sz:-0}") $rota $model"
  done
fi
if command -v smartctl >/dev/null 2>&1; then
  T=; command -v timeout >/dev/null 2>&1 && T="timeout 60"
  smartctl --scan 2>/dev/null | while read -r dev rest; do
    case "$dev" in /dev/*) ;; *) continue;; esac
    # "-d sat # /dev/sda, ATA device": keep the device type smartctl found.
    opts=${'$'}{rest%%#*}
    echo "== SMART $dev"
    $T smartctl -a -j $opts "$dev" 2>/dev/null | tr -d '\n'; echo
  done
fi
if [ -r /proc/mdstat ] && grep -q '^md' /proc/mdstat; then echo "== MDSTAT"; cat /proc/mdstat; echo "== END"; fi
if command -v zpool >/dev/null 2>&1; then echo "== ZPOOL"; zpool list -H -o name,health,size,alloc 2>/dev/null; echo "== END"; fi
echo __HEALTH_OK__`;

export type Drive = {
  dev: string;
  model: string;
  /** null = the drive gives no SMART verdict (virtual disk). */
  passed: boolean | null;
  temp?: number;
  hours?: number;
  /** Reallocated, pending and uncorrectable sectors (HDD/SATA SSD). */
  bad?: number;
  /** NVMe: percentage of rated life used; media errors. */
  wear?: number;
  mediaErrors?: number;
  ssd?: boolean;
  problems: string[];
};

export type Raid = {
  name: string;
  level: string;
  members: string;
  state: string;
  degraded: boolean;
  sync?: string;
};
export type Pool = { name: string; health: string; size: string; alloc: string };

export type Health = {
  smartctl: boolean;
  pm: 'apt' | 'dnf' | 'yum' | 'apk' | 'pacman' | 'zypper' | 'pkg' | null;
  disks: { name: string; size: string; rota: boolean; model: string }[];
  drives: Drive[];
  raids: Raid[];
  pools: Pool[];
};

type SmartJson = {
  model_name?: string;
  smart_status?: { passed?: boolean };
  temperature?: { current?: number };
  power_on_time?: { hours?: number };
  rotation_rate?: number;
  ata_smart_attributes?: { table?: { id: number; raw?: { value?: number } }[] };
  nvme_smart_health_information_log?: {
    percentage_used?: number;
    media_errors?: number;
    critical_warning?: number;
  };
};

function parseDrive(dev: string, json: string): Drive | null {
  let j: SmartJson;
  try {
    j = JSON.parse(json) as SmartJson;
  } catch {
    return null;
  }
  const d: Drive = {
    dev,
    model: j.model_name ?? '',
    passed: j.smart_status?.passed ?? null,
    temp: j.temperature?.current,
    hours: j.power_on_time?.hours,
    ssd: j.rotation_rate === 0 || !!j.nvme_smart_health_information_log,
    problems: [],
  };
  const attrs = j.ata_smart_attributes?.table;
  if (attrs) {
    const raw = (id: number) => attrs.find((a) => a.id === id)?.raw?.value ?? 0;
    d.bad = raw(5) + raw(197) + raw(198);
    if (raw(5))
      d.problems.push(tr(`переназначено секторов: ${raw(5)}`, `reallocated sectors: ${raw(5)}`));
    if (raw(197))
      d.problems.push(tr(`нестабильных секторов: ${raw(197)}`, `pending sectors: ${raw(197)}`));
    if (raw(198))
      d.problems.push(tr(`нечитаемых секторов: ${raw(198)}`, `uncorrectable sectors: ${raw(198)}`));
  }
  const nv = j.nvme_smart_health_information_log;
  if (nv) {
    d.wear = nv.percentage_used;
    d.mediaErrors = nv.media_errors;
    if ((nv.percentage_used ?? 0) >= 90)
      d.problems.push(
        tr(
          `ресурс записи израсходован на ${nv.percentage_used}%`,
          `${nv.percentage_used}% of rated write endurance used`,
        ),
      );
    if (nv.media_errors)
      d.problems.push(
        tr(`ошибок носителя: ${nv.media_errors}`, `media errors: ${nv.media_errors}`),
      );
    if (nv.critical_warning)
      d.problems.push(
        tr('диск сообщает о критическом предупреждении', 'the drive reports a critical warning'),
      );
  }
  if (d.passed === false)
    d.problems.unshift(
      tr(
        'не прошёл самопроверку SMART — скоро может отказать',
        'failed the SMART self-test — may fail soon',
      ),
    );
  // NVMe drives run hotter by design.
  if ((d.temp ?? 0) >= (nv ? 75 : 60))
    d.problems.push(tr(`перегрев: ${d.temp} °C`, `overheating: ${d.temp} °C`));
  return d;
}

export function parseMdstat(text: string): Raid[] {
  const raids: Raid[] = [];
  const lines = text.replace(/\r/g, '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    // "md0 : active (auto-read-only) raid1 sdb1[1] sda1[0]"; an inactive array has no level:
    // "md127 : inactive sdg[0](S)".
    const m = lines[i].match(/^(md\d+)\s*:\s*(\S+)((?:\s+\([^)]*\))*)\s+(.*)$/);
    if (!m) continue;
    const [, name, state, , rest] = m;
    const words = rest.trim().split(/\s+/);
    const hasLevel = !!words[0] && !/\[\d+\]/.test(words[0]);
    const level = hasLevel ? words[0] : '';
    // Slot numbers go; (F) failed and (S) spare stay.
    const members = (hasLevel ? words.slice(1) : words).join(' ');
    const next = lines[i + 1] ?? '';
    const st = next.match(/\[([U_]+)\]/);
    const sync = (lines[i + 2] ?? '').match(/(recovery|resync|reshape|check)\s*=\s*([\d.]+%)/);
    raids.push({
      name,
      state,
      level,
      members: members.replace(/\[\d+\]/g, '').trim(),
      degraded: !!st && st[1].includes('_'),
      sync: sync
        ? `${sync[1] === 'check' ? tr('проверка', 'check') : tr('восстановление', 'recovery')} ${sync[2]}`
        : undefined,
    });
  }
  return raids;
}

export function parseHealth(stdout: string): Health {
  if (!stdout.includes('__HEALTH_OK__'))
    throw new Error(
      tr('Сервер не вернул состояние дисков', 'The server returned no disk health data'),
    );
  const h: Health = {
    smartctl: /^smartctl=1/m.test(stdout),
    pm: (stdout.match(/^pm=(\w+)/m)?.[1] as Health['pm']) ?? null,
    disks: [],
    drives: [],
    raids: [],
    pools: [],
  };
  const lines = stdout.replace(/\r/g, '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('D ')) {
      const [name, , size, rota, ...model] = line.slice(2).trim().split(/\s+/);
      if (/^(loop|ram|zram|sr|cd|md\d|dm-|nbd)/.test(name)) continue;
      h.disks.push({ name, size, rota: rota === '1', model: model.join(' ') });
    } else if (line.startsWith('== SMART ')) {
      const d = parseDrive(line.slice(9).trim(), lines[i + 1] ?? '');
      if (d) h.drives.push(d);
      i++;
    } else if (line === '== MDSTAT') {
      const end = lines.indexOf('== END', i);
      h.raids = parseMdstat(lines.slice(i + 1, end).join('\n'));
      i = end;
    } else if (line === '== ZPOOL') {
      const end = lines.indexOf('== END', i);
      for (const l of lines.slice(i + 1, end)) {
        const [name, health, size, alloc] = l.split('\t');
        if (name && health) h.pools.push({ name, health, size, alloc });
      }
      i = end;
    }
  }
  return h;
}

/** A disk the hosting provider emulates: it has no SMART to read. */
export const isVirtualDisk = (d: Health['disks'][number]) =>
  /^(vd|xvd|nbd)/.test(d.name) || /qemu|virtio|virtual|vbox|vmware|msft|cloud|block/i.test(d.model);

export function installSmartmontools(server: Server, pm: Health['pm']) {
  const cmd =
    pm === 'apt'
      ? 'DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=120 install -y -q --no-install-recommends smartmontools >/dev/null 2>&1 || { apt-get update -q >/dev/null 2>&1; DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=120 install -y -q --no-install-recommends smartmontools >/dev/null; }'
      : pm === 'apk'
        ? 'apk add --no-cache smartmontools >/dev/null'
        : pm === 'pacman'
          ? 'pacman -Sy --noconfirm --needed smartmontools >/dev/null'
          : pm === 'zypper'
            ? 'zypper --non-interactive install smartmontools >/dev/null'
            : pm === 'pkg'
              ? 'env ASSUME_ALWAYS_YES=yes pkg install -y smartmontools >/dev/null'
              : `${pm} install -y -q smartmontools >/dev/null`;
  return logged(server, tr('Установлен smartmontools', 'Installed smartmontools'), async () => {
    const r = await runShell(server, `${cmd} && echo __OK__`, { root: true });
    if (!r.stdout.includes('__OK__'))
      throw new Error(
        r.stderr.trim().split('\n').slice(-2).join('\n') ||
          tr('Не удалось установить', 'Couldn’t install'),
      );
  });
}
