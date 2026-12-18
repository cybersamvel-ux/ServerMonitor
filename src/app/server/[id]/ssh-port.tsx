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
import { Skeleton } from '@/components/skeleton';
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
import { tr } from '@/lib/i18n';
import { useBusyState } from '@/lib/refresh-tracker';

const parse = (r: { stdout: string }) => parsePortInfo(r.stdout);
const FW_LABEL = {
  ufw: 'ufw',
  firewalld: 'firewalld',
  iptables: 'iptables',
  pf: 'pf',
  ipfw: 'ipfw',
  none: '',
} as const;
/** The app opens/closes ports only in these; pf/ipfw (FreeBSD) are left to the admin. */
const managed = (fw: string) => fw === 'ufw' || fw === 'firewalld' || fw === 'iptables';

export default function SshPortScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const server = useServer(id);
  const theme = useTheme();
  const q = useShellQuery(id, PORT_INFO_COMMAND, parse, { root: true });
  const [input, setInput] = useState(() => String(randomPort()));
  const [closeOld, setCloseOld] = useState(true);
  const [progress, setProgress] = useBusyState<string | null>(null, 'progress');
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
      tr(`Перевести SSH на порт ${port}?`, `Move SSH to port ${port}?`),
      [
        tr(
          `Сначала SSH начнёт слушать порт ${port} рядом с ${info.ports.join(', ')}${managed(info.firewall) ? ` (он откроется в ${FW_LABEL[info.firewall]})` : info.firewall !== 'none' ? ` (правила ${FW_LABEL[info.firewall]} приложение не меняет — разрешите порт в нём заранее)` : ''}, и приложение проверит вход на него. Только если вход прошёл, старый порт закроется. При ошибке всё вернётся как было.`,
          `First SSH starts listening on port ${port} next to ${info.ports.join(', ')}${managed(info.firewall) ? ` (it will be opened in ${FW_LABEL[info.firewall]})` : info.firewall !== 'none' ? ` (the app doesn’t change ${FW_LABEL[info.firewall]} rules — allow the port there first)` : ''}, and the app checks that it can log in on it. Only if that works is the old port closed. On any error everything is rolled back.`,
        ),
        tr(
          'Текущее подключение не прервётся. Другие программы и компьютеры, которые заходят по SSH, нужно будет перенастроить на новый порт.',
          'The current connection won’t drop. Other programs and computers that connect over SSH will need to be switched to the new port.',
        ),
      ].join('\n\n'),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        { text: tr('Перевести', 'Move'), onPress: run },
      ],
    );
  };

  const run = async () => {
    const s = getServer(id);
    if (!s) return;
    setResult(null);
    setProgress(tr('Начинаю…', 'Starting…'));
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
      Alert.alert(
        tr('Порт не изменён', 'Port not changed'),
        e instanceof Error ? e.message : String(e),
      );
    } finally {
      setProgress(null);
      q.refresh();
    }
  };

  return (
    <Screen refreshing={false} onRefresh={q.refresh}>
      <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
        <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
          {tr(
            'Боты стучатся в основном на порт 22. Нестандартный порт не заменяет вход по ключу, но убирает почти весь мусор из логов и попыток подбора.',
            'Bots mostly knock on port 22. A non-standard port doesn’t replace key login, but it removes almost all the noise from logs and guessing attempts.',
          )}
        </ThemedText>
        <View style={styles.row}>
          <ThemedText style={styles.label}>{tr('Сейчас', 'Now')}</ThemedText>
          {info ? (
            <ThemedText style={[styles.value, styles.num]}>{info.ports.join(', ')}</ThemedText>
          ) : (
            <Skeleton width={56} height={18} />
          )}
        </View>
        {info && (
          <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
            {[
              info.firewall === 'none'
                ? tr('файрвол не включён', 'firewall is off')
                : `${tr('файрвол', 'firewall')}: ${FW_LABEL[info.firewall]}`,
              info.socket
                ? tr('SSH запускается через ssh.socket', 'SSH starts via ssh.socket')
                : '',
              info.selinux ? tr('SELinux включён', 'SELinux is on') : '',
              info.fail2ban
                ? tr(
                    'fail2ban перенастроится на новый порт',
                    'fail2ban will switch to the new port',
                  )
                : '',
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
              <ThemedText style={styles.title}>
                {tr(`SSH работает на порту ${result.port}`, `SSH runs on port ${result.port}`)}
              </ThemedText>
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                {result.warning ??
                  tr(
                    'Приложение уже подключается к новому порту.',
                    'The app already connects to the new port.',
                  )}
              </ThemedText>
            </View>
          </View>
          <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
            {tr(
              `С компьютера теперь заходите так (или укажите Port ${result.port} в ~/.ssh/config):`,
              `From a computer, connect like this now (or set Port ${result.port} in ~/.ssh/config):`,
            )}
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
            {tr(
              `Если у хостинга есть свой файрвол (Security Group, Cloud Firewall), откройте там порт ${result.port} и закройте старый.`,
              `If your hosting provider has its own firewall (Security Group, Cloud Firewall), open port ${result.port} there and close the old one.`,
            )}
          </ThemedText>
        </View>
      ) : (
        info && (
          <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
            <ThemedText style={styles.label}>{tr('Новый порт', 'New port')}</ThemedText>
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
                {!valid
                  ? tr('Порт — число от 1 до 65535.', 'The port is a number from 1 to 65535.')
                  : same
                    ? tr('SSH уже на этом порту.', 'SSH is already on this port.')
                    : warning}
              </ThemedText>
            )}
            <View style={[styles.switchRow, { borderTopColor: theme.border }]}>
              <View style={styles.flex}>
                <ThemedText style={styles.body}>
                  {tr('Закрыть старый порт в файрволе', 'Close the old port in the firewall')}
                </ThemedText>
                <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                  {info.firewall === 'none'
                    ? tr(
                        'файрвол не включён — закрывать нечего',
                        'firewall is off — nothing to close',
                      )
                    : !managed(info.firewall)
                      ? tr(
                          `правила ${FW_LABEL[info.firewall]} меняются вручную`,
                          `${FW_LABEL[info.firewall]} rules are changed by hand`,
                        )
                      : tr(
                          `правило для ${info.ports.join(', ')} удалится из ${FW_LABEL[info.firewall]}`,
                          `the rule for ${info.ports.join(', ')} will be removed from ${FW_LABEL[info.firewall]}`,
                        )}
                </ThemedText>
              </View>
              <Switch
                value={closeOld && managed(info.firewall)}
                disabled={!managed(info.firewall) || !!progress}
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
          title={tr(`Перевести SSH на ${valid ? port : '…'}`, `Move SSH to ${valid ? port : '…'}`)}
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
