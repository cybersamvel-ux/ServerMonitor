import { withActivity } from '@/lib/live-activity';
import { tr } from '@/lib/i18n';
import { SymbolView } from 'expo-symbols';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Alert, Platform, Pressable, StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { useTheme } from '@/hooks/use-theme';
import {
  AGENT_REPO,
  agentAtLeast,
  agentStatus,
  installAgent,
  onAgentChanged,
  runAgent,
  type AgentStatus,
} from '@/lib/agent';
import { AgentExtras } from '@/components/agent-extras';
import { useLatestAgentVersion } from '@/lib/agent-update';
import { isWindows, useServerPlatform } from '@/lib/platform';
import { refreshServer } from '@/lib/monitor';
import { usePrivacy } from '@/lib/privacy';
import { updateServer, type Server } from '@/lib/servers';
import { useBusyState } from '@/lib/refresh-tracker';

const MONO = Platform.select({ ios: 'Menlo', default: 'monospace' });

const FEATURES = [
  tr(
    'Алерты 24/7 и push, даже когда телефон выключен',
    'Alerts 24/7 and push, even when the phone is off',
  ),
  tr('Docker: контейнеры, логи, нагрузка', 'Docker: containers, logs, load'),
  tr('Файрвол, сервисы, swap', 'Firewall, services, swap'),
];

