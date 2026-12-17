import * as Haptics from 'expo-haptics';
import { useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Modal,
  Platform,
  Pressable,
  ScrollView,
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
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';

const parse = (r: { stdout: string }) => parseUsers(r.stdout);

function ago(ms: number, now: number) {
  const d = Math.max(0, now - ms) / 1000;
  if (d < 3600) return `${Math.max(1, Math.round(d / 60))} мин назад`;
  if (d < 86400) return `${Math.round(d / 3600)} ч назад`;
  if (d < 86400 * 60) return `${Math.round(d / 86400)} д назад`;
  return new Date(ms).toLocaleDateString('ru-RU');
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
  const [busy, setBusy] = useState<string | null>(null);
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
      Alert.alert('Не получилось', e instanceof Error ? e.message : String(e));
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
        text: u.sudo ? 'Убрать sudo' : 'Дать sudo',
        onPress: () =>
          u.sudo
            ? act(u.name, () => setSudo(s, info, u, false))
            : Alert.alert(
                `Дать ${u.name} права sudo?`,
                'Пользователь сможет выполнять любые команды от имени root: менять настройки, ставить программы, видеть все файлы.',
                [
                  { text: 'Отмена', style: 'cancel' },
                  {
                    text: 'Дать sudo',
                    onPress: () => act(u.name, () => setSudo(s, info, u, true)),
                  },
                ],
              ),
      });
    buttons.push({
      text: 'Добавить SSH-ключ',
      onPress: () =>
        setPrompt({
          title: `SSH-ключ для ${u.name}`,
          placeholder: 'ssh-ed25519 AAAA… user@laptop',
          run: (v) => addUserKey(s, u, v),
        }),
    });
    if (u.uid !== 0)
      buttons.push({
        text: 'Задать пароль',
        onPress: () =>
          setPrompt({
            title: `Новый пароль для ${u.name}`,
            placeholder: 'пароль',
            secure: true,
            run: (v) => setPassword(s, u, v),
          }),
      });
    if (!protectedUser) {
      buttons.push(
        u.expired
          ? {
              text: 'Разблокировать',
              onPress: () => act(u.name, () => setBlocked(s, info, u, false)),
            }
          : {
              text: 'Заблокировать',
              style: 'destructive',
              onPress: () =>
                Alert.alert(
                  `Заблокировать ${u.name}?`,
                  'Войти не получится ни по паролю, ни по ключу. Текущие сессии завершатся, процессы пользователя будут остановлены. Файлы останутся.',
                  [
                    { text: 'Отмена', style: 'cancel' },
                    {
                      text: 'Заблокировать',
                      style: 'destructive',
                      onPress: () => act(u.name, () => setBlocked(s, info, u, true)),
                    },
                  ],
                ),
            },
      );
      buttons.push({
        text: 'Удалить',
        style: 'destructive',
        onPress: () =>
          Alert.alert(
            `Удалить ${u.name}?`,
            `Процессы пользователя будут остановлены. Папку ${u.home} можно оставить или удалить вместе с файлами — это не отменить.`,
            [
              { text: 'Отмена', style: 'cancel' },
              {
                text: 'Удалить, папку оставить',
                onPress: () => act(u.name, () => deleteUser(s, info, u, false)),
              },
              {
                text: 'Удалить вместе с папкой',
                style: 'destructive',
                onPress: () => act(u.name, () => deleteUser(s, info, u, true)),
              },
            ],
          ),
      });
    }
    buttons.push({ text: 'Отмена', style: 'cancel' });
    Alert.alert(
      u.name,
      [
        u.fullName,
        `UID ${u.uid} · ${u.home}`,
        `Оболочка: ${u.shell}`,
        u.isMe ? 'Под ним входит приложение — блокировать и удалять нельзя.' : '',
      ]
        .filter(Boolean)
        .join('\n'),
      buttons,
    );
  };

  const subtitle = (u: ServerUser) => {
    const parts: string[] = [];
    if (u.expired) parts.push('заблокирован');
    else if (!u.canLogin) parts.push('без входа');
    else {
      const auth = [
        u.keys ? `${u.keys} ${u.keys === 1 ? 'ключ' : u.keys < 5 ? 'ключа' : 'ключей'}` : '',
        u.passwordState === 'P' ? 'пароль' : '',
        u.passwordState === 'NP' ? 'пустой пароль!' : '',
      ].filter(Boolean);
      parts.push(auth.length ? auth.join(' + ') : 'нет ключей и пароля');
    }
    const last = lastLoginDate(u.lastLogin);
    if (last) parts.push(`входил ${ago(last, now)}`);
    else if (u.canLogin && u.uid !== 0) parts.push('ещё не входил');
    return parts.join(' · ');
  };

  return (
    <Screen refreshing={q.loading && !!info} onRefresh={q.refresh}>
      <ErrorText error={q.error} />
      {q.loading && !info && <ActivityIndicator style={styles.loader} />}
      {info && (
        <>
          <ListSection
            header="Пользователи"
            footer="Люди и root; служебные учётные записи (www-data, mysql…) не показаны. Нажмите, чтобы дать sudo, добавить ключ, сменить пароль, заблокировать или удалить.">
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
                title={`${u.name}${u.isMe ? ' · вы' : ''}${u.sudo && u.uid !== 0 ? ' · sudo' : ''}`}
                titleColor={u.expired ? theme.textSecondary : undefined}
                subtitle={subtitle(u)}
                onPress={busy ? undefined : () => open(u)}
                right={busy === u.name ? <ActivityIndicator /> : undefined}
              />
            ))}
            <ListRow
              icon={{ ios: 'person.badge.plus', android: 'person_add', web: 'person_add' }}
              iconColor="#34C759"
              title="Добавить пользователя"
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
  const [saving, setSaving] = useState(false);
  return (
    <Modal
      visible={!!prompt}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={onClose}
      onShow={() => setValue('')}>
      <View style={[styles.sheet, { backgroundColor: theme.background }]}>
        <View style={styles.sheetHead}>
          <ThemedText style={[styles.title, styles.flex]}>{prompt?.title}</ThemedText>
          <Pressable onPress={onClose} hitSlop={10}>
            <ThemedText style={[styles.link, { color: theme.accent }]}>Отмена</ThemedText>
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
          title="Сохранить"
          disabled={!value.trim() || saving}
          loading={saving}
          onPress={async () => {
            if (!prompt) return;
            setSaving(true);
            try {
              await prompt.run(prompt.secure ? value : value.trim());
              onDone();
            } catch (e) {
              Alert.alert('Не получилось', e instanceof Error ? e.message : String(e));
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
  const [saving, setSaving] = useState(false);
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
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={onClose}>
      <ScrollView
        style={{ backgroundColor: theme.background }}
        contentContainerStyle={styles.sheet}
        keyboardShouldPersistTaps="handled">
        <View style={styles.sheetHead}>
          <ThemedText style={[styles.title, styles.flex]}>Новый пользователь</ThemedText>
          <Pressable onPress={onClose} hitSlop={10}>
            <ThemedText style={[styles.link, { color: theme.accent }]}>Отмена</ThemedText>
          </Pressable>
        </View>

        <ThemedText style={styles.label}>Имя</ThemedText>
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
            <ThemedText style={styles.body}>Права sudo</ThemedText>
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              {info.sudoGroup
                ? `группа ${info.sudoGroup}; без пароля — sudo тоже без пароля`
                : 'на сервере нет группы sudo/wheel'}
            </ThemedText>
          </View>
          <Switch value={sudo} onValueChange={setSudoOn} disabled={!info.sudoGroup} />
        </View>

        <ThemedText style={styles.label}>Вход по SSH-ключу</ThemedText>
        {phoneKey && (
          <View style={styles.switchRow}>
            <View style={styles.flex}>
              <ThemedText style={styles.body}>Ключ этого телефона</ThemedText>
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                чтобы приложение тоже могло входить под ним
              </ThemedText>
            </View>
            <Switch value={usePhoneKey} onValueChange={setUsePhoneKey} />
          </View>
        )}
        <TextInput
          value={key}
          onChangeText={setKey}
          placeholder="Публичный ключ: ssh-ed25519 AAAA… (необязательно)"
          placeholderTextColor={theme.textSecondary}
          autoCapitalize="none"
          autoCorrect={false}
          multiline
          style={[...input, styles.multi]}
        />

        <ThemedText style={styles.label}>Пароль</ThemedText>
        <TextInput
          value={password}
          onChangeText={setPw}
          placeholder={keys.length ? 'необязательно — без пароля только по ключу' : 'пароль'}
          placeholderTextColor={theme.textSecondary}
          secureTextEntry
          textContentType="newPassword"
          autoCapitalize="none"
          style={input}
        />

        <Button
          title="Создать"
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
              Alert.alert('Не создан', e instanceof Error ? e.message : String(e));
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
            Создаётся домашняя папка /home/{name || '…'} с оболочкой bash. Пароль передаётся по SSH
            и нигде в приложении не сохраняется.
          </ThemedText>
        </View>
      </ScrollView>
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
