/**
 * Several server users at once: a pasted list turned into accounts to create, and a runner
 * that goes through users one by one and keeps going when one of them fails.
 */
import { parseKeyLine } from './authorized-keys';
import { tr } from './i18n';
import { nameProblem } from './server-users';

export const MAX_NEW_USERS = 50;

export type NewUserLine = {
  name: string;
  /** The user's own public key, when the line has one. */
  key?: string;
  problem: string | null;
};

const KEY_START = /\s((?:ssh-|ecdsa-|sk-)[a-z0-9@.-]+\s+AAAA\S*.*)$/;

/**
 * One user per line, optionally with their public key after the name ("anna ssh-ed25519 AAAA…").
 * Lines without a key may hold several names separated by commas or spaces.
 */
export function parseNewUsers(text: string, existing: string[]): NewUserLine[] {
  const out: NewUserLine[] = [];
  const seen = new Set<string>();
  const add = (raw: string, key?: string) => {
    const name = raw.toLowerCase();
    let problem = nameProblem(name, existing);
    if (!problem && seen.has(name)) problem = tr('Повторяется в списке', 'Twice in the list');
    if (!problem && key && !parseKeyLine(key))
      problem = tr('Неверный публичный ключ', 'Invalid public key');
    seen.add(name);
    out.push({ name, ...(key ? { key } : null), problem });
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = ` ${line}`.match(KEY_START);
    if (m) add(line.slice(0, line.length - m[1].length).replace(/[\s,;:]+$/, ''), m[1].trim());
    else line.split(/[\s,;]+/).forEach((n) => n && add(n));
  }
  return out;
}

export type BulkResult<T> = { item: T; error: string | null };

/** Runs `fn` for every item in turn; one failure doesn't stop the rest. */
export async function runEach<T>(
  items: T[],
  fn: (item: T) => Promise<unknown>,
  onProgress?: (done: number, total: number, item: T) => void,
): Promise<BulkResult<T>[]> {
  const out: BulkResult<T>[] = [];
  for (const item of items) {
    onProgress?.(out.length, items.length, item);
    let error: string | null = null;
    try {
      await fn(item);
    } catch (e) {
      error = (e instanceof Error ? e.message : String(e)) || tr('Не получилось', 'Failed');
    }
    out.push({ item, error });
  }
  return out;
}
