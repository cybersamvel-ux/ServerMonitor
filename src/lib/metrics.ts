import { tr, isEn } from '@/lib/i18n';
import { SshClientError } from './ssh/types';
import { JOB_DONE_NAME, JOB_RUNNING, REBOOT_FAST, readRunFile } from './job-marker';
import type { ServerPlatform } from './platform';

export type Metrics = {
  hostname: string;
  platform: string;
  uptime: number; // seconds
  cpu: { usage: number; cores: number; model: string }; // usage 0..100
  load: [number, number, number];
  memory: { total: number; used: number }; // bytes
  disk: { total: number; used: number } | null; // bytes
  swap?: { total: number; used: number }; // bytes, only from the agent
  timestamp: number;
  /** true when the numbers came from smagent rather than raw /proc parsing */
  viaAgent?: boolean;
  /** smagent version, when the numbers came from it */
  agentVersion?: string;
  /** Debian/Ubuntu flag: an update needs a reboot to take effect. */
  rebootRequired?: boolean;
  /** A package job runs on the server: refresh, upgrade-…, rollback. */
  job?: string;
  /** The last package job the app ran, until the server reboots. */
  lastJob?: { kind: string; ok: boolean; ageSec: number; reboot: boolean };
};

export type CpuSample = { idle: number; total: number };

const SEP = '__SM__';
const REBOOT_MARK = '__SM_REBOOT__';
const JOB_PREFIX = '__SM_JOB__';
const DONE_PREFIX = '__SM_DONE__';
/** A package job started by the app is running (see lib/updates startJob). */
// /run or /var/run (FreeBSD); /proc or ps -p (no /proc on FreeBSD). See lib/job-marker.
const JOB_CHECK = `${JOB_RUNNING} && echo "${JOB_PREFIX}\${sm_j%% *}" || true; d=$(${readRunFile(JOB_DONE_NAME)}) && [ -n "$d" ] && echo "${DONE_PREFIX}$d $(date +%s)" || true`;
/** Reboot needed (Debian flag, zypper flag, FreeBSD kernel, Arch/Alpine kernel) + the job marks. */
const STATUS_TAIL = `${REBOOT_FAST} && echo ${REBOOT_MARK} || true; ${JOB_CHECK}`;

/**
 * One shell command collects everything, so each poll costs a single SSH
 * channel on the shared connection. CPU usage needs two /proc/stat samples:
 * on the first poll we take both in-command, later we diff against the
 * previous poll.
 */
export function metricsCommand(withWarmup: boolean) {
  // Prefer the agent when it's installed; fall back to reading /proc directly.
  return `if [ -x /usr/local/bin/smagent ]; then /usr/local/bin/smagent metrics; echo; /usr/local/bin/smagent version 2>/dev/null; else ${procCommand(withWarmup)}; fi; ${STATUS_TAIL}`;
}

/**
 * The metrics command for this server's system. Windows and FreeBSD have no
 * /proc to read: only the agent can measure there.
 */
export function metricsCommandFor(p: ServerPlatform | undefined, withWarmup: boolean) {
  // Same path as agentBinPath() in platform.ts (not imported: that would be a require cycle).
  if (p?.family === 'windows')
    return `${p.programData || 'C:\\ProgramData'}\\smagent\\smagent.exe metrics`;
  if (p?.family === 'freebsd' || p?.family === 'darwin')
    return `if [ -x ${AGENT_PATH} ]; then ${AGENT_PATH} metrics; echo; ${AGENT_PATH} version 2>/dev/null; else echo ${NO_AGENT}; fi; ${STATUS_TAIL}`;
  return metricsCommand(withWarmup);
}

const AGENT_PATH = '/usr/local/bin/smagent';
const NO_AGENT = '__SM_NO_AGENT__';

function procCommand(withWarmup: boolean) {
  const stat = withWarmup
    ? 'head -1 /proc/stat; sleep 0.5; head -1 /proc/stat'
    : 'head -1 /proc/stat';
  return [
    stat,
    'cat /proc/meminfo',
    'cat /proc/loadavg',
    'cat /proc/uptime',
    'nproc',
    'hostname',
    'uname -sr',
    'df -kP / | tail -1',
    "grep -m1 'model name' /proc/cpuinfo",
  ].join(`; echo ${SEP}; `);
}

