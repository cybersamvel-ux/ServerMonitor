import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useEffect, useState } from 'react';
import {
  ActionSheetIOS,
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';

import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { logAction } from '@/lib/action-log';
import { runShell } from '@/lib/agent';
import {
  READ_COMMAND,
  TYPE_LABEL,
  appendKeyCommand,
  blobOf,
  parseKeyLine,
  parseRead,
  revokeKeyCommand,
  type AuthorizedKey,
} from '@/lib/authorized-keys';
import { installDeviceKey, loadDeviceKey, useDeviceKey } from '@/lib/device-key';
import { loadSecret } from '@/lib/secrets';
import { getServer, updateServer, useServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';

const MONO = Platform.select({ ios: 'Menlo', default: 'monospace' });

/** Key body the app itself logs in with right now, or null for password login. */
async function currentLoginBlob(serverId: string): Promise<string | null> {
  const server = getServer(serverId);
  if (!server || server.authType !== 'key') return null;
  const secret = await loadSecret(serverId);
  if (secret?.deviceKey) {
    const k = await loadDeviceKey();
    return k ? blobOf(k.publicKey) : null;
  }
  if (!secret?.privateKey) return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const ssh = require('@osuki-dev/react-native-ssh') as {
      inspectPrivateKey(k: string, p?: string): { publicKey: string };
    };
    return blobOf(ssh.inspectPrivateKey(secret.privateKey, secret.passphrase).publicKey);
  } catch {
    return null;
  }
}

export default function SshKeysScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const server = useServer(id);
  const theme = useTheme();
  const { key: phoneKey } = useDeviceKey();
  const q = useShellQuery(id, READ_COMMAND, (r) => parseRead(r.stdout));
  const [loginBlob, setLoginBlob] = useState<string | null | undefined>(undefined);
  const [busy, setBusy] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [input, setInput] = useState('');

  useEffect(() => {
    currentLoginBlob(id).then(setLoginBlob, () => setLoginBlob(null));
  }, [id, server?.authType]);

  const keys = q.data?.keys ?? [];
  const phoneBlob = phoneKey ? blobOf(phoneKey.publicKey) : null;
  const phoneOnServer = !!phoneBlob && keys.some((k) => k.blob === phoneBlob);

  const pasted = parseKeyLine(input.replace(/\s*\n\s*/g, ' '));
  const looksPrivate = /PRIVATE KEY/.test(input);
  const duplicate = !!pasted && keys.some((k) => k.blob === pasted.blob);

  const done = () =>
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});

  const runOnServer = async (label: string, command: string) => {
    const s = getServer(id);
    if (!s) return false;
    setBusy(label);
    try {
      const r = await runShell(s, command);
      if (!r.stdout.includes('__KEY_OK__')) {
        const err = new Error((r.stderr || r.stdout).trim().split('\n').slice(-2).join('\n'));
        logAction(s, label === 'add' ? 'SSH-ключ добавлен' : 'SSH-ключ удалён', { error: err });
        throw err;
      }
      logAction(s, label === 'add' ? 'SSH-ключ добавлен' : 'SSH-ключ удалён');
      done();
      return true;
    } catch (e) {
      Alert.alert('Не получилось', e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setBusy(null);
      q.refresh();
    }
  };

  const addPasted = async () => {
    if (!pasted) return;
    if (await runOnServer('add', appendKeyCommand(pasted.line))) {
      setInput('');
      setAdding(false);
    }
  };

  const addPhoneKey = async () => {
    const s = getServer(id);
    if (!s) return;
    setBusy('phone');
    try {
      await installDeviceKey(s);
      done();
    } catch (e) {
      Alert.alert('Не получилось', e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
      q.refresh();
    }
  };

  const revoke = (k: AuthorizedKey) => {
    if (loginBlob && k.blob === loginBlob) {
      Alert.alert(
        'Этот ключ нельзя отозвать',
        'По нему приложение сейчас входит на сервер. Сначала переключите вход на пароль или другой ключ: «Изменить» → Вход.',
      );
      return;
    }
    const isPhone = k.blob === phoneBlob;
    const left = keys.length - 1;
    Alert.alert(
      'Отозвать ключ?',
      [
        `«${k.comment || TYPE_LABEL[k.type] || k.type}» больше не сможет входить на сервер как ${q.data?.user || server?.username}.`,
        left === 0 ? 'Это последний ключ: входить можно будет только по паролю.' : '',
        'Копия файла сохранится в ~/.ssh/authorized_keys.servermonitor.bak.',
      ]
        .filter(Boolean)
        .join('\n\n'),
      [
        { text: 'Отмена', style: 'cancel' },
        {
          text: 'Отозвать',
          style: 'destructive',
          onPress: async () => {
            if ((await runOnServer(k.blob, revokeKeyCommand(k.blob))) && isPhone) {
              updateServer(id, { deviceKeyInstalled: undefined });
            }
          },
        },
      ],
    );
  };

  const actions = (k: AuthorizedKey) => {
    const copy = async () => {
      await Clipboard.setStringAsync(k.line);
      done();
    };
    if (Platform.OS === 'ios') {
      ActionSheetIOS.showActionSheetWithOptions(
        {
          title: k.comment || TYPE_LABEL[k.type] || k.type,
          message: k.fingerprint,
          options: ['Скопировать публичный ключ', 'Отозвать', 'Отмена'],
          destructiveButtonIndex: 1,
          cancelButtonIndex: 2,
        },
        (i) => (i === 0 ? copy() : i === 1 ? revoke(k) : undefined),
      );
    } else {
      Alert.alert(k.comment || k.type, k.fingerprint, [
        { text: 'Скопировать', onPress: copy },
        { text: 'Отозвать', style: 'destructive', onPress: () => revoke(k) },
        { text: 'Отмена', style: 'cancel' },
      ]);
    }
  };

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
        <View style={styles.head}>
          <View style={[styles.icon, { backgroundColor: '#FF9500' }]}>
            <SymbolView
              name={{ ios: 'key.fill', android: 'key', web: 'key' }}
              size={20}
              tintColor="#fff"
            />
          </View>
          <View style={styles.flex}>
            <ThemedText style={styles.title}>
              {q.data ? `${keys.length} ${plural(keys.length)}` : 'Ключи для входа'}
            </ThemedText>
            <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
              {`пользователь ${q.data?.user || server?.username || ''} · ~/.ssh/authorized_keys`}
            </ThemedText>
          </View>
        </View>
        <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
          Новые ключи дописываются в конец файла, существующие не меняются. При отзыве удаляется
          только выбранный ключ.
        </ThemedText>
      </View>

      <ErrorText error={q.error} />
      {q.loading && !q.data && <ActivityIndicator style={styles.loader} />}

      {q.data && (
        <>
          <View style={[styles.list, { backgroundColor: theme.backgroundElement }]}>
            {keys.length === 0 && (
              <View style={styles.row}>
                <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                  Ключей нет — вход только по паролю.
                </ThemedText>
              </View>
            )}
            {keys.map((k, i) => {
              const isLogin = !!loginBlob && k.blob === loginBlob;
              const isPhone = k.blob === phoneBlob;
              return (
                <Pressable
                  key={k.blob}
                  disabled={!!busy}
                  onPress={() => actions(k)}
                  style={({ pressed }) => [
                    styles.row,
                    i > 0 && styles.rowLine,
                    { borderTopColor: theme.border },
                    pressed && { backgroundColor: theme.backgroundSelected },
                  ]}>
                  <View style={styles.flex}>
                    <View style={styles.nameRow}>
                      <ThemedText style={[styles.keyName, styles.shrink]} numberOfLines={1}>
                        {k.comment || 'без подписи'}
                      </ThemedText>
                      {isPhone && <Badge text="этот телефон" color={theme.accent} />}
                      {isLogin && <Badge text="вход приложения" color={theme.success} />}
                    </View>
                    <ThemedText
                      style={[styles.small, { color: theme.textSecondary, fontFamily: MONO }]}
                      numberOfLines={1}>
                      {`${TYPE_LABEL[k.type] ?? k.type} · ${k.fingerprint.replace('SHA256:', '').slice(0, 16)}…`}
                    </ThemedText>
                    {k.options && (
                      <ThemedText
                        style={[styles.small, { color: theme.warning }]}
                        numberOfLines={1}>
                        с ограничениями: {k.options}
                      </ThemedText>
                    )}
                  </View>
                  {busy === k.blob ? (
                    <ActivityIndicator />
                  ) : (
                    <SymbolView
                      name={{ ios: 'ellipsis', android: 'more_horiz', web: 'more_horiz' }}
                      size={16}
                      tintColor={theme.textSecondary}
                    />
                  )}
                </Pressable>
              );
            })}
          </View>

          {/* Add */}
          <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
            {!phoneOnServer && (
              <Pressable
                disabled={!!busy}
                onPress={addPhoneKey}
                style={({ pressed }) => [
                  styles.primary,
                  { backgroundColor: theme.accent, opacity: busy ? 0.5 : pressed ? 0.8 : 1 },
                ]}>
                {busy === 'phone' ? (
                  <ActivityIndicator color="#fff" />
                ) : (
                  <ThemedText style={styles.primaryText}>
                    {phoneKey ? 'Добавить ключ этого телефона' : 'Создать и добавить ключ телефона'}
                  </ThemedText>
                )}
              </Pressable>
            )}
            {adding ? (
              <>
                <ThemedText style={styles.label}>Публичный ключ</ThemedText>
                <TextInput
                  value={input}
                  onChangeText={setInput}
                  multiline
                  autoFocus
                  placeholder="ssh-ed25519 AAAA… user@laptop"
                  placeholderTextColor={theme.textSecondary}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={[
                    styles.input,
                    { backgroundColor: theme.backgroundSelected, color: theme.text },
                  ]}
                />
                {!!input.trim() && (
                  <ThemedText
                    style={[
                      styles.small,
                      { color: pasted && !duplicate ? theme.success : theme.warning },
                    ]}>
                    {looksPrivate
                      ? 'Это приватный ключ. Нужен публичный — строка из файла .pub.'
                      : !pasted
                        ? 'Не похоже на публичный ключ: ожидается строка вида «ssh-ed25519 AAAA… подпись».'
                        : duplicate
                          ? 'Этот ключ уже есть на сервере.'
                          : `${TYPE_LABEL[pasted.type] ?? pasted.type} · ${pasted.fingerprint}`}
                  </ThemedText>
                )}
                <View style={styles.buttons}>
                  <Pressable
                    onPress={() => {
                      setAdding(false);
                      setInput('');
                    }}
                    style={[styles.secondary, { backgroundColor: theme.backgroundSelected }]}>
                    <ThemedText style={styles.secondaryText}>Отмена</ThemedText>
                  </Pressable>
                  <Pressable
                    disabled={!pasted || duplicate || !!busy}
                    onPress={addPasted}
                    style={[
                      styles.secondary,
                      styles.flex,
                      {
                        backgroundColor: theme.accent,
                        opacity: !pasted || duplicate || busy ? 0.4 : 1,
                      },
                    ]}>
                    {busy === 'add' ? (
                      <ActivityIndicator color="#fff" />
                    ) : (
                      <ThemedText style={[styles.secondaryText, { color: '#fff' }]}>
                        Добавить на сервер
                      </ThemedText>
                    )}
                  </Pressable>
                </View>
              </>
            ) : (
              <Pressable
                disabled={!!busy}
                onPress={async () => {
                  setAdding(true);
                  const clip = await Clipboard.getStringAsync().catch(() => '');
                  if (parseKeyLine(clip.trim())) setInput(clip.trim());
                }}
                style={styles.addRow}>
                <SymbolView
                  name={{ ios: 'plus.circle.fill', android: 'add_circle', web: 'add_circle' }}
                  size={20}
                  tintColor={theme.accent}
                />
                <ThemedText style={[styles.addText, { color: theme.accent }]}>
                  Добавить другой ключ
                </ThemedText>
              </Pressable>
            )}
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              Например, ключ ноутбука или коллеги: вставьте строку из файла ~/.ssh/id_ed25519.pub.
            </ThemedText>
          </View>
        </>
      )}
    </Screen>
  );
}

