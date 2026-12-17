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
              <ThemedText style={styles.title}>Ключ сервера в порядке</ThemedText>
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                {server?.hostKeyFingerprint ?? 'Приложение запомнит ключ при первом подключении.'}
              </ThemedText>
            </View>
          </View>
        </View>
      </Screen>
    );
  }

  const file = keyFile(mismatch.algorithm);
  const command = `ssh-keygen -lf /etc/ssh/ssh_host_${file}_key.pub`;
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
      'Доверять новому ключу?',
      verdict === 'match'
        ? 'Отпечаток совпал с тем, что показывает сам сервер. Приложение запомнит новый ключ и снова подключится.'
        : 'Вы не сверили отпечаток. Делайте это, только если точно знаете, что сервер переустанавливали или меняли его SSH-ключи. Если это подмена, вы передадите ей пароль или доступ к серверу.',
      [
        { text: 'Отмена', style: 'cancel' },
        {
          text: 'Доверять',
          style: verdict === 'match' ? 'default' : 'destructive',
          onPress: () => {
            logAction(server, 'Принят новый ключ сервера', {
              detail: `${server.hostKeyFingerprint ?? '—'} → ${mismatch.fingerprint}${verdict === 'match' ? ' (сверен)' : ' (без сверки)'}`,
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
            <ThemedText style={styles.title}>Ключ сервера изменился</ThemedText>
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              {`${server.name} · замечено ${new Date(mismatch.seenAt).toLocaleString('ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })}`}
            </ThemedText>
          </View>
        </View>
        <ThemedText style={styles.body}>
          Сервер по адресу {server.host} представился другим ключом, чем раньше. Приложение не
          подключается к нему и не отправляет ни пароль, ни ключ.
        </ThemedText>
        <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
          Так бывает после переустановки системы, смены сервера за тем же адресом или IP у
          провайдера. Реже — это подмена (атака «человек посередине»).
        </ThemedText>
      </View>

      {/* Old vs new */}
      <View style={[styles.list, { backgroundColor: theme.backgroundElement }]}>
        <FpRow
          label={`Был${server.hostKeyAlgorithm ? ` · ${keyLabel(server.hostKeyAlgorithm)}` : ''}`}
          value={server.hostKeyFingerprint ?? '—'}
          onCopy={() => server.hostKeyFingerprint && copy(server.hostKeyFingerprint)}
        />
        <FpRow
          label={`Сейчас · ${keyLabel(mismatch.algorithm)}`}
          value={mismatch.fingerprint}
          tone={theme.danger}
          onCopy={() => copy(mismatch.fingerprint)}
          line
        />
      </View>
      {!sameType && (
        <ThemedText style={[styles.small, styles.pad, { color: theme.textSecondary }]}>
          Сменился и тип ключа ({keyLabel(server.hostKeyAlgorithm)} → {keyLabel(mismatch.algorithm)}
          ). Так бывает после обновления OpenSSH — но сверить всё равно стоит.
        </ThemedText>
      )}

      {/* How to check */}
      <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
        <ThemedText style={styles.label}>Как проверить</ThemedText>
        <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
          Откройте консоль сервера в панели хостинга (VNC / Web-консоль — она не зависит от SSH) и
          выполните:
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
          Вставьте сюда то, что она выведет, — приложение сравнит само:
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
                ? 'Совпадает — это действительно ваш сервер, ключ сменился законно.'
                : verdict === 'bad-format'
                  ? 'Не вижу отпечатка SHA256:… в тексте.'
                  : verdict === 'old'
                    ? 'Сервер показывает старый ключ, а по сети отвечает другой. Похоже на подмену — не подключайтесь и проверьте адрес.'
                    : 'Не совпадает. Если тип ключа тот же, похоже на подмену — не подключайтесь.'}
            </ThemedText>
          </View>
        )}
      </View>

      <Button
        title={verdict === 'match' ? 'Доверять новому ключу' : 'Доверять без проверки…'}
        variant={verdict === 'match' ? 'primary' : 'danger'}
        disabled={verdict === 'old' || verdict === 'differs'}
        onPress={trust}
      />
      <Button title="Не подключаться" variant="secondary" onPress={() => router.back()} />
      <ThemedText style={[styles.small, styles.pad, styles.center, { color: theme.textSecondary }]}>
        Пока вы не решите, приложение не подключается к этому серверу и не отправляет ему данные.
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
