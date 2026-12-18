import * as Haptics from 'expo-haptics';
import { router, useLocalSearchParams } from 'expo-router';
import { SymbolView, type SymbolViewProps } from 'expo-symbols';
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
import { Skeleton } from '@/components/skeleton';
import { useTheme } from '@/hooks/use-theme';
import {
  AUDIT_COMMAND,
  applyFix,
  auditScore,
  fixBlocker,
  parseAudit,
  removeFromSudo,
  resetSshdSettings,
  type SudoUser,
  type Audit,
  type Check,
} from '@/lib/security';
import { getServer, useServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { tr } from '@/lib/i18n';
import { useBusyState } from '@/lib/refresh-tracker';

const SEVERITY_ORDER = { critical: 0, warning: 1, info: 2 } as const;

const parse = (r: { stdout: string }) => parseAudit(r.stdout);

const CONFIRM: Record<string, { title: string; ok: string }> = {
  'root-login': {
    title: tr('Запретить root вход по паролю?', 'Disable root password login?'),
    ok: tr('Запретить', 'Disable'),
  },
  'password-login': {
    title: tr('Выключить вход по паролю?', 'Turn off password login?'),
    ok: tr('Выключить', 'Turn Off'),
  },
  'auto-updates': {
    title: tr('Включить автообновления безопасности?', 'Turn on automatic security updates?'),
    ok: tr('Включить', 'Turn On'),
  },
  'lock-empty': {
    title: tr('Заблокировать пароли?', 'Lock passwords?'),
    ok: tr('Заблокировать', 'Lock'),
  },
  ntp: {
    title: tr('Включить синхронизацию времени?', 'Turn on time sync?'),
    ok: tr('Включить', 'Turn On'),
  },
};

const SSHD_NOTE = tr(
  'Настройка запишется в /etc/ssh/sshd_config.d/00-servermonitor.conf и будет проверена (sshd -t). Затем приложение войдёт на сервер заново; если не получится — всё вернётся как было. Текущее подключение не прервётся.',
  'The setting is written to /etc/ssh/sshd_config.d/00-servermonitor.conf and checked (sshd -t). Then the app logs in to the server again; if that fails, everything is rolled back. The current connection won’t drop.',
);

export default function SecurityScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const server = useServer(id);
  const theme = useTheme();
  const q = useShellQuery(id, AUDIT_COMMAND, parse, { root: true });
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');

  const audit = q.data;
  const score = audit ? auditScore(audit.checks) : null;
  const bad = (audit?.checks ?? [])
    .filter((c) => c.status === 'bad')
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  const ok = (audit?.checks ?? []).filter((c) => c.status === 'ok');
  const unknown = (audit?.checks ?? []).filter((c) => c.status === 'unknown');

  const scoreColor =
    score == null
      ? theme.textSecondary
      : score >= 85
        ? theme.success
        : score >= 60
          ? theme.warning
          : theme.danger;
  const scoreText =
    score == null
      ? tr('Проверяю…', 'Checking…')
      : bad.some((c) => c.severity === 'critical')
        ? tr('Есть серьёзные проблемы', 'Serious problems found')
        : bad.length
          ? tr('Есть что улучшить', 'Room for improvement')
          : tr('Всё в порядке', 'All good');

  const done = () => {
    if (Platform.OS !== 'web')
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
  };

  const run = async (check: Check, a: Audit) => {
    const s = getServer(id);
    if (!s) return;
    setBusy(check.id);
    try {
      await applyFix(s, check, a);
      done();
    } catch (e) {
      Alert.alert(tr('Не исправлено', 'Not fixed'), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
      q.refresh();
    }
  };

  const fix = (check: Check) => {
    const s = getServer(id);
    if (!s || !audit || !check.fix) return;
    if (check.fix === 'open-network') {
      router.push(`/server/${id}/network`);
      return;
    }
    if (check.fix === 'sudo-review') {
      reviewSudo(check);
      return;
    }
    const blocker = fixBlocker(s, check, audit);
    if (blocker) {
      Alert.alert(tr('Пока нельзя', 'Not yet possible'), blocker);
      return;
    }
    const c = CONFIRM[check.fix];
    const sshd = check.fix === 'root-login' || check.fix === 'password-login';
    const extra =
      check.fix === 'password-login'
        ? tr(
            'Все, кто сейчас входит по паролю (например, вы с компьютера), больше не смогут. Сначала добавьте их ключи на экране «SSH-ключи».',
            'Everyone who logs in with a password now (for example, you from a computer) won’t be able to. Add their keys on the SSH keys screen first.',
          )
        : '';
    Alert.alert(
      c.title,
      [check.advice, extra, sshd ? SSHD_NOTE : ''].filter(Boolean).join('\n\n'),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        ...(check.fix === 'password-login'
          ? [
              {
                text: tr('SSH-ключи', 'SSH Keys'),
                onPress: () => router.push(`/server/${id}/ssh-keys`),
              },
            ]
          : []),
        {
          text: c.ok,
          style: sshd ? ('destructive' as const) : ('default' as const),
          onPress: () => run(check, audit),
        },
      ],
    );
  };

  const reviewSudo = (check: Check) => {
    const others = (check.sudo ?? []).filter((u) => !u.me);
    const removable = others.filter((u) => u.groups.length);
    const manual = others.filter((u) => !u.groups.length);
    const message = [
      tr(
        'Выберите, у кого забрать права администратора. Пользователь, его файлы и ключи останутся — он просто перестанет быть администратором.',
        'Choose whose admin rights to remove. The user, their files and keys stay — they just stop being an admin.',
      ),
      manual.length
        ? `${tr('Вручную (права заданы в файле)', 'By hand (rights set in a file)')}: ${manual.map((u) => `${u.user} — ${u.files.join(', ')}`).join('; ')}.`
        : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    if (!removable.length) {
      Alert.alert(tr('Права sudo', 'sudo rights'), message);
      return;
    }
    const pick = (u: SudoUser) =>
      Alert.alert(
        tr(`Убрать ${u.user} из sudo?`, `Remove ${u.user} from sudo?`),
        tr(
          `${u.user} будет удалён из ${u.groups.length > 1 ? 'групп' : 'группы'} ${u.groups.join(', ')}. Если сейчас под ним кто-то работает, уже открытые сессии сохранят права до выхода.${u.files.length ? `\n\nЕщё права заданы в ${u.files.join(', ')} — этот файл нужно поправить вручную.` : ''}`,
          `${u.user} will be removed from the ${u.groups.join(', ')} ${u.groups.length > 1 ? 'groups' : 'group'}. If someone is working as this user now, open sessions keep the rights until they log out.${u.files.length ? `\n\nRights are also set in ${u.files.join(', ')} — that file has to be edited by hand.` : ''}`,
        ),
        [
          { text: tr('Отмена', 'Cancel'), style: 'cancel' },
          {
            text: tr('Убрать', 'Remove'),
            style: 'destructive',
            onPress: async () => {
              const s = getServer(id);
              if (!s) return;
              setBusy(check.id);
              try {
                await removeFromSudo(s, u);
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
            },
          },
        ],
      );
    const labels = removable.map(
      (u) => `${u.user}${u.nopasswd ? tr(' (без пароля)', ' (no password)') : ''}`,
    );
    if (Platform.OS === 'ios') {
      ActionSheetIOS.showActionSheetWithOptions(
        {
          title: tr('Права sudo', 'sudo rights'),
          message,
          options: [...labels, tr('Отмена', 'Cancel')],
          cancelButtonIndex: labels.length,
        },
        (i) => removable[i] && pick(removable[i]),
      );
    } else {
      Alert.alert(tr('Права sudo', 'sudo rights'), message, [
        ...removable.map((u, i) => ({ text: labels[i], onPress: () => pick(u) })),
        { text: tr('Отмена', 'Cancel'), style: 'cancel' as const },
      ]);
    }
  };

  const reset = () =>
    Alert.alert(
      tr('Сбросить настройки SSH от приложения?', 'Reset the app’s SSH settings?'),
      tr(
        'Файл /etc/ssh/sshd_config.d/00-servermonitor.conf будет удалён — sshd снова будет работать по своему основному конфигу (например, вход по паролю может опять включиться).',
        'The file /etc/ssh/sshd_config.d/00-servermonitor.conf will be deleted — sshd goes back to its main config (for example, password login may turn on again).',
      ),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        {
          text: tr('Сбросить', 'Reset'),
          style: 'destructive',
          onPress: async () => {
            const s = getServer(id);
            if (!s) return;
            setBusy('reset');
            try {
              await resetSshdSettings(s);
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
          },
        },
      ],
    );

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
        <View style={styles.head}>
          <View style={[styles.scoreBox, { borderColor: scoreColor }]}>
            {score == null ? (
              <Skeleton width={34} height={22} />
            ) : (
              <ThemedText style={[styles.score, { color: scoreColor }]}>{score}</ThemedText>
            )}
          </View>
          <View style={styles.flex}>
            <ThemedText style={styles.title}>{scoreText}</ThemedText>
            <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
              {audit
                ? bad.length
                  ? tr(
                      `${bad.length} из ${bad.length + ok.length} проверок требуют внимания`,
                      `${bad.length} of ${bad.length + ok.length} checks need attention`,
                    )
                  : tr(`Все ${ok.length} проверок пройдены`, `All ${ok.length} checks passed`)
                : tr(
                    `Проверяю ${server?.name ?? 'сервер'}: SSH, файрвол, обновления, учётные записи`,
                    `Checking ${server?.name ?? 'the server'}: SSH, firewall, updates, accounts`,
                  )}
            </ThemedText>
          </View>
        </View>
        {score != null && (
          <View style={[styles.track, { backgroundColor: theme.backgroundSelected }]}>
            <View style={[styles.fill, { width: `${score}%`, backgroundColor: scoreColor }]} />
          </View>
        )}
      </View>

      <ErrorText error={q.error} />

      {bad.length > 0 && (
        <Group title={tr('Требует внимания', 'Needs attention')}>
          {bad.map((c, i) => (
            <CheckRow
              key={c.id}
              check={c}
              first={i === 0}
              busy={busy === c.id}
              disabled={!!busy}
              onFix={() => fix(c)}
            />
          ))}
        </Group>
      )}

      {ok.length > 0 && (
        <Group title={tr('В порядке', 'OK')}>
          {ok.map((c, i) => (
            <CheckRow key={c.id} check={c} first={i === 0} />
          ))}
        </Group>
      )}

      {unknown.length > 0 && (
        <Group title={tr('Не удалось проверить', 'Couldn’t check')}>
          {unknown.map((c, i) => (
            <CheckRow key={c.id} check={c} first={i === 0} />
          ))}
        </Group>
      )}

      {audit?.ownSshdConf && (
        <Pressable
          disabled={!!busy}
          onPress={reset}
          style={({ pressed }) => [
            styles.card,
            styles.resetRow,
            { backgroundColor: theme.backgroundElement, opacity: pressed ? 0.7 : 1 },
          ]}>
          <View style={styles.flex}>
            <ThemedText style={[styles.rowTitle, { color: theme.danger }]}>
              {tr('Сбросить настройки SSH от приложения', 'Reset the app’s SSH settings')}
            </ThemedText>
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              {tr(
                'удалить 00-servermonitor.conf и вернуть основной конфиг sshd',
                'delete 00-servermonitor.conf and go back to the main sshd config',
              )}
            </ThemedText>
          </View>
          {busy === 'reset' && <ActivityIndicator />}
        </Pressable>
      )}

      <Group title={tr('Инструменты', 'Tools')}>
        <ToolRow
          first
          icon={{ ios: 'number', android: 'tag', web: 'tag' }}
          title={tr('Порт SSH', 'SSH port')}
          subtitle={tr(
            `сейчас ${server?.port ?? 22} — перевести на другой без потери доступа`,
            `now ${server?.port ?? 22} — move to another without losing access`,
          )}
          onPress={() => router.push(`/server/${id}/ssh-port`)}
        />
        <ToolRow
          icon={{ ios: 'lock.shield', android: 'shield', web: 'shield' }}
          title={tr('Двухфакторный вход', 'Two-factor login')}
          subtitle={tr('пароль + код из аутентификатора', 'password + authenticator code')}
          onPress={() => router.push(`/server/${id}/two-factor`)}
        />
        <ToolRow
          icon={{ ios: 'list.bullet.rectangle', android: 'list_alt', web: 'list_alt' }}
          title={tr('Журнал действий', 'Action log')}
          subtitle={tr(
            'что делалось на этом сервере с телефона',
            'what was done on this server from the phone',
          )}
          onPress={() => router.push({ pathname: '/action-log', params: { serverId: id } })}
        />
      </Group>

      {audit && (
        <ThemedText style={[styles.small, styles.footer, { color: theme.textSecondary }]}>
          {tr(
            'Проверка только читает настройки. Сервер меняется лишь по кнопке «Исправить» и после подтверждения.',
            'The audit only reads settings. The server changes only when you tap Fix and confirm.',
          )}
        </ThemedText>
      )}
    </Screen>
  );
}

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  const theme = useTheme();
  return (
    <View style={styles.group}>
      <ThemedText style={[styles.groupTitle, { color: theme.textSecondary }]}>
        {title.toUpperCase()}
      </ThemedText>
      <View style={[styles.list, { backgroundColor: theme.backgroundElement }]}>{children}</View>
    </View>
  );
}

