import * as Haptics from 'expo-haptics';
import { router, useLocalSearchParams } from 'expo-router';
import { SymbolView, type SymbolViewProps } from 'expo-symbols';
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

const SEVERITY_ORDER = { critical: 0, warning: 1, info: 2 } as const;

const parse = (r: { stdout: string }) => parseAudit(r.stdout);

const CONFIRM: Record<string, { title: string; ok: string }> = {
  'root-login': { title: 'Запретить root вход по паролю?', ok: 'Запретить' },
  'password-login': { title: 'Выключить вход по паролю?', ok: 'Выключить' },
  'auto-updates': { title: 'Включить автообновления безопасности?', ok: 'Включить' },
  'lock-empty': { title: 'Заблокировать пароли?', ok: 'Заблокировать' },
  ntp: { title: 'Включить синхронизацию времени?', ok: 'Включить' },
};

const SSHD_NOTE =
  'Настройка запишется в /etc/ssh/sshd_config.d/00-servermonitor.conf и будет проверена (sshd -t). Затем приложение войдёт на сервер заново; если не получится — всё вернётся как было. Текущее подключение не прервётся.';

export default function SecurityScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const server = useServer(id);
  const theme = useTheme();
  const q = useShellQuery(id, AUDIT_COMMAND, parse, { root: true });
  const [busy, setBusy] = useState<string | null>(null);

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
      ? 'Проверяю…'
      : bad.some((c) => c.severity === 'critical')
        ? 'Есть серьёзные проблемы'
        : bad.length
          ? 'Есть что улучшить'
          : 'Всё в порядке';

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
      Alert.alert('Не исправлено', e instanceof Error ? e.message : String(e));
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
      Alert.alert('Пока нельзя', blocker);
      return;
    }
    const c = CONFIRM[check.fix];
    const sshd = check.fix === 'root-login' || check.fix === 'password-login';
    const extra =
      check.fix === 'password-login'
        ? 'Все, кто сейчас входит по паролю (например, вы с компьютера), больше не смогут. Сначала добавьте их ключи на экране «SSH-ключи».'
        : '';
    Alert.alert(
      c.title,
      [check.advice, extra, sshd ? SSHD_NOTE : ''].filter(Boolean).join('\n\n'),
      [
        { text: 'Отмена', style: 'cancel' },
        ...(check.fix === 'password-login'
          ? [{ text: 'SSH-ключи', onPress: () => router.push(`/server/${id}/ssh-keys`) }]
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
      'Выберите, у кого забрать права администратора. Пользователь, его файлы и ключи останутся — он просто перестанет быть администратором.',
      manual.length
        ? `Вручную (права заданы в файле): ${manual.map((u) => `${u.user} — ${u.files.join(', ')}`).join('; ')}.`
        : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    if (!removable.length) {
      Alert.alert('Права sudo', message);
      return;
    }
    const pick = (u: SudoUser) =>
      Alert.alert(
        `Убрать ${u.user} из sudo?`,
        `${u.user} будет удалён из ${u.groups.length > 1 ? 'групп' : 'группы'} ${u.groups.join(', ')}. Если сейчас под ним кто-то работает, уже открытые сессии сохранят права до выхода.${u.files.length ? `\n\nЕщё права заданы в ${u.files.join(', ')} — этот файл нужно поправить вручную.` : ''}`,
        [
          { text: 'Отмена', style: 'cancel' },
          {
            text: 'Убрать',
            style: 'destructive',
            onPress: async () => {
              const s = getServer(id);
              if (!s) return;
              setBusy(check.id);
              try {
                await removeFromSudo(s, u);
                done();
              } catch (e) {
                Alert.alert('Не получилось', e instanceof Error ? e.message : String(e));
              } finally {
                setBusy(null);
                q.refresh();
              }
            },
          },
        ],
      );
    const labels = removable.map((u) => `${u.user}${u.nopasswd ? ' (без пароля)' : ''}`);
    if (Platform.OS === 'ios') {
      ActionSheetIOS.showActionSheetWithOptions(
        {
          title: 'Права sudo',
          message,
          options: [...labels, 'Отмена'],
          cancelButtonIndex: labels.length,
        },
        (i) => removable[i] && pick(removable[i]),
      );
    } else {
      Alert.alert('Права sudo', message, [
        ...removable.map((u, i) => ({ text: labels[i], onPress: () => pick(u) })),
        { text: 'Отмена', style: 'cancel' as const },
      ]);
    }
  };

  const reset = () =>
    Alert.alert(
      'Сбросить настройки SSH от приложения?',
      'Файл /etc/ssh/sshd_config.d/00-servermonitor.conf будет удалён — sshd снова будет работать по своему основному конфигу (например, вход по паролю может опять включиться).',
      [
        { text: 'Отмена', style: 'cancel' },
        {
          text: 'Сбросить',
          style: 'destructive',
          onPress: async () => {
            const s = getServer(id);
            if (!s) return;
            setBusy('reset');
            try {
              await resetSshdSettings(s);
              done();
            } catch (e) {
              Alert.alert('Не получилось', e instanceof Error ? e.message : String(e));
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
              <ActivityIndicator />
            ) : (
              <ThemedText style={[styles.score, { color: scoreColor }]}>{score}</ThemedText>
            )}
          </View>
          <View style={styles.flex}>
            <ThemedText style={styles.title}>{scoreText}</ThemedText>
            <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
              {audit
                ? bad.length
                  ? `${bad.length} из ${bad.length + ok.length} проверок требуют внимания`
                  : `Все ${ok.length} проверок пройдены`
                : `Проверяю ${server?.name ?? 'сервер'}: SSH, файрвол, обновления, учётные записи`}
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
        <Group title="Требует внимания">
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
        <Group title="В порядке">
          {ok.map((c, i) => (
            <CheckRow key={c.id} check={c} first={i === 0} />
          ))}
        </Group>
      )}

      {unknown.length > 0 && (
        <Group title="Не удалось проверить">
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
              Сбросить настройки SSH от приложения
            </ThemedText>
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              удалить 00-servermonitor.conf и вернуть основной конфиг sshd
            </ThemedText>
          </View>
          {busy === 'reset' && <ActivityIndicator />}
        </Pressable>
      )}

      <Group title="Инструменты">
        <ToolRow
          first
          icon={{ ios: 'number', android: 'tag', web: 'tag' }}
          title="Порт SSH"
          subtitle={`сейчас ${server?.port ?? 22} — перевести на другой без потери доступа`}
          onPress={() => router.push(`/server/${id}/ssh-port`)}
        />
        <ToolRow
          icon={{ ios: 'lock.shield', android: 'shield', web: 'shield' }}
          title="Двухфакторный вход"
          subtitle="пароль + код из аутентификатора"
          onPress={() => router.push(`/server/${id}/two-factor`)}
        />
        <ToolRow
          icon={{ ios: 'list.bullet.rectangle', android: 'list_alt', web: 'list_alt' }}
          title="Журнал действий"
          subtitle="что делалось на этом сервере с телефона"
          onPress={() => router.push({ pathname: '/action-log', params: { serverId: id } })}
        />
      </Group>

      {audit && (
        <ThemedText style={[styles.small, styles.footer, { color: theme.textSecondary }]}>
          Проверка только читает настройки. Сервер меняется лишь по кнопке «Исправить» и после
          подтверждения.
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
                  ? 'Открыть «Порты и файрвол»'
                  : check.fix === 'sudo-review'
                    ? 'Проверить список'
                    : 'Исправить'}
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
