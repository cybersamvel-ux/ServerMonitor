import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { router, useLocalSearchParams } from 'expo-router';
import { SymbolView, type SymbolViewProps } from 'expo-symbols';
import { useState, type ReactNode } from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet, View } from 'react-native';

import { FoldIcon, ListRow, ListSection } from '@/components/grouped-list';
import { HeaderActions } from '@/components/header-actions';
import { RowActions, type RowAction } from '@/components/row-actions';
import { Screen } from '@/components/screen';
import { ScreenSkeleton } from '@/components/skeleton';
import { ThemedText } from '@/components/themed-text';
import { confirmAction, ErrorText, notify } from '@/components/ui';
import { useBlocked } from '@/hooks/use-blocked';
import { useTheme } from '@/hooks/use-theme';
import { MY_ADDRESS_COMMAND, parseMyAddress } from '@/lib/blocked';
import { useDeviceKey } from '@/lib/device-key';
import { pl, tr } from '@/lib/i18n';
import {
  agoText,
  endSession,
  loginsCommand,
  METHOD_LABEL,
  parseLogins,
  type Login,
  type Session,
} from '@/lib/logins';
import { useNow } from '@/lib/maintenance';
import { isWindows } from '@/lib/platform';
import { usePrivacy } from '@/lib/privacy';
import { useBusyState } from '@/lib/refresh-tracker';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';

const parse = (r: { stdout: string }) => parseLogins(r.stdout);
const parseMe = (r: { stdout: string }) => parseMyAddress(r.stdout);
/** Rows shown before «show all». */
const FEW = 6;

const times = (n: number) => `${n} ${pl(n, 'раз', 'раза', 'раз', 'time', 'times')}`;

