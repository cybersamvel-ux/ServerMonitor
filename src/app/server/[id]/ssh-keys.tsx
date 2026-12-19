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
import { ScreenSkeleton } from '@/components/skeleton';
import { useTheme } from '@/hooks/use-theme';
import { withAccess } from '@/lib/access-guard';
import { logAction } from '@/lib/action-log';
import { runShell } from '@/lib/agent';
import {
  TYPE_LABEL,
  appendKeyCommandFor,
  keysFileLabel,
  blobOf,
  parseKeyLine,
  parseRead,
  readKeysCommand,
  revokeKeyCommandFor,
  type AuthorizedKey,
} from '@/lib/authorized-keys';
import { installDeviceKey, loadDeviceKey, useDeviceKey } from '@/lib/device-key';
import { loadSecret } from '@/lib/secrets';
import { getServer, updateServer, useServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { usePlatformReady } from '@/lib/platform-ready';
import { pl, tr } from '@/lib/i18n';
import { useBusyState } from '@/lib/refresh-tracker';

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

const parseKeys = (r: { stdout: string }) => parseRead(r.stdout);

export default function SshKeysScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const server = useServer(id);
  const theme = useTheme();
  const { key: phoneKey } = useDeviceKey();
  const { platform, ready } = usePlatformReady(id);
  const q = useShellQuery(id, ready ? readKeysCommand(platform) : null, parseKeys);
  const file = keysFileLabel(platform, q.data?.file);
  const [loginBlob, setLoginBlob] = useState<string | null | undefined>(undefined);
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');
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
      const go = () => runShell(s, command);
      // Which key the app uses is not always known: a new login tells.
      const r = await (label === 'add' ? go() : withAccess(s, go, { soft: true }));
      if (!r.stdout.includes('__KEY_OK__')) {
        const err = new Error((r.stderr || r.stdout).trim().split('\n').slice(-2).join('\n'));
        logAction(
          s,
          label === 'add'
            ? tr('SSH-ключ добавлен', 'SSH key added')
            : tr('SSH-ключ удалён', 'SSH key removed'),
          {
            error: err,
          },
        );
        throw err;
      }
      logAction(
        s,
        label === 'add'
          ? tr('SSH-ключ добавлен', 'SSH key added')
          : tr('SSH-ключ удалён', 'SSH key removed'),
      );
      done();
      return true;
    } catch (e) {
      Alert.alert(
        tr('Не получилось', 'That didn’t work'),
        e instanceof Error ? e.message : String(e),
      );
      return false;
    } finally {
      setBusy(null);
      q.refresh();
    }
  };

  const addPasted = async () => {
    if (!pasted) return;
    if (await runOnServer('add', appendKeyCommandFor(platform, pasted.line))) {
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
      Alert.alert(
        tr('Не получилось', 'That didn’t work'),
        e instanceof Error ? e.message : String(e),
      );
    } finally {
      setBusy(null);
      q.refresh();
    }
  };

  const revoke = (k: AuthorizedKey) => {
    if (loginBlob && k.blob === loginBlob) {
      Alert.alert(
        tr('Этот ключ нельзя отозвать', 'This key can’t be revoked'),
        tr(
          'По нему приложение сейчас входит на сервер. Сначала переключите вход на пароль или другой ключ: «Изменить» → Вход.',
          'The app uses it to log in to the server right now. First switch login to a password or another key: Edit → Login.',
        ),
      );
      return;
    }
    const isPhone = k.blob === phoneBlob;
    const left = keys.length - 1;
    Alert.alert(
      tr('Отозвать ключ?', 'Revoke key?'),
      [
        tr(
          `«${k.comment || TYPE_LABEL[k.type] || k.type}» больше не сможет входить на сервер как ${q.data?.user || server?.username}.`,
          `“${k.comment || TYPE_LABEL[k.type] || k.type}” will no longer be able to log in to the server as ${q.data?.user || server?.username}.`,
        ),
        left === 0
          ? tr(
              'Это последний ключ: входить можно будет только по паролю.',
              'This is the last key: only password login will be left.',
            )
          : '',
        tr(
          `Копия файла сохранится в ${file}.servermonitor.bak.`,
          `A copy of the file is saved to ${file}.servermonitor.bak.`,
        ),
      ]
        .filter(Boolean)
        .join('\n\n'),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        {
          text: tr('Отозвать', 'Revoke'),
          style: 'destructive',
          onPress: async () => {
            if ((await runOnServer(k.blob, revokeKeyCommandFor(platform, k.blob))) && isPhone) {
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
          options: [
            tr('Скопировать публичный ключ', 'Copy Public Key'),
            tr('Отозвать', 'Revoke'),
            tr('Отмена', 'Cancel'),
          ],
          destructiveButtonIndex: 1,
          cancelButtonIndex: 2,
        },
        (i) => (i === 0 ? copy() : i === 1 ? revoke(k) : undefined),
      );
    } else {
      Alert.alert(k.comment || k.type, k.fingerprint, [
        { text: tr('Скопировать', 'Copy'), onPress: copy },
        { text: tr('Отозвать', 'Revoke'), style: 'destructive', onPress: () => revoke(k) },
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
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
              {q.data
                ? `${keys.length} ${plural(keys.length)}`
                : tr('Ключи для входа', 'Login keys')}
            </ThemedText>
            <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
              {`${tr('пользователь', 'user')} ${q.data?.user || server?.username || ''} · ${file}`}
            </ThemedText>
          </View>
        </View>
        <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
          {tr(
            'Новые ключи дописываются в конец файла, существующие не меняются. При отзыве удаляется только выбранный ключ.',
            'New keys are appended to the end of the file; existing ones aren’t changed. Revoking removes only the chosen key.',
          )}
        </ThemedText>
      </View>

      <ErrorText error={q.error} />
      {q.loading && !q.data && <ScreenSkeleton sections={[4]} />}

      {q.data && (
        <>
          <View style={[styles.list, { backgroundColor: theme.backgroundElement }]}>
            {keys.length === 0 && (
              <View style={styles.row}>
                <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                  {tr('Ключей нет — вход только по паролю.', 'No keys — password login only.')}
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
                        {k.comment || tr('без подписи', 'no label')}
                      </ThemedText>
                      {isPhone && (
                        <Badge text={tr('этот телефон', 'this phone')} color={theme.accent} />
                      )}
                      {isLogin && (
                        <Badge text={tr('вход приложения', 'app login')} color={theme.success} />
                      )}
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
                        {tr('с ограничениями', 'restricted')}: {k.options}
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
                    {phoneKey
                      ? tr('Добавить ключ этого телефона', 'Add This Phone’s Key')
                      : tr('Создать и добавить ключ телефона', 'Create and Add Phone Key')}
                  </ThemedText>
                )}
              </Pressable>
            )}
            {adding ? (
              <>
                <ThemedText style={styles.label}>{tr('Публичный ключ', 'Public key')}</ThemedText>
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
                      ? tr(
                          'Это приватный ключ. Нужен публичный — строка из файла .pub.',
                          'This is a private key. You need the public one — the line from the .pub file.',
                        )
                      : !pasted
                        ? tr(
                            'Не похоже на публичный ключ: ожидается строка вида «ssh-ed25519 AAAA… подпись».',
                            'Doesn’t look like a public key: expected a line like “ssh-ed25519 AAAA… label”.',
                          )
                        : duplicate
                          ? tr(
                              'Этот ключ уже есть на сервере.',
                              'This key is already on the server.',
                            )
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
                    <ThemedText style={styles.secondaryText}>{tr('Отмена', 'Cancel')}</ThemedText>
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
                        {tr('Добавить на сервер', 'Add to Server')}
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
                  {tr('Добавить другой ключ', 'Add another key')}
                </ThemedText>
              </Pressable>
            )}
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              {tr(
                'Например, ключ ноутбука или коллеги: вставьте строку из файла ~/.ssh/id_ed25519.pub.',
                'For example, a laptop’s or a colleague’s key: paste the line from ~/.ssh/id_ed25519.pub.',
              )}
            </ThemedText>
          </View>
        </>
      )}
    </Screen>
  );
}

function plural(n: number) {
  return pl(n, 'ключ', 'ключа', 'ключей', 'key', 'keys');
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
