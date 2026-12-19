/**
 * Does swap survive a reboot? Swap that's on only until the next boot
 * (`swapon` by hand, no fstab line; Alpine without its "swap" service) and a
 * swappiness that a later sysctl file overrides at boot — and the fix.
 */
import { tr } from './i18n';

export type SwapBoot = {
  /** Active swap files/partitions with no fstab line (or systemd .swap unit). */
  notInFstab: string[];
  /** OpenRC: the "swap" service isn't in the boot runlevel, fstab swap stays off. */
  openrcSwapOff: boolean;
  swappiness: number | null;
  /** What the sysctl files set at boot; null = nothing (the kernel default, 60). */
  bootSwappiness: number | null;
  /** The file whose value wins at boot. */
  bootFrom: string;
};

/** The file the agent writes swappiness to. */
const OURS = '/etc/sysctl.d/99-smagent.conf';

export const SWAP_BOOT_COMMAND = String.raw`export LC_ALL=C
fst=$(grep -vE '^[[:space:]]*(#|$)' /etc/fstab 2>/dev/null | awk '$3 == "swap" { print $1 }')
tail -n +2 /proc/swaps 2>/dev/null | while read -r dev type rest; do
  case "$dev" in /dev/zram*) continue;; esac
  ok=0
  for e in $fst; do
    case "$e" in
      "$dev") ok=1;;
      UUID=*|LABEL=*|PARTUUID=*|PARTLABEL=*) [ "$(blkid -s "${'$'}{e%%=*}" -o value "$dev" 2>/dev/null)" = "${'$'}{e#*=}" ] && ok=1;;
      /dev/*) [ "$(readlink -f "$e" 2>/dev/null)" = "$(readlink -f "$dev" 2>/dev/null)" ] && ok=1;;
    esac
  done
  # systemd: an enabled .swap unit for it (e.g. dev-sda2.swap, swapfile.swap)
  if [ $ok = 0 ] && command -v systemd-escape >/dev/null 2>&1; then
    u="$(systemd-escape -p --suffix=swap "$dev" 2>/dev/null)"
    # "generated": systemd found the partition itself (GPT), it does so at every boot.
    [ -n "$u" ] && case "$(systemctl is-enabled "$u" 2>/dev/null)" in enabled|generated) ok=1;; esac
  fi
  [ $ok = 1 ] || echo "nofstab=$dev"
done
if [ ! -d /run/systemd/system ] && command -v rc-update >/dev/null 2>&1 && [ -n "$fst" ]; then
  rc-update show boot 2>/dev/null | grep -qE '^[[:space:]]*swap[[:space:]]' || echo openrc_swap_off=1
fi
echo "swappiness=$(cat /proc/sys/vm/swappiness 2>/dev/null)"
# Boot order: sysctl.d files by name (/etc wins over /run, /usr/lib, /lib), then
# /etc/sysctl.conf — last for procps/OpenRC; systemd reads it via 99-sysctl.conf.
{ for d in /etc/sysctl.d /run/sysctl.d /usr/local/lib/sysctl.d /usr/lib/sysctl.d /lib/sysctl.d; do
    for f in "$d"/*.conf; do [ -f "$f" ] && echo "${'$'}{f##*/} $f"; done
  done | awk '!seen[$1]++' | sort | awk '{ print $2 }'
  [ -d /run/systemd/system ] || echo /etc/sysctl.conf
} | while read -r f; do
  v=$(sed -n 's/^[[:space:]]*vm\.swappiness[[:space:]]*=[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$f" 2>/dev/null | tail -n 1)
  [ -n "$v" ] && echo "boot=$v $f"
done
echo __SWAPBOOT_OK__`;

