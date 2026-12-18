import * as Haptics from 'expo-haptics';
import { useLocalSearchParams } from 'expo-router';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';
import { ALL_ORIENTATIONS } from '@/constants/theme';
import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Switch,
  TextInput,
  View,
} from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { useTheme } from '@/hooks/use-theme';
import { useDeviceKey } from '@/lib/device-key';
import { useNow } from '@/lib/maintenance';
import {
  USERS_COMMAND,
  addUser,
  addUserKey,
  deleteUser,
  lastLoginDate,
  nameProblem,
  parseUsers,
  setBlocked,
  setPassword,
  setSudo,
  type ServerUser,
  type UsersInfo,
} from '@/lib/server-users';
import { showSheet } from '@/lib/action-sheet';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { locale, pl, tr } from '@/lib/i18n';
import { useBusyState } from '@/lib/refresh-tracker';

const parse = (r: { stdout: string }) => parseUsers(r.stdout);

function ago(ms: number, now: number) {
  const d = Math.max(0, now - ms) / 1000;
  if (d < 3600)
    return tr(
      `${Math.max(1, Math.round(d / 60))} мин назад`,
      `${Math.max(1, Math.round(d / 60))} min ago`,
    );
  if (d < 86400) return tr(`${Math.round(d / 3600)} ч назад`, `${Math.round(d / 3600)} h ago`);
  if (d < 86400 * 60)
    return tr(`${Math.round(d / 86400)} д назад`, `${Math.round(d / 86400)} d ago`);
  return new Date(ms).toLocaleDateString(locale);
}

type Prompt = {
  title: string;
  placeholder: string;
  secure?: boolean;
  run: (v: string) => Promise<unknown>;
};

