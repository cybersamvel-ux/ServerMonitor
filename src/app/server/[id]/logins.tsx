import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { router, useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import {
  ActionSheetIOS,
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  StyleSheet,
  View,
} from 'react-native';

import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { useTheme } from '@/hooks/use-theme';
import { useDeviceKey } from '@/lib/device-key';
import { pl, tr } from '@/lib/i18n';
import {
  loginsCommand,
  MY_ADDRESS_COMMAND,
  parseMyAddress,
  METHOD_LABEL,
  blockIp,
  endSession,
  parseLogins,
  type Attacker,
  type BlockMethod,
  type Login,
  type Session,
} from '@/lib/logins';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { isWindows } from '@/lib/platform';
import { usePlatformReady } from '@/lib/platform-ready';
import { useBusyState } from '@/lib/refresh-tracker';

const parse = (r: { stdout: string }) => parseLogins(r.stdout);

const BLOCK_TEXT: Record<BlockMethod, string> = {
  fail2ban: tr(
    'Адрес заблокирован через fail2ban на время бана из его настроек.',
    'The address is banned via fail2ban for the ban time from its settings.',
  ),
  ufw: tr(
    'Добавлено правило ufw «deny from …» — блокировка постоянная, снять можно на экране «Порты и файрвол».',
    'Added a ufw “deny from …” rule — the block is permanent; you can remove it on the Ports & firewall screen.',
  ),
  firewalld: tr('Добавлено постоянное правило firewalld.', 'Added a permanent firewalld rule.'),
  iptables: tr(
    'Добавлено правило iptables. Файрвола нет, поэтому после перезагрузки сервера правило пропадёт.',
    'Added an iptables rule. There’s no firewall, so the rule will be gone after the server reboots.',
  ),
  windows: tr(
    'Добавлено правило брандмауэра Windows «ServerMonitor: block …» — блокировка постоянная.',
    'Added a Windows Firewall rule “ServerMonitor: block …” — the block is permanent.',
  ),
};

function ago(ms: number, now: number) {
  if (!ms) return tr('время неизвестно', 'time unknown');
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return tr('только что', 'just now');
  const m = Math.round(s / 60);
  if (m < 60) return tr(`${m} мин назад`, `${m} min ago`);
  const h = Math.round(m / 60);
  if (h < 24) return `${h} ${pl(h, 'час', 'часа', 'часов', 'hour', 'hours')} ${tr('назад', 'ago')}`;
  const d = Math.round(h / 24);
  return `${d} ${pl(d, 'день', 'дня', 'дней', 'day', 'days')} ${tr('назад', 'ago')}`;
}

function times(n: number) {
  return `${n} ${pl(n, 'раз', 'раза', 'раз', 'time', 'times')}`;
}

function sheet(
  title: string,
  message: string,
  items: { label: string; run: () => void; destructive?: boolean }[],
) {
  if (Platform.OS === 'ios') {
    const destructive = items.findIndex((x) => x.destructive);
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title,
        message,
        options: [...items.map((x) => x.label), tr('Отмена', 'Cancel')],
        cancelButtonIndex: items.length,
        destructiveButtonIndex: destructive >= 0 ? destructive : undefined,
      },
      (i) => items[i]?.run(),
    );
  } else {
    Alert.alert(title, message, [
      ...items.map((x) => ({
        text: x.label,
        onPress: x.run,
        style: x.destructive ? ('destructive' as const) : undefined,
      })),
      { text: tr('Отмена', 'Cancel'), style: 'cancel' as const },
    ]);
  }
}

