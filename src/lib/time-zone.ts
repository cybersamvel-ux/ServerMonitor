/** The phone's time zone for the agent: a name, or minutes east of UTC. */
export function timeZone() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$/.test(tz)) return tz;
  } catch {}
  return String(-new Date().getTimezoneOffset());
}
