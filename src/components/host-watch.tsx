import { useEffect, useState } from 'react';
import { ActivityIndicator, Switch } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { notify } from '@/components/ui';
import { hostTarget } from '@/lib/bulk-alerts';
import { tr } from '@/lib/i18n';
import { NOTIFY_MIN_AGENT, setWatch, watchersOf } from '@/lib/notify-extras';
import { useBusyState } from '@/lib/refresh-tracker';
import { useServers, type Server } from '@/lib/servers';

type Row = Awaited<ReturnType<typeof watchersOf>>[number];

/**
 * «Сервер недоступен» from outside: the agent can't report its own server going down,
 * so another server of the user's checks it. Which one is picked automatically.
 */
export function HostWatch({ server }: { server: Server }) {
  const { servers } = useServers();
  const others = servers.filter((s) => s.id !== server.id && s.host !== 'demo');
  const key = others.map((s) => s.id).join(',');
  const [rows, setRows] = useState<Row[] | null>(null);
  const [busy, setBusy] = useBusyState(false, 'HostWatch.busy');

  useEffect(() => {
    let alive = true;
    const list = servers.filter((s) => s.id !== server.id && s.host !== 'demo');
    if (!list.length) return;
    watchersOf(server, list).then((r) => alive && setRows(r));
    return () => {
      alive = false;
    };
    // servers changes identity on every store update; the id list is what matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [server.id, server.host, server.port, key]);

  if (!others.length) return null;

  const on = rows?.filter((r) => r.state === 'on') ?? [];
  const able = rows?.filter((r) => r.state === 'off') ?? [];
  const names = on.map((r) => r.server.name).join(', ');

  const toggle = async (value: boolean) => {
    setBusy(true);
    try {
      for (const w of value ? able.slice(0, 1) : on) {
        await setWatch(w.server, server, value);
        setRows(
          (r) =>
            r?.map((x) =>
              x.server.id === w.server.id ? { ...x, state: value ? 'on' : 'off' } : x,
            ) ?? r,
        );
      }
    } catch (e) {
      notify(tr('Не получилось', "Couldn't do it"), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const subtitle = !rows
    ? tr('проверяю…', 'checking…')
    : on.length
      ? tr(`проверяет ${names}`, `checked by ${names}`)
      : able.length
        ? tr('выключено', 'off')
        : tr(
            `нужен ещё один сервер на связи с агентом ${NOTIFY_MIN_AGENT}+`,
            `needs one more reachable server with agent ${NOTIFY_MIN_AGENT}+`,
          );

  return (
    <ListSection
      header={tr('Доступность снаружи', 'External availability')}
      footer={tr(
        `Сам сервер не может сообщить, что он упал. Другой ваш сервер каждые 15 секунд проверяет ${hostTarget(server)} и пришлёт алерт, если связи нет дольше минуты.`,
        `A server can't report that it's down itself. Another of your servers checks ${hostTarget(server)} every 15 seconds and sends an alert if it's unreachable for over a minute.`,
      )}>
      <ListRow
        icon={{ ios: 'dot.radiowaves.left.and.right', android: 'sensors', web: 'sensors' }}
        iconColor={on.length ? '#34C759' : '#8E8E93'}
        title={tr('Сообщать, если сервер недоступен', 'Alert when the server is unreachable')}
        subtitle={subtitle}
        right={
          !rows || busy ? (
            <ActivityIndicator />
          ) : (
            <Switch
              value={on.length > 0}
              disabled={!on.length && !able.length}
              onValueChange={(v) => void toggle(v)}
            />
          )
        }
      />
    </ListSection>
  );
}
