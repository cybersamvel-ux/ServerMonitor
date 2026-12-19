import * as Haptics from 'expo-haptics';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { SymbolView, type SymbolViewProps } from 'expo-symbols';
import { useCallback, useRef, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet, View } from 'react-native';

import { FirewallRebootNotice } from '@/components/firewall-reboot';
import { ListRow, ListSection } from '@/components/grouped-list';
import { KeyLoginSection } from '@/components/key-login-row';
import { RowActions, type RowAction } from '@/components/row-actions';
import { Screen } from '@/components/screen';
import { useServerReboot } from '@/components/server-reboot';
import { ScreenSkeleton } from '@/components/skeleton';
import { ThemedText } from '@/components/themed-text';
import { confirmAction, ErrorText, notify } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { runShell } from '@/lib/agent';
import { pl, tr } from '@/lib/i18n';
import { loginsCommand, parseLogins, passwordLoginsText } from '@/lib/logins';
import { platformOf } from '@/lib/platform';
import { useBusyState } from '@/lib/refresh-tracker';
import {
  AUDIT_COMMAND,
  applyFix,
  auditScore,
  fixBlocker,
  parseAudit,
  removeFromSudo,
  resetSshdSettings,
  type Check,
  type FixKind,
  type SudoUser,
} from '@/lib/security';
import { getServer, useServer, type Server } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';

const SEVERITY_ORDER = { critical: 0, warning: 1, info: 2 } as const;

const parse = (r: { stdout: string }) => parseAudit(r.stdout);

const CONFIRM: Partial<Record<FixKind, { title: string; ok: string }>> = {
  'root-login': {
    title: tr('Запретить root вход по паролю?', 'Disable root password login?'),
    ok: tr('Запретить', 'Disable'),
  },
  'password-login': {
    title: tr('Выключить вход по паролю?', 'Turn off password login?'),
    ok: tr('Выключить', 'Turn off'),
  },
  'auto-updates': {
    title: tr('Включить автообновления безопасности?', 'Turn on automatic security updates?'),
    ok: tr('Включить', 'Turn on'),
  },
  'lock-empty': {
    title: tr('Заблокировать пароли?', 'Lock passwords?'),
    ok: tr('Заблокировать', 'Lock'),
  },
  ntp: {
    title: tr('Включить синхронизацию времени?', 'Turn on time sync?'),
    ok: tr('Включить', 'Turn on'),
  },
  fail2ban: {
    title: tr('Включить защиту от подбора?', 'Turn on brute-force protection?'),
    ok: tr('Включить', 'Turn on'),
  },
};

const BUTTON: Partial<Record<FixKind, string>> = {
  'root-login': tr('Запретить', 'Disable'),
  'password-login': tr('Выключить', 'Turn off'),
  'lock-empty': tr('Заблокировать', 'Lock'),
  'open-network': tr('Открыть «Порты и файрвол»', 'Open Ports & firewall'),
  reboot: tr('Перезагрузить', 'Reboot'),
};

const SSHD_NOTE = tr(
  'После изменения приложение войдёт на сервер заново. Если не получится, всё вернётся как было.',
  'After the change the app logs in to the server again. If that fails, everything is rolled back.',
);

/** Who still logs in with a password: they would be locked out. Best effort. */
async function whoUsesPassword(server: Server, rootOnly: boolean) {
  try {
    const r = await runShell(server, loginsCommand(platformOf(server)), { root: true });
    return passwordLoginsText(parseLogins(r.stdout).logins, rootOnly, Date.now());
  } catch {
    return '';
  }
}