export default function LoginsScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const privacy = usePrivacy();
  const now = useNow(30_000);
  const blocked = useBlocked(id);
  const { platform, ready } = blocked;
  const win = isWindows(platform);
  const q = useShellQuery(id, ready ? loginsCommand(platform) : null, parse, { root: true });
  // sudo drops SSH_CLIENT, so the app's own address is also asked without it.
  const meQ = useShellQuery(id, ready && !win ? MY_ADDRESS_COMMAND : null, parseMe);
  const { key: deviceKey } = useDeviceKey();
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');
  const [open, setOpen] = useState<string | null>(null);
  const [allLogins, setAllLogins] = useState(false);
  const [allAttackers, setAllAttackers] = useState(false);

  const d = q.data;
  const me = d?.me || meQ.data || '';
  const toggle = (key: string) => setOpen((x) => (x === key ? null : key));

  const copy = (text: string): RowAction => ({
    icon: { ios: 'doc.on.doc', android: 'content_copy', web: 'content_copy' },
    label: tr('Скопировать адрес', 'Copy address'),
    onPress: () =>
      void Clipboard.setStringAsync(text).then(() => {
        if (Platform.OS !== 'web')
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      }),
  });
  /** Block or unblock, whichever applies; nothing for one's own address. */
  const blocking = (ip: string, warning?: string): RowAction[] => {
    if (!ip || ip === me || /^127\.|^::1$/.test(ip)) return [];
    if (blocked.of(ip))
      return [
        {
          icon: { ios: 'lock.open.fill', android: 'lock_open', web: 'lock_open' },
          label: tr('Разблокировать', 'Unblock'),
          onPress: () => void blocked.unblock([ip]),
        },
      ];
    return [
      {
        icon: { ios: 'nosign', android: 'block', web: 'block' },
        label: tr('Заблокировать', 'Block'),
        danger: true,
        onPress: () => void blocked.block(ip, me, warning),
      },
    ];
  };

  const fromThisPhone = (l: Login) =>
    !!l.fingerprint && !!deviceKey && l.fingerprint === deviceKey.fingerprint;
  const how = (l: Login) => {
    if (fromThisPhone(l)) return tr('ключ этого телефона', "this phone's key");
    if (l.method === 'publickey')
      return l.keyName ? tr(`ключ «${l.keyName}»`, `key “${l.keyName}”`) : tr('ключ', 'key');
    return METHOD_LABEL[l.method] ?? l.method;
  };
  const you = (ip: string) => (ip && ip === me ? tr(' (вы)', ' (you)') : '');
  const addr = (ip: string) => privacy.host(ip) + you(ip);
  const lastSeen = (ms: number) => (ms ? agoText(ms, now) : tr('время неизвестно', 'time unknown'));

  const end = async (x: Session) => {
    const server = getServer(id);
    const sure = await confirmAction(
      tr('Завершить сессию?', 'End the session?'),
      tr(
        `${x.user} будет отключён от терминала ${x.tty}. Несохранённая работа в нём пропадёт.`,
        `${x.user} will be disconnected from ${x.tty}. Unsaved work there will be lost.`,
      ),
      tr('Завершить', 'End'),
    );
    if (!sure || !server) return;
    setBusy(x.tty);
    try {
      await endSession(server, x.tty);
    } catch (e) {
      notify(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
      q.refresh();
    }
  };

  const loginCount = d?.logins.reduce((s, l) => s + l.count, 0) ?? 0;
  const own = d?.logins.reduce((s, l) => s + (fromThisPhone(l) ? l.count : 0), 0) ?? 0;

  return (
    <Screen
      refreshing={q.loading && !!d}
      onRefresh={() => {
        q.refresh();
        meQ.refresh();
        blocked.refresh();
      }}>
      <HeaderActions
        actions={[
          {
            icon: { ios: 'nosign', android: 'block' },
            label: tr('Заблокированные адреса', 'Blocked addresses'),
            onPress: () => router.push({ pathname: '/server/[id]/blocked', params: { id } }),
          },
        ]}
      />
      {!d && q.loading && <ScreenSkeleton card={100} sections={[5]} />}
      <ErrorText error={q.error && privacy.text(q.error.message)} />

      {d && (
        <>
          <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
            <View style={styles.stats}>
              <Stat value={d.sessions.length} label={tr('терминалов открыто', 'open terminals')} />
              <Stat value={loginCount} label={tr('входов за неделю', 'logins this week')} />
              <Stat
                value={d.failed24}
                label={tr('неудачных попыток за сутки', 'failed attempts in 24 h')}
                color={d.failed24 > 0 ? theme.warning : undefined}
              />
            </View>
            {d.source === 'none' && (
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                {tr(
                  'За неделю записей о входах нет, или сервер не ведёт журнал SSH.',
                  'No logins recorded this week, or the server keeps no SSH log.',
                )}
              </ThemedText>
            )}
          </View>

          {d.failed7 > 0 && (d.passwordAuth || (!win && !d.fail2ban)) && (
            <ListSection
              footer={
                d.passwordAuth
                  ? tr(
                      'Подбор бесполезен, если входить только по ключу.',
                      'Guessing is useless when only keys can log in.',
                    )
                  : undefined
              }>
              {d.passwordAuth && (
                <ListRow
                  key="password"
                  icon={{
                    ios: 'exclamationmark.shield.fill',
                    android: 'gpp_maybe',
                    web: 'gpp_maybe',
                  }}
                  iconColor="#FF9500"
                  title={tr('Вход по паролю включён', 'Password login is on')}
                  subtitle={tr('Отключить в «Безопасности»', 'Turn it off in Security')}
                  onPress={() => router.push(`/server/${id}/security`)}
                  chevron
                />
              )}
              {!win && !d.fail2ban && (
                <ListRow
                  key="fail2ban"
                  icon={{ ios: 'shield.lefthalf.filled', android: 'shield', web: 'shield' }}
                  iconColor="#34C759"
                  title={tr('Блокировать подбор автоматически', 'Block guessing automatically')}
                  subtitle={tr('Включить fail2ban', 'Turn on fail2ban')}
                  onPress={() => router.push(`/server/${id}/network`)}
                  chevron
                />
              )}
            </ListSection>
          )}

          {d.sessions.length > 0 && (
            <ListSection header={tr('Сейчас на сервере', 'On the server now')}>
              {d.sessions.map((x, n) => {
                const key = `s:${x.tty}:${n}`;
                return (
                  <Item
                    key={key}
                    open={open === key}
                    onToggle={() => toggle(key)}
                    busy={busy === x.tty || (!!x.from && blocked.busy === x.from)}
                    icon={{ ios: 'person.fill', android: 'person', web: 'person' }}
                    iconColor={theme.success}
                    title={x.user}
                    subtitle={`${x.from ? addr(x.from) : tr('на самом сервере', 'on the server itself')}, ${x.at ? agoText(x.at, now) : x.since}`}
                    facts={[[tr('Терминал', 'Terminal'), x.tty]]}
                    actions={[
                      {
                        icon: { ios: 'xmark.circle.fill', android: 'cancel', web: 'cancel' },
                        label: tr('Завершить сессию', 'End session'),
                        danger: true,
                        onPress: () => void end(x),
                      },
                      ...blocking(x.from),
                      ...(x.from ? [copy(x.from)] : []),
                    ]}
                  />
                );
              })}
            </ListSection>
          )}

          <ListSection
            header={tr('Входы за неделю', 'Logins this week')}
            footer={
              own
                ? tr(
                    `${own} из ${loginCount} сделало это приложение: оно входит по SSH, чтобы обновить данные.`,
                    `${own} of ${loginCount} were made by this app: it logs in over SSH to refresh data.`,
                  )
                : undefined
            }>
            {!d.logins.length && (
              <Empty key="none" text={tr('Успешных входов не было', 'No successful logins')} />
            )}
            {d.logins.slice(0, allLogins ? undefined : FEW).map((l) => {
              const key = `l:${l.user}:${l.ip}:${l.method}:${l.fingerprint ?? ''}`;
              const keyLogin = l.method === 'publickey';
              return (
                <Item
                  key={key}
                  open={open === key}
                  onToggle={() => toggle(key)}
                  busy={blocked.busy === l.ip}
                  blocked={!!blocked.of(l.ip)}
                  icon={
                    keyLogin
                      ? { ios: 'key.fill', android: 'key', web: 'key' }
                      : { ios: 'ellipsis.rectangle.fill', android: 'password', web: 'password' }
                  }
                  iconColor={keyLogin ? theme.accent : theme.warning}
                  title={addr(l.ip)}
                  subtitle={`${l.user}, ${how(l)}, ${lastSeen(l.last)}`}
                  facts={[
                    [tr('Входил', 'Logged in'), times(l.count)],
                    ...(l.count > 1 && l.first
                      ? [
                          [
                            tr('Впервые за неделю', 'First this week'),
                            agoText(l.first, now),
                          ] as Fact,
                        ]
                      : []),
                  ]}
                  actions={[
                    ...blocking(
                      l.ip,
                      fromThisPhone(l)
                        ? tr(
                            'С этого адреса заходил этот телефон. Если вы снова окажетесь в той сети, приложение не подключится.',
                            'This phone has logged in from this address. Back on that network, the app will not connect.',
                          )
                        : tr(
                            'С этого адреса успешно входили: проверьте, что это не ваш компьютер и не коллега.',
                            "Someone logged in from this address: make sure it isn't your computer or a colleague.",
                          ),
                    ),
                    copy(l.ip),
                  ]}
                />
              );
            })}
            {d.logins.length > FEW && (
              <More
                key="more"
                all={allLogins}
                count={d.logins.length}
                onPress={() => setAllLogins((x) => !x)}
              />
            )}
          </ListSection>

          <ListSection
            header={tr('Неудачные попытки', 'Failed attempts')}
            footer={
              d.failed7
                ? [
                    tr(
                      `За неделю ${d.failed7} ${pl(d.failed7, 'попытка', 'попытки', 'попыток', '', '')} с ${d.attackerCount} ${pl(d.attackerCount, 'адреса', 'адресов', 'адресов', '', '')}.`,
                      `${d.failed7} ${d.failed7 === 1 ? 'attempt' : 'attempts'} this week from ${d.attackerCount} ${d.attackerCount === 1 ? 'address' : 'addresses'}.`,
                    ),
                    d.attackerCount > d.attackers.length
                      ? tr(
                          `Здесь ${d.attackers.length} самых настойчивых.`,
                          `The ${d.attackers.length} most persistent are here.`,
                        )
                      : '',
                    d.fail2ban
                      ? tr(
                          'fail2ban работает и блокирует подбор сам.',
                          'fail2ban is on and blocks guessing by itself.',
                        )
                      : '',
                  ]
                    .filter(Boolean)
                    .join(' ')
                : undefined
            }>
            {!d.attackers.length && (
              <Empty key="none" text={tr('Никто не пытался войти', 'Nobody tried to log in')} />
            )}
            {d.attackers.slice(0, allAttackers ? undefined : FEW).map((a) => {
              const key = `a:${a.ip}`;
              return (
                <Item
                  key={key}
                  open={open === key}
                  onToggle={() => toggle(key)}
                  busy={blocked.busy === a.ip}
                  blocked={!!blocked.of(a.ip)}
                  icon={{ ios: 'xmark.shield.fill', android: 'gpp_bad', web: 'gpp_bad' }}
                  iconColor={a.loggedIn ? theme.warning : theme.danger}
                  title={addr(a.ip)}
                  subtitle={`${times(a.attempts)}, ${lastSeen(a.last)}${a.loggedIn ? tr(', были и успешные входы', ', also logged in successfully') : ''}`}
                  facts={[
                    [tr('За сутки', 'In 24 hours'), times(a.attempts24)],
                    ...(a.users.length
                      ? [
                          [
                            tr('Пробовал войти как', 'Tried to log in as'),
                            a.users.join(', '),
                          ] as Fact,
                        ]
                      : []),
                  ]}
                  actions={[
                    ...blocking(
                      a.ip,
                      a.loggedIn
                        ? tr(
                            'С этого адреса были и успешные входы: возможно, это вы или коллега.',
                            'There were successful logins from this address too: it may be you or a colleague.',
                          )
                        : undefined,
                    ),
                    copy(a.ip),
                  ]}
                />
              );
            })}
            {d.attackers.length > FEW && (
              <More
                key="more"
                all={allAttackers}
                count={d.attackers.length}
                onPress={() => setAllAttackers((x) => !x)}
              />
            )}
          </ListSection>
        </>
      )}
    </Screen>
  );
}

