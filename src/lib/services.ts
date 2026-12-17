/** systemd services: state, labels, which ones are routine system plumbing. */
import { tr } from './i18n';

export type Service = { name: string; active: string; sub: string; description: string };
export type ServiceKind = 'running' | 'done' | 'failed' | 'starting' | 'stopped';

/** Plumbing every Linux box has; hidden unless asked for. */
export const SYSTEM_SERVICE =
  /^(systemd-|getty@|serial-getty@|user@|user-runtime-dir@|dbus|polkit|udisks|multipathd|ModemManager|networkd-dispatcher|unattended-upgrades|rsyslog|apport|snapd|lvm2|blk-availability|kmod|setvtrgb|console-|keyboard-|plymouth|finalrd|irqbalance|packagekit|qemu-guest-agent|cloud-|apparmor|e2scrub|fwupd|rtkit|accounts-daemon|thermald|upower|wpa_supplicant|NetworkManager|open-vm-tools|vgauth|grub-|ufw\.|iscsid|open-iscsi|mdmonitor|lxd-|pollinate|motd-news|secureboot|sysstat|atd|ua-|ubuntu-|esm-|hv-|walinuxagent|google-|amazon-|rc-local|emergency|rescue)/i;

export function serviceKind(s: Service): ServiceKind {
  if (s.active === 'failed') return 'failed';
  if (s.active === 'activating' || s.active === 'reloading' || s.active === 'deactivating') {
    return 'starting';
  }
  if (s.active === 'active') return s.sub === 'exited' ? 'done' : 'running';
  return 'stopped';
}

export const SERVICE_STATE: Record<ServiceKind, string> = {
  running: tr('работает', 'running'),
  done: tr('выполнен', 'done'),
  failed: tr('ошибка', 'failed'),
  starting: tr('запускается', 'starting'),
  stopped: tr('остановлен', 'stopped'),
};

export const shortService = (name: string) => name.replace(/\.service$/, '');
