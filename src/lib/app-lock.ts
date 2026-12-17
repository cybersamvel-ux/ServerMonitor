import * as SecureStore from 'expo-secure-store';
import { useSyncExternalStore } from 'react';
import { AppState, Platform } from 'react-native';

import { deleteSecret } from './secrets';
import { allServers, removeServer, serversReady } from './servers';
import { getSettings, settingsReady, updateSettings } from './settings';
import { closeAll } from './ssh/connection-manager';
import { loadItem, saveItem } from './storage';

/*
 * App lock. Protections:
 * - The passcode in the Keychain is the source of truth: if it exists the app
 *   locks, even if app settings failed to load (fail closed).
 * - The Keychain survives reinstalling the app; app data doesn't. On the first
 *   run after install, a stale passcode is removed (there's nothing to protect).
 * - Wrong tries are counted and persisted. After 5, each try waits 30 s, 1 min,
 *   2 min… up to 30 min. The wait counts app running time, not the clock, so
 *   changing the phone's time or restarting the app doesn't skip it.
 * - "Forgot the code" never unlocks: it erases all servers and their secrets.
 */

export const PIN_LENGTH = 4;
export const lockSupported = Platform.OS !== 'web';

const PIN_KEY = 'app_pin';
const ATTEMPTS_KEY = 'app_lock.attempts.v2';
const INSTALL_KEY = 'app_lock.installed';
const FREE_ATTEMPTS = 5;
const MAX_WAIT_MS = 30 * 60_000;

const secureOpts: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

// ---------- lock state ----------

let locked = true; // cover the app until we know
const listeners = new Set<() => void>();
function emit() {
  listeners.forEach((l) => l());
}
function setLocked(v: boolean) {
  if (locked === v) return;
  locked = v;
  emit();
}

async function readPin(): Promise<string | null> {
  return SecureStore.getItemAsync(PIN_KEY, secureOpts);
}

async function init(): Promise<boolean> {
  if (!lockSupported) return false;
  await settingsReady;
  if (!(await loadItem(INSTALL_KEY).catch(() => 'unknown'))) {
    await serversReady;
    // Fresh install: Keychain leftovers from a previous install protect nothing.
    if (allServers().length === 0) {
      await SecureStore.deleteItemAsync(PIN_KEY, secureOpts).catch(() => {});
    }
    await saveItem(INSTALL_KEY, '1').catch(() => {});
  }
  let hasPin: boolean;
  try {
    hasPin = (await readPin()) != null;
  } catch {
    hasPin = true; // Keychain unreadable: stay locked
  }
  if (hasPin !== getSettings().pinEnabled) {
    updateSettings(hasPin ? { pinEnabled: true } : { pinEnabled: false, biometrics: false });
  }
  await loadAttempts();
  return hasPin;
}

export const lockReady: Promise<void> = init()
  .catch(() => true)
  .then((hasPin) => setLocked(hasPin));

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

// ---------- wrong tries ----------

let failed = 0;
let waitUntil = 0; // performance.now() based: immune to clock changes

async function loadAttempts() {
  const raw = await loadItem(ATTEMPTS_KEY).catch(() => null);
  const saved = raw ? (JSON.parse(raw) as { failed: number; remainingMs: number }) : null;
  failed = saved?.failed ?? 0;
  waitUntil = performance.now() + Math.min(saved?.remainingMs ?? 0, MAX_WAIT_MS);
}

function persistAttempts() {
  const remainingMs = Math.max(0, waitUntil - performance.now());
  return saveItem(ATTEMPTS_KEY, JSON.stringify({ failed, remainingMs })).catch(() => {});
}

// Keep the remaining wait when the app is suspended or killed.
AppState.addEventListener('change', (s) => {
  if (s !== 'active') persistAttempts();
});

/** Seconds until the next try is allowed, 0 if now. */
export function waitSeconds() {
  return Math.max(0, Math.ceil((waitUntil - performance.now()) / 1000));
}

export type VerifyResult = { ok: true } | { ok: false; wait: number; left: number };

export async function verifyPin(pin: string): Promise<VerifyResult> {
  await lockReady;
  const wait = waitSeconds();
  if (wait > 0) return { ok: false, wait, left: 0 };

  let stored: string | null = null;
  try {
    stored = await readPin();
  } catch {
    stored = null;
  }
  if (stored != null && stored.length === pin.length && stored === pin) {
    failed = 0;
    waitUntil = 0;
    await persistAttempts();
    return { ok: true };
  }
  failed++;
  const over = failed - FREE_ATTEMPTS;
  const delayMs = over >= 0 ? Math.min(30_000 * 2 ** over, MAX_WAIT_MS) : 0;
  waitUntil = performance.now() + delayMs;
  await persistAttempts();
  return { ok: false, wait: Math.ceil(delayMs / 1000), left: Math.max(0, FREE_ATTEMPTS - failed) };
}

// ---------- passcode management ----------

export async function enablePin(pin: string) {
  await SecureStore.setItemAsync(PIN_KEY, pin, secureOpts);
  failed = 0;
  waitUntil = 0;
  await persistAttempts();
  updateSettings({ pinEnabled: true });
}

export async function disablePin() {
  await SecureStore.deleteItemAsync(PIN_KEY, secureOpts);
  updateSettings({ pinEnabled: false, biometrics: false });
  setLocked(false);
}

/** "Forgot the code": erase every server with its password/key, then remove the lock. */
export async function eraseAllAndUnlock() {
  closeAll();
  await serversReady;
  for (const s of allServers()) {
    await deleteSecret(s.id).catch(() => {});
    removeServer(s.id);
  }
  failed = 0;
  waitUntil = 0;
  await persistAttempts();
  await disablePin();
}
