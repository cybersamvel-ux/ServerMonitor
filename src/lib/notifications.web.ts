export const ALERTS_CHANNEL = 'alerts';

export async function requestNotificationPermission(): Promise<boolean> {
  return false;
}

export async function getPushToken(): Promise<string | null> {
  return null;
}

export async function showLocalNotification(
  _title: string,
  _body: string,
  _data?: Record<string, unknown>,
) {}
