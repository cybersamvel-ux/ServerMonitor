import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  StyleSheet,
  Switch,
  TextInput,
  View,
} from 'react-native';

import { Button } from '@/components/button';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { refreshServer } from '@/lib/monitor';
import { getServer, useServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import {
  PORT_INFO_COMMAND,
  changeSshPort,
  parsePortInfo,
  portWarning,
  randomPort,
  validPort,
} from '@/lib/ssh-port';

const parse = (r: { stdout: string }) => parsePortInfo(r.stdout);
const FW_LABEL = { ufw: 'ufw', firewalld: 'firewalld', iptables: 'iptables', none: '' } as const;

export default function SshPortScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const server = useServer(id);
  const theme = useTheme();
  const q = useShellQuery(id, PORT_INFO_COMMAND, parse, { root: true });
  const [input, setInput] = useState(() => String(randomPort()));
  const [closeOld, setCloseOld] = useState(true);
  const [progress, setProgress] = useState<string | null>(null);
  const [result, setResult] = useState<{ port: number; warning: string | null } | null>(null);

  const info = q.data;
  const port = Number(input);
  const valid = validPort(port) && /^\d+$/.test(input.trim());
  const same = !!info && info.ports.length === 1 && info.ports[0] === port;
  const warning = valid ? portWarning(port) : null;
  const sshCmd = server ? `ssh -p ${result?.port ?? port} ${server.username}@${server.host}` : '';

  const start = () => {
    if (!info || !valid || same) return;
    Alert.alert(
      `Перевести SSH на порт ${port}?`,
      [
        `Сначала SSH начнёт слушать порт ${port} рядом с ${info.ports.join(', ')}${info.firewall !== 'none' ? ` (он откроется в ${FW_LABEL[info.firewall]})` : ''}, и приложение проверит вход на него. Только если вход прошёл, старый порт закроется. При ошибке всё вернётся как было.`,
        'Текущее подключение не прервётся. Другие программы и компьютеры, которые заходят по SSH, нужно будет перенастроить на новый порт.',
      ].join('\n\n'),
      [
        { text: 'Отмена', style: 'cancel' },
        { text: 'Перевести', onPress: run },
      ],
    );
  };

  const run = async () => {
    const s = getServer(id);
    if (!s) return;
    setResult(null);
    setProgress('Начинаю…');
    try {
      const r = await changeSshPort(s, port, { closeOld }, setProgress);
      setResult({ port, warning: r.warning });
      if (Platform.OS !== 'web')
        Haptics.notificationAsync(
          r.warning
            ? Haptics.NotificationFeedbackType.Warning
            : Haptics.NotificationFeedbackType.Success,
        ).catch(() => {});
      refreshServer(id).catch(() => {});
    } catch (e) {
      if (Platform.OS !== 'web')
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => {});
      Alert.alert('Порт не изменён', e instanceof Error ? e.message : String(e));
    } finally {
      setProgress(null);
      q.refresh();
    }
  };

  return (
    <Screen refreshing={false} onRefresh={q.refresh}>
      <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
        <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
          Боты стучатся в основном на порт 22. Нестандартный порт не заменяет вход по ключу, но
          убирает почти весь мусор из логов и попыток подбора.
        </ThemedText>
        <View style={styles.row}>
          <ThemedText style={styles.label}>Сейчас</ThemedText>
          {info ? (
            <ThemedText style={[styles.value, styles.num]}>{info.ports.join(', ')}</ThemedText>
          ) : (
            <ActivityIndicator />
          )}
        </View>
        {info && (
          <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
            {[
              info.firewall === 'none'
                ? 'файрвол не включён'
                : `файрвол: ${FW_LABEL[info.firewall]}`,
              info.socket ? 'SSH запускается через ssh.socket' : '',
              info.selinux ? 'SELinux включён' : '',
              info.fail2ban ? 'fail2ban перенастроится на новый порт' : '',
            ]
              .filter(Boolean)
              .join(' · ')}
          </ThemedText>
        )}
      </View>
      <ErrorText error={q.error} />

      {result ? (
        <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
          <View style={styles.rowStart}>
            <SymbolView
              name={
                result.warning
                  ? { ios: 'exclamationmark.triangle.fill', android: 'warning', web: 'warning' }
                  : { ios: 'checkmark.circle.fill', android: 'check_circle', web: 'check_circle' }
              }
              size={26}
              tintColor={result.warning ? theme.warning : theme.success}
            />
            <View style={styles.flex}>
              <ThemedText style={styles.title}>SSH работает на порту {result.port}</ThemedText>
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                {result.warning ?? 'Приложение уже подключается к новому порту.'}
              </ThemedText>
            </View>
          </View>
          <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
            С компьютера теперь заходите так (или укажите Port {result.port} в ~/.ssh/config):
          </ThemedText>
          <Pressable
            onPress={() => {
              Clipboard.setStringAsync(sshCmd).catch(() => {});
              if (Platform.OS !== 'web') Haptics.selectionAsync().catch(() => {});
            }}
            style={({ pressed }) => [
              styles.code,
              { backgroundColor: theme.background },
              pressed && { opacity: 0.6 },
            ]}>
            <ThemedText style={styles.mono}>{sshCmd}</ThemedText>
            <SymbolView
              name={{ ios: 'doc.on.doc', android: 'content_copy', web: 'content_copy' }}
              size={16}
              tintColor={theme.accent}
            />
          </Pressable>
          <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
            Если у хостинга есть свой файрвол (Security Group, Cloud Firewall), откройте там порт{' '}
            {result.port} и закройте старый.
          </ThemedText>
        </View>
      ) : (
        info && (
          <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
            <ThemedText style={styles.label}>Новый порт</ThemedText>
            <View style={styles.inputRow}>
              <TextInput
                value={input}
                onChangeText={(t) => setInput(t.replace(/\D/g, '').slice(0, 5))}
                keyboardType="number-pad"
                editable={!progress}
                style={[
                  styles.input,
                  styles.num,
                  { color: theme.text, backgroundColor: theme.background },
                ]}
              />
              <Pressable
                disabled={!!progress}
                onPress={() => setInput(String(randomPort()))}
                hitSlop={8}
                style={({ pressed }) => pressed && { opacity: 0.5 }}>
                <SymbolView
                  name={{ ios: 'dice.fill', android: 'casino', web: 'casino' }}
                  size={24}
                  tintColor={theme.accent}
                />
              </Pressable>
            </View>
            {(warning || same || (!valid && input)) && (
              <ThemedText style={[styles.small, { color: theme.warning }]}>
                {!valid ? 'Порт — число от 1 до 65535.' : same ? 'SSH уже на этом порту.' : warning}
              </ThemedText>
            )}
            <View style={[styles.switchRow, { borderTopColor: theme.border }]}>
              <View style={styles.flex}>
                <ThemedText style={styles.body}>Закрыть старый порт в файрволе</ThemedText>
                <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                  {info.firewall === 'none'
                    ? 'файрвол не включён — закрывать нечего'
                    : `правило для ${info.ports.join(', ')} удалится из ${FW_LABEL[info.firewall]}`}
                </ThemedText>
              </View>
              <Switch
                value={closeOld && info.firewall !== 'none'}
                disabled={info.firewall === 'none' || !!progress}
                onValueChange={setCloseOld}
              />
            </View>
          </View>
        )
      )}

      {progress && (
        <View style={[styles.card, styles.rowStart, { backgroundColor: theme.backgroundElement }]}>
          <ActivityIndicator />
          <ThemedText style={[styles.body, styles.flex]}>{progress}</ThemedText>
        </View>
      )}

      {info && !result && (
        <Button
          title={`Перевести SSH на ${valid ? port : '…'}`}
          onPress={start}
          loading={!!progress}
          disabled={!valid || same || !!progress}
        />
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  card: { borderRadius: 16, padding: 16, gap: 10 },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  rowStart: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  title: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  label: { fontSize: 16, lineHeight: 21, fontWeight: '600' },
  value: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  body: { fontSize: 15, lineHeight: 20 },
  small: { fontSize: 13, lineHeight: 18 },
  num: { fontVariant: ['tabular-nums'] },
  inputRow: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  input: { flex: 1, borderRadius: 10, paddingHorizontal: 12, height: 48, fontSize: 22 },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  mono: {
    flex: 1,
    fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }),
    fontSize: 13,
    lineHeight: 18,
  },
  code: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
});
