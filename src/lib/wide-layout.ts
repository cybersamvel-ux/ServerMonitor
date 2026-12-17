/**
 * Wide screens (iPad, an unfolded foldable iPhone, the app's window on a Mac):
 * the home screen becomes two columns — servers on the left, the selected
 * server on the right.
 */
import { useSyncExternalStore } from 'react';
import { useWindowDimensions } from 'react-native';

/** Window width from which the home screen splits into two columns. */
export const SPLIT_MIN_WIDTH = 900;
/** Width of the server list column in the split layout. */
export const LIST_COLUMN_WIDTH = 400;

export function useWideLayout() {
  const { width } = useWindowDimensions();
  return width >= SPLIT_MIN_WIDTH;
}

let selected: string | null = null;
const listeners = new Set<() => void>();

/** Server shown in the right column (null = nothing chosen yet). */
export function selectServer(id: string | null) {
  selected = id;
  listeners.forEach((l) => l());
}

export function useSelectedServer() {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => selected,
    () => selected,
  );
}