function parseCpuLine(line: string): CpuSample | null {
  const parts = line.trim().split(/\s+/);
  if (parts[0] !== 'cpu') return null;
  const n = parts.slice(1, 9).map(Number);
  const idle = (n[3] ?? 0) + (n[4] ?? 0); // idle + iowait
  const total = n.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
  return { idle, total };
}

function cpuUsage(a: CpuSample, b: CpuSample) {
  const total = b.total - a.total;
  const idle = b.idle - a.idle;
  return total > 0 ? Math.min(100, Math.max(0, (1 - idle / total) * 100)) : 0;
}

export function parseMetrics(
  raw: string,
  prevCpu: CpuSample | null,
): { metrics: Metrics; cpuSample: CpuSample | null } {
  const rebootRequired = raw.includes(REBOOT_MARK);
  const job = raw.match(new RegExp(`^${JOB_PREFIX}(\\S+)`, 'm'))?.[1];
  const done = raw.match(new RegExp(`^${DONE_PREFIX}(\\S+) (\\d+) (\\d+) ([01]) (\\d+)`, 'm'));
  const stdout = raw
    .replace(REBOOT_MARK, '')
    .replace(new RegExp(`^(${JOB_PREFIX}|${DONE_PREFIX}).*$`, 'gm'), '');
  const r = parseMetricsBody(stdout, prevCpu);
  if (rebootRequired) r.metrics.rebootRequired = true;
  if (job) r.metrics.job = job;
  if (done) {
    const reboot = done[4] === '1';
    r.metrics.lastJob = {
      kind: done[1],
      ok: done[2] === '0',
      ageSec: Math.max(0, Number(done[5]) - Number(done[3])),
      reboot,
    };
    if (reboot) r.metrics.rebootRequired = true;
  }
  return r;
}

function parseMetricsBody(
  stdout: string,
  prevCpu: CpuSample | null,
): { metrics: Metrics; cpuSample: CpuSample | null } {
  const trimmed = stdout.trim();
  if (
    trimmed.includes(NO_AGENT) ||
    /smagent\.exe.{0,40}(is not recognized|не является)/i.test(trimmed)
  ) {
    throw new SshClientError(
      'UNSUPPORTED_OS',
      tr(
        'Для этой ОС метрики собирает агент: установите его на экране сервера',
        'On this OS the agent collects the metrics: install it from the server screen',
      ),
    );
  }
  if (trimmed.startsWith('{')) {
    // `smagent metrics`, then `smagent version` on the next line.
    const [first, second] = trimmed.split('\n').filter((l) => l.trim().startsWith('{'));
    const res = JSON.parse(first) as { ok: boolean; data?: Metrics; error?: string };
    if (!res.ok || !res.data)
      throw new Error(res.error ?? tr('Агент вернул ошибку', 'The agent returned an error'));
    let agentVersion: string | undefined;
    try {
      agentVersion = second ? (JSON.parse(second)?.data?.version ?? undefined) : undefined;
    } catch {
      agentVersion = undefined;
    }
    return {
      metrics: { ...res.data, viaAgent: true, agentVersion: agentVersion ?? res.data.agentVersion },
      cpuSample: null,
    };
  }
  const sections = stdout.split(new RegExp(`^${SEP}$`, 'm')).map((s) => s.trim());
  const [statS, memS, loadS, uptimeS, nprocS, hostS, unameS, dfS, modelS] = sections;

  const meminfo: Record<string, number> = {};
  for (const line of (memS ?? '').split('\n')) {
    const m = line.match(/^(\w+):\s+(\d+)/);
    if (m) meminfo[m[1]] = Number(m[2]) * 1024;
  }
  const cpuLines = (statS ?? '')
    .split('\n')
    .map(parseCpuLine)
    .filter((x) => x != null);
  if (!meminfo.MemTotal || cpuLines.length === 0) {
    throw new SshClientError(
      'UNSUPPORTED_OS',
      tr(
        'Без агента метрики читаются из /proc (Linux). Установите агент — он работает и на FreeBSD, и на Windows',
        'Without the agent metrics come from /proc (Linux). Install the agent: it also runs on FreeBSD and Windows',
      ),
    );
  }

  const cpuSample = cpuLines[cpuLines.length - 1];
  const base = cpuLines.length > 1 ? cpuLines[0] : prevCpu;
  const usage = base ? cpuUsage(base, cpuSample) : 0;

  const loadParts = (loadS ?? '').split(/\s+/).map(Number);
  const dfParts = (dfS ?? '').split(/\s+/);
  const diskTotal = Number(dfParts[1]) * 1024;
  const diskUsed = Number(dfParts[2]) * 1024;
  const memAvailable = meminfo.MemAvailable ?? meminfo.MemFree ?? 0;

  return {
    cpuSample,
    metrics: {
      hostname: hostS || 'unknown',
      platform: unameS || 'Linux',
      uptime: Number((uptimeS ?? '').split(/\s+/)[0]) || 0,
      cpu: {
        usage,
        cores: Number(nprocS) || 1,
        model: (modelS ?? '').split(':').slice(1).join(':').trim() || 'unknown',
      },
      load: [loadParts[0] || 0, loadParts[1] || 0, loadParts[2] || 0],
      memory: { total: meminfo.MemTotal, used: meminfo.MemTotal - memAvailable },
      disk:
        Number.isFinite(diskTotal) && diskTotal > 0 ? { total: diskTotal, used: diskUsed } : null,
      timestamp: Date.now(),
    },
  };
}

