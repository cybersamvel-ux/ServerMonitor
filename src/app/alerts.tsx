import { router, useFocusEffect, type Href } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useCallback, useRef, useState } from 'react';
import { ActivityIndicator, AppState, Switch } from 'react-native';

import { AchatPromo, CHANNEL_KINDS, kindOf } from '@/components/channel-kinds';
import { ListRow, ListSection } from '@/components/grouped-list';
import { showMaintenanceSheet } from '@/components/maintenance';
import { usePhoneNotifyRows } from '@/components/phone-notify-rows';
import { Screen } from '@/components/screen';
import { ServerPicker } from '@/components/server-scope';
import { confirmAction, ErrorText, notify } from '@/components/ui';
import { useFleetAlerts } from '@/hooks/use-fleet-alerts';
import { useTheme } from '@/hooks/use-theme';
import { agentAtLeast, runAgent, type AgentVersion } from '@/lib/agent';
import { alertAbout, alertHref } from '@/lib/alert-links';
import { eventMessage, type AlertRule } from '@/lib/alerts';
import { planWatch, watchersIn } from '@/lib/bulk-alerts';
import { botSummary, KIND_LABEL, type ChannelKind } from '@/lib/channels';
import {
  pendingRemovals,
  pushedTo,
  pushGlobalChannels,
  setGlobalEnabled,
  targetsOf,
  useGlobalChannels,
} from '@/lib/global-channels';
import { pl, tr } from '@/lib/i18n';
import { onNetworkChange } from '@/lib/network-watch';
import { NOTIFY_MIN_AGENT, setRules } from '@/lib/notify-extras';
import { isMuted, ordered, useServers } from '@/lib/servers';

const serversWord = (n: number) =>
  `${n} ${pl(n, 'сервер', 'сервера', 'серверов', 'server', 'servers')}`;
const BELL = { ios: 'bell.fill', android: 'notifications', web: 'notifications' } as const;
const BELL_OFF = {
  ios: 'bell.slash.fill',
  android: 'notifications_off',
  web: 'notifications_off',
} as const;