function ToolRow({
  icon,
  title,
  subtitle,
  first,
  onPress,
}: {
  icon: SymbolViewProps['name'];
  title: string;
  subtitle?: string;
  first?: boolean;
  onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        styles.toolRow,
        !first && styles.rowLine,
        { borderTopColor: theme.border },
        pressed && { backgroundColor: theme.backgroundSelected },
      ]}>
      <SymbolView name={icon} size={22} tintColor={theme.accent} style={styles.rowIcon} />
      <View style={styles.flex}>
        <ThemedText style={styles.rowTitle}>{title}</ThemedText>
        {subtitle && (
          <ThemedText style={[styles.small, { color: theme.textSecondary }]}>{subtitle}</ThemedText>
        )}
      </View>
      <SymbolView
        name={{ ios: 'chevron.right', android: 'chevron_right', web: 'chevron_right' }}
        size={14}
        tintColor={theme.textSecondary}
      />
    </Pressable>
  );
}

function CheckRow({
  check,
  first,
  busy,
  disabled,
  onFix,
}: {
  check: Check;
  first: boolean;
  busy?: boolean;
  disabled?: boolean;
  onFix?: () => void;
}) {
  const theme = useTheme();
  const color =
    check.status === 'ok'
      ? theme.success
      : check.status === 'unknown'
        ? theme.textSecondary
        : check.severity === 'critical'
          ? theme.danger
          : check.severity === 'warning'
            ? theme.warning
            : theme.textSecondary;
  const icon: SymbolViewProps['name'] =
    check.status === 'ok'
      ? { ios: 'checkmark.circle.fill', android: 'check_circle', web: 'check_circle' }
      : check.status === 'unknown'
        ? { ios: 'questionmark.circle', android: 'help', web: 'help' }
        : check.severity === 'critical'
          ? { ios: 'xmark.octagon.fill', android: 'dangerous', web: 'dangerous' }
          : check.severity === 'warning'
            ? { ios: 'exclamationmark.triangle.fill', android: 'warning', web: 'warning' }
            : { ios: 'info.circle.fill', android: 'info', web: 'info' };
  const bad = check.status === 'bad';

  return (
    <View style={[styles.row, !first && styles.rowLine, { borderTopColor: theme.border }]}>
      <SymbolView name={icon} size={22} tintColor={color} style={styles.rowIcon} />
      <View style={styles.flex}>
        <ThemedText style={styles.rowTitle}>{check.title}</ThemedText>
        <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
          {check.detail}
        </ThemedText>
        {bad && check.advice && (
          <ThemedText style={[styles.small, styles.advice, { color: theme.textSecondary }]}>
            {check.advice}
          </ThemedText>
        )}
        {bad && check.fix && onFix && (
          <Pressable
            disabled={disabled}
            onPress={onFix}
            style={({ pressed }) => [
              styles.fixButton,
              {
                backgroundColor: theme.accent,
                opacity: disabled && !busy ? 0.4 : pressed ? 0.8 : 1,
              },
            ]}>
            {busy ? (
              <ActivityIndicator color="#fff" size="small" />
            ) : (
              <ThemedText style={styles.fixText}>
                {check.fix === 'open-network'
                  ? tr('Открыть «Порты и файрвол»', 'Open Ports & firewall')
                  : check.fix === 'sudo-review'
                    ? tr('Проверить список', 'Review list')
                    : tr('Исправить', 'Fix')}
              </ThemedText>
            )}
          </Pressable>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  card: { borderRadius: 16, padding: 16, gap: 12 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  scoreBox: {
    width: 56,
    height: 56,
    borderRadius: 28,
    borderWidth: 3,
    alignItems: 'center',
    justifyContent: 'center',
  },
  score: { fontSize: 22, lineHeight: 26, fontWeight: '700', fontVariant: ['tabular-nums'] },
  title: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  sub: { fontSize: 13, lineHeight: 18 },
  small: { fontSize: 13, lineHeight: 18 },
  track: { height: 6, borderRadius: 3, overflow: 'hidden' },
  fill: { height: 6, borderRadius: 3 },
  group: { gap: 6 },
  groupTitle: { fontSize: 13, lineHeight: 18, marginLeft: 16 },
  list: { borderRadius: 16, overflow: 'hidden' },
  row: { flexDirection: 'row', gap: 12, paddingHorizontal: 16, paddingVertical: 12 },
  rowLine: { borderTopWidth: StyleSheet.hairlineWidth },
  toolRow: { alignItems: 'center' },
  rowIcon: { width: 22, height: 22, marginTop: 1 },
  rowTitle: { fontSize: 16, lineHeight: 21, fontWeight: '500' },
  advice: { marginTop: 4 },
  fixButton: {
    alignSelf: 'flex-start',
    marginTop: 10,
    minWidth: 110,
    height: 34,
    paddingHorizontal: 14,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
  },
  fixText: { color: '#fff', fontSize: 14, lineHeight: 18, fontWeight: '600' },
  resetRow: { flexDirection: 'row', alignItems: 'center' },
  footer: { textAlign: 'center', paddingHorizontal: 16 },
});
