import * as Notifications from 'expo-notifications';
import { useEffect } from 'react';
import { AppState } from 'react-native';

import { checkAlertsNow, loadAlertSettings } from '@/lib/background';
import { handleNotificationResponse, registerNotificationActions } from '@/lib/notify-extras';

const CATCH_UP_EVERY_MS = 60_000;

// Local notifications carry our serverId; agent push carries the server's hostname.
const openFromNotification = (r: Notifications.NotificationResponse) =>
  handleNotificationResponse(r).catch((e) => console.warn('notification action', e));

/**
 * - Tapping an alert notification opens that server's alerts screen; its
 *   buttons mute the server for an hour or restart the container / service.
 * - When the app comes to the foreground, pulls alerts missed while it was
 *   closed (the OS runs background tasks rarely and on its own schedule).
 */
export function useAlertNotifications() {
  useEffect(() => {
    registerNotificationActions();
    const last = Notifications.getLastNotificationResponse();
    if (last) {
      Notifications.clearLastNotificationResponse();
      openFromNotification(last);
    }
    const tapSub = Notifications.addNotificationResponseReceivedListener(openFromNotification);

    let lastCatchUp = 0;
    const catchUp = async () => {
      if (Date.now() - lastCatchUp < CATCH_UP_EVERY_MS) return;
      lastCatchUp = Date.now();
      if ((await loadAlertSettings()).background) {
        checkAlertsNow().catch((e) => console.warn('alerts catch-up failed', e));
      }
    };
    catchUp();
    const appSub = AppState.addEventListener('change', (state) => {
      if (state === 'active') catchUp();
    });

    return () => {
      tapSub.remove();
      appSub.remove();
    };
  }, []);
}
