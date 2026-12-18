/**
 * Fast reconnect when the phone's network changes (Wi-Fi ↔ mobile, another
 * Wi-Fi, VPN on/off). The phone's address changes and old SSH sockets die
 * silently; without this the app would notice only via SSH keepalive
 * (~45 s), with every command queued behind a dead one.
 *
 * On a change: close all pooled connections at once, then tell subscribers
 * (monitors, open screens) to poll again — they reconnect over the new network.
 *
 * expo-network is required lazily: a native build without it just keeps the
 * keepalive behaviour.
 */
import { AppState } from 'react-native';

import { closeAll, revalidateAll } from './ssh/connection-manager';

type NetState = { type?: string; isConnected?: boolean };
type NetworkModule = {
  getNetworkStateAsync(): Promise<NetState>;
  getIpAddressAsync(): Promise<string>;
  addNetworkStateListener(l: (s: NetState) => void): { remove(): void };
};

const listeners = new Set<() => void>();
let last: string | null = null;
let notifyTimer: ReturnType<typeof setTimeout> | null = null;

/** Called after the network changed and is up again. Returns unsubscribe. */
export function onNetworkChange(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

async function signature(mod: NetworkModule, s: NetState) {
  let ip = '';
  try {
    ip = await mod.getIpAddressAsync();
  } catch {
    // no address while offline
  }
  return { sig: `${s.isConnected ? 1 : 0}|${s.type ?? ''}|${ip}`, up: !!s.isConnected };
}

/** false only when the phone is surely offline (unknown → true). */
export async function phoneOnline() {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('expo-network') as {
      getNetworkStateAsync?: () => Promise<{
        isConnected?: boolean;
        isInternetReachable?: boolean;
      }>;
    };
    const s = await mod.getNetworkStateAsync?.();
    return !(s && (s.isConnected === false || s.isInternetReachable === false));
  } catch {
    return true;
  }
}

function start() {
  let mod: NetworkModule;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    mod = require('expo-network') as NetworkModule;
    if (typeof mod.addNetworkStateListener !== 'function') return;
  } catch {
    return;
  }
  const handle = async (s: NetState) => {
    const { sig, up } = await signature(mod, s);
    if (last === null) {
      last = sig;
      return;
    }
    if (sig === last) return;
    last = sig;
    // Offline: every socket is gone. Otherwise keep the ones that still answer.
    if (!up) closeAll();
    else await revalidateAll();
    if (notifyTimer) clearTimeout(notifyTimer);
    notifyTimer = null;
    if (!up) return;
    // Give the new route a moment, then poll everything again.
    notifyTimer = setTimeout(() => {
      notifyTimer = null;
      if (AppState.currentState === 'active') listeners.forEach((l) => l());
    }, 700);
  };
  try {
    mod.addNetworkStateListener((s) => void handle(s));
    mod
      .getNetworkStateAsync()
      .then((s) => handle(s))
      .catch(() => {});
  } catch {
    // module present but not usable on this platform
  }
}

start();