function plural(n: number) {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return 'ключ';
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return 'ключа';
  return 'ключей';
}

function Badge({ text, color }: { text: string; color: string }) {
  return (
    <View style={[styles.badge, { backgroundColor: `${color}22` }]}>
      <ThemedText style={[styles.badgeText, { color }]}>{text}</ThemedText>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  shrink: { flexShrink: 1 },
  loader: { marginTop: 24 },
  card: { borderRadius: 16, padding: 16, gap: 12 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  icon: { width: 40, height: 40, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  title: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  sub: { fontSize: 13, lineHeight: 18 },
  small: { fontSize: 12, lineHeight: 16 },
  label: { fontSize: 14, lineHeight: 19, fontWeight: '600' },
  list: { borderRadius: 16, overflow: 'hidden' },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 56,
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  rowLine: { borderTopWidth: StyleSheet.hairlineWidth },
  nameRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  keyName: { fontSize: 16, lineHeight: 21, fontWeight: '500' },
  badge: { paddingHorizontal: 6, height: 18, borderRadius: 9, justifyContent: 'center' },
  badgeText: { fontSize: 10.5, lineHeight: 13, fontWeight: '600' },
  primary: { height: 46, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  primaryText: { color: '#fff', fontSize: 16, lineHeight: 21, fontWeight: '600' },
  addRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 4 },
  addText: { fontSize: 16, lineHeight: 21, fontWeight: '500' },
  input: {
    minHeight: 90,
    borderRadius: 10,
    padding: 10,
    fontSize: 13,
    fontFamily: MONO,
    textAlignVertical: 'top',
  },
  buttons: { flexDirection: 'row', gap: 8 },
  secondary: {
    height: 42,
    paddingHorizontal: 16,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryText: { fontSize: 15, lineHeight: 20, fontWeight: '600' },
});
