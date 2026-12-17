import Constants from 'expo-constants';
import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';

import { allServers, isMuted } from './servers';
import { tr } from './i18n';

export const ALERTS_CHANNEL = 'alerts';

Notifications.setNotificationHandler({
  handleNotification: async (n) => {
    // A push from a muted server (e.g. its token removal failed) stays silent.
    const data = n.request.content.data as { serverHostname?: string } | undefined;
    const muted =
      !!data?.serverHostname &&
      allServers().some((s) => isMuted(s) && s.agentHostname === data.serverHostname);
    return {
      shouldPlaySound: !muted,
      shouldSetBadge: false,
      shouldShowBanner: !muted,
      shouldShowList: !muted,
    };
  },
});

async function ensureChannel() {
  if (Platform.OS !== 'android') return;
  await Notifications.setNotificationChannelAsync(ALERTS_CHANNEL, {
    name: tr('Алерты серверов', 'Server alerts'),
    // eslint-disable-next-line import/namespace -- re-exported enum, the plugin can't follow `export *` from .types
    importance: Notifications.AndroidImportance.HIGH,
    vibrationPattern: [0, 250, 250, 250],
  });
}

export async function requestNotificationPermission(): Promise<boolean> {
  await ensureChannel();
  const current = await Notifications.getPermissionsAsync();
  if (current.granted) return true;
  const asked = await Notifications.requestPermissionsAsync();
  return asked.granted;
}

/** Expo push token, or null when the app isn't linked to an EAS project yet. */
export async function getPushToken(): Promise<string | null> {
  const projectId =
    Constants.expoConfig?.extra?.eas?.projectId ?? Constants.easConfig?.projectId ?? null;
  if (!projectId) return null;
  if (!(await requestNotificationPermission())) return null;
  const token = await Notifications.getExpoPushTokenAsync({ projectId });
  return token.data;
}

export async function showLocalNotification(
  title: string,
  body: string,
  data?: Record<string, unknown>,
  categoryIdentifier?: string,
) {
  await ensureChannel();
  await Notifications.scheduleNotificationAsync({
    content: { title, body, data, sound: 'default', categoryIdentifier },
    trigger: null,
  });
}
