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
import { useTheme } from '@/hooks/use-theme';
import { useDeviceKey } from '@/lib/device-key';
import { plural } from '@/lib/format';
import {
  LOGINS_COMMAND,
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

const parse = (r: { stdout: string }) => parseLogins(r.stdout);

const BLOCK_TEXT: Record<BlockMethod, string> = {
  fail2ban: 'Адрес заблокирован через fail2ban на время бана из его настроек.',
  ufw: 'Добавлено правило ufw «deny from …» — блокировка постоянная, снять можно на экране «Порты и файрвол».',
  firewalld: 'Добавлено постоянное правило firewalld.',
  iptables:
    'Добавлено правило iptables. Файрвола нет, поэтому после перезагрузки сервера правило пропадёт.',
};

function ago(ms: number, now: number) {
  if (!ms) return 'время неизвестно';
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return 'только что';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} мин назад`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} ${plural(h, 'час', 'часа', 'часов')} назад`;
  const d = Math.round(h / 24);
  return `${d} ${plural(d, 'день', 'дня', 'дней')} назад`;
}

function times(n: number) {
  return `${n} ${plural(n, 'раз', 'раза', 'раз')}`;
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
        options: [...items.map((x) => x.label), 'Отмена'],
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
      { text: 'Отмена', style: 'cancel' as const },
    ]);
  }
}

