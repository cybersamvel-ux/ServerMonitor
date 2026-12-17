import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { router, useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import { Alert, Platform, Pressable, StyleSheet, TextInput, View } from 'react-native';

import { Button } from '@/components/button';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { useTheme } from '@/hooks/use-theme';
import { logAction } from '@/lib/action-log';
import { refreshServer } from '@/lib/monitor';
import { updateServer, useServer } from '@/lib/servers';
import { closeServer } from '@/lib/ssh/connection-manager';
import { locale, tr } from '@/lib/i18n';
import { isWindows, platformOf } from '@/lib/platform';

/** ssh-ed25519 → ed25519; the file name part of /etc/ssh/ssh_host_<x>_key.pub. */
function keyFile(algorithm: string) {
  if (/ed25519/i.test(algorithm)) return 'ed25519';
  if (/ecdsa/i.test(algorithm)) return 'ecdsa';
  if (/rsa/i.test(algorithm)) return 'rsa';
  return '*';
}

function keyLabel(algorithm: string | undefined) {
  if (!algorithm) return '';
  if (/ed25519/i.test(algorithm)) return 'ED25519';
  if (/ecdsa/i.test(algorithm)) return 'ECDSA';
  if (/rsa/i.test(algorithm)) return 'RSA';
  return algorithm;
}

/** Pulls "SHA256:…" out of whatever was pasted (a whole ssh-keygen line is fine). */
function extractFingerprint(text: string) {
  const m = text.match(/SHA256:[A-Za-z0-9+/=]+/);
  return m ? m[0].replace(/=+$/, '') : null;
}

export default function HostKeyScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const server = useServer(id);
  const theme = useTheme();
  const [pasted, setPasted] = useState('');

  const mismatch = server?.hostKeyMismatch;
  if (!server || !mismatch) {
    return (
      <Screen>
        <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
          <View style={styles.row}>
            <SymbolView
              name={{
                ios: 'checkmark.shield.fill',
                android: 'verified_user',
                web: 'verified_user',
              }}
              size={28}
              tintColor={theme.success}
            />
            <View style={styles.flex}>
              <ThemedText style={styles.title}>
                {tr('Ключ сервера в порядке', 'Host key is OK')}
              </ThemedText>
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                {server?.hostKeyFingerprint ??
                  tr(
                    'Приложение запомнит ключ при первом подключении.',
                    'The app will remember the key on first connection.',
                  )}
              </ThemedText>
            </View>
          </View>
        </View>
      </Screen>
    );
  }

  const file = keyFile(mismatch.algorithm);
  // Run by the user in the hosting console; Windows keeps host keys in %ProgramData%\ssh.
  const command = isWindows(platformOf(server))
    ? `ssh-keygen -lf %ProgramData%\\ssh\\ssh_host_${file}_key.pub`
    : `ssh-keygen -lf /etc/ssh/ssh_host_${file}_key.pub`;
  const typed = extractFingerprint(pasted);
  const verdict = !pasted.trim()
    ? null
    : !typed
      ? 'bad-format'
      : typed === mismatch.fingerprint.replace(/=+$/, '')
        ? 'match'
        : typed === server.hostKeyFingerprint?.replace(/=+$/, '')
          ? 'old'
          : 'differs';
  const sameType =
    !server.hostKeyAlgorithm || keyFile(server.hostKeyAlgorithm) === keyFile(mismatch.algorithm);

  const copy = (text: string) => {
    Clipboard.setStringAsync(text).catch(() => {});
    if (Platform.OS !== 'web') Haptics.selectionAsync().catch(() => {});
  };

  const trust = () => {
    Alert.alert(
      tr('Доверять новому ключу?', 'Trust the new key?'),
      verdict === 'match'
        ? tr(
            'Отпечаток совпал с тем, что показывает сам сервер. Приложение запомнит новый ключ и снова подключится.',
            'The fingerprint matches what the server itself shows. The app will remember the new key and reconnect.',
          )
        : tr(
            'Вы не сверили отпечаток. Делайте это, только если точно знаете, что сервер переустанавливали или меняли его SSH-ключи. Если это подмена, вы передадите ей пароль или доступ к серверу.',
            'You haven’t verified the fingerprint. Do this only if you’re sure the server was reinstalled or its SSH keys were changed. If it’s an impostor, you’ll hand it your password or server access.',
          ),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        {
          text: tr('Доверять', 'Trust'),
          style: verdict === 'match' ? 'default' : 'destructive',
          onPress: () => {
            logAction(server, tr('Принят новый ключ сервера', 'New host key accepted'), {
              detail: `${server.hostKeyFingerprint ?? '—'} → ${mismatch.fingerprint}${verdict === 'match' ? tr(' (сверен)', ' (verified)') : tr(' (без сверки)', ' (not verified)')}`,
            });
            updateServer(server.id, {
              hostKeyFingerprint: mismatch.fingerprint,
              hostKeyAlgorithm: mismatch.algorithm,
              hostKeyMismatch: undefined,
            });
            closeServer(server.id);
            refreshServer(server.id).catch(() => {});
            if (Platform.OS !== 'web')
              Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
            router.back();
          },
        },
      ],
    );
  };

  return (
    <Screen>
      {/* What happened */}
      <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
        <View style={styles.row}>
          <SymbolView
            name={{ ios: 'exclamationmark.shield.fill', android: 'gpp_bad', web: 'gpp_bad' }}
            size={32}
            tintColor={theme.danger}
          />
          <View style={styles.flex}>
            <ThemedText style={styles.title}>
              {tr('Ключ сервера изменился', 'Host key changed')}
            </ThemedText>
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              {`${server.name} · ${tr('замечено', 'seen')} ${new Date(mismatch.seenAt).toLocaleString(locale, { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })}`}
            </ThemedText>
          </View>
        </View>
        <ThemedText style={styles.body}>
          {tr(
            `Сервер по адресу ${server.host} представился другим ключом, чем раньше. Приложение не подключается к нему и не отправляет ни пароль, ни ключ.`,
            `The server at ${server.host} presented a different key than before. The app doesn’t connect to it and sends neither a password nor a key.`,
          )}
        </ThemedText>
        <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
          {tr(
            'Так бывает после переустановки системы, смены сервера за тем же адресом или IP у провайдера. Реже — это подмена (атака «человек посередине»).',
            'This happens after an OS reinstall, or when the provider puts another server behind the same address or IP. Less often, it’s an impostor (a man-in-the-middle attack).',
          )}
        </ThemedText>
      </View>

      {/* Old vs new */}
      <View style={[styles.list, { backgroundColor: theme.backgroundElement }]}>
        <FpRow
          label={`${tr('Был', 'Before')}${server.hostKeyAlgorithm ? ` · ${keyLabel(server.hostKeyAlgorithm)}` : ''}`}
          value={server.hostKeyFingerprint ?? '—'}
          onCopy={() => server.hostKeyFingerprint && copy(server.hostKeyFingerprint)}
        />
        <FpRow
          label={`${tr('Сейчас', 'Now')} · ${keyLabel(mismatch.algorithm)}`}
          value={mismatch.fingerprint}
          tone={theme.danger}
          onCopy={() => copy(mismatch.fingerprint)}
          line
        />
      </View>
      {!sameType && (
        <ThemedText style={[styles.small, styles.pad, { color: theme.textSecondary }]}>
          {tr(
            `Сменился и тип ключа (${keyLabel(server.hostKeyAlgorithm)} → ${keyLabel(mismatch.algorithm)}). Так бывает после обновления OpenSSH — но сверить всё равно стоит.`,
            `The key type changed too (${keyLabel(server.hostKeyAlgorithm)} → ${keyLabel(mismatch.algorithm)}). This happens after an OpenSSH update — but it’s still worth checking.`,
          )}
        </ThemedText>
      )}

      {/* How to check */}
      <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
        <ThemedText style={styles.label}>{tr('Как проверить', 'How to check')}</ThemedText>
        <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
          {tr(
            'Откройте консоль сервера в панели хостинга (VNC / Web-консоль — она не зависит от SSH) и выполните:',
            'Open the server console in your hosting panel (VNC / web console — it doesn’t depend on SSH) and run:',
          )}
        </ThemedText>
        <Pressable
          onPress={() => copy(command)}
          style={({ pressed }) => [
            styles.code,
            { backgroundColor: theme.background },
            pressed && { opacity: 0.6 },
          ]}>
          <ThemedText style={styles.mono} selectable>
            {command}
          </ThemedText>
          <SymbolView
            name={{ ios: 'doc.on.doc', android: 'content_copy', web: 'content_copy' }}
            size={16}
            tintColor={theme.accent}
          />
        </Pressable>
        <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
          {tr(
            'Вставьте сюда то, что она выведет, — приложение сравнит само:',
            'Paste what it prints here — the app will compare it:',
          )}
        </ThemedText>
        <TextInput
          value={pasted}
          onChangeText={setPasted}
          placeholder="256 SHA256:… root@server (ED25519)"
          placeholderTextColor={theme.textSecondary}
          autoCapitalize="none"
          autoCorrect={false}
          multiline
          style={[styles.input, { color: theme.text, backgroundColor: theme.background }]}
        />
        {verdict && (
          <View style={styles.row}>
            <SymbolView
              name={
                verdict === 'match'
                  ? { ios: 'checkmark.circle.fill', android: 'check_circle', web: 'check_circle' }
                  : { ios: 'xmark.octagon.fill', android: 'dangerous', web: 'dangerous' }
              }
              size={20}
              tintColor={verdict === 'match' ? theme.success : theme.danger}
            />
            <ThemedText
              style={[
                styles.small,
                styles.flex,
                { color: verdict === 'match' ? theme.success : theme.danger },
              ]}>
              {verdict === 'match'
                ? tr(
                    'Совпадает — это действительно ваш сервер, ключ сменился законно.',
                    'It matches — this really is your server, and the key changed legitimately.',
                  )
                : verdict === 'bad-format'
                  ? tr(
                      'Не вижу отпечатка SHA256:… в тексте.',
                      'No SHA256:… fingerprint found in the text.',
                    )
                  : verdict === 'old'
                    ? tr(
                        'Сервер показывает старый ключ, а по сети отвечает другой. Похоже на подмену — не подключайтесь и проверьте адрес.',
                        'The server shows the old key, but a different one answers over the network. Looks like an impostor — don’t connect, and check the address.',
                      )
                    : tr(
                        'Не совпадает. Если тип ключа тот же, похоже на подмену — не подключайтесь.',
                        'It doesn’t match. If the key type is the same, it looks like an impostor — don’t connect.',
                      )}
            </ThemedText>
          </View>
        )}
      </View>

      <Button
        title={
          verdict === 'match'
            ? tr('Доверять новому ключу', 'Trust New Key')
            : tr('Доверять без проверки…', 'Trust Without Checking…')
        }
        variant={verdict === 'match' ? 'primary' : 'danger'}
        disabled={verdict === 'old' || verdict === 'differs'}
        onPress={trust}
      />
      <Button
        title={tr('Не подключаться', 'Don’t Connect')}
        variant="secondary"
        onPress={() => router.back()}
      />
      <ThemedText style={[styles.small, styles.pad, styles.center, { color: theme.textSecondary }]}>
        {tr(
          'Пока вы не решите, приложение не подключается к этому серверу и не отправляет ему данные.',
          'Until you decide, the app won’t connect to this server or send it any data.',
        )}
      </ThemedText>
    </Screen>
  );
}

function FpRow({
  label,
  value,
  tone,
  line,
  onCopy,
}: {
  label: string;
  value: string;
  tone?: string;
  line?: boolean;
  onCopy: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onLongPress={onCopy}
      style={({ pressed }) => [
        styles.fpRow,
        line && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.border },
        pressed && { backgroundColor: theme.backgroundSelected },
      ]}>
      <ThemedText style={[styles.small, { color: theme.textSecondary }]}>{label}</ThemedText>
      <ThemedText style={[styles.mono, tone ? { color: tone } : null]} selectable>
        {value}
      </ThemedText>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  center: { textAlign: 'center' },
  pad: { paddingHorizontal: 16 },
  card: { borderRadius: 16, padding: 16, gap: 10 },
  list: { borderRadius: 16, overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  title: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  label: { fontSize: 16, lineHeight: 21, fontWeight: '600' },
  body: { fontSize: 15, lineHeight: 20 },
  small: { fontSize: 13, lineHeight: 18 },
  mono: {
    fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }),
    fontSize: 13,
    lineHeight: 18,
  },
  fpRow: { paddingHorizontal: 16, paddingVertical: 12, gap: 4 },
  code: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  input: {
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    minHeight: 60,
    fontSize: 14,
  },
});