export default function LoginsScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const { platform, ready } = usePlatformReady(id);
  const win = isWindows(platform);
  const q = useShellQuery(id, ready ? loginsCommand(platform) : null, parse, { root: true });
  const { key: deviceKey } = useDeviceKey();
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');
  const [showAll, setShowAll] = useState(false);

  // sudo drops SSH_CLIENT, so the app's own address is also asked without it.
  const meQ = useShellQuery(id, ready && !win ? MY_ADDRESS_COMMAND : null, (r) =>
    parseMyAddress(r.stdout),
  );
  const d = q.data && !q.data.me && meQ.data ? { ...q.data, me: meQ.data } : q.data;
  const now = q.updatedAt ?? 0;

  const ok = () => {
    if (Platform.OS !== 'web')
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
  };
  const copy = (text: string) => Clipboard.setStringAsync(text).then(ok);

  const whoLabel = (l: Login) => {
    if (l.fingerprint && deviceKey && l.fingerprint === deviceKey.fingerprint)
      return tr('ключ этого телефона', 'this phone’s key');
    if (l.method === 'publickey')
      return l.keyName ? tr(`ключ «${l.keyName}»`, `key “${l.keyName}”`) : tr('ключ', 'key');
    return METHOD_LABEL[l.method] ?? l.method;
  };

  const block = (a: Attacker) => {
    const s = getServer(id);
    if (!s || !d) return;
    const warn = a.loggedIn
      ? tr(
          '\n\nВнимание: с этого адреса были и успешные входы — возможно, это вы или ваш коллега.',
          '\n\nNote: there were also successful logins from this address — it may be you or a colleague.',
        )
      : '';
    Alert.alert(
      tr(`Заблокировать ${a.ip}?`, `Block ${a.ip}?`),
      tr(
        `С этого адреса больше не получится подключиться к серверу.${warn}`,
        `This address won’t be able to connect to the server anymore.${warn}`,
      ),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        {
          text: tr('Заблокировать', 'Block'),
          style: 'destructive',
          onPress: async () => {
            setBusy(a.ip);
            try {
              const how = await blockIp(s, a.ip, d.me);
              ok();
              Alert.alert(tr('Заблокировано', 'Blocked'), BLOCK_TEXT[how]);
            } catch (e) {
              Alert.alert(
                tr('Не получилось', 'That didn’t work'),
                e instanceof Error ? e.message : String(e),
              );
            } finally {
              setBusy(null);
            }
          },
        },
      ],
    );
  };

  const attackerActions = (a: Attacker) => {
    const items: { label: string; run: () => void; destructive?: boolean }[] = [];
    if (a.ip !== d?.me)
      items.push({
        label: tr('Заблокировать адрес', 'Block address'),
        run: () => block(a),
        destructive: true,
      });
    items.push({ label: tr('Скопировать адрес', 'Copy address'), run: () => copy(a.ip) });
    sheet(
      a.ip,
      `${a.attempts} ${pl(a.attempts, 'попытка', 'попытки', 'попыток', 'attempt', 'attempts')} ${tr('за неделю', 'this week')}${a.users.length ? `\n${tr('Пробовал', 'Tried')}: ${a.users.join(', ')}` : ''}`,
      items,
    );
  };

  const sessionActions = (x: Session) => {
    const s = getServer(id);
    if (!s) return;
    sheet(
      `${x.user} · ${x.tty}`,
      `${x.from || tr('локально', 'local')} · ${tr('с', 'since')} ${x.since}`,
      [
        {
          label: tr('Завершить сессию', 'End session'),
          destructive: true,
          run: () =>
            Alert.alert(
              tr('Завершить сессию?', 'End session?'),
              tr(
                `Пользователь ${x.user} будет отключён (${x.tty}). Несохранённая работа в его терминале пропадёт.`,
                `${x.user} will be disconnected (${x.tty}). Unsaved work in their terminal will be lost.`,
              ),
              [
                { text: tr('Отмена', 'Cancel'), style: 'cancel' },
                {
                  text: tr('Завершить', 'End'),
                  style: 'destructive',
                  onPress: async () => {
                    setBusy(x.tty);
                    try {
                      await endSession(s, x.tty);
                      ok();
                    } catch (e) {
                      Alert.alert(
                        tr('Не получилось', 'That didn’t work'),
                        e instanceof Error ? e.message : String(e),
                      );
                    } finally {
                      setBusy(null);
                      q.refresh();
                    }
                  },
                },
              ],
            ),
        },
        ...(x.from
          ? [{ label: tr('Скопировать адрес', 'Copy address'), run: () => copy(x.from) }]
          : []),
      ],
    );
  };

  const attackers = d ? (showAll ? d.attackers : d.attackers.slice(0, 10)) : [];
  const danger = d && d.passwordAuth && d.failed7 > 0;

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      {!d && q.loading && <ScreenSkeleton card={100} sections={[5]} />}
      <ErrorText error={q.error} />

      {d && (
        <>
          {/* Summary */}
          <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
            <View style={styles.stats}>
              <Stat
                value={d.sessions.length}
                label={tr('сейчас на сервере', 'on the server now')}
              />
              <Stat
                value={d.logins.reduce((s, l) => s + l.count, 0)}
                label={tr('входов за неделю', 'logins this week')}
              />
              <Stat
                value={d.failed24}
                label={tr('попыток взлома за сутки', 'break-in attempts today')}
                color={d.failed24 > 0 ? theme.warning : undefined}
              />
            </View>
            {d.source === 'none' && (
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                {tr(
                  'Журнал входов не найден: ни journald, ни /var/log/auth.log, ни /var/log/secure.',
                  'No login log found: no journald, /var/log/auth.log or /var/log/secure.',
                )}
              </ThemedText>
            )}
            {d.source === 'file' && (
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                {tr(
                  'Данные из файлов журнала (/var/log/auth.log, secure или messages): journald на сервере нет.',
                  'Data from log files (/var/log/auth.log, secure or messages): the server has no journald.',
                )}
              </ThemedText>
            )}
          </View>

          {danger && (
            <Pressable
              onPress={() => router.push(`/server/${id}/security`)}
              style={({ pressed }) => [
                styles.card,
                styles.row,
                { backgroundColor: pressed ? theme.backgroundSelected : theme.backgroundElement },
              ]}>
              <SymbolView
                name={{
                  ios: 'exclamationmark.shield.fill',
                  android: 'gpp_maybe',
                  web: 'gpp_maybe',
                }}
                size={24}
                tintColor={theme.warning}
              />
              <View style={styles.flex}>
                <ThemedText style={styles.rowTitle}>
                  {tr('Вход по паролю включён', 'Password login is on')}
                </ThemedText>
                <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                  {tr(
                    `Пароль пытались подобрать ${times(d.failed7)} за неделю. Надёжнее входить только по ключу — отключить на экране «Безопасность».`,
                    `Someone tried to guess the password ${times(d.failed7)} this week. Key-only login is safer — turn passwords off on the Security screen.`,
                  )}
                </ThemedText>
              </View>
            </Pressable>
          )}

          {/* Current sessions */}
          {d.sessions.length > 0 && (
            <Section title={tr('СЕЙЧАС НА СЕРВЕРЕ', 'ON THE SERVER NOW')}>
              {d.sessions.map((x, n) => (
                <Row
                  key={`${x.tty}-${n}`}
                  first={n === 0}
                  onPress={() => sessionActions(x)}
                  icon={{ ios: 'person.fill', android: 'person', web: 'person' }}
                  iconColor={theme.success}
                  title={`${x.user} · ${x.tty}`}
                  subtitle={`${x.from || tr('локально', 'local')}${x.from === d.me ? tr(' (вы)', ' (you)') : ''} · ${tr('с', 'since')} ${x.since}`}
                  busy={busy === x.tty}
                />
              ))}
            </Section>
          )}

          {/* Successful logins */}
          <Section
            title={tr('ВХОДЫ ЗА НЕДЕЛЮ', 'LOGINS THIS WEEK')}
            footer={tr(
              'Приложение тоже входит по SSH, когда обновляет данные, — такие входы помечены «вы».',
              'The app also logs in over SSH when it refreshes data — those logins are marked “you”.',
            )}>
            {d.logins.length === 0 ? (
              <ThemedText style={[styles.small, styles.empty, { color: theme.textSecondary }]}>
                {tr('Успешных входов не найдено', 'No successful logins found')}
              </ThemedText>
            ) : (
              d.logins.map((l, n) => {
                const mine = l.ip === d.me;
                return (
                  <Row
                    key={`${l.user}-${l.ip}-${l.method}-${l.fingerprint ?? ''}`}
                    first={n === 0}
                    onPress={() => copy(l.ip)}
                    icon={
                      l.method === 'publickey'
                        ? { ios: 'key.fill', android: 'key', web: 'key' }
                        : { ios: 'textformat.abc', android: 'password', web: 'password' }
                    }
                    iconColor={l.method === 'publickey' ? theme.accent : theme.warning}
                    title={`${l.user} ${tr('с', 'from')} ${l.ip}${mine ? tr(' (вы)', ' (you)') : ''}`}
                    subtitle={`${whoLabel(l)} · ${times(l.count)} · ${tr('последний', 'last')} ${ago(l.last, now)}`}
                  />
                );
              })
            )}
          </Section>

          {/* Failed attempts */}
          <Section
            title={tr('НЕУДАЧНЫЕ ПОПЫТКИ', 'FAILED ATTEMPTS')}
            footer={
              d.failed7
                ? `${d.failed7} ${pl(d.failed7, 'попытка', 'попытки', 'попыток', 'attempt', 'attempts')} ${tr('за неделю с', 'this week from')} ${d.attackerCount} ${pl(d.attackerCount, 'адреса', 'адресов', 'адресов', 'address', 'addresses')}. ${win ? '' : d.fail2ban ? tr('fail2ban работает и блокирует подбор сам.', 'fail2ban is running and blocks guessing on its own.') : tr('fail2ban не установлен — его можно включить на экране «Порты и файрвол», он будет блокировать подбор сам.', 'fail2ban isn’t installed — you can turn it on on the Ports & firewall screen, and it will block guessing on its own.')}`
                : undefined
            }>
            {attackers.length === 0 ? (
              <ThemedText style={[styles.small, styles.empty, { color: theme.textSecondary }]}>
                {tr('Никто не пытался войти', 'Nobody tried to log in')}
              </ThemedText>
            ) : (
              attackers.map((a, n) => (
                <Row
                  key={a.ip}
                  first={n === 0}
                  onPress={() => attackerActions(a)}
                  icon={{ ios: 'xmark.shield.fill', android: 'block', web: 'block' }}
                  iconColor={a.loggedIn ? theme.warning : theme.danger}
                  title={a.ip + (a.ip === d.me ? tr(' (вы)', ' (you)') : '')}
                  subtitle={`${a.users.length ? `${a.users.slice(0, 3).join(', ')} · ` : ''}${ago(a.last, now)}${a.loggedIn ? tr(' · были и успешные входы', ' · also had successful logins') : ''}`}
                  right={`${a.attempts}`}
                  busy={busy === a.ip}
                />
              ))
            )}
          </Section>
          {d.attackers.length > 10 && !showAll && (
            <Pressable onPress={() => setShowAll(true)} hitSlop={8}>
              <ThemedText style={[styles.more, { color: theme.accent }]}>
                {tr(`Показать все (${d.attackers.length})`, `Show all (${d.attackers.length})`)}
              </ThemedText>
            </Pressable>
          )}
        </>
      )}
    </Screen>
  );
}