type Fact = [string, string];

/** An address with what is known about it; a tap unfolds the rest and the actions. */
function Item({
  open,
  onToggle,
  busy,
  blocked,
  icon,
  iconColor,
  title,
  subtitle,
  facts,
  actions,
}: {
  open: boolean;
  onToggle: () => void;
  busy: boolean;
  blocked?: boolean;
  icon: SymbolViewProps['name'];
  iconColor: string;
  title: string;
  subtitle: string;
  facts: Fact[];
  actions: RowAction[];
}) {
  const theme = useTheme();
  return (
    <View>
      <Pressable
        onPress={onToggle}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        style={({ pressed }) => [
          styles.item,
          pressed && { backgroundColor: theme.backgroundSelected },
        ]}>
        <View style={styles.icon}>
          <SymbolView name={icon} size={20} tintColor={iconColor} />
        </View>
        <View style={styles.flex}>
          <ThemedText style={styles.title}>{title}</ThemedText>
          <ThemedText style={[styles.small, { color: theme.textSecondary }]}>{subtitle}</ThemedText>
          {blocked && (
            <ThemedText style={[styles.small, { color: theme.danger }]}>
              {tr('заблокирован', 'blocked')}
            </ThemedText>
          )}
        </View>
        {busy && <ActivityIndicator />}
        <FoldIcon open={open} />
      </Pressable>
      {open && (
        <View style={styles.details}>
          {facts.map(([a, b]) => (
            <View key={a} style={styles.fact}>
              <ThemedText style={[styles.factText, { color: theme.textSecondary }]}>{a}</ThemedText>
              <ThemedText style={[styles.factText, styles.value]}>{b}</ThemedText>
            </View>
          ))}
          <RowActions actions={actions} disabled={busy} />
        </View>
      )}
    </View>
  );
}

