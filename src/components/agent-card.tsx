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
import { latestAgentVersion } from '@/lib/agent-update';
import { refreshServer } from '@/lib/monitor';
import { usePrivacy } from '@/lib/privacy';
import type { Server } from '@/lib/servers';

const MONO = Platform.select({ ios: 'Menlo', default: 'monospace' });

const FEATURES = [
  'Алерты 24/7 и push, даже когда телефон выключен',
  'Docker: контейнеры, логи, нагрузка',
  'Файрвол, сервисы, swap',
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
  const [latest, setLatest] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'install' | 'remove' | null>(null);
  const [log, setLog] = useState<string | null>(null);
  const [showLog, setShowLog] = useState(false);
  const [nonce, setNonce] = useState(0);

  useEffect(() => onAgentChanged(server.id, () => setNonce((n) => n + 1)), [server.id]);

  useEffect(() => {
    latestAgentVersion().then(setLatest);
  }, []);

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
      setLog(await installAgent(server, uninstall));
      refreshServer(server.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const remove = () =>
    Alert.alert(
      'Удалить агент?',
      'Перестанут работать алерты, управление Docker, файрволом, сервисами и swap. Правила алертов будут удалены. Мониторинг нагрузки останется.',
      [
        { text: 'Отмена', style: 'cancel' },
        { text: 'Удалить', style: 'destructive', onPress: () => run(true) },
      ],
    );

  const installed = status?.installed ? status : null;
  const outdated =
    !!installed &&
    !!latest &&
    installed.version !== 'dev' &&
    !agentAtLeast(installed.version, latest);

  const pill = !status
    ? { text: 'проверка…', color: theme.textSecondary }
    : !installed
      ? { text: 'не установлен', color: theme.warning }
      : outdated
        ? { text: `есть ${latest}`, color: theme.warning }
        : { text: 'последняя версия', color: theme.success };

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
          <ThemedText style={styles.title}>Агент smagent</ThemedText>
          <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
            {installed
              ? `версия ${installed.version}${
                  daemon == null ? '' : daemon ? ' · следит за сервером' : ' · демон не запущен'
                }`
              : status
                ? 'программа-помощник на сервере'
                : 'проверяю…'}
          </ThemedText>
        </View>
        <View style={[styles.pill, { backgroundColor: `${pill.color}1F` }]}>
          <ThemedText style={[styles.pillText, { color: pill.color }]}>{pill.text}</ThemedText>
        </View>
      </View>

      {installed && daemon === false && (
        <ThemedText style={[styles.sub, { color: theme.danger }]}>
          Демон не работает — алерты не проверяются. Переустановите агент, это перезапустит его.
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
            Ставится из релизов github.com/{AGENT_REPO} как сервис systemd. Нужен root или sudo.
          </ThemedText>
        </View>
      )}

      {busy && (
        <View style={[styles.progress, { backgroundColor: theme.backgroundSelected }]}>
          <ActivityIndicator />
          <ThemedText style={[styles.sub, styles.flex]}>
            {busy === 'remove'
              ? 'Удаляю агент…'
              : installed
                ? 'Обновляю агент… обычно 10–30 секунд'
                : 'Устанавливаю агент… обычно 10–30 секунд'}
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
            <ActionButton primary label="Установить агент" onPress={() => run(false)} />
          ) : outdated ? (
            <ActionButton primary label={`Обновить до ${latest}`} onPress={() => run(false)} />
          ) : (
            <ActionButton label="Переустановить" onPress={() => run(false)} />
          )}
          {installed && <ActionButton label="Удалить" danger onPress={remove} />}
        </View>
      )}

      {log && !busy && (
        <Pressable onPress={() => setShowLog((v) => !v)} hitSlop={6}>
          <ThemedText style={[styles.small, { color: theme.accent }]}>
            {showLog ? 'Скрыть журнал установки' : 'Готово · показать журнал установки'}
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
    height: 44,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
  },
  btnWide: { flex: 2 },
  btnText: { fontSize: 15, lineHeight: 20, fontWeight: '600' },
  log: { fontFamily: MONO, fontSize: 11, lineHeight: 15, borderRadius: 10, padding: 10 },
});