function Stat({ value, label, color }: { value: number; label: string; color?: string }) {
  const theme = useTheme();
  return (
    <View style={styles.stat}>
      <ThemedText style={[styles.statValue, color ? { color } : null]}>{value}</ThemedText>
      <ThemedText style={[styles.statLabel, { color: theme.textSecondary }]}>{label}</ThemedText>
    </View>
  );
}

function Section({
  title,
  footer,
  children,
}: {
  title: string;
  footer?: string;
  children: React.ReactNode;
}) {
  const theme = useTheme();
  return (
    <View style={styles.section}>
      <ThemedText style={[styles.header, { color: theme.textSecondary }]}>{title}</ThemedText>
      <View style={[styles.list, { backgroundColor: theme.backgroundElement }]}>{children}</View>
      {footer && (
        <ThemedText style={[styles.small, styles.footer, { color: theme.textSecondary }]}>
          {footer}
        </ThemedText>
      )}
    </View>
  );
}

function Row({
  first,
  onPress,
  icon,
  iconColor,
  title,
  subtitle,
  right,
  busy,
}: {
  first: boolean;
  onPress?: () => void;
  icon: React.ComponentProps<typeof SymbolView>['name'];
  iconColor: string;
  title: string;
  subtitle: string;
  right?: string;
  busy?: boolean;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      disabled={!onPress || busy}
      style={({ pressed }) => [
        styles.row,
        styles.itemRow,
        !first && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.border },
        pressed && { backgroundColor: theme.backgroundSelected },
      ]}>
      <SymbolView name={icon} size={20} tintColor={iconColor} />
      <View style={styles.flex}>
        <ThemedText style={styles.rowTitle} numberOfLines={1}>
          {title}
        </ThemedText>
        <ThemedText style={[styles.small, { color: theme.textSecondary }]} numberOfLines={2}>
          {subtitle}
        </ThemedText>
      </View>
      {busy ? (
        <ActivityIndicator />
      ) : right ? (
        <ThemedText style={[styles.right, { color: theme.textSecondary }]}>{right}</ThemedText>
      ) : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  loader: { marginTop: 24 },
  card: { borderRadius: 16, padding: 16, gap: 10 },
  stats: { flexDirection: 'row', gap: 8 },
  stat: { flex: 1, alignItems: 'center', gap: 2 },
  statValue: { fontSize: 26, lineHeight: 32, fontWeight: '700', fontVariant: ['tabular-nums'] },
  statLabel: { fontSize: 12, lineHeight: 15, textAlign: 'center' },
  small: { fontSize: 13, lineHeight: 18 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  itemRow: { paddingHorizontal: 16, paddingVertical: 10, minHeight: 56 },
  rowTitle: { fontSize: 16, lineHeight: 21, fontWeight: '500' },
  right: { fontSize: 15, lineHeight: 20, fontVariant: ['tabular-nums'], fontWeight: '600' },
  section: { gap: 6 },
  header: { fontSize: 13, lineHeight: 18, paddingHorizontal: 16 },
  footer: { paddingHorizontal: 16 },
  list: { borderRadius: 16, overflow: 'hidden' },
  empty: { padding: 16 },
  more: { fontSize: 15, lineHeight: 20, textAlign: 'center', fontWeight: '600' },
});
