import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useRef, useState } from 'react';
import { ActivityIndicator, Switch } from 'react-native';

import { AchatPromo, kindOf, useAddChannelRows } from '@/components/channel-kinds';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ScreenSkeleton } from '@/components/skeleton';
import { confirmAction, ErrorText, notify } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { showSheet } from '@/lib/action-sheet';
import { agentAtLeast, useAgentQuery, type AgentVersion } from '@/lib/agent';
import {
  botSummary,
  CHANNELS_ARGS,
  CHANNELS_MIN_AGENT,
  channelTarget,
  formOf,
  keptBack,
  KIND_LABEL,
  removeChannel,
  saveChannel,
  setChannelEnabled,
  testChannel,
  type Channel,
  type ChannelKind,
} from '@/lib/channels';
import {
  pushedTo,
  setOverride,
  useGlobalChannels,
  type GlobalChannel,
  type Override,
} from '@/lib/global-channels';
import { tr } from '@/lib/i18n';
import { getServer, type Server } from '@/lib/servers';

/** A-chat, Telegram, ntfy, e-mail and webhooks the agent sends alerts to besides the phone. */
export default function ChannelsScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const version = useAgentQuery<AgentVersion>(id, ['version']);
  const ok = agentAtLeast(version.data?.version, CHANNELS_MIN_AGENT);
  const q = useAgentQuery<{ channels: Channel[] }>(ok ? id : undefined, CHANNELS_ARGS, {
    root: true,
  });
  const [busy, setBusy] = useState<string | null>(null);
  const global = useGlobalChannels();
  const shared = global.channels.filter((c) => !c.servers || c.servers.includes(id));

  // Back from the form: show what was saved there.
  const first = useRef(true);
  const { refresh } = q;
  useFocusEffect(
    useCallback(() => {
      if (first.current) first.current = false;
      else refresh();
    }, [refresh]),
  );

  const edit = (kind: ChannelKind, channel?: string) =>
    router.push({
      pathname: '/server/[id]/channel-edit',
      params: { id, kind, ...(channel ? { channel } : {}) },
    });

  const act = async (
    c: Pick<Channel, 'id' | 'kind'>,
    fn: (s: Server) => Promise<unknown>,
    done?: string,
  ) => {
    const s = getServer(id);
    if (!s || busy) return;
    setBusy(c.id);
    try {
      await fn(s);
      if (done) notify(KIND_LABEL[c.kind], done);
    } catch (e) {
      notify(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
      refresh();
    }
  };

  const override = async (c: GlobalChannel, patch: Override) => {
    if (busy) return;
    setBusy(c.id);
    try {
      await setOverride(c.id, id, patch);
    } finally {
      setBusy(null);
      refresh();
    }
  };
  const sharedMenu = (c: GlobalChannel, level: 'all' | 'critical') =>
    showSheet(c.form.name || KIND_LABEL[c.form.kind], undefined, [
      {
        text: tr('Отправить проверку', 'Send a test'),
        run: () =>
          void act(
            { id: c.id, kind: c.form.kind },
            (s) => testChannel(s, c.id),
            tr('Отправлено, проверьте чат.', 'Sent, check the chat.'),
          ),
      },
      level === 'all'
        ? {
            text: tr('Только важные с этого сервера', 'Critical only from this server'),
            run: () => void override(c, { level: 'critical' }),
          }
        : {
            text: tr('Все алерты с этого сервера', 'All alerts from this server'),
            run: () => void override(c, { level: 'all' }),
          },
    ]);

  const menu = (c: Channel) =>
    showSheet(c.name || KIND_LABEL[c.kind], channelTarget(c), [
      {
        text: tr('Отправить проверку', 'Send a test'),
        run: () =>
          void act(
            c,
            (s) => testChannel(s, c.id),
            tr('Отправлено, проверьте канал.', 'Sent, check the channel.'),
          ),
      },
      ...(c.bot
        ? [
            {
              text: tr('Перезапустить бота', 'Restart the bot'),
              run: () =>
                void act(
                  c,
                  (s) => saveChannel(s, { ...formOf(c.kind, c), rev: Date.now() }, c.id),
                  tr('Бот перезапускается.', 'The bot is restarting.'),
                ),
            },
          ]
        : []),
      { text: tr('Изменить', 'Edit'), run: () => edit(c.kind, c.id) },
      {
        text: tr('Удалить', 'Delete'),
        destructive: true,
        run: async () => {
          if (
            await confirmAction(
              tr('Удалить канал?', 'Delete the channel?'),
              tr(
                'Алерты этого сервера перестанут туда приходить.',
                "This server's alerts stop going there.",
              ),
              tr('Удалить', 'Delete'),
            )
          )
            void act(c, (s) => removeChannel(s, c.id));
        },
      },
    ]);

  /** Under a channel that takes only the critical alerts: what is missing, and all of them in a tap. */
  const allRow = (key: string, text: string, run: () => void) => (
    <ListRow
      key={`${key}/all`}
      icon={{
        ios: 'bell.badge.fill',
        android: 'notifications_active',
        web: 'notifications_active',
      }}
      iconColor="#FF9500"
      title={tr('Присылать все алерты', 'Send all alerts')}
      titleColor={theme.accent}
      subtitle={text}
      subtitleLines={3}
      onPress={busy ? undefined : run}
    />
  );

  const status = (c: Channel) => {
    if (c.state?.error) return tr(`Ошибка: ${c.state.error}`, `Error: ${c.state.error}`);
    return [
      c.level === 'critical'
        ? tr('только важные', 'critical only')
        : tr('все алерты', 'all alerts'),
      botSummary(formOf(c.kind, c)),
    ]
      .filter(Boolean)
      .join(' · ');
  };

  const list = q.data?.channels;
  const own = (list ?? []).filter((c) => !global.channels.some((g) => g.id === c.id));
  const hasAchat =
    own.some((c) => c.kind === 'achat') || shared.some((c) => c.form.kind === 'achat');
  const addRows = useAddChannelRows(hasAchat, edit);

  if (version.data && !ok)
    return (
      <Screen>
        <ListSection
          footer={tr(
            `Каналы отправляет агент ${CHANNELS_MIN_AGENT} и новее, на сервере ${version.data.version}. Обновите его на экране сервера.`,
            `Channels need agent ${CHANNELS_MIN_AGENT} or newer, the server has ${version.data.version}. Update it on the server screen.`,
          )}>
          <ListRow
            icon={{ ios: 'arrow.down.circle.fill', android: 'system_update', web: 'system_update' }}
            iconColor="#FF9500"
            title={tr('Нужно обновить агент', 'The agent needs an update')}
            chevron
            onPress={() => router.push({ pathname: '/server/[id]', params: { id } })}
          />
        </ListSection>
      </Screen>
    );

  return (
    <Screen refreshing={q.loading && !!list} onRefresh={refresh}>
      <ErrorText error={version.error ?? q.error} />
      {!list && !version.error && !q.error && <ScreenSkeleton sections={[2, 4]} />}
      {list && !hasAchat && <AchatPromo onConnect={() => edit('achat')} />}
      {shared.length > 0 && (
        <ListSection
          header={tr('Общие боты и каналы', 'Shared bots and channels')}
          footer={tr(
            'Переключатель и уровень здесь действуют только на этот сервер. Сам бот настраивается в «Алерты и боты».',
            'The switch and the level here apply to this server only. The bot itself is set up in “Alerts and bots”.',
          )}>
          {shared.flatMap((c) => {
            const o = c.overrides[id];
            const p = pushedTo(global.pushed, c.id, id);
            const level = o?.level ?? c.form.level;
            const on = c.form.enabled && o?.enabled !== false;
            return [
              <ListRow
                key={c.id}
                icon={kindOf(c.form.kind).icon}
                iconColor={
                  c.form.enabled && o?.enabled !== false
                    ? kindOf(c.form.kind).color
                    : theme.textSecondary
                }
                title={c.form.name || KIND_LABEL[c.form.kind]}
                subtitle={[
                  !c.form.enabled && tr('выключен для всех', 'off for all'),
                  level === 'critical'
                    ? tr('только важные', 'critical only')
                    : tr('все алерты', 'all alerts'),
                  botSummary(c.form),
                  p?.error && tr(`не отправлено: ${p.error}`, `not sent: ${p.error}`),
                ]
                  .filter(Boolean)
                  .join(' · ')}
                right={
                  busy === c.id ? (
                    <ActivityIndicator />
                  ) : (
                    <Switch
                      style={{ alignSelf: 'center' }}
                      value={c.form.enabled && o?.enabled !== false}
                      disabled={!!busy || !c.form.enabled}
                      onValueChange={(on) => void override(c, { enabled: on })}
                    />
                  )
                }
                onPress={busy ? undefined : () => sharedMenu(c, level)}
              />,
              on &&
                level === 'critical' &&
                allRow(
                  c.id,
                  keptBack(list?.find((x) => x.id === c.id)),
                  () => void override(c, { level: 'all' }),
                ),
            ];
          })}
        </ListSection>
      )}
      {list && (
        <ListSection
          header={tr('Только у этого сервера', 'This server only')}
          footer={tr(
            'Сообщения отправляет сам сервер, телефон может быть выключен. Токены и пароли хранятся только на нём.',
            'The server sends the messages itself, the phone may be off. Tokens and passwords are kept only there.',
          )}>
          {own.flatMap((c) => [
            <ListRow
              key={c.id}
              icon={kindOf(c.kind).icon}
              iconColor={c.enabled ? kindOf(c.kind).color : theme.textSecondary}
              title={c.name || KIND_LABEL[c.kind]}
              subtitle={[channelTarget(c), status(c)].filter(Boolean).join(' · ')}
              right={
                busy === c.id ? (
                  <ActivityIndicator />
                ) : (
                  <Switch
                    style={{ alignSelf: 'center' }}
                    value={c.enabled}
                    disabled={!!busy}
                    onValueChange={(on) => void act(c, (s) => setChannelEnabled(s, c, on))}
                  />
                )
              }
              onPress={busy ? undefined : () => menu(c)}
            />,
            c.enabled &&
              c.level === 'critical' &&
              allRow(
                c.id,
                keptBack(c),
                () =>
                  void act(c, (s) => saveChannel(s, { ...formOf(c.kind, c), level: 'all' }, c.id)),
              ),
          ])}
          {addRows}
        </ListSection>
      )}
    </Screen>
  );
}