export default function LoginsScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const q = useShellQuery(id, LOGINS_COMMAND, parse, { root: true });
  const { key: deviceKey } = useDeviceKey();
  const [busy, setBusy] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);

  const d = q.data;
  const now = q.updatedAt ?? 0;

  const ok = () => {
    if (Platform.OS !== 'web')
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
  };
  const copy = (text: string) => Clipboard.setStringAsync(text).then(ok);

  const whoLabel = (l: Login) => {
    if (l.fingerprint && deviceKey && l.fingerprint === deviceKey.fingerprint)
      return 'ключ этого телефона';
    if (l.method === 'publickey') return l.keyName ? `ключ «${l.keyName}»` : 'ключ';
    return METHOD_LABEL[l.method] ?? l.method;
  };

  const block = (a: Attacker) => {
    const s = getServer(id);
    if (!s || !d) return;
    const warn = a.loggedIn
      ? '\n\nВнимание: с этого адреса были и успешные входы — возможно, это вы или ваш коллега.'
      : '';
    Alert.alert(
      `Заблокировать ${a.ip}?`,
      `С этого адреса больше не получится подключиться к серверу.${warn}`,
      [
        { text: 'Отмена', style: 'cancel' },
        {
          text: 'Заблокировать',
          style: 'destructive',
          onPress: async () => {
            setBusy(a.ip);
            try {
              const how = await blockIp(s, a.ip, d.me);
              ok();
              Alert.alert('Заблокировано', BLOCK_TEXT[how]);
            } catch (e) {
              Alert.alert('Не получилось', e instanceof Error ? e.message : String(e));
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
      items.push({ label: 'Заблокировать адрес', run: () => block(a), destructive: true });
    items.push({ label: 'Скопировать адрес', run: () => copy(a.ip) });
    sheet(
      a.ip,
      `${a.attempts} ${plural(a.attempts, 'попытка', 'попытки', 'попыток')} за неделю${a.users.length ? `\nПробовал: ${a.users.join(', ')}` : ''}`,
      items,
    );
  };

  const sessionActions = (x: Session) => {
    const s = getServer(id);
    if (!s) return;
    sheet(`${x.user} · ${x.tty}`, `${x.from || 'локально'} · с ${x.since}`, [
      {
        label: 'Завершить сессию',
        destructive: true,
        run: () =>
          Alert.alert(
            'Завершить сессию?',
            `Пользователь ${x.user} будет отключён (${x.tty}). Несохранённая работа в его терминале пропадёт.`,
            [
              { text: 'Отмена', style: 'cancel' },
              {
                text: 'Завершить',
                style: 'destructive',
                onPress: async () => {
                  setBusy(x.tty);
                  try {
                    await endSession(s, x.tty);
                    ok();
                  } catch (e) {
                    Alert.alert('Не получилось', e instanceof Error ? e.message : String(e));
                  } finally {
                    setBusy(null);
                    q.refresh();
                  }
                },
              },
            ],
          ),
      },
      ...(x.from ? [{ label: 'Скопировать адрес', run: () => copy(x.from) }] : []),
    ]);
  };

  const attackers = d ? (showAll ? d.attackers : d.attackers.slice(0, 10)) : [];
  const danger = d && d.passwordAuth && d.failed7 > 0;

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      {!d && q.loading && <ActivityIndicator style={styles.loader} />}
      <ErrorText error={q.error} />

      {d && (
        <>
          {/* Summary */}
          <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
            <View style={styles.stats}>
              <Stat value={d.sessions.length} label="сейчас на сервере" />
              <Stat value={d.logins.reduce((s, l) => s + l.count, 0)} label="входов за неделю" />
              <Stat
                value={d.failed24}
                label="попыток взлома за сутки"
                color={d.failed24 > 0 ? theme.warning : undefined}
              />
            </View>
            {d.source === 'none' && (
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                Журнал входов не найден: ни journald, ни /var/log/auth.log, ни /var/log/secure.
              </ThemedText>
            )}
            {d.source === 'file' && (
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                Данные из /var/log/auth.log — без точного времени.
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
                <ThemedText style={styles.rowTitle}>Вход по паролю включён</ThemedText>
                <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                  {`Пароль пытались подобрать ${d.failed7} ${plural(d.failed7, 'раз', 'раза', 'раз')} за неделю. Надёжнее входить только по ключу — отключить на экране «Безопасность».`}
                </ThemedText>
              </View>
            </Pressable>
          )}

          {/* Current sessions */}
          {d.sessions.length > 0 && (
            <Section title="СЕЙЧАС НА СЕРВЕРЕ">
              {d.sessions.map((x, n) => (
                <Row
                  key={`${x.tty}-${n}`}
                  first={n === 0}
                  onPress={() => sessionActions(x)}
                  icon={{ ios: 'person.fill', android: 'person', web: 'person' }}
                  iconColor={theme.success}
                  title={`${x.user} · ${x.tty}`}
                  subtitle={`${x.from || 'локально'}${x.from === d.me ? ' (вы)' : ''} · с ${x.since}`}
                  busy={busy === x.tty}
                />
              ))}
            </Section>
          )}

          {/* Successful logins */}
          <Section
            title="ВХОДЫ ЗА НЕДЕЛЮ"
            footer="Приложение тоже входит по SSH, когда обновляет данные, — такие входы помечены «вы».">
            {d.logins.length === 0 ? (
              <ThemedText style={[styles.small, styles.empty, { color: theme.textSecondary }]}>
                Успешных входов не найдено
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
                    title={`${l.user} с ${l.ip}${mine ? ' (вы)' : ''}`}
                    subtitle={`${whoLabel(l)} · ${times(l.count)} · последний ${ago(l.last, now)}`}
                  />
                );
              })
            )}
          </Section>

          {/* Failed attempts */}
          <Section
            title="НЕУДАЧНЫЕ ПОПЫТКИ"
            footer={
              d.failed7
                ? `${d.failed7} ${plural(d.failed7, 'попытка', 'попытки', 'попыток')} за неделю с ${d.attackerCount} ${plural(d.attackerCount, 'адреса', 'адресов', 'адресов')}. ${d.fail2ban ? 'fail2ban работает и блокирует подбор сам.' : 'fail2ban не установлен — его можно включить на экране «Порты и файрвол», он будет блокировать подбор сам.'}`
                : undefined
            }>
            {attackers.length === 0 ? (
              <ThemedText style={[styles.small, styles.empty, { color: theme.textSecondary }]}>
                Никто не пытался войти
              </ThemedText>
            ) : (
              attackers.map((a, n) => (
                <Row
                  key={a.ip}
                  first={n === 0}
                  onPress={() => attackerActions(a)}
                  icon={{ ios: 'xmark.shield.fill', android: 'block', web: 'block' }}
                  iconColor={a.loggedIn ? theme.warning : theme.danger}
                  title={a.ip + (a.ip === d.me ? ' (вы)' : '')}
                  subtitle={`${a.users.length ? `${a.users.slice(0, 3).join(', ')} · ` : ''}${ago(a.last, now)}${a.loggedIn ? ' · были и успешные входы' : ''}`}
                  right={`${a.attempts}`}
                  busy={busy === a.ip}
                />
              ))
            )}
          </Section>
          {d.attackers.length > 10 && !showAll && (
            <Pressable onPress={() => setShowAll(true)} hitSlop={8}>
              <ThemedText style={[styles.more, { color: theme.accent }]}>
                {`Показать все (${d.attackers.length})`}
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
