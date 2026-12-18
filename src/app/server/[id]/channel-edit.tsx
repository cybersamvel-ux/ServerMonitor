import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Linking, StyleSheet, Switch, View } from 'react-native';

import { Button } from '@/components/button';
import { ListSection } from '@/components/grouped-list';
import { BulkResults, type BulkRow } from '@/components/panel-bulk';
import { Screen } from '@/components/screen';
import { SegmentedControl } from '@/components/segmented-control';
import { ScreenSkeleton } from '@/components/skeleton';
import { ThemedText } from '@/components/themed-text';
import { Chip, ErrorText, Field, Input, notify } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { useAgentQuery } from '@/lib/agent';
import {
  BOT_MAKER,
  botLink,
  CHANNELS_ARGS,
  findBotChats,
  formOf,
  formProblem,
  KIND_LABEL,
  MAIL_PORT,
  newChannelId,
  saveChannel,
  testChannel,
  type BotChat,
  type Channel,
  type ChannelForm,
  type ChannelKind,
} from '@/lib/channels';
import { forEachServer } from '@/lib/fleet-ops';
import { tr } from '@/lib/i18n';
import { getServer, useServers } from '@/lib/servers';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const open = (url: string) => void Linking.openURL(url).catch(() => {});

const chatName = (c: BotChat) => [c.name, c.topic].filter(Boolean).join(' · ');

function chatLabel(c: BotChat) {
  const name = c.name || c.id;
  if (c.topic) return `${name} → ${c.topic}`;
  if (c.type === 'private') return name;
  return c.type === 'channel'
    ? tr(`${name} (канал)`, `${name} (channel)`)
    : tr(`${name} (группа)`, `${name} (group)`);
}

/** Adds or edits one alert channel; loads the saved one first when editing. */
export default function ChannelEditScreen() {
  const { id, kind, channel } = useLocalSearchParams<{
    id: string;
    kind: ChannelKind;
    channel?: string;
  }>();
  const q = useAgentQuery<{ channels: Channel[] }>(channel ? id : undefined, CHANNELS_ARGS, {
    root: true,
  });
  const saved = q.data?.channels.find((c) => c.id === channel);
  return (
    <Screen>
      <Stack.Screen options={{ title: KIND_LABEL[kind] }} />
      {channel && !saved ? (
        q.error || q.data ? (
          <ErrorText error={q.error ?? tr('Канал уже удалён.', 'The channel is gone.')} />
        ) : (
          <ScreenSkeleton sections={[4]} />
        )
      ) : (
        <Form key={saved?.id ?? 'new'} id={id} kind={kind} saved={saved} />
      )}
    </Screen>
  );
}

