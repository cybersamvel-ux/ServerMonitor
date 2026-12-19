import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react';
import { AppState, Linking, StyleSheet, Switch, View } from 'react-native';

import { BotPeople } from '@/components/bot-people';
import { Button } from '@/components/button';
import { FoldIcon, ListRow, ListSection } from '@/components/grouped-list';
import { SegmentedControl } from '@/components/segmented-control';
import { ThemedText } from '@/components/themed-text';
import { Chip, ErrorText, Field, Input, notify } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import {
  BOT_MAKER,
  botLink,
  formProblem,
  isBotKind,
  KIND_LABEL,
  MAIL_PORT,
  type BotChat,
  type BotChats,
  type Channel,
  type ChannelForm as Form,
} from '@/lib/channels';
import { tr } from '@/lib/i18n';
import type { Server } from '@/lib/servers';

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

const DEFAULT_URL = { telegram: 'https://api.telegram.org', ntfy: 'https://ntfy.sh' };

const DIGEST_TIMES = ['08:00', '09:00', '12:00', '20:00'];
const DIGEST_DAYS = [
  { value: 'mon', label: tr('Пн', 'Mon') },
  { value: 'tue', label: tr('Вт', 'Tue') },
  { value: 'wed', label: tr('Ср', 'Wed') },
  { value: 'thu', label: tr('Чт', 'Thu') },
  { value: 'fri', label: tr('Пт', 'Fri') },
  { value: 'sat', label: tr('Сб', 'Sat') },
  { value: 'sun', label: tr('Вс', 'Sun') },
];

/**
 * Settings of one bot or channel: for a single server, or shared by many (then
 * `servers` are the ones it is for). Where it is stored is the caller's matter.
 */
