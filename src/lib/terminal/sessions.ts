/**
 * Interactive terminal sessions over the server's shared SSH connection (a PTY
 * channel). A session lives on when its screen is closed: reopening the terminal for
 * the same target shows what was on screen and keeps going. With tmux turned on the
 * shell itself also outlives a dropped connection and is attached again.
 */
import { useSyncExternalStore } from 'react';

import { shq } from '../agent';
import { tr } from '../i18n';
import { kubePrelude } from '../k8s';
import { ensurePlatform, isWindows } from '../platform';
import { loadSecret } from '../secrets';
import type { Server } from '../servers';
import { getSettings } from '../settings';
import { loadItem, saveItem } from '../storage';
import { exec, openShell } from '../ssh/connection-manager';
import type { Shell } from '../ssh/types';

export type TermTarget =
  | { kind: 'host'; root?: boolean }
  | { kind: 'docker'; id: string; name: string }
  | { kind: 'k8s'; context?: string; ns: string; pod: string; container?: string };

/** sudo's prompt in our sessions: the app answers it with the saved password. */
export const SUDO_MARK = '[sudo: ServerMonitor] ';
const TMUX_SESSION = 'servermonitor';
const SHELL_PICK = 'if command -v bash >/dev/null 2>&1; then exec bash; else exec sh; fi';

export function targetKey(serverId: string, t: TermTarget) {
  switch (t.kind) {
    case 'host':
      return `${serverId}|host${t.root ? ':root' : ''}`;
    case 'docker':
      return `${serverId}|docker:${t.id}`;
    case 'k8s':
      return `${serverId}|k8s:${t.context ?? ''}/${t.ns}/${t.pod}/${t.container ?? ''}`;
  }
}

/** A session's key: its target, plus the tab number for the second and later tabs. */
export function sessionKey(serverId: string, t: TermTarget, tab = 0) {
  return tab ? `${targetKey(serverId, t)}#${tab}` : targetKey(serverId, t);
}

export function targetTitle(t: TermTarget) {
  switch (t.kind) {
    case 'host':
      return t.root ? tr('Терминал (root)', 'Terminal (root)') : tr('Терминал', 'Terminal');
    case 'docker':
      return t.name;
    case 'k8s':
      return t.container ? `${t.pod} · ${t.container}` : t.pod;
  }
}

export type CommandOpts = {
  /** The SSH user isn't root: root work goes through sudo/doas. */
  needSudo: boolean;
  doas: boolean;
  windows: boolean;
  tmux: boolean;
  /** Tab number: tabs after the first get their own tmux session. */
  tab?: number;
};

/** What the PTY runs for a target; undefined = the login shell. */
export function terminalCommand(t: TermTarget, o: CommandOpts): string | undefined {
  const sudo = !o.needSudo || o.windows ? '' : o.doas ? 'doas ' : `sudo -p ${shq(SUDO_MARK)} `;
  if (t.kind === 'host') {
    const tmux =
      o.tmux && !o.windows
        ? `tmux new -A -s ${TMUX_SESSION}${o.tab ? `-${o.tab + 1}` : ''}${t.root ? '-root' : ''}`
        : '';
    if (!t.root || !sudo) return tmux || undefined;
    if (o.doas) return tmux ? `doas ${tmux}` : 'doas -s';
    return `sudo -p ${shq(SUDO_MARK)} -i${tmux ? ` ${tmux}` : ''}`;
  }
  if (t.kind === 'docker') {
    if (o.windows) return `docker exec -it ${t.id} sh`;
    return `${sudo}docker exec -it ${shq(t.id)} sh -c ${shq(SHELL_PICK)}`;
  }
  const ctx = t.context ? ` --context ${shq(t.context)}` : '';
  const c = t.container ? ` -c ${shq(t.container)}` : '';
  const script = `${kubePrelude(t.context)}\nexec $KB${ctx} exec -it -n ${shq(t.ns)} ${shq(t.pod)}${c} -- sh -c ${shq(SHELL_PICK)}`;
  return `${sudo}sh -c ${shq(script)}`;
}

