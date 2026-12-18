import { jobEnded, jobStarted, noteBusy, noteJobLog, takeLeftoverJobs } from '@/lib/running-jobs';
import { loadItem } from '@/lib/storage';

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('running jobs', () => {
  it('ties a job to the busy flag and job log of the screen that started it', async () => {
    noteBusy('s1', 'lang?id=s1&lang=node#busy', 'install:24');
    jobStarted('s1', 'job-a', 'Node.js 24');
    noteJobLog('s1', 'lang?id=s1&lang=node#job');
    noteJobLog('s1', 'apps?id=s1#job'); // another screen: not tied
    await flush();
    const saved = JSON.parse((await loadItem('running-jobs')) ?? '[]');
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      id: 'job-a',
      serverId: 's1',
      busy: { key: 'lang?id=s1&lang=node#busy', value: 'install:24' },
      logKeys: ['lang?id=s1&lang=node#job'],
    });
    // Started in this run of the app: not a leftover.
    expect(await takeLeftoverJobs()).toEqual([]);
    jobEnded('job-a');
    await flush();
    expect(JSON.parse((await loadItem('running-jobs')) ?? '[]')).toEqual([]);
  });

  it('does not tie a job to a cleared busy flag', async () => {
    noteBusy('s2', 'x?id=s2#busy', 'go');
    noteBusy('s2', 'x?id=s2#busy', null);
    jobStarted('s2', 'job-b', 'T');
    await flush();
    const saved = JSON.parse((await loadItem('running-jobs')) ?? '[]');
    expect(saved[0].busy).toBeUndefined();
    jobEnded('job-b');
  });
});