/** smagent on this server: version, whether it's current, install / update / remove. */
export function AgentCard({
  server,
  onChange,
}: {
  server: Server;
  onChange?: (s: AgentStatus) => void;
}) {
  const theme = useTheme();
  const privacy = usePrivacy();
  const [status, setStatus] = useState<AgentStatus | null>(null);
  const [daemon, setDaemon] = useState<boolean | null>(null);
  const latest = useLatestAgentVersion();
  const platform = useServerPlatform(server.id);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useBusyState<'install' | 'remove' | null>(
    null,
    `AgentCard.busy:${server.id}`,
  );
  const [log, setLog] = useState<string | null>(null);
  const [showLog, setShowLog] = useState(false);
  const [nonce, setNonce] = useState(0);

  useEffect(() => onAgentChanged(server.id, () => setNonce((n) => n + 1)), [server.id]);

  useEffect(() => {
    let cancelled = false;
    agentStatus(server).then(
      async (s) => {
        if (cancelled) return;
        setStatus(s);
        setError(null);
        onChange?.(s);
        if (s.installed) {
          const info = await runAgent<{ daemonRunning: boolean }>(server, ['info']).catch(
            () => null,
          );
          if (!cancelled) setDaemon(info ? info.daemonRunning : null);
        } else setDaemon(null);
      },
      (e) => !cancelled && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [server.id, nonce]);

  const run = async (uninstall: boolean) => {
    setBusy(uninstall ? 'remove' : 'install');
    setError(null);
    setLog(null);
    try {
      // installAgent tells every open screen of this server to refresh.
      const title = uninstall
        ? tr('Удаление агента', 'Removing the agent')
        : tr('Установка агента', 'Installing the agent');
      setLog(
        await withActivity(
          `agent:${server.id}`,
          { title, server: server.name, serverId: server.id },
          () => installAgent(server, uninstall),
        ),
      );
      // install.sh removes the limited sudo rule along with the agent.
      if (uninstall) updateServer(server.id, { agentSudo: false });
      refreshServer(server.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const remove = () =>
    Alert.alert(
      tr('Удалить агент?', 'Remove the agent?'),
      tr(
        'Агент, его сервис, настройки и правило sudo для него будут удалены с сервера. Перестанут работать алерты, управление Docker, файрволом, сервисами и swap. Мониторинг нагрузки на Linux останется.',
        'The agent, its service, settings and its sudo rule will be removed from the server. Alerts and management of Docker, firewall, services and swap will stop working. Load monitoring on Linux stays.',
      ),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        { text: tr('Удалить', 'Remove'), style: 'destructive', onPress: () => run(true) },
      ],
    );

  const installed = status?.installed ? status : null;
  const outdated =
    !!installed &&
    !!latest &&
    installed.version !== 'dev' &&
    !agentAtLeast(installed.version, latest);

  const pill = !status
    ? { text: tr('проверка…', 'checking…'), color: theme.textSecondary }
    : !installed
      ? { text: tr('не установлен', 'not installed'), color: theme.warning }
      : outdated
        ? { text: tr(`есть ${latest}`, `${latest} available`), color: theme.warning }
        : { text: tr('последняя версия', 'up to date'), color: theme.success };

  const iconColor = !installed ? theme.textSecondary : outdated ? theme.warning : theme.success;

  return (
    <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
      <View style={styles.head}>
        <View style={[styles.icon, { backgroundColor: iconColor }]}>
          <SymbolView
            name={{ ios: 'cpu.fill', android: 'memory', web: 'memory' }}
            size={20}
            tintColor="#fff"
          />
        </View>
        <View style={styles.flex}>
          <ThemedText style={styles.title}>{tr('Агент smagent', 'smagent agent')}</ThemedText>
          <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
            {installed
              ? `${tr('версия', 'version')} ${installed.version}${
                  daemon == null
                    ? ''
                    : daemon
                      ? tr(' · следит за сервером', ' · watching the server')
                      : tr(' · демон не запущен', ' · daemon not running')
                }`
              : status
                ? tr('программа-помощник на сервере', 'helper program on the server')
                : tr('проверяю…', 'checking…')}
          </ThemedText>
        </View>
        <View style={[styles.pill, { backgroundColor: `${pill.color}1F` }]}>
          <ThemedText style={[styles.pillText, { color: pill.color }]}>{pill.text}</ThemedText>
        </View>
      </View>

      {installed && daemon === false && (
        <ThemedText style={[styles.sub, { color: theme.danger }]}>
          {tr(
            'Демон не работает — алерты не проверяются. Переустановите агент, это перезапустит его.',
            "The daemon isn't running — alerts aren't checked. Reinstall the agent to restart it.",
          )}
        </ThemedText>
      )}

      {status && !installed && (
        <View style={styles.features}>
          {FEATURES.map((f) => (
            <View key={f} style={styles.feature}>
              <SymbolView
                name={{ ios: 'checkmark', android: 'check', web: 'check' }}
                size={12}
                weight="bold"
                tintColor={theme.success}
              />
              <ThemedText style={[styles.sub, styles.flex]}>{f}</ThemedText>
            </View>
          ))}
          <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
            {isWindows(platform)
              ? tr(
                  `Ставится из релизов github.com/${AGENT_REPO} как служба Windows. Нужна учётная запись администратора.`,
                  `Installed from github.com/${AGENT_REPO} releases as a Windows service. Requires an administrator account.`,
                )
              : tr(
                  `Ставится из релизов github.com/${AGENT_REPO} как сервис (${platform?.init ?? 'systemd'}). Нужен root, sudo или doas.`,
                  `Installed from github.com/${AGENT_REPO} releases as a service (${platform?.init ?? 'systemd'}). Requires root, sudo or doas.`,
                )}{' '}
            {tr(
              'Подпись релиза проверяется на телефоне перед установкой.',
              'The release signature is checked on the phone before installing.',
            )}
          </ThemedText>
        </View>
      )}

      {busy && (
        <View style={[styles.progress, { backgroundColor: theme.backgroundSelected }]}>
          <ActivityIndicator />
          <ThemedText style={[styles.sub, styles.flex]}>
            {busy === 'remove'
              ? tr('Удаляю агент…', 'Removing agent…')
              : installed
                ? tr('Обновляю агент… обычно 10–30 секунд', 'Updating agent… usually 10–30 seconds')
                : tr(
                    'Устанавливаю агент… обычно 10–30 секунд',
                    'Installing agent… usually 10–30 seconds',
                  )}
          </ThemedText>
        </View>
      )}

      {error && !busy && (
        <View style={[styles.progress, { backgroundColor: `${theme.danger}14` }]}>
          <SymbolView
            name={{
              ios: 'exclamationmark.triangle.fill',
              android: 'warning',
              web: 'warning',
            }}
            size={16}
            tintColor={theme.danger}
          />
          <ThemedText style={[styles.sub, styles.flex, { color: theme.danger }]}>
            {privacy.text(error)}
          </ThemedText>
        </View>
      )}

      {!busy && status && (
        <View style={styles.actions}>
          {!installed ? (
            <ActionButton
              primary
              label={tr('Установить агент', 'Install agent')}
              onPress={() => run(false)}
            />
          ) : outdated ? (
            <ActionButton
              primary
              label={tr(`Обновить до ${latest}`, `Update to ${latest}`)}
              onPress={() => run(false)}
            />
          ) : (
            <ActionButton label={tr('Переустановить', 'Reinstall')} onPress={() => run(false)} />
          )}
          {installed && <ActionButton label={tr('Удалить', 'Remove')} danger onPress={remove} />}
        </View>
      )}

      {installed && !busy && <AgentExtras server={server} version={installed.version} />}

      {log && !busy && (
        <Pressable onPress={() => setShowLog((v) => !v)} hitSlop={6}>
          <ThemedText style={[styles.small, { color: theme.accent }]}>
            {showLog
              ? tr('Скрыть журнал установки', 'Hide install log')
              : tr('Готово · показать журнал установки', 'Done · show install log')}
          </ThemedText>
        </Pressable>
      )}
      {log && showLog && (
        <ThemedText
          style={[
            styles.log,
            { color: theme.textSecondary, backgroundColor: theme.backgroundSelected },
          ]}
          selectable>
          {privacy.text(log.split('\n').slice(-12).join('\n'))}
        </ThemedText>
      )}
    </View>
  );
}

function ActionButton({
  label,
  onPress,
  primary,
  danger,
}: {
  label: string;
  onPress: () => void;
  primary?: boolean;
  danger?: boolean;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        styles.btn,
        primary ? styles.btnWide : null,
        {
          backgroundColor: primary ? theme.accent : theme.backgroundSelected,
          opacity: pressed ? 0.7 : 1,
        },
      ]}>
      <ThemedText
        style={[
          styles.btnText,
          { color: primary ? '#fff' : danger ? theme.danger : theme.accent },
        ]}>
        {label}
      </ThemedText>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  card: { borderRadius: 16, padding: 16, gap: 12 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  icon: { width: 40, height: 40, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  title: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  sub: { fontSize: 13, lineHeight: 18 },
  small: { fontSize: 12, lineHeight: 16 },
  pill: { borderRadius: 999, paddingHorizontal: 8, paddingVertical: 3 },
  pillText: { fontSize: 12, lineHeight: 16, fontWeight: '600' },
  features: { gap: 6 },
  feature: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  progress: { flexDirection: 'row', alignItems: 'center', gap: 10, borderRadius: 10, padding: 10 },
  actions: { flexDirection: 'row', gap: 8 },
  btn: {
    flex: 1,
    minHeight: 44,
    paddingVertical: 8,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
  },
  btnWide: { flex: 2 },
  btnText: { fontSize: 15, lineHeight: 20, fontWeight: '600' },
  log: { fontFamily: MONO, fontSize: 11, lineHeight: 15, borderRadius: 10, padding: 10 },
});
