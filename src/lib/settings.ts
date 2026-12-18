import { useSyncExternalStore } from 'react';
import { Appearance, Platform } from 'react-native';

import { loadItem, saveItem } from './storage';

export type ThemeMode = 'auto' | 'light' | 'dark';

export type AppSettings = {
  theme: ThemeMode;
  /** How often server cards on the home screen poll metrics. */
  refreshSeconds: number;
  /** App passcode is set: the app locks on open and when it goes to the background. */
  pinEnabled: boolean;
  /** Face ID / Touch ID as a quick way to unlock (the passcode always works). */
  biometrics: boolean;
  /** Mask IPs and hostnames on screen (screenshots, screen sharing). */
  hideAddresses: boolean;
  /** Update smagent on all servers by itself when a new release is out. */
  autoUpdateAgent: boolean;
  /** Package updates: preflight checks, backup, SSH check afterwards, rollback. */
  safeUpdates: boolean;
  /** At night only critical alerts make a sound (kept by each server's agent). */
  quietHours: QuietHours;
  /** Repeat an alert push every N minutes while it lasts; 0 = off (agent 0.3.0+). */
  repeatMin: number;
  /** Daily / weekly digest push (agent 0.3.0+). */
  digest: DigestSettings;
  /** Terminal font size, pt. */
  terminalFont: number;
  /** Terminal on the server runs inside tmux, so it survives dropped connections. */
  terminalTmux: boolean;
  /** Terminal colour theme id (see terminal/themes). */
  terminalTheme: string;
  /** Terminal font id. */
  terminalFontFamily: string;
  /** Server screen: favourite tool tiles, in order. */
  dashFavorites: string[];
  /** Server screen: tools the user hid. */
  dashHidden: string[];
  /** Server screen: order of tool sections. */
  dashSectionOrder: string[];
  /** Server screen: folded tool sections. */
  dashCollapsed: string[];
};

export type DigestSettings = { every: 'off' | 'day' | 'week'; at: string; weekday: string };
export const DIGEST_DEFAULT: DigestSettings = { every: 'off', at: '09:00', weekday: 'mon' };

export type QuietHours = { enabled: boolean; start: string; end: string };
export const QUIET_DEFAULT: QuietHours = { enabled: false, start: '23:00', end: '08:00' };

export const REFRESH_OPTIONS = [5, 10, 30, 60] as const;

const KEY = 'settings.v1';
const DEFAULTS: AppSettings = {
  theme: 'auto',
  refreshSeconds: 10,
  pinEnabled: false,
  biometrics: false,
  hideAddresses: false,
  autoUpdateAgent: false,
  safeUpdates: true,
  quietHours: QUIET_DEFAULT,
  repeatMin: 0,
  digest: DIGEST_DEFAULT,
  terminalFont: 13,
  terminalTmux: false,
  terminalTheme: 'default',
  terminalFontFamily: 'menlo',
  dashFavorites: ['terminal', 'files', 'syslog', 'docker'],
  dashHidden: [],
  dashSectionOrder: [],
  dashCollapsed: [],
};

let current: AppSettings = DEFAULTS;
const listeners = new Set<() => void>();

function applyTheme(mode: ThemeMode) {
  if (Platform.OS !== 'web') Appearance.setColorScheme(mode);
}

export const settingsReady: Promise<void> = loadItem(KEY)
  .then((raw) => {
    if (raw) current = { ...DEFAULTS, ...(JSON.parse(raw) as Partial<AppSettings>) };
  })
  .catch(() => {})
  .finally(() => {
    applyTheme(current.theme);
    listeners.forEach((l) => l());
  });

export function getSettings() {
  return current;
}

export function updateSettings(patch: Partial<AppSettings>) {
  current = { ...current, ...patch };
  if (patch.theme) applyTheme(patch.theme);
  listeners.forEach((l) => l());
  saveItem(KEY, JSON.stringify(current)).catch(() => {});
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

export const subscribeSettings = subscribe;

/** Preferences shared between the user's devices (not the passcode or Face ID). */
export const SYNCED_SETTINGS = [
  'theme',
  'refreshSeconds',
  'hideAddresses',
  'autoUpdateAgent',
  'safeUpdates',
  'quietHours',
  'repeatMin',
  'digest',
  'terminalFont',
  'terminalTmux',
  'terminalTheme',
  'terminalFontFamily',
  'dashFavorites',
  'dashHidden',
  'dashSectionOrder',
  'dashCollapsed',
] as const satisfies readonly (keyof AppSettings)[];

export function useSettings() {
  return useSyncExternalStore(subscribe, getSettings, getSettings);
}
