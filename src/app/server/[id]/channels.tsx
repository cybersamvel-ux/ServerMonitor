import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { SymbolView, type SymbolViewProps } from 'expo-symbols';
import { useCallback, useRef, useState } from 'react';
import { ActivityIndicator, Linking, StyleSheet, Switch, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ScreenSkeleton } from '@/components/skeleton';
import { ThemedText } from '@/components/themed-text';
import { confirmAction, ErrorText, notify } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { showSheet } from '@/lib/action-sheet';
import { agentAtLeast, useAgentQuery, type AgentVersion } from '@/lib/agent';
import {
  ACHAT_INSTALL,
  CHANNELS_ARGS,
  CHANNELS_MIN_AGENT,
  channelTarget,
  KIND_LABEL,
  removeChannel,
  setChannelEnabled,
  testChannel,
  type Channel,
  type ChannelKind,
} from '@/lib/channels';
import { tr } from '@/lib/i18n';
import { getServer, type Server } from '@/lib/servers';

const KINDS: { kind: ChannelKind; icon: SymbolViewProps['name']; color: string; hint: string }[] = [
  {
    kind: 'achat',
    icon: { ios: 'message.fill', android: 'chat', web: 'chat' },
    color: '#1A62F2',
    hint: tr('Личный чат, группа, тема или канал', 'A private chat, group, topic or channel'),
  },
  {
    kind: 'telegram',
    icon: { ios: 'paperplane.fill', android: 'send', web: 'send' },
    color: '#229ED9',
    hint: tr('Личный чат, группа или канал', 'A private chat, group or channel'),
  },
  {
    kind: 'ntfy',
    icon: { ios: 'bell.fill', android: 'notifications', web: 'notifications' },
    color: '#338574',
    hint: tr('Приложение ntfy или свой сервер', 'The ntfy app or your own server'),
  },
  {
    kind: 'email',
    icon: { ios: 'envelope.fill', android: 'mail', web: 'mail' },
    color: '#FF9500',
    hint: tr('Через ваш SMTP-сервер', 'Through your SMTP server'),
  },
  {
    kind: 'webhook',
    icon: { ios: 'link', android: 'webhook', web: 'webhook' },
    color: '#AF52DE',
    hint: tr('Slack, Discord, Mattermost или свой адрес', 'Slack, Discord, Mattermost or your own'),
  },
];
const kindOf = (k: ChannelKind) => KINDS.find((x) => x.kind === k) ?? KINDS[0];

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

  const act = async (c: Channel, fn: (s: Server) => Promise<unknown>, done?: string) => {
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

  const status = (c: Channel) => {
    if (c.state?.error) return tr(`Ошибка: ${c.state.error}`, `Error: ${c.state.error}`);
    return c.level === 'critical' ? tr('только важные', 'critical only') : '';
  };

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

  const list = q.data?.channels;
  const hasAchat = !!list?.some((c) => c.kind === 'achat');
  return (
    <Screen refreshing={q.loading && !!list} onRefresh={refresh}>
      <ErrorText error={version.error ?? q.error} />
      {!list && !version.error && !q.error && <ScreenSkeleton sections={[2, 4]} />}
      {list && !hasAchat && (
        <ListSection>
          <View style={styles.promo}>
            <View style={styles.promoHead}>
              <View style={styles.promoIcon}>
                <SymbolView
                  name={{ ios: 'message.fill', android: 'chat', web: 'chat' }}
                  size={24}
                  tintColor="#ffffff"
                />
              </View>
              <View style={styles.flex}>
                <ThemedText type="smallBold" style={styles.promoTitle}>
                  {tr('Алерты в A-chat', 'Alerts in A-chat')}
                </ThemedText>
                <ThemedText type="small" themeColor="textSecondary">
                  {tr(
                    'Себе, в группу команды или в канал. Бот настраивается за минуту.',
                    'To yourself, a team group or a channel. The bot takes a minute to set up.',
                  )}
                </ThemedText>
              </View>
            </View>
            <Button
              title={tr('Подключить A-chat', 'Connect A-chat')}
              onPress={() => edit('achat')}
            />
            <Button
              title={tr('Скачать A-chat', 'Get A-chat')}
              variant="secondary"
              onPress={() => Linking.openURL(ACHAT_INSTALL).catch(() => {})}
            />
          </View>
        </ListSection>
      )}
      {!!list?.length && (
        <ListSection
          header={tr('Куда приходят алерты', 'Where alerts go')}
          footer={tr(
            'Не дошло — сервер повторяет до часа. Тишина действует и на каналы, тихие часы — только на телефон.',
            "If one doesn't get through, the server retries for up to an hour. Mute applies to channels too, quiet hours only to the phone.",
          )}>
          {list.map((c) => (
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
                    value={c.enabled}
                    disabled={!!busy}
                    onValueChange={(on) => void act(c, (s) => setChannelEnabled(s, c, on))}
                  />
                )
              }
              onPress={busy ? undefined : () => menu(c)}
            />
          ))}
        </ListSection>
      )}
      {list && (
        <ListSection
          header={hasAchat ? tr('Добавить', 'Add') : tr('Другие каналы', 'Other channels')}
          footer={tr(
            'Сообщения отправляет сам сервер, телефон может быть выключен. Токены и пароли хранятся только на сервере.',
            'The server sends the messages itself, the phone may be off. Tokens and passwords are kept only on the server.',
          )}>
          {KINDS.filter((k) => hasAchat || k.kind !== 'achat').map((k) => (
            <ListRow
              key={k.kind}
              icon={k.icon}
              iconColor={k.color}
              title={KIND_LABEL[k.kind]}
              subtitle={k.hint}
              chevron
              onPress={() => edit(k.kind)}
            />
          ))}
        </ListSection>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  promo: { padding: Spacing.three, gap: Spacing.two },
  promoHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.three,
    marginBottom: Spacing.one,
  },
  promoIcon: {
    width: 48,
    height: 48,
    borderRadius: 12,
    backgroundColor: '#1A62F2',
    alignItems: 'center',
    justifyContent: 'center',
  },
  promoTitle: { fontSize: 17, lineHeight: 22 },
  flex: { flex: 1 },
});
