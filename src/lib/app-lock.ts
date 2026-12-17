import * as SecureStore from 'expo-secure-store';
import { useSyncExternalStore } from 'react';
import { Platform } from 'react-native';

import { getSettings, settingsReady, updateSettings } from './settings';
import { loadItem, saveItem } from './storage';

export const PIN_LENGTH = 4;
const PIN_KEY = 'app_pin';
const ATTEMPTS_KEY = 'app_lock.attempts';
const FREE_ATTEMPTS = 5;

const secureOpts: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

export const lockSupported = Platform.OS !== 'web';

// ---------- lock state ----------

let locked = true; // until settings are loaded we don't know: cover the app
const listeners = new Set<() => void>();
function setLocked(v: boolean) {
  if (locked === v) return;
  locked = v;
  listeners.forEach((l) => l());
}

export const lockReady = settingsReady.then(() => {
  setLocked(lockSupported && getSettings().pinEnabled);
});

export function isLocked() {
  return locked;
}

export function lockApp() {
  if (lockSupported && getSettings().pinEnabled) setLocked(true);
}

export function unlockApp() {
  setLocked(false);
}

export function useLocked() {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    () => locked,
    () => false,
  );
}

// ---------- passcode ----------

type Attempts = { failed: number; until: number };

async function loadAttempts(): Promise<Attempts> {
  const raw = await loadItem(ATTEMPTS_KEY).catch(() => null);
  return raw ? (JSON.parse(raw) as Attempts) : { failed: 0, until: 0 };
}

/** Seconds to wait before the next try, 0 if allowed now. */
export async function cooldownSeconds(): Promise<number> {
  const { until } = await loadAttempts();
  return Math.max(0, Math.ceil((until - Date.now()) / 1000));
}

export type VerifyResult = { ok: true } | { ok: false; wait: number; left: number };

/** Checks the passcode; after 5 wrong tries each next one waits 30 s, 60 s, 2 min… */
export async function verifyPin(pin: string): Promise<VerifyResult> {
  const att = await loadAttempts();
  const wait = Math.ceil((att.until - Date.now()) / 1000);
  if (wait > 0) return { ok: false, wait, left: 0 };

  const stored = await SecureStore.getItemAsync(PIN_KEY, secureOpts);
  if (stored != null && stored === pin) {
    await saveItem(ATTEMPTS_KEY, JSON.stringify({ failed: 0, until: 0 }));
    return { ok: true };
  }
  const failed = att.failed + 1;
  const over = failed - FREE_ATTEMPTS;
  const delay = over >= 0 ? 30 * 2 ** Math.min(over, 6) : 0;
  await saveItem(ATTEMPTS_KEY, JSON.stringify({ failed, until: Date.now() + delay * 1000 }));
  return { ok: false, wait: delay, left: Math.max(0, FREE_ATTEMPTS - failed) };
}

export async function enablePin(pin: string) {
  await SecureStore.setItemAsync(PIN_KEY, pin, secureOpts);
  await saveItem(ATTEMPTS_KEY, JSON.stringify({ failed: 0, until: 0 }));
  updateSettings({ pinEnabled: true });
}

export async function disablePin() {
  await SecureStore.deleteItemAsync(PIN_KEY, secureOpts);
  updateSettings({ pinEnabled: false, biometrics: false });
  setLocked(false);
}
