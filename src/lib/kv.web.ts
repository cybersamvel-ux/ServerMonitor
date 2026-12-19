// On web we use localStorage: expo-sqlite needs wasm + COOP/COEP headers there.
export function kvGet(key: string): string | null {
  return typeof localStorage === 'undefined' ? null : localStorage.getItem(key);
}

export function kvSet(key: string, value: string) {
  if (typeof localStorage !== 'undefined') localStorage.setItem(key, value);
}
