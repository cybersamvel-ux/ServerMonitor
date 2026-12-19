/**
 * Long server-side jobs (installing Docker, docker compose pull/up) run
 * detached with setsid + nohup, writing to a log. The app polls the log, so a
 * dropped connection or a network change doesn't kill an apt install halfway:
 * the app just picks the log up again.
 */
import { activityDone, activityProgress } from './live-activity';
import { logAction } from './action-log';
import { base64Encode, runShell } from './agent';
import { tr } from './i18n';
import { jobEnded, jobStarted, takeLeftoverJobs } from './running-jobs';
import type { Server } from './servers';

const DIR = '/var/log/servermonitor';
const RC = '__SMJOB_RC__';

export type JobProgress = { lines: string[]; done: boolean; rc: number | null };

/** Starts the script detached; returns the job id (log name). */
export async function startJob(server: Server, script: string) {
  const id = `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const body = `${script}\n`;
  const r = await runShell(
    server,
    [
      `mkdir -p ${DIR} && chmod 700 ${DIR}`,
      `echo ${base64Encode(body)} | base64 -d > ${DIR}/${id}.sh`,
      // Old job files: keep a week.
      `find ${DIR} -name 'job-*' -mtime +7 -delete 2>/dev/null`,
      // FreeBSD has no setsid: nohup alone is enough there.
      'SS=; command -v setsid >/dev/null 2>&1 && SS=setsid',
      `$SS nohup sh -c 'sh ${DIR}/${id}.sh; echo "${RC}$?"' > ${DIR}/${id}.log 2>&1 < /dev/null &`,
      'echo __STARTED__',
    ].join('\n'),
    { root: true },
  );
  if (!r.stdout.includes('__STARTED__'))
    throw new Error(
      r.stderr.trim() ||
        tr('Не удалось запустить задачу на сервере', 'Could not start the task on the server'),
    );
  return id;
}

export async function jobProgress(server: Server, id: string, lines = 40): Promise<JobProgress> {
  if (!/^job-[\w-]+$/.test(id)) throw new Error(tr('Некорректная задача', 'Invalid task'));
  const r = await runShell(server, `tail -n ${lines} ${DIR}/${id}.log 2>/dev/null; echo __TAIL__`, {
    root: true,
  });
  const out = r.stdout.split('__TAIL__')[0];
  const m = out.match(new RegExp(`${RC}(\\d+)`));
  const all = out
    .split('\n')
    .map((l) => l.replace(/\r/g, '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, ''))
    .filter((l) => l.trim() && !l.includes(RC));
  return { lines: all, done: !!m, rc: m ? Number(m[1]) : null };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Runs a job to the end, reporting progress. Connection errors while polling
 * are retried (the job keeps running on the server).
 */
export async function runJob(
  server: Server,
  title: string,
  script: string,
  onProgress?: (p: JobProgress) => void,
  opts: { maxMinutes?: number } = {},
): Promise<JobProgress> {
  const key = `job:${server.id}:${title}`;
  activityProgress(key, { title, server: server.name, serverId: server.id });
  let id: string;
  try {
    id = await startJob(server, script);
  } catch (e) {
    activityDone(key, false);
    throw e;
  }
  jobStarted(server.id, id, title);
  try {
    return await followJob(server, id, title, key, onProgress, opts.maxMinutes ?? 30);
  } finally {
    jobEnded(id);
  }
}

/** Polls a started job to its end (see runJob). */
async function followJob(
  server: Server,
  id: string,
  title: string,
  key: string,
  onProgress: ((p: JobProgress) => void) | undefined,
  maxMinutes: number,
  started = Date.now(),
): Promise<JobProgress> {
  const until = started + maxMinutes * 60_000;
  let misses = 0;
  let last: JobProgress = { lines: [], done: false, rc: null };
  while (Date.now() < until) {
    await sleep(2000);
    try {
      last = await jobProgress(server, id);
      misses = 0;
      onProgress?.(last);
      activityProgress(key, {
        title,
        server: server.name,
        serverId: server.id,
        step: last.lines.filter((l) => l.trim()).at(-1),
      });
      if (last.done) break;
    } catch {
      if (++misses > 30) {
        activityDone(key, false);
        throw new Error(
          tr(
            'Связь с сервером пропала — задача продолжается на сервере',
            'Lost connection to the server. The task keeps running there',
          ),
        );
      }
    }
  }
  const ok = last.done && last.rc === 0;
  activityDone(key, ok);
  logAction(server, title, {
    ok,
    detail: last.lines.slice(-3).join('\n'),
    error: ok
      ? undefined
      : last.lines.slice(-3).join('\n') || tr('Задача не завершилась', 'The task did not finish'),
  });
  if (!last.done)
    throw new Error(
      tr(
        'Задача ещё идёт на сервере — проверьте позже',
        'The task is still running on the server. Check back later',
      ),
    );
  if (last.rc !== 0)
    throw new Error(
      last.lines.slice(-6).join('\n') ||
        tr(`Завершилась с кодом ${last.rc}`, `Exited with code ${last.rc}`),
    );
  return last;
}

/**
 * Picks up jobs the app was following when it was closed: each screen that started one
 * shows it running again, and its end updates that screen. Called once at start-up.
 */
export async function resumeJobs(hooks: {
  getServer: (id: string) => Server | undefined;
  write: (key: string, value: unknown) => void;
  done: (serverId: string) => void;
}) {
  for (const job of await takeLeftoverJobs()) {
    const server = hooks.getServer(job.serverId);
    if (!server) {
      jobEnded(job.id);
      continue;
    }
    if (job.busy) hooks.write(job.busy.key, job.busy.value);
    const key = `job:${server.id}:${job.title}`;
    activityProgress(key, { title: job.title, server: server.name, serverId: server.id });
    void followJob(
      server,
      job.id,
      job.title,
      key,
      (p) => job.logKeys.forEach((k) => hooks.write(k, p)),
      30,
      job.started,
    )
      .catch(() => {})
      .finally(() => {
        jobEnded(job.id);
        if (job.busy) hooks.write(job.busy.key, null);
        hooks.done(server.id);
      });
  }
}