// ---------- sessions ----------

export type SessionState = 'connecting' | 'open' | 'closed';

export type Session = {
  key: string;
  /** Left from the last run: no shell yet, opening it reattaches to tmux. */
  restored?: true;
  serverId: string;
  target: TermTarget;
  /** Tab number among sessions of the same target (0 = the first). */
  tab: number;
  /** When the tab was opened: tabs are listed in this order. */
  openedAt: number;
  title: string;
  state: SessionState;
  error?: string;
  exitCode?: number;
  tmux: boolean;
  /** Output kept for a screen that opens later (capped). */
  chunks: Uint8Array[];
  size: number;
  shell: Shell | null;
  passwordSent: boolean;
  cols: number;
  rows: number;
};

const KEEP_BYTES = 256 * 1024;
const sessions = new Map<string, Session>();
/** Output listeners by session key: a screen may subscribe before its session exists. */
const listeners = new Map<string, Set<(chunk: Uint8Array) => void>>();
const watchers = new Set<() => void>();
let version = 0;

function changed() {
  version++;
  watchers.forEach((f) => f());
  persistRestorable();
}

// ---------- restore after the app restarts ----------
// tmux sessions keep running on the server: the dock offers them again after the
// app was closed, and opening one attaches to the same tmux session.

type Saved = Pick<Session, 'key' | 'serverId' | 'target' | 'tab' | 'title' | 'openedAt'>;
const RESTORE_KEY = 'terminal.restore.v1';
let restorable = new Map<string, Saved>();
let restoreLoaded = false;
let lastSaved = '';

function persistRestorable() {
  if (!restoreLoaded) return;
  const list: Saved[] = [
    ...[...restorable.values()].filter((r) => !sessions.has(r.key)),
    ...[...sessions.values()]
      .filter((s) => s.tmux && s.target.kind === 'host')
      .map(({ key, serverId, target, tab, title, openedAt }) => ({
        key,
        serverId,
        target,
        tab,
        title,
        openedAt,
      })),
  ];
  const json = JSON.stringify(list);
  if (json === lastSaved) return;
  lastSaved = json;
  saveItem(RESTORE_KEY, json).catch(() => {});
}

void loadItem(RESTORE_KEY)
  .then((raw) => {
    if (raw) restorable = new Map((JSON.parse(raw) as Saved[]).map((r) => [r.key, r]));
  })
  .catch(() => {})
  .finally(() => {
    restoreLoaded = true;
    changed();
  });

/** Placeholder for a tmux session left from the last run (no shell yet). */
function placeholder(r: Saved): Session {
  return {
    ...r,
    restored: true,
    state: 'closed',
    tmux: true,
    chunks: [],
    size: 0,
    shell: null,
    passwordSent: false,
    cols: 80,
    rows: 24,
  };
}

/** Forget a session left from the last run; a non-root one's tmux session is ended too. */
async function dropRestorable(key: string) {
  const r = restorable.get(key);
  if (!r) return;
  restorable.delete(key);
  changed();
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { getServer } = require('../servers') as typeof import('../servers');
  const server = getServer(r.serverId);
  if (server && r.target.kind === 'host' && !r.target.root)
    await exec(
      server,
      `tmux kill-session -t ${TMUX_SESSION}${r.tab ? `-${r.tab + 1}` : ''} 2>/dev/null; true`,
    ).catch(() => {});
}

export function getSession(key: string) {
  return sessions.get(key);
}

/** Re-renders on any session change. */
export function useSessionsVersion() {
  return useSyncExternalStore(
    (f) => {
      watchers.add(f);
      return () => {
        watchers.delete(f);
      };
    },
    () => version,
  );
}

export function openSessions(serverId?: string) {
  return [...sessions.values()].filter((s) => !serverId || s.serverId === serverId);
}

const decoder = new TextDecoder();
const encoderMark = SUDO_MARK.trim();

