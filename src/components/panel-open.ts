import { router } from 'expo-router';
import { Alert } from 'react-native';

import type { LoginResult } from '@/lib/panel-adapters';
import type { Panel } from '@/lib/panels';

/** Opens a panel page through the SSH tunnel: the panel port never has to face the internet. */
export function openPanelPage(id: string, panel: Panel, res: LoginResult | null) {
  if (res && 'info' in res) {
    Alert.alert(panel.name, res.info);
    return;
  }
  const port = res?.port ?? panel.port;
  router.push({
    pathname: '/server/[id]/tunnel',
    params: {
      id,
      port: String(port),
      title: panel.name,
      https: panel.https || port !== panel.port ? '1' : '0',
      path: res?.path ?? panel.path,
    },
  });
}
