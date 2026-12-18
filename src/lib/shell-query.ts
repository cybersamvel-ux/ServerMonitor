import { useCallback, useEffect, useState } from 'react';
import { AppState } from 'react-native';

import { onAgentChanged, runShell } from './agent';
import { onNetworkChange } from './network-watch';
import { getServer } from './servers';
import { tr } from './i18n';
import { useScreenGate } from './screen-ready';
import { useRefreshTracking } from './refresh-tracker';

export type ShellResult = { stdout: string; stderr: string; exitCode: number };

export type ShellQuery<T> = {
  data: T | null;
  error: Error | null;
  loading: boolean;
  updatedAt: number | null;
  refresh: () => void;
};

/**
 * Runs a shell command on mount, on refresh() and (with pollMs) quietly
 * while the app is in front; `parse` turns the output into data.
 */
export function useShellQuery<T>(
  serverId: string | undefined,
  command: string | null,
  parse: (r: ShellResult) => T,
  opts: { root?: boolean; pollMs?: number } = {},
): ShellQuery<T> {
  const [state, setState] = useState<Omit<ShellQuery<T>, 'refresh'>>({
    data: null,
    error: null,
    loading: true,
    updatedAt: null,
  });
  const [nonce, setNonce] = useState(0);
  const root = !!opts.root;
  const pollMs = opts.pollMs ?? 0;
  const tracking = useRefreshTracking();
  useScreenGate(state.data != null || state.error != null, !!serverId && !!command);

  useEffect(() => {
    if (!serverId || !command) return tracking.finish();
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retry = false;
    const load = () => {
      const s = getServer(serverId);
      if (!s) return tracking.finish();
      if (s.host === 'demo') {
        tracking.finish();
        setState({
          data: null,
          error: new Error(tr('В демо-режиме недоступно', 'Not available in demo mode')),
          loading: false,
          updatedAt: null,
        });
        return;
      }
      runShell(s, command, { root })
        .then((r) => parse(r))
        .then(
          (data) =>
            !cancelled && setState({ data, error: null, loading: false, updatedAt: Date.now() }),
          (error: Error) => {
            // Closed by the app (background, network change): not the server's fault,
            // keep what is shown and fetch again in a moment.
            if ((error as { code?: string }).code === 'CANCELLED') retry = true;
            else if (!cancelled) setState((st) => ({ ...st, error, loading: false }));
          },
        )
        .finally(() => {
          if (!cancelled) tracking.finish();
          if (!cancelled && (retry || pollMs > 0)) timer = setTimeout(tick, retry ? 1500 : pollMs);
          retry = false;
        });
    };
    const tick = () => {
      if (AppState.currentState === 'active') load();
      else timer = setTimeout(tick, 1000);
    };
    load();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // parse is expected to be a stable module-level function
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverId, command, root, nonce, pollMs, tracking]);

  const refresh = useCallback(() => {
    tracking.start();
    setState((s) => ({ ...s, loading: true }));
    setNonce((n) => n + 1);
  }, [tracking]);

  // The phone's network changed: whatever was in flight died with the old connection.
  useEffect(() => (serverId ? onNetworkChange(refresh) : undefined), [serverId, refresh]);

  // Reload when the server changed under us (agent update, reboot).
  useEffect(() => (serverId ? onAgentChanged(serverId, refresh) : undefined), [serverId, refresh]);

  return { ...state, refresh };
}