/** Alerts of all servers in one place: problems now, shared bots, rules and mute for many. */
export default function AllAlertsScreen() {
  const theme = useTheme();
  const { servers: all } = useServers();
  const servers = ordered(all).filter((s) => s.host !== 'demo');
  const fleet = useFleetAlerts(servers);
  const global = useGlobalChannels();
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [muting, setMuting] = useState(false);
  const [adding, setAdding] = useState(false);
  const { refresh } = fleet;
  const phoneRows = usePhoneNotifyRows();

  // Back from a server or the rules: what was changed there shows up.
  const first = useRef(true);
  useFocusEffect(
    useCallback(() => {
      const reload = () => {
        setNow(Date.now());
        refresh();
      };
      if (first.current) {
        first.current = false;
        // Servers that were away when a bot was saved.
        pushGlobalChannels({ retry: true }).catch(() => {});
      } else reload();
      // The background and a network change cut the connections: ask over new ones.
      let away = false;
      const sub = AppState.addEventListener('change', (s) => {
        if (s === 'background') away = true;
        else if (s === 'active' && away) {
          away = false;
          reload();
        }
      });
      const offNetwork = onNetworkChange(reload);
      return () => {
        sub.remove();
        offNetwork();
      };
    }, [refresh]),
  );

  const rowsOf = servers.map((server) => ({ server, ...fleet.rows[server.id] }));
  const firing = rowsOf.flatMap((r) =>
    (r.data?.firing ?? []).map((e) => ({ server: r.server, e })),
  );
  const silent = rowsOf.filter((r) => r.error).map((r) => `${r.server.name} (${r.error})`);
  const answered = rowsOf.filter((r) => r.data && !r.error).length;
  const muted = servers.filter((s) => isMuted(s, now)).length;

  const rules = new Map<string, AlertRule[]>();
  for (const r of rowsOf) if (r.data) rules.set(r.server.id, r.data.rules);
  const watched = servers.filter((s) => watchersIn(s, rules).length).length;

  const watchAll = async () => {
    if (
      !(await confirmAction(
        tr('Следить за доступностью?', 'Watch availability?'),
        tr(
          'Каждые 15 секунд ваши серверы будут проверять друг друга и сообщат, если кто-то не отвечает дольше минуты. Кто за кем следит, подберётся само.',
          "Your servers check each other every 15 seconds and report when one doesn't answer for over a minute. Who watches whom is chosen for you.",
        ),
        tr('Включить', 'Turn on'),
        false,
      ))
    )
      return;
    setBusy('watch');
    setError(null);
    try {
      const able = new Set<string>();
      await Promise.all(
        servers.map(async (s) => {
          const v = await runAgent<AgentVersion>(s, ['version']).catch(() => null);
          if (v && agentAtLeast(v.version, NOTIFY_MIN_AGENT)) able.add(s.id);
        }),
      );
      const plan = planWatch(servers, rules, able);
      const failed: string[] = [];
      for (const s of servers.filter((x) => plan.changed.includes(x.id)))
        await setRules(s, plan.rules.get(s.id)!).catch((e: unknown) =>
          failed.push(`${s.name}: ${e instanceof Error ? e.message : String(e)}`),
        );
      const nobody = plan.uncovered.map((s) => s.name).join(', ');
      if (failed.length) setError(failed.join('\n'));
      else if (nobody)
        setError(
          tr(
            `Некому следить: ${nobody}. Нужен ещё один сервер на связи с агентом ${NOTIFY_MIN_AGENT}+.`,
            `Nobody can watch: ${nobody}. One more reachable server with agent ${NOTIFY_MIN_AGENT}+ is needed.`,
          ),
        );
      else
        notify(tr('Готово', 'Done'), tr('Все серверы под присмотром.', 'All servers are watched.'));
    } finally {
      setBusy(null);
      refresh();
    }
  };

  const toggle = async (id: string, on: boolean) => {
    setBusy(id);
    setError(null);
    try {
      await setGlobalEnabled(id, on);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };

  const bot = (kind: ChannelKind, id?: string) =>
    router.push({ pathname: '/bot', params: { kind, ...(id ? { id } : {}) } });
  const hasAchat = global.channels.some((c) => c.form.kind === 'achat');
  const left = pendingRemovals(global);
  const mutingText = busy?.startsWith('mute:') ? busy.slice(5) : null;

  if (!servers.length)
    return (
      <Screen>
        <ListSection
          footer={tr(
            'Добавьте сервер, и здесь появятся его алерты.',
            'Add a server and its alerts show up here.',
          )}>
          <ListRow
            icon={{ ios: 'plus.circle.fill', android: 'add_circle', web: 'add_circle' }}
            iconColor="#34C759"
            title={tr('Добавить сервер', 'Add server')}
            chevron
            onPress={() => router.push('/add-server')}
          />
        </ListSection>
      </Screen>
    );

  return (
    <Screen refreshing={fleet.loading} onRefresh={refresh}>
      <ListSection
        header={
          firing.length
            ? tr(`Проблемы · ${firing.length}`, `Problems · ${firing.length}`)
            : tr('Сейчас', 'Now')
        }
        footer={
          silent.length
            ? tr(`Не ответили: ${silent.join('; ')}`, `No answer: ${silent.join('; ')}`)
            : undefined
        }>
        {firing.map(({ server, e }) => (
          <ListRow
            key={`${server.id}/${e.id}`}
            icon={{ ios: 'exclamationmark.triangle.fill', android: 'warning', web: 'warning' }}
            iconColor={theme.danger}
            title={server.name}
            subtitle={eventMessage(e)}
            chevron
            onPress={() => router.push(alertHref(server, alertAbout(e), servers))}
          />
        ))}
        {!firing.length && (
          <ListRow
            icon={
              !fleet.waiting && answered
                ? { ios: 'checkmark.circle.fill', android: 'check_circle', web: 'check_circle' }
                : BELL
            }
            iconColor={fleet.waiting || !answered ? '#8E8E93' : '#34C759'}
            title={
              fleet.waiting
                ? tr('Опрашиваю серверы…', 'Asking the servers…')
                : answered
                  ? tr('Проблем нет', 'No problems')
                  : tr('Серверы не ответили', 'No server answered')
            }
            subtitle={tr(
              `ответили ${answered} из ${servers.length}`,
              `${answered} of ${servers.length} answered`,
            )}
            right={fleet.waiting ? <ActivityIndicator /> : undefined}
          />
        )}
      </ListSection>

      <ErrorText error={error} />

      {global.loaded && !hasAchat && <AchatPromo onConnect={() => bot('achat')} />}
      {global.loaded && (
        <ListSection
          header={tr('Боты и каналы', 'Bots and channels')}
          footer={
            left > 0
              ? tr(
                  `Ещё не убрано с серверов: ${left}. Повторю, когда они ответят.`,
                  `Not yet removed from servers: ${left}. It is repeated once they answer.`,
                )
              : tr(
                  'Для всех или выбранных серверов. Свой бот одного сервера добавляется на его экране «Алерты».',
                  "For all or chosen servers. A bot of one server is added on that server's Alerts screen.",
                )
          }>
          {global.channels.map((c) => {
            const targets = targetsOf(c, all);
            const bad = targets.filter((s) => pushedTo(global.pushed, c.id, s.id)?.error).length;
            return (
              <ListRow
                key={c.id}
                icon={kindOf(c.form.kind).icon}
                iconColor={c.form.enabled ? kindOf(c.form.kind).color : theme.textSecondary}
                title={c.form.name || KIND_LABEL[c.form.kind]}
                subtitle={[
                  c.servers ? serversWord(targets.length) : tr('все серверы', 'all servers'),
                  botSummary(c.form),
                  bad ? tr(`не настроено на ${bad}`, `not set up on ${bad}`) : '',
                ]
                  .filter(Boolean)
                  .join(' · ')}
                right={
                  busy === c.id ? (
                    <ActivityIndicator />
                  ) : (
                    <Switch
                      style={{ alignSelf: 'center' }}
                      value={c.form.enabled}
                      disabled={!!busy}
                      onValueChange={(on) => void toggle(c.id, on)}
                    />
                  )
                }
                onPress={() => bot(c.form.kind, c.id)}
              />
            );
          })}
          <ListRow
            key="add"
            icon={{ ios: 'plus', android: 'add', web: 'add' }}
            iconColor={theme.accent}
            title={
              hasAchat
                ? tr('Добавить бота или канал', 'Add a bot or channel')
                : tr('Другой бот или канал', 'Another bot or channel')
            }
            subtitle={
              adding
                ? undefined
                : `${hasAchat ? 'A-chat, ' : ''}${tr('Telegram, ntfy, почта, вебхук', 'Telegram, ntfy, email, webhook')}`
            }
            right={
              <SymbolView
                name={
                  adding
                    ? { ios: 'chevron.up', android: 'expand_less', web: 'expand_less' }
                    : { ios: 'chevron.down', android: 'expand_more', web: 'expand_more' }
                }
                size={14}
                weight="semibold"
                tintColor={theme.border}
              />
            }
            onPress={() => setAdding(!adding)}
          />
          {adding &&
            CHANNEL_KINDS.filter((k) => hasAchat || k.kind !== 'achat').map((k) => (
              <ListRow
                key={k.kind}
                icon={k.icon}
                iconColor={k.color}
                title={KIND_LABEL[k.kind]}
                subtitle={k.hint}
                chevron
                onPress={() => bot(k.kind)}
              />
            ))}
        </ListSection>
      )}

      <ListSection header={tr('Управление', 'Manage')}>
        <ListRow
          icon={{ ios: 'slider.horizontal.3', android: 'tune', web: 'tune' }}
          iconColor="#FF9500"
          title={tr('Правила алертов', 'Alert rules')}
          subtitle={tr('Сразу на многих серверах', 'On many servers at once')}
          chevron
          onPress={() => router.push('/alerts-rules')}
        />
        <ListRow
          icon={{ ios: 'moon.fill', android: 'bedtime', web: 'bedtime' }}
          iconColor="#5856D6"
          title={tr('Тишина', 'Mute')}
          subtitle={mutingText ?? tr('Выбрать серверы и время', 'Choose servers and time')}
          value={mutingText || !muted ? undefined : serversWord(muted)}
          right={mutingText ? <ActivityIndicator /> : undefined}
          chevron
          onPress={busy ? undefined : () => setMuting(true)}
        />
        {servers.length > 1 && (
          <ListRow
            icon={{ ios: 'dot.radiowaves.left.and.right', android: 'sensors', web: 'sensors' }}
            iconColor={watched === servers.length ? '#34C759' : '#8E8E93'}
            title={tr('Доступность снаружи', 'External availability')}
            subtitle={tr('Серверы следят друг за другом', 'Servers watch each other')}
            value={
              fleet.waiting
                ? undefined
                : tr(`${watched} из ${servers.length}`, `${watched} of ${servers.length}`)
            }
            right={busy === 'watch' ? <ActivityIndicator /> : undefined}
            chevron={watched < servers.length}
            onPress={
              busy || fleet.loading || watched === servers.length
                ? undefined
                : () => void watchAll()
            }
          />
        )}
      </ListSection>

      <ListSection header={tr('Правила по серверам', 'Rules by server')}>
        {rowsOf.map(({ server: s, data, error: e }) => {
          const on = data?.rules.filter((r) => r.enabled).length ?? 0;
          const quiet = isMuted(s, now);
          return (
            <ListRow
              key={s.id}
              icon={quiet ? BELL_OFF : BELL}
              iconColor={
                data?.firing.length ? theme.danger : !data || quiet ? '#8E8E93' : '#34C759'
              }
              title={s.name}
              subtitle={
                data?.firing.length
                  ? tr(`проблемы: ${data.firing.length}`, `problems: ${data.firing.length}`)
                  : quiet
                    ? tr('тишина', 'muted')
                    : data
                      ? undefined
                      : (e ?? tr('загрузка…', 'loading…'))
              }
              value={
                data
                  ? `${on} ${pl(on, 'правило', 'правила', 'правил', 'rule', 'rules')}`
                  : undefined
              }
              chevron
              onPress={() => router.push(`/server/${s.id}/alerts` as Href)}
            />
          );
        })}
      </ListSection>

      <ListSection header={tr('Этот телефон', 'This phone')}>{phoneRows}</ListSection>

      <ServerPicker
        visible={muting}
        servers={servers}
        picked={new Set(servers.filter((s) => isMuted(s, now)).map((s) => s.id))}
        onClose={(next) => {
          setMuting(false);
          const list = servers.filter((s) => next?.has(s.id));
          if (!list.length) return;
          const show = (text: string | null) => {
            setBusy(text ? `mute:${text}` : null);
            setNow(Date.now());
          };
          // The picker has to be gone before the system sheet can open.
          setTimeout(() => showMaintenanceSheet(list, show), 600);
        }}
      />
    </Screen>
  );
}