export default function UsersScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const now = useNow(60_000);
  const q = useShellQuery(id, USERS_COMMAND, parse, { root: true });
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');
  const [adding, setAdding] = useState(false);
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const info = q.data;

  const act = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    try {
      await fn();
      if (Platform.OS !== 'web')
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    } catch (e) {
      Alert.alert(
        tr('Не получилось', 'That didn’t work'),
        e instanceof Error ? e.message : String(e),
      );
    } finally {
      setBusy(null);
      q.refresh();
    }
  };

  const open = (u: ServerUser) => {
    const s = getServer(id);
    if (!s || !info) return;
    const protectedUser = u.isMe || u.uid === 0;
    const buttons: { text: string; style?: 'cancel' | 'destructive'; onPress?: () => void }[] = [];
    if (!u.sudo || !protectedUser)
      buttons.push({
        text: u.sudo ? tr('Убрать sudo', 'Remove sudo') : tr('Дать sudo', 'Grant sudo'),
        onPress: () =>
          u.sudo
            ? act(u.name, () => setSudo(s, info, u, false))
            : Alert.alert(
                tr(`Дать ${u.name} права sudo?`, `Give ${u.name} sudo rights?`),
                tr(
                  'Пользователь сможет выполнять любые команды от имени root: менять настройки, ставить программы, видеть все файлы.',
                  'The user will be able to run any command as root: change settings, install programs, see all files.',
                ),
                [
                  { text: tr('Отмена', 'Cancel'), style: 'cancel' },
                  {
                    text: tr('Дать sudo', 'Grant sudo'),
                    onPress: () => act(u.name, () => setSudo(s, info, u, true)),
                  },
                ],
              ),
      });
    buttons.push({
      text: tr('Добавить SSH-ключ', 'Add SSH key'),
      onPress: () =>
        setPrompt({
          title: tr(`SSH-ключ для ${u.name}`, `SSH key for ${u.name}`),
          placeholder: 'ssh-ed25519 AAAA… user@laptop',
          run: (v) => addUserKey(s, u, v),
        }),
    });
    if (u.uid !== 0)
      buttons.push({
        text: tr('Задать пароль', 'Set password'),
        onPress: () =>
          setPrompt({
            title: tr(`Новый пароль для ${u.name}`, `New password for ${u.name}`),
            placeholder: tr('пароль', 'password'),
            secure: true,
            run: (v) => setPassword(s, u, v),
          }),
      });
    if (!protectedUser) {
      buttons.push(
        u.expired
          ? {
              text: tr('Разблокировать', 'Unblock'),
              onPress: () => act(u.name, () => setBlocked(s, info, u, false)),
            }
          : {
              text: tr('Заблокировать', 'Block'),
              style: 'destructive',
              onPress: () =>
                Alert.alert(
                  tr(`Заблокировать ${u.name}?`, `Block ${u.name}?`),
                  tr(
                    'Войти не получится ни по паролю, ни по ключу. Текущие сессии завершатся, процессы пользователя будут остановлены. Файлы останутся.',
                    'Logging in won’t work with either a password or a key. Current sessions will end and the user’s processes will be stopped. Files stay.',
                  ),
                  [
                    { text: tr('Отмена', 'Cancel'), style: 'cancel' },
                    {
                      text: tr('Заблокировать', 'Block'),
                      style: 'destructive',
                      onPress: () => act(u.name, () => setBlocked(s, info, u, true)),
                    },
                  ],
                ),
            },
      );
      buttons.push({
        text: tr('Удалить', 'Delete'),
        style: 'destructive',
        onPress: () =>
          Alert.alert(
            tr(`Удалить ${u.name}?`, `Delete ${u.name}?`),
            tr(
              `Процессы пользователя будут остановлены. Папку ${u.home} можно оставить или удалить вместе с файлами — это не отменить.`,
              `The user’s processes will be stopped. You can keep the ${u.home} folder or delete it with all files — this can’t be undone.`,
            ),
            [
              { text: tr('Отмена', 'Cancel'), style: 'cancel' },
              {
                text: tr('Удалить, папку оставить', 'Delete, keep folder'),
                onPress: () => act(u.name, () => deleteUser(s, info, u, false)),
              },
              {
                text: tr('Удалить вместе с папкой', 'Delete with folder'),
                style: 'destructive',
                onPress: () => act(u.name, () => deleteUser(s, info, u, true)),
              },
            ],
          ),
      });
    }
    const sudoGroups = u.groups.filter((g) => ['sudo', 'wheel', 'admin'].includes(g));
    showSheet(
      u.name,
      [
        u.fullName,
        `UID ${u.uid} · ${u.home}`,
        `${tr('Оболочка', 'Shell')}: ${u.shell}`,
        u.sudo && u.uid !== 0
          ? `sudo: ${[
              ...sudoGroups.map((g) => tr(`группа ${g}`, `group ${g}`)),
              ...u.sudoFiles.map((f) => tr(`правило в ${f}`, `rule in ${f}`)),
            ].join(', ')}`
          : '',
        u.isMe
          ? tr(
              'Под ним входит приложение — блокировать и удалять нельзя.',
              'The app logs in as this user — it can’t be blocked or deleted.',
            )
          : '',
      ]
        .filter(Boolean)
        .join('\n'),
      buttons.map((b) => ({
        text: b.text,
        destructive: b.style === 'destructive',
        run: () => b.onPress?.(),
      })),
    );
  };

  const subtitle = (u: ServerUser) => {
    const parts: string[] = [];
    if (u.expired) parts.push(tr('заблокирован', 'blocked'));
    else if (!u.canLogin) parts.push(tr('без входа', 'no login'));
    else {
      const auth = [
        u.keys ? `${u.keys} ${pl(u.keys, 'ключ', 'ключа', 'ключей', 'key', 'keys')}` : '',
        u.passwordState === 'P' ? tr('пароль', 'password') : '',
        u.passwordState === 'NP' ? tr('пустой пароль!', 'empty password!') : '',
      ].filter(Boolean);
      parts.push(auth.length ? auth.join(' + ') : tr('нет ключей и пароля', 'no keys or password'));
    }
    const last = lastLoginDate(u.lastLogin);
    if (last) parts.push(tr(`входил ${ago(last, now)}`, `logged in ${ago(last, now)}`));
    else if (u.lastLoginKnown && u.canLogin && u.uid !== 0)
      parts.push(tr('ещё не входил', 'never logged in'));
    return parts.join(' · ');
  };

  return (
    <Screen refreshing={q.loading && !!info} onRefresh={q.refresh}>
      <ErrorText error={q.error} />
      {q.loading && !info && <ScreenSkeleton sections={[5]} />}
      {info && (
        <>
          <ListSection
            header={tr('Пользователи', 'Users')}
            footer={tr(
              'Люди и root; служебные учётные записи (www-data, mysql…) не показаны. Нажмите, чтобы дать sudo, добавить ключ, сменить пароль, заблокировать или удалить.',
              'People and root; service accounts (www-data, mysql…) aren’t shown. Tap to grant sudo, add a key, change the password, block or delete.',
            )}>
            {info.users.map((u) => (
              <ListRow
                key={u.name}
                icon={
                  u.uid === 0
                    ? { ios: 'crown.fill', android: 'shield_person', web: 'shield_person' }
                    : { ios: 'person.fill', android: 'person', web: 'person' }
                }
                iconColor={
                  u.expired ? '#C7C7CC' : u.uid === 0 ? '#FF9500' : u.sudo ? '#5856D6' : '#8E8E93'
                }
                title={`${u.name}${u.isMe ? tr(' · вы', ' · you') : ''}${u.sudo && u.uid !== 0 ? ' · sudo' : ''}`}
                titleColor={u.expired ? theme.textSecondary : undefined}
                subtitle={subtitle(u)}
                onPress={busy ? undefined : () => open(u)}
                right={busy === u.name ? <ActivityIndicator /> : undefined}
              />
            ))}
            <ListRow
              icon={{ ios: 'person.badge.plus', android: 'person_add', web: 'person_add' }}
              iconColor="#34C759"
              title={tr('Добавить пользователя', 'Add user')}
              titleColor={theme.accent}
              onPress={busy ? undefined : () => setAdding(true)}
            />
          </ListSection>
        </>
      )}

      {info && (
        <AddUserModal
          visible={adding}
          info={info}
          onClose={() => setAdding(false)}
          onDone={() => {
            setAdding(false);
            q.refresh();
          }}
          serverId={id}
        />
      )}
      <PromptModal
        prompt={prompt}
        onClose={() => setPrompt(null)}
        onDone={() => {
          setPrompt(null);
          q.refresh();
          if (Platform.OS !== 'web')
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
        }}
      />
    </Screen>
  );
}

