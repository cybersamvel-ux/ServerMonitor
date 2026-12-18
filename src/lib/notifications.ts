import Constants from 'expo-constants';
import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';

import { allServers, isMuted } from './servers';
import { tr } from './i18n';
import { loadItem, saveItem } from './storage';

export const ALERTS_CHANNEL = 'alerts';
/** Agent pushes during quiet hours and digests: no sound (agent 0.4.2+). */
const QUIET_CHANNEL = 'quiet';

Notifications.setNotificationHandler({
  handleNotification: async (n) => {
    // A push from a muted server (e.g. its token removal failed) stays silent.
    const data = n.request.content.data as
      { serverHostname?: string; serverId?: string } | undefined;
    const muted =
      !!data?.serverHostname &&
      allServers().some(
        (s) =>
          isMuted(s) &&
          (data.serverId ? s.id === data.serverId : s.agentHostname === data.serverHostname),
      );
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
  await Notifications.setNotificationChannelAsync(QUIET_CHANNEL, {
    name: tr('Без звука: ночь и сводки', 'Silent: quiet hours and digests'),
    // eslint-disable-next-line import/namespace -- same as above
    importance: Notifications.AndroidImportance.LOW,
    sound: null,
  });
}

export async function requestNotificationPermission(): Promise<boolean> {
  await ensureChannel();
  const current = await Notifications.getPermissionsAsync();
  if (current.granted) return true;
  const asked = await Notifications.requestPermissionsAsync();
  return asked.granted;
}

/** Notifications are already allowed (asks nothing). */
export async function pushAllowed() {
  if (!(await Notifications.getPermissionsAsync()).granted) return false;
  await ensureChannel();
  return true;
}

/**
 * Where agent pushes come from (app.json → expo.extra.pushProvider):
 * - "expo": Expo push service, needs the build linked to an EAS project;
 * - "fcm": Firebase Cloud Messaging. Android gets the FCM token from
 *   expo-notifications; iOS needs the Firebase SDK
 *   (@react-native-firebase/messaging + GoogleService-Info.plist) to turn
 *   the APNs token into an FCM one.
 */
export type PushProvider = 'expo' | 'fcm';
export const pushProvider: PushProvider =
  Constants.expoConfig?.extra?.pushProvider === 'fcm' ? 'fcm' : 'expo';

const TOKENS_KEY = 'push.tokens.v1';

async function fcmToken(): Promise<string | null> {
  try {
    // Optional dependency: present only once Firebase is added to the project.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('@react-native-firebase/messaging') as {
      default: () => { getToken(): Promise<string> };
    };
    return await mod.default().getToken();
  } catch {
    // No Firebase SDK in this build.
  }
  if (Platform.OS === 'android') {
    const t = await Notifications.getDevicePushTokenAsync();
    return typeof t.data === 'string' ? t.data : null;
  }
  return null;
}

/** Remembers every token this phone has handed out, to retire old ones on servers. */
async function rememberToken(token: string) {
  const list = JSON.parse((await loadItem(TOKENS_KEY)) ?? '[]') as string[];
  if (!list.includes(token)) await saveItem(TOKENS_KEY, JSON.stringify([...list, token].slice(-5)));
}

/** Tokens this phone used before (another provider, a reinstall): remove them from agents. */
export async function previousPushTokens(current: string): Promise<string[]> {
  const list = JSON.parse((await loadItem(TOKENS_KEY)) ?? '[]') as string[];
  return list.filter((t) => t !== current);
}

/**
 * This phone's push token for the agents: "ExponentPushToken[…]" or
 * "fcm:<token>"; null when push isn't available in this build.
 */
export async function getPushToken(): Promise<string | null> {
  if (pushProvider === 'fcm') {
    if (!(await requestNotificationPermission())) return null;
    const t = await fcmToken();
    if (!t) return null;
    const token = `fcm:${t}`;
    await rememberToken(token);
    return token;
  }
  const projectId =
    Constants.expoConfig?.extra?.eas?.projectId ?? Constants.easConfig?.projectId ?? null;
  if (!projectId) return null;
  if (!(await requestNotificationPermission())) return null;
  const token = (await Notifications.getExpoPushTokenAsync({ projectId })).data;
  await rememberToken(token);
  return token;
}

export async function showLocalNotification(
  title: string,
  body: string,
  data?: Record<string, unknown>,
  categoryIdentifier?: string,
) {
  await ensureChannel();
  await Notifications.scheduleNotificationAsync({
    content: {
      title,
      body,
      // The native side takes no undefined values.
      data: data && JSON.parse(JSON.stringify(data)),
      sound: 'default',
      categoryIdentifier,
    },
    // Without a channel Android puts it into its own, quieter one.
    trigger: Platform.OS === 'android' ? { channelId: ALERTS_CHANNEL } : null,
  });
}
