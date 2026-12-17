import * as Haptics from 'expo-haptics';
import { useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Alert, Platform, Pressable, StyleSheet, View } from 'react-native';

import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { plural } from '@/lib/format';
import { getServer, useServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import {
  JOB_LABEL,
  LIST_COMMAND,
  jobStatus,
  parseUpdates,
  rebootAndWait,
  startJob,
  type JobKind,
  type JobStatus,
  type Pkg,
} from '@/lib/updates';

const MONO = Platform.select({ ios: 'Menlo', default: 'monospace' });
const PREVIEW = 12;
const parse = (r: { stdout: string }) => parseUpdates(r.stdout);

function ago(ms: number) {
  const min = Math.round(ms / 60_000);
  if (min < 1) return 'только что';
  if (min < 60) return `${min} мин назад`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} ${plural(h, 'час', 'часа', 'часов')} назад`;
  const d = Math.round(h / 24);
  return `${d} ${plural(d, 'день', 'дня', 'дней')} назад`;
}

/** Polls the server's background job while it runs. */
function useJob(serverId: string, onFinished: () => void) {
  const [job, setJob] = useState<(JobStatus & { seenAt: number }) | null>(null);
  const [polling, setPolling] = useState(true);

  useEffect(() => {
    if (!polling) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      const s = getServer(serverId);
      if (!s || s.host === 'demo') return;
      try {
        const st = await jobStatus(s);
        if (cancelled) return;
        const seenAt = Date.now();
        setJob(st ? { ...st, seenAt } : null);
        if (st?.running) timer = setTimeout(tick, 2000);
        else {
          setPolling(false);
          if (st) onFinished();
        }
      } catch {
        if (!cancelled) timer = setTimeout(tick, 4000);
      }
    };
    tick();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [serverId, polling, onFinished]);

  return { job, watch: useCallback(() => setPolling(true), []), clear: () => setJob(null) };
}

export default function UpdatesScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const server = useServer(id);
  const theme = useTheme();
  const q = useShellQuery(id, LIST_COMMAND, parse, { root: true });
  const { job, watch, clear } = useJob(id, q.refresh);
  const [showAll, setShowAll] = useState(false);
  const [showLog, setShowLog] = useState(false);
  const [rebooting, setRebooting] = useState<string | null>(null);

  const info = q.data;
  const pkgs = info?.packages ?? [];
  const security = pkgs.filter((p) => p.security);
  const now = q.updatedAt ?? 0;
  const running = !!job?.running;
  // A finished job stays on screen for half an hour.
  const recentJob = job && (running || job.seenAt - job.startedAt < 30 * 60_000) ? job : null;
  const reboot = !!info?.reboot || !!job?.reboot;

  const done = () => {
    if (Platform.OS !== 'web')
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
  };

  const start = async (kind: JobKind) => {
    const s = getServer(id);
    if (!s || !info?.pm) return;
    try {
      const ok = await startJob(s, info.pm, kind);
      if (!ok) Alert.alert('Уже идёт', 'На сервере уже выполняется операция с пакетами.');
      setShowLog(kind !== 'refresh');
      watch();
    } catch (e) {
      Alert.alert('Не запустилось', e instanceof Error ? e.message : String(e));
    }
  };

  const confirmUpgrade = (kind: 'upgrade-security' | 'upgrade-all') => {
    const n = kind === 'upgrade-all' ? pkgs.length : security.length;
    Alert.alert(
      kind === 'upgrade-all' ? 'Обновить все пакеты?' : 'Установить обновления безопасности?',
      [
        `Будет обновлено ${n} ${plural(n, 'пакет', 'пакета', 'пакетов')}.`,
        'Обновление идёт на сервере в фоне: его не прервёт ни обрыв связи, ни закрытие приложения.',
        info?.pm === 'apt'
          ? 'Изменённые вами конфиги сохраняются, пакеты не удаляются. Службы сами не перезапускаются — для полного эффекта может понадобиться перезагрузка.'
          : 'Службы сами не перезапускаются — для полного эффекта может понадобиться перезагрузка.',
      ].join('\n\n'),
      [
        { text: 'Отмена', style: 'cancel' },
        { text: 'Обновить', onPress: () => start(kind) },
      ],
    );
  };

  const confirmReboot = () =>
    Alert.alert(
      `Перезагрузить ${server?.name ?? 'сервер'}?`,
      'Сервер будет недоступен обычно 30–90 секунд: сайты и контейнеры остановятся и запустятся снова (если включён их автозапуск). Приложение дождётся, пока он вернётся.',
      [
        { text: 'Отмена', style: 'cancel' },
        {
          text: 'Перезагрузить',
          style: 'destructive',
          onPress: async () => {
            const s = getServer(id);
            if (!s) return;
            setRebooting('Отправляю команду…');
            try {
              const sec = await rebootAndWait(s, setRebooting);
              done();
              clear();
              Alert.alert('Сервер снова в сети', `Перезагрузка заняла ${sec} с.`);
            } catch (e) {
              Alert.alert('Перезагрузка', e instanceof Error ? e.message : String(e));
            } finally {
              setRebooting(null);
              q.refresh();
            }
          },
        },
      ],
    );

  const busy = running || !!rebooting;
  const shown = showAll ? pkgs : pkgs.slice(0, PREVIEW);
  const statusColor = !info
    ? theme.textSecondary
    : security.length
      ? theme.warning
      : pkgs.length
        ? theme.accent
        : theme.success;

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      {/* Summary */}
      <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
        <View style={styles.head}>
          <View style={[styles.icon, { backgroundColor: statusColor }]}>
            <SymbolView
              name={
                info && !pkgs.length
                  ? { ios: 'checkmark', android: 'check', web: 'check' }
                  : { ios: 'arrow.down', android: 'arrow_downward', web: 'arrow_downward' }
              }
              size={20}
              tintColor="#fff"
            />
          </View>
          <View style={styles.flex}>
            <ThemedText style={styles.title}>
              {!info
                ? 'Проверяю…'
                : pkgs.length
                  ? `${pkgs.length} ${plural(pkgs.length, 'обновление', 'обновления', 'обновлений')}`
                  : 'Всё обновлено'}
            </ThemedText>
            <ThemedText style={[styles.sub, { color: theme.textSecondary }]} numberOfLines={2}>
              {info
                ? [
                    security.length ? `${security.length} безопасности` : '',
                    info.os,
                    info.listsAt ? `списки ${ago(now - info.listsAt)}` : '',
                  ]
                    .filter(Boolean)
                    .join(' · ')
                : (server?.name ?? '')}
            </ThemedText>
          </View>
          {info?.pm && (
            <Pressable
              disabled={busy}
              onPress={() => start('refresh')}
              hitSlop={8}
              style={({ pressed }) => ({ opacity: busy ? 0.35 : pressed ? 0.5 : 1 })}>
              <SymbolView
                name={{ ios: 'arrow.clockwise', android: 'refresh', web: 'refresh' }}
                size={20}
                tintColor={theme.accent}
              />
            </Pressable>
          )}
        </View>

        {info && !info.pm && (
          <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
            Поддерживаются apt (Debian, Ubuntu) и dnf (RHEL, Rocky, Alma, Fedora).
          </ThemedText>
        )}

        {info?.pm && pkgs.length > 0 && (
          <View style={styles.actions}>
            {security.length > 0 && (
              <Button
                primary
                disabled={busy}
                title={`Безопасность (${security.length})`}
                onPress={() => confirmUpgrade('upgrade-security')}
              />
            )}
            <Button
              primary={!security.length}
              disabled={busy}
              title={`Обновить всё (${pkgs.length})`}
              onPress={() => confirmUpgrade('upgrade-all')}
            />
          </View>
        )}
      </View>

      <ErrorText error={q.error} />
      {q.loading && !q.data && <ActivityIndicator style={styles.loader} />}

      {/* Reboot */}
      {(reboot || rebooting) && (
        <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
          <View style={styles.head}>
            <View style={[styles.icon, { backgroundColor: theme.warning }]}>
              <SymbolView
                name={{ ios: 'arrow.clockwise', android: 'restart_alt', web: 'restart_alt' }}
                size={20}
                tintColor="#fff"
              />
            </View>
            <View style={styles.flex}>
              <ThemedText style={styles.title}>
                {rebooting ? 'Перезагрузка' : 'Нужна перезагрузка'}
              </ThemedText>
              <ThemedText style={[styles.sub, { color: theme.textSecondary }]} numberOfLines={3}>
                {rebooting ??
                  (info?.rebootPkgs.length
                    ? `Ждут перезагрузки: ${info.rebootPkgs.slice(0, 4).join(', ')}${info.rebootPkgs.length > 4 ? ` и ещё ${info.rebootPkgs.length - 4}` : ''}`
                    : 'Новое ядро или библиотеки начнут работать после перезагрузки')}
              </ThemedText>
            </View>
            {rebooting && <ActivityIndicator />}
          </View>
          {!rebooting && (
            <Button title="Перезагрузить сервер" disabled={busy} onPress={confirmReboot} danger />
          )}
        </View>
      )}

      {/* Job */}
      {recentJob && (
        <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
          <View style={styles.head}>
            {recentJob.running ? (
              <ActivityIndicator />
            ) : (
              <SymbolView
                name={
                  recentJob.exit === 0
                    ? { ios: 'checkmark.circle.fill', android: 'check_circle', web: 'check_circle' }
                    : { ios: 'xmark.octagon.fill', android: 'error', web: 'error' }
                }
                size={24}
                tintColor={recentJob.exit === 0 ? theme.success : theme.danger}
              />
            )}
            <View style={styles.flex}>
              <ThemedText style={styles.jobTitle}>{JOB_LABEL[recentJob.kind]}</ThemedText>
              <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                {recentJob.running
                  ? `идёт ${Math.max(0, Math.round((recentJob.seenAt - recentJob.startedAt) / 1000))} с · можно закрыть приложение`
                  : recentJob.exit === 0
                    ? 'готово'
                    : recentJob.exit === -1
                      ? 'процесс пропал (сервер перезагружался?)'
                      : `ошибка, код ${recentJob.exit}`}
              </ThemedText>
            </View>
            {!!recentJob.log.trim() && (
              <Pressable onPress={() => setShowLog((v) => !v)} hitSlop={8}>
                <ThemedText style={[styles.link, { color: theme.accent }]}>
                  {showLog ? 'Скрыть' : 'Лог'}
                </ThemedText>
              </Pressable>
            )}
          </View>
          {(showLog || (!recentJob.running && recentJob.exit !== 0)) && !!recentJob.log.trim() && (
            <View style={[styles.log, { backgroundColor: theme.backgroundSelected }]}>
              <ThemedText style={[styles.logText, { color: theme.text }]} selectable>
                {recentJob.log.trim().split('\n').slice(-14).join('\n')}
              </ThemedText>
            </View>
          )}
        </View>
      )}

      {/* Packages */}
      {pkgs.length > 0 && (
        <View style={styles.group}>
          <ThemedText style={[styles.groupTitle, { color: theme.textSecondary }]}>
            ПАКЕТЫ
          </ThemedText>
          <View style={[styles.list, { backgroundColor: theme.backgroundElement }]}>
            {shown.map((p, i) => (
              <PkgRow key={`${p.name}.${p.arch}`} pkg={p} first={i === 0} />
            ))}
            {pkgs.length > PREVIEW && (
              <Pressable
                onPress={() => setShowAll((v) => !v)}
                style={[styles.more, { borderTopColor: theme.border }]}>
                <ThemedText style={[styles.link, { color: theme.accent }]}>
                  {showAll ? 'Свернуть' : `Показать все ${pkgs.length}`}
                </ThemedText>
              </Pressable>
            )}
          </View>
        </View>
      )}

      {info && (
        <ThemedText style={[styles.small, styles.footer, { color: theme.textSecondary }]}>
          {`Ядро ${info.kernel}. Список берётся из последней проверки на сервере — кнопка ↻ обновит его.`}
        </ThemedText>
      )}
    </Screen>
  );
}

function PkgRow({ pkg, first }: { pkg: Pkg; first: boolean }) {
  const theme = useTheme();
  return (
    <View style={[styles.row, !first && styles.rowLine, { borderTopColor: theme.border }]}>
      <View style={styles.flex}>
        <View style={styles.nameRow}>
          <ThemedText style={[styles.pkgName, styles.shrink]} numberOfLines={1}>
            {pkg.name}
          </ThemedText>
          {pkg.security && (
            <View style={[styles.badge, { backgroundColor: `${theme.warning}26` }]}>
              <ThemedText style={[styles.badgeText, { color: theme.warning }]}>
                {pkg.severity ? `безопасность · ${pkg.severity}` : 'безопасность'}
              </ThemedText>
            </View>
          )}
        </View>
        <ThemedText
          style={[styles.small, { color: theme.textSecondary, fontFamily: MONO }]}
          numberOfLines={1}>
          {pkg.from ? `${pkg.from} → ${pkg.version}` : pkg.version}
        </ThemedText>
      </View>
    </View>
  );
}

function Button({
  title,
  onPress,
  disabled,
  primary,
  danger,
}: {
  title: string;
  onPress: () => void;
  disabled?: boolean;
  primary?: boolean;
  danger?: boolean;
}) {
  const theme = useTheme();
  const bg = danger ? theme.danger : primary ? theme.accent : theme.backgroundSelected;
  return (
    <Pressable
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        { backgroundColor: bg, opacity: disabled ? 0.4 : pressed ? 0.8 : 1 },
      ]}>
      <ThemedText
        style={[styles.buttonText, { color: primary || danger ? '#fff' : theme.accent }]}
        numberOfLines={1}>
        {title}
      </ThemedText>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  shrink: { flexShrink: 1 },
  loader: { marginTop: 24 },
  card: { borderRadius: 16, padding: 16, gap: 12 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  icon: { width: 40, height: 40, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  title: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  jobTitle: { fontSize: 16, lineHeight: 21, fontWeight: '600' },
  sub: { fontSize: 13, lineHeight: 18 },
  small: { fontSize: 12, lineHeight: 16 },
  link: { fontSize: 15, lineHeight: 20, fontWeight: '500' },
  actions: { flexDirection: 'row', gap: 8 },
  button: {
    flex: 1,
    height: 44,
    paddingHorizontal: 12,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  buttonText: { fontSize: 15, lineHeight: 20, fontWeight: '600' },
  log: { borderRadius: 10, padding: 10 },
  logText: { fontFamily: MONO, fontSize: 11, lineHeight: 15 },
  group: { gap: 6 },
  groupTitle: { fontSize: 13, lineHeight: 18, marginLeft: 16 },
  list: { borderRadius: 16, overflow: 'hidden' },
  row: { flexDirection: 'row', paddingHorizontal: 16, paddingVertical: 10, minHeight: 52 },
  rowLine: { borderTopWidth: StyleSheet.hairlineWidth },
  nameRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  pkgName: { fontSize: 15, lineHeight: 20, fontWeight: '500' },
  badge: { paddingHorizontal: 6, height: 18, borderRadius: 9, justifyContent: 'center' },
  badgeText: { fontSize: 10.5, lineHeight: 13, fontWeight: '600' },
  more: { borderTopWidth: StyleSheet.hairlineWidth, paddingVertical: 12, alignItems: 'center' },
  footer: { textAlign: 'center', paddingHorizontal: 16 },
});