function Form({ id, kind, saved }: { id: string; kind: ChannelKind; saved?: Channel }) {
  const { servers } = useServers();
  const others = servers.filter((s) => s.id !== id && s.host !== 'demo');
  const [f, setF] = useState<ChannelForm>(() => formOf(kind, saved));
  // The same id everywhere, so a later edit finds the channel on every server.
  const [channelId] = useState(() => saved?.id ?? newChannelId());
  const [everywhere, setEverywhere] = useState(false);
  const [busy, setBusy] = useState<'save' | 'chats' | null>(null);
  const [error, setError] = useState<unknown>(null);
  // The bot's @name, known once its token has answered.
  const [bot, setBot] = useState<string | null>(null);
  const [chats, setChats] = useState<BotChat[]>([]);
  const achat = kind === 'achat';
  const [results, setResults] = useState<BulkRow[]>([]);
  const set = (patch: Partial<ChannelForm>) => setF((x) => ({ ...x, ...patch }));
  const problem = formProblem(f, saved);
  const kept = tr('сохранён на сервере', 'saved on the server');

  const save = async () => {
    const server = getServer(id);
    if (!server || busy) return;
    setBusy('save');
    setError(null);
    setResults([]);
    try {
      await saveChannel(server, f, channelId);
      let sent: string | null = null;
      if (f.enabled)
        sent = await testChannel(server, channelId).then(
          () => null,
          (e: unknown) => errText(e),
        );
      if (sent) {
        // Stay here: the settings most likely need a fix.
        setError(
          tr(`Сохранено, но проверка не прошла. ${sent}`, `Saved, but the test failed. ${sent}`),
        );
        return;
      }
      let failed = false;
      if (everywhere) {
        const rows: BulkRow[] = [];
        await forEachServer(
          others,
          (s) => saveChannel(s, f, channelId),
          (r) => {
            failed = failed || !!r.error;
            rows.push({
              line: r.server.name,
              ok: !r.error,
              message: r.error ?? tr('сохранено', 'saved'),
            });
            setResults([...rows]);
          },
        );
      }
      if (failed) return;
      notify(
        KIND_LABEL[kind],
        f.enabled
          ? tr('Сохранено. Проверочное сообщение отправлено.', 'Saved. A test message was sent.')
          : tr('Сохранено, канал выключен.', 'Saved, the channel is off.'),
      );
      router.back();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };

  const findChats = async () => {
    const server = getServer(id);
    if (!server || busy) return;
    setBusy('chats');
    setError(null);
    try {
      const r = await findBotChats(server, f, saved?.id);
      setBot(r.bot ?? null);
      setChats(r.chats);
      if (r.webhook)
        notify(
          tr('Чаты не видны', "Chats can't be listed"),
          achat
            ? tr(
                'У бота включён вебхук. Номер чата можно скопировать в A-chat: страница группы или канала → «Ещё» → «Копировать ID», либо команда /chats у @achatbot.',
                'The bot has a webhook. Copy the chat number in A-chat: the group or channel page → More → Copy ID, or send /chats to @achatbot.',
              )
            : tr(
                'У бота включён вебхук или его читает другая программа. Введите номер чата вручную.',
                'The bot has a webhook or another program reads it. Enter the chat number by hand.',
              ),
        );
      else if (!r.chats.length)
        notify(
          tr('Чатов пока нет', 'No chats yet'),
          tr(
            'Нажмите «Написать боту» и «Старт», либо добавьте бота в группу или канал кнопками ниже. Затем снова «Найти чат».',
            'Tap “Write to the bot” and Start, or add it to a group or channel with the buttons below. Then “Find chat” again.',
          ),
        );
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <ListSection>
        <View style={styles.form}>
          {(kind === 'achat' || kind === 'telegram') && (
            <>
              <Field
                label={tr('Токен бота', 'Bot token')}
                hint={
                  achat
                    ? tr(
                        'Отправьте @achatbot команду /newbot, затем нажмите у токена «Показать и скопировать».',
                        'Send /newbot to @achatbot, then tap Show and copy on the token card.',
                      )
                    : tr(
                        'Создайте бота у @BotFather командой /newbot — он пришлёт токен.',
                        'Create a bot with /newbot at @BotFather, it sends you the token.',
                      )
                }>
                <Input
                  value={f.token}
                  onChangeText={(token) => {
                    set({ token });
                    setBot(null);
                    setChats([]);
                  }}
                  placeholder={
                    saved?.hasToken ? kept : achat ? '7000000123:AbC…' : '123456789:AAE…'
                  }
                  secureTextEntry
                  textContentType="none"
                />
              </Field>
              {!saved && !f.token && (
                <Button
                  title={tr(`Открыть ${BOT_MAKER[kind].name}`, `Open ${BOT_MAKER[kind].name}`)}
                  variant="secondary"
                  onPress={() => open(BOT_MAKER[kind].url)}
                />
              )}
              <Field
                label={tr('Чат', 'Chat')}
                hint={tr(
                  'Найдётся сам: напишите боту или добавьте его в группу или канал.',
                  'Found for you: write to the bot, or add it to a group or channel.',
                )}>
                <Input
                  value={f.chat}
                  onChangeText={(chat) => set({ chat })}
                  placeholder={achat ? '-7000000099' : '-1001234567890'}
                  keyboardType="numbers-and-punctuation"
                />
              </Field>
              <Button
                title={tr('Найти чат', 'Find chat')}
                variant={f.chat.trim() ? 'secondary' : 'primary'}
                loading={busy === 'chats'}
                disabled={!!busy || (!f.token.trim() && !saved?.hasToken)}
                onPress={findChats}
              />
              {chats.length > 0 && (
                <Field label={tr('Куда писать?', 'Where to write?')}>
                  <View style={styles.links}>
                    {chats.slice(0, 20).map((c) => {
                      const thread = c.thread ? String(c.thread) : '';
                      return (
                        <Chip
                          key={`${c.id}/${thread}`}
                          label={chatLabel(c)}
                          active={f.chat === c.id && f.thread === thread}
                          onPress={() =>
                            set({
                              chat: c.id,
                              thread,
                              // A name typed by hand stays.
                              name:
                                !f.name || chats.some((o) => chatName(o) === f.name)
                                  ? chatName(c)
                                  : f.name,
                            })
                          }
                        />
                      );
                    })}
                  </View>
                </Field>
              )}
              {bot && (
                <View style={styles.links}>
                  <Chip
                    label={tr('Написать боту', 'Write to the bot')}
                    tone="accent"
                    onPress={() => open(botLink(kind, bot, 'chat'))}
                  />
                  <Chip
                    label={tr('Добавить в группу', 'Add to a group')}
                    tone="accent"
                    onPress={() => open(botLink(kind, bot, 'group'))}
                  />
                  <Chip
                    label={tr('Добавить в канал', 'Add to a channel')}
                    tone="accent"
                    onPress={() => open(botLink(kind, bot, 'channel'))}
                  />
                </View>
              )}
              <Field
                label={tr('Тема группы (необязательно)', 'Group topic (optional)')}
                hint={
                  achat
                    ? tr(
                        'Подставится сама, если выбрать тему в «Найти чат».',
                        'Filled in when you pick a topic in “Find chat”.',
                      )
                    : tr(
                        'Номер темы, если в группе включены темы.',
                        'The topic number, if the group uses topics.',
                      )
                }>
                <Input
                  value={f.thread}
                  onChangeText={(thread) => set({ thread })}
                  keyboardType="number-pad"
                />
              </Field>
            </>
          )}

          {kind === 'telegram' && (
            <>
              <Field
                label={tr('Свой Bot API (необязательно)', 'Own Bot API (optional)')}
                hint={tr(
                  'Если api.telegram.org с сервера недоступен: адрес своего Bot API или прокси.',
                  "If the server can't reach api.telegram.org: your own Bot API or a proxy.",
                )}>
                <Input
                  value={f.url}
                  onChangeText={(url) => set({ url })}
                  placeholder="https://api.telegram.org"
                  keyboardType="url"
                />
              </Field>
            </>
          )}

          {kind === 'ntfy' && (
            <>
              <Field
                label={tr('Тема', 'Topic')}
                hint={tr(
                  'На ntfy.sh темы открыты: кто знает имя, тот читает. Придумайте длинное.',
                  'Topics on ntfy.sh are public: anyone who knows the name can read it. Make it long.',
                )}>
                <Input
                  value={f.topic}
                  onChangeText={(topic) => set({ topic })}
                  placeholder="servers-k3v9x2q7"
                />
              </Field>
              <Field label={tr('Сервер', 'Server')}>
                <Input
                  value={f.url}
                  onChangeText={(url) => set({ url })}
                  placeholder="https://ntfy.sh"
                  keyboardType="url"
                />
              </Field>
              <Field label={tr('Токен доступа (необязательно)', 'Access token (optional)')}>
                <Input
                  value={f.token}
                  onChangeText={(token) => set({ token })}
                  placeholder={saved?.hasToken ? kept : 'tk_…'}
                  secureTextEntry
                  textContentType="none"
                />
              </Field>
            </>
          )}

          {kind === 'email' && (
            <>
              <Field
                label={tr('Кому', 'To')}
                hint={tr(
                  'Несколько адресов — через запятую.',
                  'Several addresses: comma separated.',
                )}>
                <Input
                  value={f.to}
                  onChangeText={(to) => set({ to })}
                  placeholder="admin@example.com"
                  keyboardType="email-address"
                />
              </Field>
              <Field label={tr('SMTP-сервер', 'SMTP server')}>
                <Input
                  value={f.host}
                  onChangeText={(host) => set({ host })}
                  placeholder="smtp.example.com"
                  keyboardType="url"
                />
              </Field>
              <Field label={tr('Шифрование', 'Encryption')}>
                <SegmentedControl
                  value={f.security}
                  onChange={(security) => set({ security, port: '' })}
                  options={[
                    { value: 'tls', label: 'TLS' },
                    { value: 'starttls', label: 'STARTTLS' },
                    { value: 'none', label: tr('Нет', 'None') },
                  ]}
                />
              </Field>
              <Field label={tr('Порт', 'Port')}>
                <Input
                  value={f.port}
                  onChangeText={(port) => set({ port })}
                  placeholder={String(MAIL_PORT[f.security])}
                  keyboardType="number-pad"
                />
              </Field>
              <Field label={tr('Логин', 'Login')}>
                <Input
                  value={f.user}
                  onChangeText={(user) => set({ user })}
                  placeholder="alerts@example.com"
                  keyboardType="email-address"
                  textContentType="none"
                />
              </Field>
              <Field
                label={tr('Пароль', 'Password')}
                hint={tr(
                  'Gmail, Яндекс и Mail.ru требуют отдельный пароль приложения.',
                  'Gmail and many others need a separate app password.',
                )}>
                <Input
                  value={f.pass}
                  onChangeText={(pass) => set({ pass })}
                  placeholder={saved?.hasPass ? kept : '••••••'}
                  secureTextEntry
                  textContentType="none"
                />
              </Field>
              <Field label={tr('Отправитель (если не логин)', 'Sender (if not the login)')}>
                <Input
                  value={f.from}
                  onChangeText={(from) => set({ from })}
                  placeholder={f.user || 'alerts@example.com'}
                  keyboardType="email-address"
                />
              </Field>
            </>
          )}

          {kind === 'webhook' && (
            <>
              <Field
                label={tr('Адрес', 'Address')}
                hint={tr(
                  'Slack и Discord получат сообщение в своём формате, остальные — JSON с полем text.',
                  'Slack and Discord get their own format, others get JSON with a text field.',
                )}>
                <Input
                  value={f.url}
                  onChangeText={(url) => set({ url })}
                  placeholder={saved?.hasUrl ? `${saved.host} · ${kept}` : 'https://…'}
                  keyboardType="url"
                />
              </Field>
              <Field
                label={tr('Секрет для подписи (необязательно)', 'Signing secret (optional)')}
                hint={tr(
                  'Заголовок X-ServerMonitor-Signature: HMAC-SHA256 тела запроса.',
                  'The X-ServerMonitor-Signature header: HMAC-SHA256 of the request body.',
                )}>
                <Input
                  value={f.secret}
                  onChangeText={(secret) => set({ secret })}
                  placeholder={saved?.hasSecret ? kept : ''}
                  secureTextEntry
                  textContentType="none"
                />
              </Field>
            </>
          )}

          <Field label={tr('Название (необязательно)', 'Name (optional)')}>
            <Input
              value={f.name}
              onChangeText={(name) => set({ name })}
              placeholder={KIND_LABEL[kind]}
              autoCapitalize="sentences"
            />
          </Field>
        </View>
      </ListSection>

      <ListSection
        header={tr('Что присылать', 'What to send')}
        footer={tr(
          'Важные: диск, память, не отвечает сервер, сайт, сервис или контейнер, сбой диска.',
          'Critical: disk, memory, a server, site, service or container that is down, a failing disk.',
        )}>
        <View style={styles.form}>
          <SegmentedControl
            value={f.level}
            onChange={(level) => set({ level })}
            options={[
              { value: 'all', label: tr('Все алерты', 'All alerts') },
              { value: 'critical', label: tr('Только важные', 'Critical only') },
            ]}
          />
          {others.length > 0 && (
            <View style={styles.switchRow}>
              <ThemedText style={styles.flex}>
                {tr(
                  `Сохранить и на остальных серверах (${others.length})`,
                  `Save on the other servers too (${others.length})`,
                )}
              </ThemedText>
              <Switch value={everywhere} onValueChange={setEverywhere} disabled={!!busy} />
            </View>
          )}
        </View>
      </ListSection>

      <ErrorText error={error} />
      {results.length > 0 && <BulkResults rows={results} />}
      {problem && (
        <ThemedText type="small" themeColor="textSecondary" style={styles.pad}>
          {problem}
        </ThemedText>
      )}
      <Button
        title={f.enabled ? tr('Сохранить и проверить', 'Save and test') : tr('Сохранить', 'Save')}
        loading={busy === 'save'}
        disabled={!!busy || !!problem}
        onPress={save}
      />
    </>
  );
}

const styles = StyleSheet.create({
  form: { padding: Spacing.three, gap: Spacing.three },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  links: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  flex: { flex: 1 },
  pad: { paddingHorizontal: Spacing.three },
});
