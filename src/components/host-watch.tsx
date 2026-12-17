import { useEffect, useState } from 'react';
import { ActivityIndicator, Switch } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { notify } from '@/components/ui';
import { NOTIFY_MIN_AGENT, hostTarget, setWatch, watchersOf } from '@/lib/notify-extras';
import { useServers, type Server } from '@/lib/servers';

type Row = Awaited<ReturnType<typeof watchersOf>>[number];

/**
 * «Сервер недоступен» from outside: the agent can't report its own server
 * going down, so another server of the user's checks it every 15 s.
 */
export function HostWatch({ server }: { server: Server }) {
  const { servers } = useServers();
  const others = servers.filter((s) => s.id !== server.id && s.host !== 'demo');
  const key = others.map((s) => s.id).join(',');
  const [rows, setRows] = useState<Row[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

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

  const toggle = async (w: Server, on: boolean) => {
    setBusy(w.id);
    try {
      await setWatch(w, server, on);
      setRows(
        (r) => r?.map((x) => (x.server.id === w.id ? { ...x, state: on ? 'on' : 'off' } : x)) ?? r,
      );
    } catch (e) {
      notify('Не получилось', e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <ListSection
      header="Доступность снаружи"
      footer={`Сам сервер не может сообщить, что он упал. Включите слежение с другого вашего сервера: тот каждые 15 секунд проверяет ${hostTarget(server)} и пришлёт push, если связи нет дольше минуты. Нужен агент ${NOTIFY_MIN_AGENT}+ на проверяющем сервере. Ещё телефон сам предупредит при фоновой проверке.`}>
      {rows == null ? (
        <ListRow
          icon={{ ios: 'dot.radiowaves.left.and.right', android: 'sensors', web: 'sensors' }}
          iconColor="#8E8E93"
          title="Проверяю другие серверы…"
          right={<ActivityIndicator />}
        />
      ) : (
        rows.map((r) => (
          <ListRow
            key={r.server.id}
            icon={{ ios: 'dot.radiowaves.left.and.right', android: 'sensors', web: 'sensors' }}
            iconColor={r.state === 'on' ? '#34C759' : '#8E8E93'}
            title={`Следить с «${r.server.name}»`}
            subtitle={
              r.state === 'old'
                ? `нужен агент ${NOTIFY_MIN_AGENT} на «${r.server.name}»`
                : r.state === 'error'
                  ? 'сервер не ответил'
                  : r.state === 'on'
                    ? 'проверяет каждые 15 с'
                    : undefined
            }
            right={
              busy === r.server.id ? (
                <ActivityIndicator />
              ) : r.state === 'on' || r.state === 'off' ? (
                <Switch value={r.state === 'on'} onValueChange={(v) => toggle(r.server, v)} />
              ) : undefined
            }
          />
        ))
      )}
    </ListSection>
  );
}
