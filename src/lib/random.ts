/**
 * Cryptographically secure random bytes without crashing builds that lack
 * the ExpoCrypto native module: the module is checked before it is loaded
 * (React Native reports a failed native-module load even inside try/catch).
 *
 * Without it, bytes come from WebCrypto if the runtime has it, else from an
 * entropy pool the app fills from a server's /dev/urandom (seedEntropy).
 * Never Math.random.
 */
import { requireOptionalNativeModule } from 'expo';

let pool = new Uint8Array(0);

export const hasNativeCrypto = () => !!requireOptionalNativeModule('ExpoCrypto');

function webCrypto() {
  return (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto
    ?.getRandomValues;
}

/** A secure source is available right now (native, WebCrypto or a seeded pool). */
export const canRandom = (n = 64) => hasNativeCrypto() || !!webCrypto() || pool.length >= n;

/** Adds server-provided random bytes to the pool. */
export function seedEntropy(bytes: Uint8Array) {
  const next = new Uint8Array(pool.length + bytes.length);
  next.set(pool);
  next.set(bytes, pool.length);
  pool = next;
}

/** `n` random bytes, or null when there is no secure source. */
export function randomBytes(n: number): Uint8Array | null {
  if (hasNativeCrypto()) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return (require('expo-crypto') as typeof import('expo-crypto')).getRandomBytes(n);
  }
  const wc = webCrypto();
  if (wc) return wc.call(globalThis.crypto, new Uint8Array(n));
  if (pool.length >= n) {
    const out = pool.slice(0, n);
    pool = pool.slice(n);
    return out;
  }
  return null;
}
