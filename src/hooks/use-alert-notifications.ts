import * as Notifications from 'expo-notifications';
import { router, type Href } from 'expo-router';
import { useEffect } from 'react';
import { AppState } from 'react-native';

import { checkAlertsNow, loadAlertSettings } from '@/lib/background';
import { allServers, serversReady } from '@/lib/servers';

const CATCH_UP_EVERY_MS = 60_000;

async function openFromNotification(response: Notifications.NotificationResponse) {
  const data = response.notification.request.content.data as
    | { serverId?: string; serverHostname?: string }
    | undefined;
  await serversReady;
  // Local notifications carry our serverId; agent push carries the server's hostname.
  const server =
    allServers().find((s) => s.id === data?.serverId) ??
    allServers().find((s) => s.agentHostname && s.agentHostname === data?.serverHostname);
  if (server) router.push(`/server/${server.id}/alerts` as Href);
}

/**
 * - Tapping an alert notification opens that server's alerts screen.
 * - When the app comes to the foreground, pulls alerts missed while it was
 *   closed (the OS runs background tasks rarely and on its own schedule).
 */
export function useAlertNotifications() {
  useEffect(() => {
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