function PromptModal({
  prompt,
  onClose,
  onDone,
}: {
  prompt: Prompt | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const theme = useTheme();
  const [value, setValue] = useState('');
  const [saving, setSaving] = useBusyState(false, 'PromptModal.saving');
  return (
    <Modal
      supportedOrientations={ALL_ORIENTATIONS}
      visible={!!prompt}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={saving ? () => {} : onClose}
      onShow={() => {
        if (!saving) setValue('');
      }}>
      <View style={[styles.sheet, { backgroundColor: theme.background }]}>
        <View style={styles.sheetHead}>
          <ThemedText style={[styles.title, styles.flex]}>{prompt?.title}</ThemedText>
          <Pressable onPress={onClose} disabled={saving} hitSlop={10}>
            <ThemedText style={[styles.link, { color: theme.accent }]}>
              {tr('Отмена', 'Cancel')}
            </ThemedText>
          </Pressable>
        </View>
        <TextInput
          value={value}
          onChangeText={setValue}
          placeholder={prompt?.placeholder}
          placeholderTextColor={theme.textSecondary}
          secureTextEntry={prompt?.secure}
          autoCapitalize="none"
          autoCorrect={false}
          multiline={!prompt?.secure}
          autoFocus
          textContentType={prompt?.secure ? 'newPassword' : 'none'}
          style={[
            styles.input,
            !prompt?.secure && styles.multi,
            { color: theme.text, backgroundColor: theme.backgroundElement },
          ]}
        />
        <Button
          title={tr('Сохранить', 'Save')}
          disabled={!value.trim() || saving}
          loading={saving}
          onPress={async () => {
            if (!prompt) return;
            setSaving(true);
            try {
              await prompt.run(prompt.secure ? value : value.trim());
              onDone();
            } catch (e) {
              Alert.alert(
                tr('Не получилось', 'That didn’t work'),
                e instanceof Error ? e.message : String(e),
              );
            } finally {
              setSaving(false);
            }
          }}
        />
      </View>
    </Modal>
  );
}

function AddUserModal({
  visible,
  info,
  serverId,
  onClose,
  onDone,
}: {
  visible: boolean;
  info: UsersInfo;
  serverId: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const theme = useTheme();
  const phoneKey = useDeviceKey().key;
  const [name, setName] = useState('');
  const [sudo, setSudoOn] = useState(false);
  const [usePhoneKey, setUsePhoneKey] = useState(true);
  const [key, setKey] = useState('');
  const [password, setPw] = useState('');
  const [saving, setSaving] = useBusyState(false, 'AddUserModal.saving');
  const problem = name
    ? nameProblem(
        name,
        info.users.map((u) => u.name),
      )
    : null;
  const keys = [usePhoneKey && phoneKey ? phoneKey.publicKey : '', key.trim()].filter(Boolean);
  const ok = !!name && !problem && (keys.length > 0 || password.length > 0);
  const input = [styles.input, { color: theme.text, backgroundColor: theme.backgroundElement }];

  const reset = () => {
    setName('');
    setSudoOn(false);
    setKey('');
    setPw('');
  };

  return (
    <Modal
      supportedOrientations={ALL_ORIENTATIONS}
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={saving ? () => {} : onClose}>
      <KeyboardAwareScrollView
        bottomOffset={24}
        style={{ backgroundColor: theme.background }}
        contentContainerStyle={styles.sheet}
        keyboardShouldPersistTaps="handled">
        <View style={styles.sheetHead}>
          <ThemedText style={[styles.title, styles.flex]}>
            {tr('Новый пользователь', 'New user')}
          </ThemedText>
          <Pressable onPress={onClose} disabled={saving} hitSlop={10}>
            <ThemedText style={[styles.link, { color: theme.accent }]}>
              {tr('Отмена', 'Cancel')}
            </ThemedText>
          </Pressable>
        </View>

        <ThemedText style={styles.label}>{tr('Имя', 'Name')}</ThemedText>
        <TextInput
          value={name}
          onChangeText={(t) => setName(t.toLowerCase().replace(/\s/g, ''))}
          placeholder="deploy"
          placeholderTextColor={theme.textSecondary}
          autoCapitalize="none"
          autoCorrect={false}
          style={input}
        />
        {problem && (
          <ThemedText style={[styles.small, { color: theme.danger }]}>{problem}</ThemedText>
        )}

        <View style={styles.switchRow}>
          <View style={styles.flex}>
            <ThemedText style={styles.body}>{tr('Права sudo', 'sudo rights')}</ThemedText>
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              {info.sudoGroup
                ? info.escalation === 'doas'
                  ? tr(
                      `группа ${info.sudoGroup} (doas); без пароля — doas тоже без пароля`,
                      `${info.sudoGroup} group (doas); with no password, doas needs no password either`,
                    )
                  : tr(
                      `группа ${info.sudoGroup}; без пароля — sudo тоже без пароля`,
                      `${info.sudoGroup} group; with no password, sudo needs no password either`,
                    )
                : tr('на сервере нет группы sudo/wheel', 'the server has no sudo/wheel group')}
            </ThemedText>
          </View>
          <Switch value={sudo} onValueChange={setSudoOn} disabled={!info.sudoGroup} />
        </View>

        <ThemedText style={styles.label}>{tr('Вход по SSH-ключу', 'SSH key login')}</ThemedText>
        {phoneKey && (
          <View style={styles.switchRow}>
            <View style={styles.flex}>
              <ThemedText style={styles.body}>
                {tr('Ключ этого телефона', 'This phone’s key')}
              </ThemedText>
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                {tr(
                  'чтобы приложение тоже могло входить под ним',
                  'so the app can log in as this user too',
                )}
              </ThemedText>
            </View>
            <Switch value={usePhoneKey} onValueChange={setUsePhoneKey} />
          </View>
        )}
        <TextInput
          value={key}
          onChangeText={setKey}
          placeholder={tr(
            'Публичный ключ: ssh-ed25519 AAAA… (необязательно)',
            'Public key: ssh-ed25519 AAAA… (optional)',
          )}
          placeholderTextColor={theme.textSecondary}
          autoCapitalize="none"
          autoCorrect={false}
          multiline
          style={[...input, styles.multi]}
        />

        <ThemedText style={styles.label}>{tr('Пароль', 'Password')}</ThemedText>
        <TextInput
          value={password}
          onChangeText={setPw}
          placeholder={
            keys.length
              ? tr(
                  'необязательно — без пароля только по ключу',
                  'optional — without one, key login only',
                )
              : tr('пароль', 'password')
          }
          placeholderTextColor={theme.textSecondary}
          secureTextEntry
          textContentType="newPassword"
          autoCapitalize="none"
          style={input}
        />

        <Button
          title={tr('Создать', 'Create')}
          disabled={!ok || saving}
          loading={saving}
          onPress={async () => {
            const s = getServer(serverId);
            if (!s) return;
            setSaving(true);
            try {
              await addUser(s, info, { name, sudo, keys, password: password || undefined });
              reset();
              onDone();
            } catch (e) {
              Alert.alert(
                tr('Не создан', 'Not created'),
                e instanceof Error ? e.message : String(e),
              );
            } finally {
              setSaving(false);
            }
          }}
        />
        <View style={styles.hint}>
          <SymbolView
            name={{ ios: 'info.circle', android: 'info', web: 'info' }}
            size={14}
            tintColor={theme.textSecondary}
          />
          <ThemedText style={[styles.small, styles.flex, { color: theme.textSecondary }]}>
            {tr(
              `Создаётся домашняя папка /home/${name || '…'} с оболочкой bash. Пароль передаётся по SSH и нигде в приложении не сохраняется.`,
              `A home folder /home/${name || '…'} is created with the bash shell. The password is sent over SSH and isn’t stored anywhere in the app.`,
            )}
          </ThemedText>
        </View>
      </KeyboardAwareScrollView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  loader: { marginTop: 40 },
  sheet: { flexGrow: 1, padding: 20, gap: 10 },
  sheetHead: { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 4 },
  title: { fontSize: 18, lineHeight: 23, fontWeight: '700' },
  label: { fontSize: 15, lineHeight: 20, fontWeight: '600', marginTop: 8 },
  body: { fontSize: 16, lineHeight: 21 },
  small: { fontSize: 13, lineHeight: 18 },
  link: { fontSize: 16, lineHeight: 21, fontWeight: '600' },
  input: { borderRadius: 10, paddingHorizontal: 12, paddingVertical: 11, fontSize: 16 },
  multi: { minHeight: 80, textAlignVertical: 'top', fontSize: 13 },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  hint: { flexDirection: 'row', gap: 6, alignItems: 'flex-start' },
});
