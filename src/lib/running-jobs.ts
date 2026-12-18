/**
 * Server jobs the app is waiting on, kept on the phone so a job outlives the app being
 * closed: on the next start the app polls the job again, the screen that started it
 * shows it still running (busy button, live log), and its end is logged as usual.
 *
 * A job is tied to the action that started it: the labelled busy flag of a screen set
 * most recently on that server (see useBusyState), and the job-log state of that screen.
 */
import { loadItem, saveItem } from './storage';

export type RunningJob = {
  id: string;
  serverId: string;
  title: string;
  started: number;
  /** Store key and value of the busy flag the screen showed. */
  busy?: { key: string; value: unknown };
  /** Store keys of the screen's job-log state. */
  logKeys: string[];
};

const STORE = 'running-jobs';
const MAX_AGE = 3 * 60 * 60_000;

let jobs: RunningJob[] = [];
const loaded = (async () => {
  try {
    const raw = await loadItem(STORE);
    const list = raw ? (JSON.parse(raw) as RunningJob[]) : [];
    const keep = list.filter((j) => Date.now() - j.started < MAX_AGE);
    // Jobs started before the stored list loaded come first.
    jobs = [...jobs, ...keep.filter((j) => !jobs.some((x) => x.id === j.id))];
  } catch {
    // nothing kept
  }
})();

function persist() {
  void loaded.then(() => saveItem(STORE, JSON.stringify(jobs)).catch(() => {}));
}

/** Latest labelled busy flag per server: key → value (null when cleared). */
const latestBusy = new Map<string, { key: string; value: unknown }>();

export function noteBusy(serverId: string, key: string, value: unknown) {
  if (value) {
    latestBusy.set(serverId, { key, value });
    for (const j of jobs) if (j.busy?.key === key) j.busy.value = value;
  } else if (latestBusy.get(serverId)?.key === key) latestBusy.delete(serverId);
}

const scopeOf = (key: string) => key.slice(0, key.lastIndexOf('#'));

/** A screen's job-log state got a value: ties it to that screen's running job. */
export function noteJobLog(serverId: string, key: string) {
  const job = [...jobs]
    .reverse()
    .find((j) => j.serverId === serverId && j.busy && scopeOf(j.busy.key) === scopeOf(key));
  if (job && !job.logKeys.includes(key)) {
    job.logKeys.push(key);
    persist();
  }
}

export function jobStarted(serverId: string, id: string, title: string) {
  const busy = latestBusy.get(serverId);
  jobs.push({ id, serverId, title, started: Date.now(), busy: busy && { ...busy }, logKeys: [] });
  persist();
}

export function jobEnded(id: string) {
  const before = jobs.length;
  jobs = jobs.filter((j) => j.id !== id);
  if (jobs.length !== before) persist();
}

/** Jobs left from a previous run of the app (and taken out of the list). */
export async function takeLeftoverJobs(): Promise<RunningJob[]> {
  await loaded;
  return jobs.filter((j) => j.started < startedAt);
}

const startedAt = Date.now();