export function parseSwapBoot(stdout: string): SwapBoot | null {
  if (!stdout.includes('__SWAPBOOT_OK__')) return null;
  const boots = [...stdout.matchAll(/^boot=(\d+) (.+)$/gm)];
  const last = boots[boots.length - 1];
  const cur = stdout.match(/^swappiness=(\d+)/m);
  return {
    notInFstab: [...stdout.matchAll(/^nofstab=(.+)$/gm)].map((m) => m[1].trim()),
    openrcSwapOff: /^openrc_swap_off=1/m.test(stdout),
    swappiness: cur ? Number(cur[1]) : null,
    bootSwappiness: last ? Number(last[1]) : null,
    bootFrom: last?.[2]?.trim() ?? '',
  };
}

/** Swappiness that won't survive: what's on now differs from what boot sets. */
export const swappinessLost = (b: SwapBoot) =>
  b.swappiness != null && (b.bootSwappiness ?? 60) !== b.swappiness;

export const swapBootOk = (b: SwapBoot) =>
  !b.notInFstab.length && !b.openrcSwapOff && !swappinessLost(b);

/** What gets lost at reboot, in words. */
export function swapBootProblems(b: SwapBoot): string[] {
  const out: string[] = [];
  for (const d of b.notInFstab)
    out.push(
      tr(
        `${d} включён вручную и нет в /etc/fstab — после перезагрузки не включится`,
        `${d} was turned on by hand and isn’t in /etc/fstab — it won’t come back after a reboot`,
      ),
    );
  if (b.openrcSwapOff)
    out.push(
      tr(
        'служба swap не в загрузке (OpenRC) — swap из fstab не включится',
        'the swap service isn’t in the boot runlevel (OpenRC) — fstab swap won’t turn on',
      ),
    );
  if (swappinessLost(b))
    out.push(
      b.bootSwappiness != null
        ? tr(
            `swappiness ${b.swappiness} сбросится на ${b.bootSwappiness} из ${b.bootFrom}`,
            `swappiness ${b.swappiness} will reset to ${b.bootSwappiness} from ${b.bootFrom}`,
          )
        : tr(
            `swappiness ${b.swappiness} нигде не сохранён — сбросится на 60`,
            `swappiness ${b.swappiness} isn’t saved anywhere — it will reset to 60`,
          ),
    );
  return out;
}

/**
 * Makes the current state the boot state: fstab lines for swap turned on by
 * hand, OpenRC's swap service at boot, the current swappiness in our sysctl
 * file with other /etc settings of it commented out (a later file would win).
 */
export function swapBootFixCommand(b: SwapBoot) {
  const lines = ['set -e', 'cp -p /etc/fstab /etc/fstab.servermonitor.bak 2>/dev/null || true'];
  for (const d of b.notInFstab) {
    if (!/^\/[\w./-]+$/.test(d)) continue;
    // A partition by UUID: device names can change between boots.
    lines.push(
      `e='${d}'; if [ -b "$e" ]; then u=$(blkid -s UUID -o value "$e" 2>/dev/null || true); if [ -n "$u" ]; then e="UUID=$u"; fi; fi`,
      `grep -qE "^[[:space:]]*$e[[:space:]]" /etc/fstab 2>/dev/null || printf '%s none swap sw 0 0\\n' "$e" >> /etc/fstab`,
    );
  }
  if (b.openrcSwapOff) lines.push('rc-update add swap boot >/dev/null');
  if (swappinessLost(b) && b.swappiness != null) {
    const v = Math.round(b.swappiness);
    lines.push(
      `for f in /etc/sysctl.conf /etc/sysctl.d/*.conf; do if [ -f "$f" ] && [ ! -L "$f" ] && [ "$f" != ${OURS} ] && grep -qE '^[[:space:]]*vm\\.swappiness' "$f"; then sed -i 's/^[[:space:]]*vm\\.swappiness/# (ServerMonitor) &/' "$f"; fi; done`,
      'mkdir -p /etc/sysctl.d',
      `printf '# Managed by smagent (ServerMonitor)\\nvm.swappiness = ${v}\\n' > ${OURS}`,
    );
  }
  lines.push('echo __OK__');
  return lines.join('\n');
}