function keep(s: Session, chunk: Uint8Array) {
  s.chunks.push(chunk);
  s.size += chunk.length;
  while (s.size > KEEP_BYTES && s.chunks.length > 1) s.size -= s.chunks.shift()!.length;
}

/** Opens the session for a target, or returns the one already running. */
export async function startSession(
  server: Server,
  target: TermTarget,
  size: { cols: number; rows: number },
  tab = 0,
): Promise<Session> {
  const key = sessionKey(server.id, target, tab);
  const old = sessions.get(key);
  if (old && old.state !== 'closed') return old;
  const s: Session = old ?? {
    key,
    serverId: server.id,
    target,
    tab,
    openedAt: Date.now(),
    title: tab ? `${targetTitle(target)} ${tab + 1}` : targetTitle(target),
    state: 'connecting',
    tmux: false,
    chunks: [],
    size: 0,
    shell: null,
    passwordSent: false,
    cols: size.cols,
    rows: size.rows,
  };
  s.state = 'connecting';
  s.error = undefined;
  s.exitCode = undefined;
  s.passwordSent = false;
  s.cols = size.cols;
  s.rows = size.rows;
  sessions.set(key, s);
  changed();
  try {
    const p = (await ensurePlatform(server)) ?? undefined;
    const windows = isWindows(p);
    let tmux = false;
    if (target.kind === 'host' && getSettings().terminalTmux && !windows) {
      const r = await exec(server, 'command -v tmux >/dev/null 2>&1 && echo yes');
      tmux = r.stdout.includes('yes');
    }
    s.tmux = tmux;
    const command = terminalCommand(target, {
      needSudo: server.username !== 'root',
      doas: p?.sudo === 'doas',
      windows,
      tmux,
      tab,
    });
    // The saved password answers sudo's prompt, but only when sudo really asks for one
    // (no NOPASSWD rule) and only as the session's very first output: a program inside
    // the session can't fish for it by printing the prompt text.
    let secret = command?.includes(encoderMark) ? await loadSecret(server.id) : null;
    if (secret?.password) {
      const r = await exec(server, 'sudo -n true 2>/dev/null && echo nopass');
      if (r.stdout.includes('nopass')) secret = null;
    }
    let seen = 0;
    const shell = await openShell(
      server,
      { term: 'xterm-256color', cols: s.cols, rows: s.rows, command, env: { LANG: 'C.UTF-8' } },
      {
        onData: (buf) => {
          const chunk = new Uint8Array(buf.slice(0));
          // sudo asks for the password: answer once with the saved one.
          if (!s.passwordSent && seen === 0 && secret?.password) {
            s.passwordSent = true;
            if (decoder.decode(chunk).trim() === encoderMark)
              s.shell?.write(`${secret.password}\r`);
          }
          seen += chunk.length;
          keep(s, chunk);
          listeners.get(key)?.forEach((f) => f(chunk));
        },
        onClosed: (code) => {
          s.shell = null;
          s.state = 'closed';
          s.exitCode = code;
          changed();
        },
      },
    );
    s.shell = shell;
    if (s.state === 'connecting') s.state = 'open';
    changed();
  } catch (e) {
    s.state = 'closed';
    s.error = e instanceof Error ? e.message : String(e);
    changed();
  }
  return s;
}

export function writeSession(key: string, data: string) {
  const s = sessions.get(key);
  if (s?.shell?.isOpen) s.shell.write(data);
}

export function resizeSession(key: string, cols: number, rows: number) {
  const s = sessions.get(key);
  if (!s || !cols || !rows || (s.cols === cols && s.rows === rows)) return;
  s.cols = cols;
  s.rows = rows;
  try {
    s.shell?.resize(cols, rows);
  } catch {
    // closed meanwhile
  }
}

/** Live output; returns an unsubscribe. */
export function listenSession(key: string, fn: (chunk: Uint8Array) => void) {
  let set = listeners.get(key);
  if (!set) listeners.set(key, (set = new Set()));
  set.add(fn);
  return () => {
    set.delete(fn);
    if (!set.size) listeners.delete(key);
  };
}

