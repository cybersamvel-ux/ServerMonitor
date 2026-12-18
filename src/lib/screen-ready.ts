import { createContext, useContext, useLayoutEffect, useState } from 'react';

/**
 * A screen's first load, gathered: every query on the screen holds the screen back until
 * its first answer (or error), so the blocks appear together instead of one by one.
 */
export type ScreenGate = { hold: () => () => void };

export const ScreenGateContext = createContext<ScreenGate | null>(null);

/**
 * Holds the screen around this query's first load; later reloads don't count.
 * `active`: the query actually runs (it may wait for something, e.g. the platform).
 */
export function useScreenGate(settled: boolean, active = true) {
  const gate = useContext(ScreenGateContext);
  const [once, setOnce] = useState(false);
  // Remembered during render: a reload later (data cleared, loading again) doesn't hold.
  if (settled && !once) setOnce(true);
  const waiting = active && !settled && !once;
  // Layout effect: registered before the screen's first paint, so nothing flashes.
  useLayoutEffect(() => {
    if (!gate || !waiting) return;
    return gate.hold();
  }, [gate, waiting]);
}
