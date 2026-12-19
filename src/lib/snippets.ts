/**
 * Saved commands («сниппеты»), kept on the phone, run on one or several
 * servers at once with each server's output and exit code.
 */
import { tr } from '@/lib/i18n';
import { useSyncExternalStore } from 'react';

import { isRiskyCommand, withAccess } from './access-guard';
import { logAction } from './action-log';
import { runShell, shq } from './agent';
import { isWindows, platformOf, psCommand, type ServerPlatform } from './platform';
import { loadItem, saveItem } from './storage';
import type { Server } from './servers';

export type Snippet = {
  id: string;
  name: string;
  command: string;
  /** Run with sudo. */
  root: boolean;
  /** Ask before running (stops, deletes…). */
  confirm?: boolean;
};

/** What the built-in commands do, in words (only while their command is unchanged). */
const HINTS: Record<string, string> = {
  'd-uptime': tr(
    'Сколько сервер работает и средняя нагрузка',
    'How long the server is up and the load average',
  ),
  'd-df': tr('Свободное место на разделах', 'Free space on each partition'),
  'd-free': tr('Сколько памяти занято и свободно', 'Used and free memory'),
  'd-docker': tr(
    'Запущенные контейнеры: имя, статус, образ',
    'Running containers: name, status, image',
  ),
  'd-failed': tr('Сервисы systemd, которые упали', 'systemd services that failed'),
  'd-nginx': tr(
    'Проверка конфига и перезагрузка, если он без ошибок',
    'Checks the config and reloads if it has no errors',
  ),
};

export function snippetDescription(s: Snippet): string | undefined {
  const d = DEFAULTS.find((x) => x.id === s.id);
  return d && d.command === s.command ? HINTS[s.id] : undefined;
}

const KEY = 'snippets';

const DEFAULTS: Snippet[] = [
  {
    id: 'd-uptime',
    name: tr('Аптайм и нагрузка', 'Uptime and load'),
    command: 'uptime',
    root: false,
  },
  {
    id: 'd-df',
    name: tr('Место на дисках', 'Disk space'),
    command: 'df -h -x tmpfs -x devtmpfs -x overlay',
    root: false,
  },
  { id: 'd-free', name: tr('Память', 'Memory'), command: 'free -h', root: false },
  {
    id: 'd-docker',
    name: tr('Контейнеры', 'Containers'),
    command: "docker ps --format 'table {{.Names}}\\t{{.Status}}\\t{{.Image}}'",
    root: true,
  },
  {
    id: 'd-failed',
    name: tr('Упавшие сервисы', 'Failed services'),
    command: 'systemctl --failed --no-pager --no-legend || true',
    root: false,
  },
  {
    id: 'd-nginx',
    name: tr('Проверить и перезагрузить nginx', 'Test and reload nginx'),
    command: `nginx -t && systemctl reload nginx && echo "${tr('nginx перезагружен', 'nginx reloaded')}"`,
    root: true,
    confirm: true,
  },
];

let list: Snippet[] | null = null;
let loading: Promise<Snippet[]> | null = null;
const listeners = new Set<() => void>();

function load() {
  if (list) return Promise.resolve(list);
  loading ??= loadItem(KEY)
    .then((raw) => (raw ? (JSON.parse(raw) as Snippet[]) : DEFAULTS))
    .catch(() => DEFAULTS)
    .then((v) => (list = Array.isArray(v) ? v : DEFAULTS));
  return loading;
}

function set(next: Snippet[]) {
  list = next;
  saveItem(KEY, JSON.stringify(next)).catch(() => {});
  listeners.forEach((l) => l());
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  if (!list) load().then(() => listeners.forEach((x) => x()));
  return () => listeners.delete(l);
};

export function useSnippets() {
  return useSyncExternalStore(subscribe, () => list);
}

export async function saveSnippet(s: Omit<Snippet, 'id'> & { id?: string }) {
  const cur = await load();
  const item: Snippet = {
    ...s,
    id: s.id ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    name: s.name.trim() || s.command.trim().slice(0, 40),
    command: s.command.trim(),
  };
  set(
    cur.some((x) => x.id === item.id)
      ? cur.map((x) => (x.id === item.id ? item : x))
      : [...cur, item],
  );
  return item;
}

export async function deleteSnippet(id: string) {
  set((await load()).filter((x) => x.id !== id));
}

export async function moveSnippet(id: string, dir: -1 | 1) {
  const cur = [...(await load())];
  const i = cur.findIndex((x) => x.id === id);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= cur.length) return;
  [cur[i], cur[j]] = [cur[j], cur[i]];
  set(cur);
}

// ---------- running ----------

export const RUN_TIMEOUT_SEC = 120;
const MAX_OUTPUT = 30_000;