// ---------- demo server: fakes the shell output of a Linux box ----------

const demoState = {
  idle: 1_000_000,
  total: 2_000_000,
  cpu: 30,
  mem: 0.45,
  bootedAt: Date.now() - 1.06e9,
};

export function demoExecOutput(command: string): string {
  const GB = 1024 ** 3;
  const step = () => {
    demoState.cpu = Math.min(97, Math.max(3, demoState.cpu + (Math.random() - 0.5) * 18));
    const ticks = 400;
    demoState.total += ticks;
    demoState.idle += Math.round(ticks * (1 - demoState.cpu / 100));
    return `cpu  ${demoState.total - demoState.idle} 0 0 ${demoState.idle} 0 0 0 0 0 0`;
  };
  demoState.mem = Math.min(0.92, Math.max(0.2, demoState.mem + (Math.random() - 0.5) * 0.04));
  const memTotalKb = (8 * GB) / 1024;
  const stat = command.includes('sleep') ? `${step()}\n${step()}` : step();
  const load = (demoState.cpu / 100) * 4;
  return [
    stat,
    `MemTotal:       ${memTotalKb} kB\nMemFree:        ${Math.round(memTotalKb * 0.1)} kB\nMemAvailable:   ${Math.round(memTotalKb * (1 - demoState.mem))} kB`,
    `${load.toFixed(2)} ${(load * 0.9).toFixed(2)} ${(load * 0.8).toFixed(2)} 1/123 4567`,
    `${((Date.now() - demoState.bootedAt) / 1000).toFixed(2)} 0.00`,
    '4',
    'demo-vps',
    'Linux 6.8.0-demo',
    `/dev/vda1 ${(80 * GB) / 1024} ${(31.4 * GB) / 1024} ${(48.6 * GB) / 1024} 40% /`,
    'model name\t: Demo vCPU @ 2.4GHz',
  ].join(`\n${SEP}\n`);
}

// ---------- formatting ----------

export function formatBytes(bytes: number) {
  const units = isEn ? ['B', 'KB', 'MB', 'GB', 'TB'] : ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1).replace('.', ',')} ${units[i]}`;
}

export function formatUptime(seconds: number) {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return tr(`${d} д ${h} ч`, `${d}d ${h}h`);
  if (h > 0) return tr(`${h} ч ${m} мин`, `${h}h ${m}m`);
  return tr(`${m} мин`, `${m} min`);
}

export function percent(used: number, total: number) {
  return total > 0 ? (used / total) * 100 : 0;
}
