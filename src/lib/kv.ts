/**
 * The app's key-value store: the same database and table as `expo-sqlite/kv-store`, opened so
 * that it doesn't end in «database is locked».
 *
 * The stock one works in async steps (prepare, run, finalize). When the JS bundle reloads in
 * between (a language change, an update, development), the old connection keeps its half-read
 * statement and with it a lock on the file: every write of the new run fails. Here each
 * operation is one synchronous call, so nothing is left halfway; WAL lets readers and a writer
 * work side by side, and a busy file is waited for.
 */
import { openDatabaseSync, type SQLiteDatabase } from 'expo-sqlite';

let db: SQLiteDatabase | null = null;

function open() {
  if (db) return db;
  const d = openDatabaseSync('ExpoSQLiteStorage');
  // Short: the wait holds the JS thread. Longer waits are between tries, in storage.ts.
  d.execSync('PRAGMA busy_timeout = 250');
  try {
    // Kept in the file. Refused while another connection is open: the next launch does it.
    d.execSync('PRAGMA journal_mode = WAL');
    d.execSync('PRAGMA synchronous = NORMAL');
  } catch {
    // works in the old mode too
  }
  // Writes nothing when the table is there, so opening works on a locked file as well.
  d.execSync('CREATE TABLE IF NOT EXISTS storage (key TEXT PRIMARY KEY NOT NULL, value TEXT);');
  db = d;
  return d;
}

export function kvGet(key: string): string | null {
  return (
    open().getFirstSync<{ value: string }>('SELECT value FROM storage WHERE key = ?;', key)
      ?.value ?? null
  );
}

export function kvSet(key: string, value: string) {
  open().runSync(
    'INSERT INTO storage (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value;',
    key,
    value,
  );
}
