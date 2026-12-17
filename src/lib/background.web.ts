export const ALERTS_TASK = 'server-alerts-check';
export type AlertSettings = { background: boolean };

export async function loadAlertSettings(): Promise<AlertSettings> {
  return { background: false };
}
export async function checkAlertsNow(): Promise<number> {
  return 0;
}
export async function setBackgroundChecks(_enabled: boolean) {}
export async function backgroundAvailable() {
  return false;
}
export async function triggerBackgroundForTesting() {
  return false;
}
