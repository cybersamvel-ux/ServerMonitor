/**
 * Shell shared by the package jobs (updates.ts), disk cleanup and the
 * metrics poll. POSIX sh that works with dash, BusyBox ash and FreeBSD sh:
 * no /proc on FreeBSD, /var/run where there is no /run.
 */

/** Sets $M to the runtime dir (cleared at boot): /run, or /var/run on FreeBSD. */
export const RUN_DIR = 'M=/run; [ -d /run ] || M=/var/run';

/** "<kind> <pid>" while an app job runs (readable by anyone). */
export const JOB_MARK_NAME = 'servermonitor-job';
/** "<kind> <exit> <epoch> <reboot 0|1>" of the last finished job; gone after reboot. */
export const JOB_DONE_NAME = 'servermonitor-job-done';

/** Prints the first line of a runtime file, wherever it lives. */
export const readRunFile = (name: string) =>
  `cat /run/${name} /var/run/${name} 2>/dev/null | head -1`;

/** True when the pid in "$1" is alive, also for another user's process (no kill -0). */
export const PID_ALIVE_FN =
  'sm_alive() { [ -n "$1" ] && { [ -d "/proc/$1" ] || ps -p "$1" >/dev/null 2>&1; }; }';

/** An app job is running right now (exit 0). Defines sm_alive. */
export const JOB_RUNNING = `${PID_ALIVE_FN}; sm_j=$(${readRunFile(JOB_MARK_NAME)}); [ -n "$sm_j" ] && sm_alive "\${sm_j##* }"`;

/**
 * Cheap «reboot needed» test (exit 0 = needed), fine for every poll:
 * Debian/Ubuntu flag file, libzypp's flag (openSUSE/SLES), FreeBSD installed
 * vs running kernel, and on Arch/Alpine a running kernel whose modules the
 * upgrade already removed.
 */
export const REBOOT_FAST = [
  '{ [ -f /var/run/reboot-required ] || [ -f /run/reboot-needed ]',
  '{ [ "$(uname -s)" = FreeBSD ] && [ "$(freebsd-version -k 2>/dev/null)" != "$(freebsd-version -r 2>/dev/null)" ]; }',
  '{ { command -v pacman || command -v apk; } >/dev/null 2>&1 && ls -d /lib/modules/*/kernel >/dev/null 2>&1 && [ ! -d "/lib/modules/$(uname -r)" ]; }; }',
].join(' || ');

/** Thorough test for after a job: adds dnf/yum needs-restarting and zypper needs-rebooting. */
export const REBOOT_FULL = [
  `{ ${REBOOT_FAST}`,
  '{ command -v needs-restarting >/dev/null 2>&1 && ! needs-restarting -r >/dev/null 2>&1; }',
  '{ command -v zypper >/dev/null 2>&1 && { zypper -q needs-rebooting >/dev/null 2>&1; [ $? -eq 102 ]; }; }; }',
].join(' || ');