export type RunResult = {
  status: 'running' | 'ok' | 'failed' | 'error';
  output: string;
  code?: number;
  ms?: number;
};

export function snippetScript(command: string) {
  // No `timeout` on some minimal systems: run without the limit there.
  return `T=; command -v timeout >/dev/null 2>&1 && T="timeout ${RUN_TIMEOUT_SEC}"; s=$(date +%s); out=$($T sh -c ${shq(command)} 2>&1 </dev/null); rc=$?; e=$(( $(date +%s) - s )); printf '%s\\n' "$out" | tail -c ${MAX_OUTPUT}; echo "__RC__ $rc $e"`;
}

/** Windows: the command runs in PowerShell (cmd commands like ipconfig work there too). */
export function snippetScriptWindows(command: string) {
  return psCommand(
    `[Console]::OutputEncoding = [Text.Encoding]::UTF8
$global:LASTEXITCODE = $null
$o = & { ${command}
} 2>&1 | Out-String -Width 200
$ok = $?
$rc = if ($null -ne $LASTEXITCODE) { $LASTEXITCODE } elseif ($ok) { 0 } else { 1 }
$o = $o.TrimEnd(); if ($o.Length -gt ${MAX_OUTPUT}) { $o = $o.Substring($o.Length - ${MAX_OUTPUT}) }
$o
'__RC__ ' + $rc`,
  );
}

/** A line for the snippet editor: what language commands are written in on this server. */
export function snippetHint(p?: ServerPlatform) {
  return isWindows(p)
    ? tr(
        'На Windows команда выполняется в PowerShell (команды cmd вроде ipconfig тоже работают). sudo не нужен: сессия администратора уже с полными правами.',
        'On Windows the command runs in PowerShell (cmd commands like ipconfig work too). No sudo needed: an admin session already has full rights.',
      )
    : tr('Команда выполняется в sh.', 'The command runs in sh.');
}

export function parseRun(stdout: string, stderr: string): Omit<RunResult, 'ms'> {
  stdout = stdout.replace(/\r/g, '');
  const m = stdout.match(/__RC__ (-?\d+)(?: (\d+))?\s*$/);
  if (!m)
    return {
      status: 'error',
      output: (stderr || stdout).trim() || tr('Нет ответа', 'No response'),
    };
  const code = Number(m[1]);
  const elapsed = m[2] ? Number(m[2]) : 0;
  // GNU timeout exits 124; BusyBox's kills with SIGTERM (143), so also check the time taken.
  const timedOut = code === 124 || (code === 143 && elapsed >= RUN_TIMEOUT_SEC - 1);
  const output = stdout.slice(0, m.index).replace(/\n$/, '');
  return {
    status: code === 0 ? 'ok' : 'failed',
    code,
    output: timedOut
      ? `${output}\n\n${tr(`(остановлено: дольше ${RUN_TIMEOUT_SEC} с)`, `(stopped: took longer than ${RUN_TIMEOUT_SEC} s)`)}`.trim()
      : output,
  };
}

export async function runOn(
  server: Server,
  s: Pick<Snippet, 'name' | 'command' | 'root'>,
): Promise<RunResult> {
  const started = Date.now();
  const title = tr('Команда: ', 'Command: ') + (s.name || s.command.slice(0, 40));
  let res: Omit<RunResult, 'ms'>;
  try {
    const go = () => runShell(server, snippetScript(s.command), { root: s.root });
    const r = isWindows(platformOf(server))
      ? await runShell(server, snippetScriptWindows(s.command))
      : isRiskyCommand(s.command)
        ? await withAccess(server, go, { seconds: RUN_TIMEOUT_SEC + 60, soft: !s.root })
        : await go();
    res = parseRun(r.stdout, r.stderr);
  } catch (e) {
    res = { status: 'error', output: e instanceof Error ? e.message : String(e) };
  }
  logAction(server, title, {
    detail: s.command.slice(0, 300),
    ok: res.status === 'ok',
    error:
      res.status === 'ok'
        ? undefined
        : res.status === 'failed'
          ? tr(`код выхода ${res.code}`, `exit code ${res.code}`)
          : res.output.slice(0, 200),
  });
  return { ...res, ms: Date.now() - started };
}

/** For the transfer file. */
export async function allSnippets() {
  return load();
}

/** Import: adds snippets with ids we don't have yet; returns how many. */
export async function mergeSnippets(add: Snippet[]) {
  const cur = await load();
  const have = new Set(cur.map((s) => s.id));
  const fresh = add.filter((s) => s && s.id && s.command && !have.has(s.id));
  if (fresh.length) set([...cur, ...fresh]);
  return fresh.length;
}
