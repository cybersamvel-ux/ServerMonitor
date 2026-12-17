/**
 * ~/.ssh/authorized_keys of the login user: list, add (append, never
 * rewrite) and revoke one key (with a backup copy first).
 */
import { shq } from './agent';
import { sha256 } from './sha256';
import { tr } from './i18n';

export type AuthorizedKey = {
  /** The whole line as it is in the file. */
  line: string;
  /** Options before the key type (command=…, from=…), if any. */
  options?: string;
  type: string;
  /** Base64 key body; identifies the key. */
  blob: string;
  comment: string;
  /** "SHA256:…", as `ssh-keygen -l` prints it. */
  fingerprint: string;
};

const TYPE =
  /(^|\s)(ssh-ed25519|ssh-rsa|ssh-dss|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)\s+([A-Za-z0-9+/]+={0,3})(?:\s+(.*))?$/;

export const TYPE_LABEL: Record<string, string> = {
  'ssh-ed25519': 'Ed25519',
  'ssh-rsa': 'RSA',
  'ssh-dss': 'DSA',
  'ecdsa-sha2-nistp256': 'ECDSA',
  'ecdsa-sha2-nistp384': 'ECDSA',
  'ecdsa-sha2-nistp521': 'ECDSA',
  'sk-ssh-ed25519@openssh.com': tr('Ed25519 (ключ-брелок)', 'Ed25519 (security key)'),
  'sk-ecdsa-sha2-nistp256@openssh.com': tr('ECDSA (ключ-брелок)', 'ECDSA (security key)'),
};

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function base64Decode(s: string): Uint8Array {
  const clean = s.replace(/=+$/, '');
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let bits = 0;
  let value = 0;
  let o = 0;
  for (const ch of clean) {
    const v = B64.indexOf(ch);
    if (v < 0) continue;
    value = (value << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (value >> bits) & 0xff;
    }
  }
  return out.slice(0, o);
}

function base64Encode(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63];
    out += i + 1 < bytes.length ? B64[(n >> 6) & 63] : '';
    out += i + 2 < bytes.length ? B64[n & 63] : '';
  }
  return out;
}

export function fingerprintOf(blob: string) {
  return `SHA256:${base64Encode(sha256(base64Decode(blob)))}`;
}

/** Parses one public key line; null if it isn't one. */
export function parseKeyLine(line: string): AuthorizedKey | null {
  const t = line.trim();
  if (!t || t.startsWith('#')) return null;
  const m = t.match(TYPE);
  if (!m) return null;
  const options = t.slice(0, m.index).trim() || undefined;
  return {
    line: t,
    options,
    type: m[2],
    blob: m[3],
    comment: (m[4] ?? '').trim(),
    fingerprint: fingerprintOf(m[3]),
  };
}

export function parseAuthorizedKeys(text: string): AuthorizedKey[] {
  const seen = new Set<string>();
  const out: AuthorizedKey[] = [];
  for (const line of text.split('\n')) {
    const k = parseKeyLine(line);
    if (!k || seen.has(k.blob)) continue;
    seen.add(k.blob);
    out.push(k);
  }
  return out;
}

/** The base64 body of a public key line ("ssh-ed25519 AAAA… comment"). */
export const blobOf = (publicKey: string) => parseKeyLine(publicKey)?.blob ?? null;

export const READ_COMMAND =
  'f="$HOME/.ssh/authorized_keys"; echo "__USER__ $(id -un)"; if [ -r "$f" ]; then cat "$f"; fi';

export function parseRead(stdout: string) {
  const [first, ...rest] = stdout.split('\n');
  const user = first.startsWith('__USER__ ') ? first.slice(9).trim() : '';
  return { user, keys: parseAuthorizedKeys(rest.join('\n')) };
}

/** Appends a key line once; existing keys are never touched. */
export function appendKeyCommand(publicKey: string) {
  const line = shq(publicKey.trim());
  return [
    'set -e',
    'umask 077',
    'mkdir -p "$HOME/.ssh"',
    'chmod 700 "$HOME/.ssh"',
    'f="$HOME/.ssh/authorized_keys"',
    'touch "$f"',
    'chmod 600 "$f"',
    // A last line without a newline would glue the key onto it.
    'if [ -s "$f" ] && [ -n "$(tail -c 1 "$f")" ]; then echo >> "$f"; fi',
    `grep -qxF ${line} "$f" || printf '%s\\n' ${line} >> "$f"`,
    // SELinux (RHEL, Fedora) refuses keys with a wrong file label.
    'if command -v restorecon >/dev/null 2>&1; then restorecon -R "$HOME/.ssh" >/dev/null 2>&1 || true; fi',
    'echo __KEY_OK__',
  ].join('\n');
}

/**
 * Removes every line with this key body. The file is copied to
 * authorized_keys.servermonitor.bak first and rewritten in place, so its
 * owner, mode and SELinux label stay.
 */
export function revokeKeyCommand(blob: string) {
  if (!/^[A-Za-z0-9+/]+={0,3}$/.test(blob)) throw new Error(tr('Некорректный ключ', 'Invalid key'));
  const needle = shq(` ${blob}`);
  return [
    'set -e',
    'umask 077',
    'f="$HOME/.ssh/authorized_keys"',
    '[ -f "$f" ] || { echo __KEY_OK__; exit 0; }',
    'cp -p "$f" "$f.servermonitor.bak"',
    't="$f.servermonitor.tmp"',
    `grep -vF -- ${needle} "$f" > "$t" || true`,
    'cat "$t" > "$f"',
    'rm -f "$t"',
    `if grep -qF -- ${needle} "$f"; then echo "${tr('Ключ остался в файле', 'The key is still in the file')}" >&2; exit 1; fi`,
    'echo __KEY_OK__',
  ].join('\n');
}
