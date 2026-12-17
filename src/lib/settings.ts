import { useSyncExternalStore } from 'react';
import { Appearance, Platform } from 'react-native';

import { loadItem, saveItem } from './storage';

export type ThemeMode = 'auto' | 'light' | 'dark';

export type AppSettings = {
  theme: ThemeMode;
  /** How often server cards on the home screen poll metrics. */
  refreshSeconds: number;
  /** Ask for Face ID / Touch ID / passcode when opening the app. */
  lock: boolean;
};

export const REFRESH_OPTIONS = [5, 10, 30, 60] as const;

const KEY = 'settings.v1';
const DEFAULTS: AppSettings = { theme: 'auto', refreshSeconds: 10, lock: false };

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

export function useSettings() {
  return useSyncExternalStore(subscribe, getSettings, getSettings);
}
