import { agentChanged } from './agent';
import { resumeJobs } from './jobs';
import { writeStored } from './refresh-tracker';
import { getServer, serversReady } from './servers';

/** After a restart: follow the server jobs the app was waiting on when it was closed. */
export function resumeLeftoverJobs() {
  void serversReady.then(() => resumeJobs({ getServer, write: writeStored, done: agentChanged }));
}