export function ChannelForm({
  initial,
  saved,
  servers,
  lookup,
  onSave,
  children,
}: {
  initial: Form;
  /** What the server already has: its secrets aren't shown, only known to be there. */
  saved?: Channel;
  /** With more than one, each person's servers can be chosen. */
  servers: Server[];
  lookup: (f: Form) => Promise<BotChats>;
  /** Saves and tests; an error is shown here. */
  onSave: (f: Form) => Promise<void>;
  children?: ReactNode;
}) {
  const { kind } = initial;
  const [f, setF] = useState<Form>(initial);
  const [busy, setBusy] = useState<'save' | 'chats' | null>(null);
  const [error, setError] = useState<unknown>(null);
  // The bot's @name, known once its token has answered.
  const [bot, setBot] = useState<string | null>(null);
  const [chats, setChats] = useState<BotChat[]>([]);
  const places = chats.filter((c) => c.type !== 'person');
  const achat = kind === 'achat';
  const set = (patch: Partial<Form>) => setF((x) => ({ ...x, ...patch }));
  const problem = formProblem(f, saved);
  // A new channel opens with what connects it; the rest shows up once that is filled in.
  const [existing] = useState(() => !formProblem(initial, saved));
  const [ready, setReady] = useState(existing);
  if (!ready && !problem) setReady(true);
  const [more, setMore] = useState(
    () =>
      !!(initial.thread || initial.secret || saved?.hasSecret) ||
      ((kind === 'telegram' || kind === 'ntfy') &&
        !!initial.url &&
        initial.url !== DEFAULT_URL[kind]),
  );
  const isBot = isBotKind(kind);
  const hasToken = !!f.token.trim() || !!saved?.hasToken;
  const kept = tr('сохранён на сервере', 'saved on the server');

  const moreHint = [
    tr('Название', 'Name'),
    isBot && tr('тема группы', 'group topic'),
    kind === 'telegram' && tr('свой Bot API', 'own Bot API'),
    kind === 'ntfy' && tr('свой сервер, токен', 'own server, token'),
    kind === 'webhook' && tr('подпись', 'signing'),
  ]
    .filter(Boolean)
    .join(', ');

  const save = async () => {
    if (busy) return;
    setBusy('save');
    setError(null);
    try {
      await onSave(f);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };

  const findChats = async () => {
    if (busy) return;
    setBusy('chats');
    setError(null);
    waiting.current = false;
    try {
      const r = await lookup(f);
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

  // Back from the messenger: the new chat is most likely there now.
  const waiting = useRef(false);
  const visit = (url: string) => {
    waiting.current = true;
    open(url);
  };
  const onActive = useEffectEvent(() => {
    if (waiting.current) void findChats();
  });
  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => s === 'active' && onActive());
    return () => sub.remove();
  }, []);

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
              {hasToken && (
                <>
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
                    disabled={!!busy}
                    onPress={() => void findChats()}
                  />
                  {places.length > 0 && (
                    <Field label={tr('Куда писать?', 'Where to write?')}>
                      <View style={styles.links}>
                        {places.slice(0, 20).map((c) => {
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
                        onPress={() => visit(botLink(kind, bot, 'chat'))}
                      />
                      <Chip
                        label={tr('Добавить в группу', 'Add to a group')}
                        tone="accent"
                        onPress={() => visit(botLink(kind, bot, 'group'))}
                      />
                      <Chip
                        label={tr('Добавить в канал', 'Add to a channel')}
                        tone="accent"
                        onPress={() => visit(botLink(kind, bot, 'channel'))}
                      />
                    </View>
                  )}
                </>
              )}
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
            </>
          )}
        </View>
      </ListSection>

      {ready && (
        <>
          <ListSection
            header={tr('Какие алерты присылать', 'Which alerts to send')}
            footer={
              f.level === 'all'
                ? tr(
                    'Придёт всё, что включено в правилах алертов сервера.',
                    "Everything switched on in the server's alert rules arrives.",
                  )
                : tr(
                    'Придут только диск, память, сбой диска и то, что не отвечает: сервер, сайт, сервис, контейнер. Процессор, нагрузка, трафик, SSL, бэкапы, обновления и входы не придут.',
                    "Only disk, memory, a failing disk and what is down arrive: a server, site, service, container. CPU, load, traffic, SSL, backups, updates and logins don't.",
                  )
            }>
            <View style={styles.form}>
              <SegmentedControl
                value={f.level}
                onChange={(level) => set({ level })}
                options={[
                  { value: 'all', label: tr('Все алерты', 'All alerts') },
                  { value: 'critical', label: tr('Только важные', 'Critical only') },
                ]}
              />
            </View>
          </ListSection>

          {isBotKind(kind) && (
            <>
              <ListSection
                header={tr('Команды в чате', 'Commands in the chat')}
                footer={
                  f.bot === 'off'
                    ? tr('Бот только присылает алерты.', 'The bot only sends alerts.')
                    : f.bot === 'read'
                      ? tr(
                          'Состояние, проблемы, контейнеры, сервисы, сайты, трафик, сводка, тишина. Изменить на сервере ничего нельзя.',
                          'Status, problems, containers, services, sites, traffic, digest, mute. Nothing on the server can be changed.',
                        )
                      : tr(
                          'Всё то же плюс логи, перезапуск контейнеров и сервисов и перезагрузка сервера — с подтверждением в чате.',
                          'The same plus logs, restarting containers and services and rebooting the server, confirmed in the chat.',
                        )
                }>
                <View style={styles.form}>
                  <SegmentedControl
                    value={f.bot}
                    onChange={(b) => set({ bot: b })}
                    options={[
                      { value: 'off', label: tr('Выключены', 'Off') },
                      { value: 'read', label: tr('Смотреть', 'View') },
                      { value: 'control', label: tr('Управлять', 'Control') },
                    ]}
                  />
                </View>
              </ListSection>
              {f.bot !== 'off' && (
                <>
                  <ListSection
                    footer={tr(
                      `Включается у ${BOT_MAKER[kind].name} командой /setinline. Потом в любом чате наберите @имя_бота и выберите, что отправить. Нужен агент 0.4.3.`,
                      `Switched on at ${BOT_MAKER[kind].name} with /setinline. Then type @bot_name in any chat and pick what to send. Needs agent 0.4.3.`,
                    )}>
                    <ListRow
                      icon={{ ios: 'at', android: 'alternate_email', web: 'alternate_email' }}
                      iconColor="#AF52DE"
                      title={tr('Отправка в любой чат', 'Sending to any chat')}
                      subtitle={tr('Inline-режим бота', "The bot's inline mode")}
                      onPress={() => open(BOT_MAKER[kind].url)}
                      chevron
                    />
                  </ListSection>
                  <BotPeople
                    members={f.members}
                    onChange={(members) => set({ members })}
                    control={f.bot === 'control'}
                    chat={f.chat}
                    chats={chats}
                    servers={servers}
                    searching={busy === 'chats'}
                    canSearch={!busy && (!!f.token.trim() || !!saved?.hasToken)}
                    onSearch={() => void findChats()}
                  />
                </>
              )}
            </>
          )}

          <ListSection
            header={tr('Сводка', 'Digest')}
            footer={tr(
              'Сколько было алертов, что не решено, нагрузка, диск, контейнеры, трафик.',
              'How many alerts there were, what is unresolved, load, disk, containers, traffic.',
            )}>
            <View style={styles.form}>
              <SegmentedControl
                value={f.digest.every}
                onChange={(every) => set({ digest: { ...f.digest, every } })}
                options={[
                  { value: 'off', label: tr('Нет', 'Off') },
                  { value: 'day', label: tr('Каждый день', 'Daily') },
                  { value: 'week', label: tr('Раз в неделю', 'Weekly') },
                ]}
              />
              {f.digest.every !== 'off' && (
                <SegmentedControl
                  value={f.digest.at}
                  onChange={(at) => set({ digest: { ...f.digest, at } })}
                  options={DIGEST_TIMES.map((t) => ({ value: t, label: t }))}
                />
              )}
              {f.digest.every === 'week' && (
                <SegmentedControl
                  value={f.digest.weekday}
                  onChange={(weekday) => set({ digest: { ...f.digest, weekday } })}
                  options={DIGEST_DAYS}
                />
              )}
            </View>
          </ListSection>

          {children}
        </>
      )}

      {/* Telegram's own Bot API may be needed before any chat can be found. */}
      {(ready || (isBot && hasToken)) && (
        <ListSection
          footer={more ? tr('Заполнять необязательно.', 'All of this is optional.') : undefined}>
          <ListRow
            key="more"
            icon={{ ios: 'ellipsis', android: 'more_horiz', web: 'more_horiz' }}
            iconColor="#8E8E93"
            title={tr('Дополнительно', 'More settings')}
            subtitle={more ? undefined : moreHint}
            right={<FoldIcon open={more} />}
            onPress={() => setMore(!more)}
          />
          {more && (
            <View key="fields" style={styles.form}>
              <Field label={tr('Название', 'Name')}>
                <Input
                  value={f.name}
                  onChangeText={(name) => set({ name })}
                  placeholder={KIND_LABEL[kind]}
                  autoCapitalize="sentences"
                />
              </Field>
              {isBot && (
                <Field
                  label={tr('Тема группы', 'Group topic')}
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
              )}
              {kind === 'telegram' && (
                <Field
                  label={tr('Свой Bot API', 'Own Bot API')}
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
              )}
              {kind === 'ntfy' && (
                <>
                  <Field label={tr('Сервер', 'Server')}>
                    <Input
                      value={f.url}
                      onChangeText={(url) => set({ url })}
                      placeholder="https://ntfy.sh"
                      keyboardType="url"
                    />
                  </Field>
                  <Field label={tr('Токен доступа', 'Access token')}>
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
              {kind === 'webhook' && (
                <Field
                  label={tr('Секрет для подписи', 'Signing secret')}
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
              )}
            </View>
          )}
        </ListSection>
      )}

      {existing && (
        <ListSection>
          <ListRow
            icon={{ ios: 'power', android: 'power_settings_new', web: 'power_settings_new' }}
            iconColor={f.enabled ? '#34C759' : '#8E8E93'}
            title={f.enabled ? tr('Включён', 'On') : tr('Выключен', 'Off')}
            right={
              <Switch
                style={{ alignSelf: 'center' }}
                value={f.enabled}
                onValueChange={(enabled) => set({ enabled })}
              />
            }
          />
        </ListSection>
      )}

      <ErrorText error={error} />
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
  links: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  pad: { paddingHorizontal: Spacing.three },
});