/** Ends the shell and forgets the session. */
export async function closeSession(key: string) {
  const s = sessions.get(key);
  if (!s) return dropRestorable(key);
  restorable.delete(key);
  sessions.delete(key);
  changed();
  await s.shell?.close().catch(() => {});
}

/** Forgets what was on screen (the screen's «clear»). */
export function clearSessionHistory(key: string) {
  const s = sessions.get(key);
  if (!s) return;
  s.chunks = [];
  s.size = 0;
}

// ---------- bytes for the WebView ----------

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function bytesToBase64(bytes: Uint8Array) {
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += B64[n >> 18] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63];
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = bytes[i] << 16;
    out += `${B64[n >> 18]}${B64[(n >> 12) & 63]}==`;
  } else if (rest === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out += `${B64[n >> 18]}${B64[(n >> 12) & 63]}${B64[(n >> 6) & 63]}=`;
  }
  return out;
}

export function joinChunks(chunks: Uint8Array[]) {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

// ---------- keys ----------

/** A typed key with the sticky Ctrl / Alt from the key bar applied. */
export function applyModifiers(data: string, ctrl: boolean, alt: boolean) {
  let out = data;
  if (ctrl && data.length === 1) {
    const c = data.toUpperCase().charCodeAt(0);
    if (c >= 64 && c <= 95) out = String.fromCharCode(c - 64);
    else if (data === ' ' || data === '2') out = '\x00';
    else if (data === '/') out = '\x1f';
    else if (data === '?') out = '\x7f';
  }
  if (alt) out = `\x1b${out}`;
  return out;
}

/** Escape sequences of the key bar's special keys. */
export const KEYS = {
  esc: '\x1b',
  tab: '\t',
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  left: '\x1b[D',
  home: '\x1b[H',
  end: '\x1b[F',
  pgup: '\x1b[5~',
  pgdn: '\x1b[6~',
  ctrlC: '\x03',
  ctrlD: '\x04',
} as const;

/** Route params that open the terminal screen on this session's target. */
export function targetParams(
  serverId: string,
  t: TermTarget,
  tab = 0,
): { id: string } & Record<string, string> {
  return { id: serverId, ...baseParams(serverId, t), ...(tab ? { tab: String(tab) } : {}) };
}

function baseParams(serverId: string, t: TermTarget): Record<string, string> {
  if (t.kind === 'docker') return { id: serverId, kind: 'docker', cid: t.id, cname: t.name };
  if (t.kind === 'k8s')
    return {
      id: serverId,
      kind: 'k8s',
      ns: t.ns,
      pod: t.pod,
      ...(t.context ? { ctx: t.context } : {}),
      ...(t.container ? { c: t.container } : {}),
    };
  return { id: serverId, kind: 'host', ...(t.root ? { root: '1' } : {}) };
}

/** The first free tab number for another session on the same target. */
export function nextTab(serverId: string, t: TermTarget) {
  let n = 0;
  while (sessions.has(sessionKey(serverId, t, n)) || restorable.has(sessionKey(serverId, t, n)))
    n++;
  return n;
}

/** A server's sessions in the order their tabs were opened. */
export function serverTabs(serverId: string) {
  return [
    ...openSessions(serverId),
    ...[...restorable.values()]
      .filter((r) => r.serverId === serverId && !sessions.has(r.key))
      .map(placeholder),
  ].sort((a, b) => a.openedAt - b.openedAt);
}

/** Sessions worth reopening from the dock: running, or in tmux (comes back after a drop). */
export function dockSessions() {
  return [
    ...[...sessions.values()].filter((s) => s.state !== 'closed' || s.tmux),
    ...[...restorable.values()].filter((r) => !sessions.has(r.key)).map(placeholder),
  ];
}

let dockHidden = false;
/** Hides the terminal dock (a bottom bar of the current screen would sit under it). */
export function setDockHidden(v: boolean) {
  if (dockHidden === v) return;
  dockHidden = v;
  changed();
}
export function isDockHidden() {
  return dockHidden;
}