function Empty({ text }: { text: ReactNode }) {
  return (
    <ThemedText type="small" themeColor="textSecondary" style={styles.empty}>
      {text}
    </ThemedText>
  );
}

function More({ all, count, onPress }: { all: boolean; count: number; onPress: () => void }) {
  const theme = useTheme();
  return (
    <Pressable onPress={onPress} accessibilityRole="button" style={styles.more}>
      <ThemedText style={[styles.moreText, { color: theme.accent }]}>
        {all ? tr('Свернуть', 'Show fewer') : tr(`Показать все: ${count}`, `Show all: ${count}`)}
      </ThemedText>
    </Pressable>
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

const styles = StyleSheet.create({
  flex: { flex: 1 },
  card: { borderRadius: 16, padding: 16, gap: 10 },
  stats: { flexDirection: 'row', gap: 8 },
  stat: { flex: 1, alignItems: 'center', gap: 2 },
  statValue: { fontSize: 26, lineHeight: 32, fontWeight: '700', fontVariant: ['tabular-nums'] },
  statLabel: { fontSize: 12, lineHeight: 15, textAlign: 'center' },
  small: { fontSize: 13, lineHeight: 18 },
  item: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 10,
    minHeight: 56,
  },
  icon: { width: 30, alignItems: 'center' },
  title: { fontSize: 17, lineHeight: 22, fontVariant: ['tabular-nums'] },
  details: { paddingLeft: 58, paddingRight: 16, paddingBottom: 14, gap: 4 },
  fact: { flexDirection: 'row', justifyContent: 'space-between', gap: 12 },
  factText: { fontSize: 15, lineHeight: 20 },
  value: { flexShrink: 1, textAlign: 'right' },
  empty: { padding: 16 },
  more: { minHeight: 48, alignItems: 'center', justifyContent: 'center' },
  moreText: { fontSize: 15, lineHeight: 20, fontWeight: '500' },
});
