/**
 * Password encryption for the transfer file: PBKDF2-SHA256 → AES-256-GCM.
 * Pure JS (noble), so the same code runs on the phone and in tests; only
 * the random bytes come from the platform.
 */
import { tr } from '@/lib/i18n';
import { gcm } from '@noble/ciphers/aes.js';
import { pbkdf2Async } from '@noble/hashes/pbkdf2.js';
import { sha256 } from '@noble/hashes/sha2.js';

export const ITERATIONS = 150_000;

export type Sealed = {
  format: 'servermonitor-export';
  v: 1;
  kdf: 'pbkdf2-sha256';
  iter: number;
  salt: string;
  iv: string;
  data: string;
};

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function toB64(b: Uint8Array) {
  let out = '';
  for (let i = 0; i < b.length; i += 3) {
    const n = (b[i] << 16) | ((b[i + 1] ?? 0) << 8) | (b[i + 2] ?? 0);
    out +=
      B64[(n >> 18) & 63] +
      B64[(n >> 12) & 63] +
      (i + 1 < b.length ? B64[(n >> 6) & 63] : '=') +
      (i + 2 < b.length ? B64[n & 63] : '=');
  }
  return out;
}

export function fromB64(s: string) {
  const clean = s.replace(/[^A-Za-z0-9+/]/g, '');
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let o = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const n =
      (B64.indexOf(clean[i]) << 18) |
      (B64.indexOf(clean[i + 1]) << 12) |
      ((B64.indexOf(clean[i + 2] ?? 'A') & 63) << 6) |
      (B64.indexOf(clean[i + 3] ?? 'A') & 63);
    if (o < out.length) out[o++] = (n >> 16) & 255;
    if (o < out.length) out[o++] = (n >> 8) & 255;
    if (o < out.length) out[o++] = n & 255;
  }
  return out;
}

const key = (password: string, salt: Uint8Array, iter: number) =>
  pbkdf2Async(sha256, new TextEncoder().encode(password), salt, { c: iter, dkLen: 32 });

export async function seal(
  plain: string,
  password: string,
  random: (n: number) => Uint8Array,
  iter = ITERATIONS,
): Promise<Sealed> {
  const salt = random(16);
  const iv = random(12);
  const k = await key(password, salt, iter);
  const data = gcm(k, iv).encrypt(new TextEncoder().encode(plain));
  return {
    format: 'servermonitor-export',
    v: 1,
    kdf: 'pbkdf2-sha256',
    iter,
    salt: toB64(salt),
    iv: toB64(iv),
    data: toB64(data),
  };
}

/** Throws «Неверный пароль» when the password (or the file) is wrong. */
export async function open(file: Sealed, password: string): Promise<string> {
  if (file?.format !== 'servermonitor-export' || file.v !== 1)
    throw new Error(
      tr('Это не файл экспорта ServerMonitor', 'This is not a ServerMonitor export file'),
    );
  if (!(file.iter >= 10_000 && file.iter <= 5_000_000))
    throw new Error(tr('Файл повреждён', 'The file is damaged'));
  const k = await key(password, fromB64(file.salt), file.iter);
  try {
    return new TextDecoder().decode(gcm(k, fromB64(file.iv)).decrypt(fromB64(file.data)));
  } catch {
    throw new Error(
      tr('Неверный пароль или файл повреждён', 'Wrong password or the file is damaged'),
    );
  }
}
