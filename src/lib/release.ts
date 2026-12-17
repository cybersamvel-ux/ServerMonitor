/**
 * Signed agent releases. CI signs each release's SHA256SUMS with the
 * project's ed25519 key; the phone checks that signature itself before it
 * tells a server what to install, and hands the server the checked
 * checksums. A server never trusts the release page on its own.
 */
import { ed25519 } from '@noble/curves/ed25519.js';

import { tr } from './i18n';

/** Public half of the release signing key (same as in the agent and install.sh). */
/** Where the agent releases come from (same as AGENT_REPO in agent.ts). */
const AGENT_REPO = 'cybersamvel-ux/ServerMonitor';

export const RELEASE_SIGNING_KEY = 'cGjqh+DVM72AQ43Xy/b8wubWOuUC0ANXpCeBLV6yodE=';

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function base64ToBytes(b64: string) {
  const clean = b64.replace(/[^A-Za-z0-9+/]/g, '');
  const out: number[] = [];
  for (let i = 0; i < clean.length; i += 4) {
    const n =
      (B64.indexOf(clean[i]) << 18) |
      (B64.indexOf(clean[i + 1]) << 12) |
      ((B64.indexOf(clean[i + 2] ?? 'A') & 63) << 6) |
      (B64.indexOf(clean[i + 3] ?? 'A') & 63);
    out.push((n >> 16) & 255);
    if (clean[i + 2] !== undefined) out.push((n >> 8) & 255);
    if (clean[i + 3] !== undefined) out.push(n & 255);
  }
  return new Uint8Array(out);
}

export type VerifiedRelease = {
  tag: string;
  version: string;
  /** SHA256SUMS text, signature checked. */
  sums: string;
  /** File name → sha256 (hex). */
  hashes: Record<string, string>;
};

/** Checks the signature and parses SHA256SUMS; throws when it doesn't check out. */
export function verifyRelease(sums: Uint8Array, sig: Uint8Array): Record<string, string> {
  const pub = base64ToBytes(RELEASE_SIGNING_KEY);
  let ok = false;
  try {
    ok = sig.length === 64 && ed25519.verify(sig, sums, pub);
  } catch {
    ok = false;
  }
  if (!ok)
    throw new Error(
      tr(
        'Подпись релиза агента не прошла проверку — установка отменена',
        'The agent release signature check failed: installation cancelled',
      ),
    );
  const hashes: Record<string, string> = {};
  for (const line of new TextDecoder().decode(sums).split('\n')) {
    const f = line.trim().split(/\s+/);
    if (f.length === 2 && /^[0-9a-f]{64}$/i.test(f[0]))
      hashes[f[1].replace(/^\*/, '')] = f[0].toLowerCase();
  }
  return hashes;
}

async function download(url: string) {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

let cache: { rel: VerifiedRelease; at: number } | null = null;

/** The newest agent release with its checksums verified (cached for 10 minutes). */
export async function latestVerifiedRelease(): Promise<VerifiedRelease> {
  if (cache && Date.now() - cache.at < 10 * 60_000) return cache.rel;
  const res = await fetch(`https://api.github.com/repos/${AGENT_REPO}/releases?per_page=30`, {
    headers: { Accept: 'application/vnd.github+json' },
    cache: 'no-store',
  });
  if (!res.ok)
    throw new Error(
      tr(`GitHub недоступен (HTTP ${res.status})`, `GitHub is unreachable (HTTP ${res.status})`),
    );
  const list = (await res.json()) as { tag_name: string; draft: boolean; prerelease: boolean }[];
  const tags = list
    .filter((r) => !r.draft && !r.prerelease && /^agent-v\d+\.\d+\.\d+$/.test(r.tag_name))
    .map((r) => r.tag_name)
    .sort((a, b) => cmpVersion(b.slice(7), a.slice(7)));
  const tag = tags[0];
  if (!tag) throw new Error(tr('Релизы агента не найдены', 'No agent releases found'));
  const base = `https://github.com/${AGENT_REPO}/releases/download/${tag}`;
  const sums = await download(`${base}/SHA256SUMS`);
  let sig: Uint8Array;
  try {
    sig = await download(`${base}/SHA256SUMS.sig`);
  } catch {
    throw new Error(
      tr(
        `Релиз ${tag} без подписи — установка отменена. Нужен агент 0.3.2 или новее.`,
        `Release ${tag} isn't signed: installation cancelled. Agent 0.3.2 or newer is required.`,
      ),
    );
  }
  const hashes = verifyRelease(sums, sig);
  const rel = { tag, version: tag.slice(7), sums: new TextDecoder().decode(sums), hashes };
  cache = { rel, at: Date.now() };
  return rel;
}

function cmpVersion(a: string, b: string) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

export function releaseUrl(tag: string, file: string) {
  return `https://github.com/${AGENT_REPO}/releases/download/${tag}/${file}`;
}