export default function SecurityScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const server = useServer(id);
  const theme = useTheme();
  const q = useShellQuery(id, AUDIT_COMMAND, parse, { root: true });
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');
  const [showOk, setShowOk] = useState(false);
  const refresh = q.refresh;
  const { rebooting, reboot } = useServerReboot(id, refresh);

  // Back from the firewall or keys screen: check again what was changed there.
  const left = useRef(false);
  useFocusEffect(
    useCallback(() => {
      if (left.current) refresh();
      left.current = false;
      return () => {
        left.current = true;
      };
    }, [refresh]),
  );

  const audit = q.data;
  const score = audit ? auditScore(audit.checks) : null;
  const bad = (audit?.checks ?? [])
    .filter((c) => c.status === 'bad')
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  const ok = (audit?.checks ?? []).filter((c) => c.status === 'ok');
  const unknown = (audit?.checks ?? []).filter((c) => c.status === 'unknown');
  const critical = bad.some((c) => c.severity === 'critical');

  const scoreColor = critical
    ? theme.danger
    : bad.some((c) => c.severity === 'warning')
      ? theme.warning
      : theme.success;

  const act = async (key: string, work: (s: Server) => Promise<void>) => {
    const s = getServer(id);
    if (!s) return;
    setBusy(key);
    try {
      await work(s);
      if (Platform.OS !== 'web')
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    } catch (e) {
      notify(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
      refresh();
    }
  };

  const fix = async (check: Check) => {
    const s = getServer(id);
    if (!s || !audit || !check.fix) return;
    if (check.fix === 'open-network') return router.push(`/server/${id}/network`);
    if (check.fix === 'reboot') return void reboot();
    const blocker = fixBlocker(s, check, audit);
    if (blocker) return notify(tr('Пока нельзя', 'Not yet possible'), blocker);
    const c = CONFIRM[check.fix];
    if (!c) return;
    const sshd = check.fix === 'root-login' || check.fix === 'password-login';
    let who = '';
    if (sshd) {
      setBusy(check.id);
      who = await whoUsesPassword(s, check.fix === 'root-login');
      setBusy(null);
    }
    const sure = await confirmAction(
      c.title,
      [check.advice, who, sshd ? SSHD_NOTE : ''].filter(Boolean).join('\n\n'),
      c.ok,
      sshd,
    );
    if (sure) await act(check.id, (x) => applyFix(x, check, audit));
  };

  const dropSudo = async (check: Check, u: SudoUser) => {
    const groups = u.groups.join(', ');
    const sure = await confirmAction(
      tr(`Забрать права администратора у ${u.user}?`, `Remove admin rights from ${u.user}?`),
      [
        tr(
          `${u.user} выйдет из ${u.groups.length > 1 ? 'групп' : 'группы'} ${groups}. Сам пользователь, его файлы и ключи останутся, а открытые сессии сохранят права до выхода.`,
          `${u.user} leaves the ${groups} ${u.groups.length > 1 ? 'groups' : 'group'}. The user, their files and keys stay; open sessions keep the rights until they log out.`,
        ),
        u.files.length
          ? tr(
              `Права заданы ещё и в ${u.files.join(', ')}: этот файл нужно поправить вручную.`,
              `Rights are also set in ${u.files.join(', ')}: edit that file by hand.`,
            )
          : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
      tr('Забрать', 'Remove'),
    );
    if (sure) await act(check.id, (s) => removeFromSudo(s, u));
  };

  const reset = async () => {
    const sure = await confirmAction(
      tr('Вернуть прежние настройки SSH?', 'Restore the previous SSH settings?'),
      tr(
        'Всё, что приложение поменяло в настройках SSH, отменится. Вход по паролю может снова включиться.',
        'Everything the app has changed in the SSH settings is undone. Password login may turn on again.',
      ),
      tr('Вернуть', 'Restore'),
    );
    if (sure) await act('reset', resetSshdSettings);
  };

  const actionsOf = (c: Check): RowAction[] => {
    if (c.fix === 'sudo-review')
      return (c.sudo ?? [])
        .filter((u) => !u.me && u.groups.length)
        .map((u) => ({
          icon: { ios: 'person.badge.minus', android: 'person_remove', web: 'person_remove' },
          label: tr(`Забрать права у ${u.user}`, `Remove from ${u.user}`),
          danger: true,
          onPress: () => void dropSudo(c, u),
        }));
    if (!c.fix) return [];
    return [
      {
        icon:
          c.fix === 'open-network'
            ? { ios: 'arrow.right', android: 'arrow_forward', web: 'arrow_forward' }
            : c.fix === 'reboot'
              ? { ios: 'arrow.clockwise', android: 'restart_alt', web: 'restart_alt' }
              : { ios: 'checkmark.shield.fill', android: 'verified_user', web: 'verified_user' },
        label: BUTTON[c.fix] ?? tr('Включить', 'Turn on'),
        onPress: () => void fix(c),
      },
    ];
  };

  return (
    <Screen refreshing={q.loading && !!audit} onRefresh={refresh}>
      <ErrorText error={q.error} />
      {!audit && q.loading && <ScreenSkeleton card={90} sections={[4]} />}

      {audit && score != null && (
        <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
          <View style={styles.head}>
            <View style={[styles.scoreBox, { borderColor: scoreColor }]}>
              <ThemedText style={[styles.score, { color: scoreColor }]}>{score}</ThemedText>
            </View>
            <View style={styles.flex}>
              <ThemedText style={styles.title}>
                {critical
                  ? tr('Сервер легко взломать', 'The server is easy to break into')
                  : bad.length
                    ? tr('Есть что улучшить', 'Room for improvement')
                    : tr('Всё в порядке', 'All good')}
              </ThemedText>
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                {bad.length
                  ? tr(
                      `${bad.length} ${pl(bad.length, 'проверка не пройдена', 'проверки не пройдены', 'проверок не пройдено', '', '')} из ${bad.length + ok.length}`,
                      `${bad.length} of ${bad.length + ok.length} checks failed`,
                    )
                  : tr(`Пройдены все проверки: ${ok.length}`, `All ${ok.length} checks passed`)}
              </ThemedText>
            </View>
          </View>
        </View>
      )}

      {server && audit && server.authType !== 'key' && <KeyLoginSection server={server} />}
      <FirewallRebootNotice serverId={id} onDone={refresh} />

      {bad.length > 0 && (
        <ListSection header={tr('Стоит исправить', 'Worth fixing')}>
          {bad.map((c) => (
            <CheckRow
              key={c.id}
              check={c}
              busy={busy === c.id || (c.fix === 'reboot' && !!rebooting)}
              disabled={!!busy || !!rebooting}
              detail={(c.fix === 'reboot' && rebooting) || c.detail}
              actions={actionsOf(c)}
            />
          ))}
        </ListSection>
      )}

      {unknown.length > 0 && (
        <ListSection header={tr('Не удалось проверить', "Couldn't check")}>
          {unknown.map((c) => (
            <CheckRow key={c.id} check={c} detail={c.detail} />
          ))}
        </ListSection>
      )}

      {ok.length > 0 && (
        <ListSection
          header={`${tr('В порядке', 'Passed')} · ${ok.length}`}
          collapsed={!showOk && bad.length > 0}
          onHeaderPress={bad.length ? () => setShowOk((x) => !x) : undefined}>
          {ok.map((c) => (
            <CheckRow key={c.id} check={c} detail={c.detail} />
          ))}
        </ListSection>
      )}

      <ListSection header={tr('Ещё', 'More')}>
        <ListRow
          key="keys"
          icon={{ ios: 'key.fill', android: 'key', web: 'key' }}
          iconColor="#0A84FF"
          title={tr('SSH-ключи', 'SSH keys')}
          subtitle={tr('Кто может войти без пароля', 'Who can log in without a password')}
          onPress={() => router.push(`/server/${id}/ssh-keys`)}
          chevron
        />
        <ListRow
          key="logins"
          icon={{ ios: 'person.badge.clock.fill', android: 'history', web: 'history' }}
          iconColor="#5E5CE6"
          title={tr('Кто заходил', 'Logins')}
          subtitle={tr(
            'Входы, попытки и блокировка адресов',
            'Logins, attempts, blocking addresses',
          )}
          onPress={() => router.push(`/server/${id}/logins`)}
          chevron
        />
        <ListRow
          key="fail2ban"
          icon={{ ios: 'lock.shield.fill', android: 'security', web: 'security' }}
          iconColor="#AF52DE"
          title={tr('Правила fail2ban', 'fail2ban rules')}
          subtitle={tr('За что и на сколько банить', 'What gets banned and for how long')}
          onPress={() => router.push(`/server/${id}/fail2ban`)}
          chevron
        />
        <ListRow
          key="trusted"
          icon={{ ios: 'hand.raised.fill', android: 'back_hand', web: 'back_hand' }}
          iconColor="#30B0C7"
          title={tr('Исключения из бана', 'Ban exceptions')}
          subtitle={tr('Адреса, которые нельзя заблокировать', 'Addresses that are never banned')}
          onPress={() => router.push(`/server/${id}/trusted`)}
          chevron
        />
        <ListRow
          key="iptables"
          icon={{ ios: 'line.3.horizontal.decrease', android: 'filter_list', web: 'filter_list' }}
          iconColor="#FF6482"
          title="iptables"
          subtitle={tr(
            'Все правила сервера, свои правила',
            'All rules of the server, your own rules',
          )}
          onPress={() => router.push(`/server/${id}/iptables`)}
          chevron
        />
        <ListRow
          key="port"
          icon={{ ios: 'number', android: 'tag', web: 'tag' }}
          iconColor="#8E8E93"
          title={tr('Порт SSH', 'SSH port')}
          value={String(server?.port ?? 22)}
          onPress={() => router.push(`/server/${id}/ssh-port`)}
          chevron
        />
        <ListRow
          key="2fa"
          icon={{ ios: 'lock.shield.fill', android: 'shield', web: 'shield' }}
          iconColor="#34C759"
          title={tr('Двухфакторный вход', 'Two-factor login')}
          subtitle={tr('Пароль и код из аутентификатора', 'Password and an authenticator code')}
          onPress={() => router.push(`/server/${id}/two-factor`)}
          chevron
        />
        <ListRow
          key="log"
          icon={{ ios: 'list.bullet.rectangle.fill', android: 'list_alt', web: 'list_alt' }}
          iconColor="#FF9500"
          title={tr('Журнал действий', 'Action log')}
          subtitle={tr('Что меняли на сервере с телефона', 'What was changed from the phone')}
          onPress={() => router.push({ pathname: '/action-log', params: { serverId: id } })}
          chevron
        />
        {audit?.ownSshdConf && (
          <ListRow
            key="reset"
            icon={{ ios: 'arrow.uturn.backward', android: 'undo', web: 'undo' }}
            iconColor="#FF3B30"
            title={tr('Вернуть прежние настройки SSH', 'Restore the previous SSH settings')}
            titleColor={theme.danger}
            subtitle={tr('Отменит то, что поменяло приложение', 'Undoes what the app has changed')}
            right={busy === 'reset' ? <ActivityIndicator /> : undefined}
            onPress={busy ? undefined : () => void reset()}
          />
        )}
      </ListSection>
    </Screen>
  );
}

/** One check; a failed one tells why it matters on a tap and has its fix at hand. */
function CheckRow({
  check,
  detail,
  busy,
  disabled,
  actions = [],
}: {
  check: Check;
  detail: string;
  busy?: boolean;
  disabled?: boolean;
  actions?: RowAction[];
}) {
  const theme = useTheme();
  const bad = check.status === 'bad';
  const [open, setOpen] = useState(false);
  // With nothing to tap, the advice is all there is: shown at once.
  const advice = bad ? check.advice : undefined;
  const shown = !!advice && (open || !actions.length);
  const [icon, color]: [SymbolViewProps['name'], string] =
    check.status === 'ok'
      ? [
          { ios: 'checkmark.circle.fill', android: 'check_circle', web: 'check_circle' },
          theme.success,
        ]
      : check.status === 'unknown'
        ? [{ ios: 'questionmark.circle.fill', android: 'help', web: 'help' }, theme.textSecondary]
        : check.severity === 'critical'
          ? [{ ios: 'xmark.octagon.fill', android: 'dangerous', web: 'dangerous' }, theme.danger]
          : check.severity === 'warning'
            ? [
                { ios: 'exclamationmark.triangle.fill', android: 'warning', web: 'warning' },
                theme.warning,
              ]
            : [{ ios: 'info.circle.fill', android: 'info', web: 'info' }, theme.accent];
  return (
    <Pressable
      disabled={!advice || !actions.length}
      onPress={() => setOpen((x) => !x)}
      accessibilityState={advice ? { expanded: shown } : undefined}
      style={styles.row}>
      <View style={styles.icon}>
        <SymbolView name={icon} size={22} tintColor={color} />
      </View>
      <View style={styles.flex}>
        <ThemedText style={styles.rowTitle}>{check.title}</ThemedText>
        <ThemedText style={[styles.small, { color: theme.textSecondary }]}>{detail}</ThemedText>
        {shown && (
          <ThemedText style={[styles.small, styles.advice, { color: theme.textSecondary }]}>
            {advice}
          </ThemedText>
        )}
        {actions.length > 0 && <RowActions actions={actions} disabled={disabled} />}
      </View>
      {busy && <ActivityIndicator />}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  card: { borderRadius: 16, padding: 16 },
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
  small: { fontSize: 13, lineHeight: 18 },
  row: { flexDirection: 'row', gap: 12, paddingHorizontal: 16, paddingVertical: 12 },
  icon: { width: 30, alignItems: 'center', paddingTop: 1 },
  rowTitle: { fontSize: 17, lineHeight: 22 },
  advice: { marginTop: 6 },
});
