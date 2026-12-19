import * as Haptics from 'expo-haptics';
import { useEffect } from 'react';
import { Platform } from 'react-native';

import { confirmAction, notify } from '@/components/ui';
import { blockIp, blockedCommand, parseBlocked, reapplyBlocked, unblockIps } from '@/lib/blocked';
import { tr } from '@/lib/i18n';
import { usePlatformReady } from '@/lib/platform-ready';
import { usePrivacy } from '@/lib/privacy';
import { useBusyState } from '@/lib/refresh-tracker';
import { getServer, type Server } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { onServerChanged, serverChanged } from '@/lib/site-events';

/** Blocked addresses of a server, with blocking and unblocking (asks first, tells how it went). */
export function useBlocked(id: string) {
  const { platform, ready } = usePlatformReady(id);
  const privacy = usePrivacy();
  const q = useShellQuery(id, ready ? blockedCommand(platform) : null, parseBlocked, {
    root: true,
  });
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');
  const refresh = q.refresh;
  // Blocked on one screen, shown on the other.
  useEffect(() => onServerChanged('blocked', (sid) => sid === id && refresh()), [id, refresh]);

  const act = async (key: string, work: (s: Server) => Promise<void>) => {
    const server = getServer(id);
    if (!server || busy) return;
    setBusy(key);
    try {
      await work(server);
      if (Platform.OS !== 'web')
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    } catch (e) {
      notify(
        tr('Не получилось', "Didn't work"),
        privacy.text(e instanceof Error ? e.message : String(e)),
      );
    } finally {
      setBusy(null);
      serverChanged('blocked', id);
    }
  };

  const block = async (ip: string, me: string, warning?: string) => {
    const sure = await confirmAction(
      tr(`Заблокировать ${privacy.host(ip)}?`, `Block ${privacy.host(ip)}?`),
      [
        warning,
        tr(
          'С этого адреса не откроется ничего: ни SSH, ни сайты на этом сервере. Блокировка действует, пока вы её не снимете.',
          'Nothing will open from this address: neither SSH nor the sites on this server. The block stays until you lift it.',
        ),
      ]
        .filter(Boolean)
        .join('\n\n'),
      tr('Заблокировать', 'Block'),
    );
    if (!sure) return;
    await act(ip, async (server) => {
      const { boot } = await blockIp(server, ip, me);
      if (!boot)
        notify(
          tr('Заблокирован до перезагрузки', 'Blocked until a reboot'),
          tr(
            'На этом сервере не получилось включить блокировку при запуске: после перезагрузки её нужно будет включить заново.',
            'This server could not be set to block at startup: after a reboot it has to be turned on again.',
          ),
        );
    });
  };

  const unblock = async (ips: string[], key = ips[0]) => {
    const one = ips.length === 1;
    const sure = await confirmAction(
      one
        ? tr(`Разблокировать ${privacy.host(ips[0])}?`, `Unblock ${privacy.host(ips[0])}?`)
        : tr(`Разблокировать все: ${ips.length}?`, `Unblock all ${ips.length}?`),
      one
        ? tr(
            'С этого адреса снова можно будет подключаться к серверу.',
            'This address will be able to connect to the server again.',
          )
        : tr(
            'С этих адресов снова можно будет подключаться к серверу.',
            'These addresses will be able to connect to the server again.',
          ),
      tr('Разблокировать', 'Unblock'),
      false,
    );
    if (sure) await act(key, (server) => unblockIps(server, ips));
  };

  return {
    ...q,
    platform,
    ready,
    busy,
    of: (ip: string) => q.data?.list.find((b) => b.ip === ip),
    block,
    unblock,
    reapply: () => act('reapply', reapplyBlocked),
  };
}
