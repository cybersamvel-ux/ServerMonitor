import { useSyncExternalStore } from 'react';

/** The text field being edited, for the keyboard bar's Paste / Copy buttons. */
type Target = { insert: (text: string) => void; value: () => string };

let target: Target | null = null;
const listeners = new Set<() => void>();

export function setPasteTarget(t: Target | null) {
  target = t;
  listeners.forEach((l) => l());
}

/** Clears the target only if it is still `t` (a blur after another field's focus). */
export function releasePasteTarget(t: Target) {
  if (target === t) setPasteTarget(null);
}

export function pasteTarget() {
  return target;
}

export function usePasteTarget() {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => target,
    () => target,
  );
}
