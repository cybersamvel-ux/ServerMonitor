import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  type ScrollViewInstance,
  View,
} from 'react-native';

import { Screen } from '@/components/screen';
import { useServerReboot } from '@/components/server-reboot';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { plural } from '@/lib/format';
import { osSupport, supportText } from '@/lib/os-eol';
import { refreshServer } from '@/lib/monitor';
import { closeServer } from '@/lib/ssh/connection-manager';
import { getServer, useServer } from '@/lib/servers';
import { updateSettings, useSettings } from '@/lib/settings';
import { useShellQuery } from '@/lib/shell-query';
import {
  JOB_LABEL,
  LIST_COMMAND,
  ensureAccess,
  fsRollbackHint,
  removeLvmSnapshot,
  jobStatus,
  parseUpdates,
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

/** A status call that hangs (socket died while the app slept) counts as failed. */
function statusWithTimeout(serverId: string, ms: number) {
  const s = getServer(serverId);
  if (!s) return Promise.resolve(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    jobStatus(s),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // Drop the stuck connection so the queue moves and the next call reconnects.
        closeServer(serverId);
        reject(new Error('timeout'));
      }, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Polls the server's background job while it runs. Restarts when the app
 * comes back to the foreground, and survives a stuck or dropped connection.
 */
function useJob(serverId: string, onFinished: (st: JobStatus) => void) {
  const [job, setJob] = useState<(JobStatus & { seenAt: number }) | null>(null);
  // Bumped to (re)start polling: on mount, after starting a job, on return to the app.
  const [run, setRun] = useState(1);
  const [polling, setPolling] = useState(true);
  // The job was seen running: report its end once, even if the app slept through it.
  const sawRunning = useRef(false);

  useEffect(() => {
    if (!polling) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      const s = getServer(serverId);
      if (!s || s.host === 'demo') return;
      if (AppState.currentState !== 'active') {
        timer = setTimeout(tick, 1000);
        return;
      }
      try {
        const st = await statusWithTimeout(serverId, 20_000);
        if (cancelled) return;
        const seenAt = Date.now();
        setJob(st ? { ...st, seenAt } : null);
        if (st?.running) {
          sawRunning.current = true;
          timer = setTimeout(tick, 2000);
        } else {
          setPolling(false);
          if (st && sawRunning.current) {
            sawRunning.current = false;
            onFinished(st);
          }
        }
      } catch {
        if (!cancelled) timer = setTimeout(tick, 3000);
      }
    };
    tick();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [serverId, polling, run, onFinished]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (st) => {
      if (st === 'active') {
        setPolling(true);
        setRun((n) => n + 1);
      }
    });
    return () => sub.remove();
  }, []);

  const watch = useCallback(() => {
    sawRunning.current = true;
    setPolling(true);
    setRun((n) => n + 1);
  }, []);
  return { job, watch };
}

export default function UpdatesScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const server = useServer(id);
  const theme = useTheme();
  const q = useShellQuery(id, LIST_COMMAND, parse, { root: true });
  const { safeUpdates: safe } = useSettings();
  const [showAll, setShowAll] = useState(false);
  const [showLog, setShowLog] = useState(false);
  const [access, setAccess] = useState<{ state: 'checking' | 'ok' | 'error'; text: string } | null>(
    null,
  );
  // Set when this screen started a safe-mode job: check SSH once it ends.
  const checkAfter = useRef(false);
  const refresh = q.refresh;

  const onFinished = useCallback(
    (st: JobStatus) => {
      refresh();
      // Cards and the dashboard: reboot flag, «Пакеты обновлены».
      refreshServer(id);
      if (!checkAfter.current || st.kind === 'refresh' || st.preflight) return;
      checkAfter.current = false;
      const s = getServer(id);
      if (!s) return;
      setAccess({ state: 'checking', text: 'Проверяю, что вход по SSH работает…' });
      ensureAccess(s).then(
        (note) => {
          if (Platform.OS !== 'web')
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
          setAccess({ state: 'ok', text: note ?? 'Вход по SSH после обновления проверен' });
        },
        (e: Error) => setAccess({ state: 'error', text: e.message }),
      );
    },
    [id, refresh],
  );
  const { job, watch } = useJob(id, onFinished);
  const { rebooting, reboot: confirmReboot } = useServerReboot(id, refresh);

  const info = q.data;
  const pkgs = info?.packages ?? [];
  const security = pkgs.filter((p) => p.security);
  const now = q.updatedAt ?? 0;
  const running = !!job?.running;
  // A finished job stays on screen for half an hour.
  const recentJob = job && (running || job.seenAt - job.startedAt < 30 * 60_000) ? job : null;
  const reboot = !!info?.reboot || !!job?.reboot;

  const start = async (kind: JobKind) => {
    const s = getServer(id);
    if (!s || !info?.pm) return;
    try {
      const ok = await startJob(s, info.pm, kind, { safe });
      if (!ok) Alert.alert('Уже идёт', 'На сервере уже выполняется операция с пакетами.');
      else {
        checkAfter.current = safe || kind === 'rollback';
        setAccess(null);
      }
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
        safe
          ? 'Безопасный режим: сначала проверка места и конфига SSH, копия /etc и версий пакетов; после — проверка входа по SSH (если сломался — конфиг SSH вернётся из копии). Можно будет откатить.'
          : 'Безопасный режим выключен: без проверок, резервной копии и отката.',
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

  const fsHint = info?.backup?.fs ? fsRollbackHint(info.backup.fs) : null;
  const confirmRollback = () =>
    Alert.alert(
      'Откатить последнее обновление?',
      (info?.pm === 'dnf'
        ? 'dnf вернёт пакеты к состоянию до обновления (dnf history rollback).'
        : 'Обновлённые пакеты вернутся к версиям из резервной копии — если старые версии ещё есть в репозитории. Новые пакеты (например, новое ядро) останутся. Копия /etc остаётся на сервере в /var/backups/servermonitor.') +
        (fsHint
          ? `\n\nЕсть и снимок файловой системы — он вернёт всё целиком. ${fsHint.text}\n${fsHint.cmd}`
          : ''),
      [
        { text: 'Отмена', style: 'cancel' },
        ...(fsHint
          ? [
              {
                text: 'Скопировать команду снимка',
                onPress: () => {
                  Clipboard.setStringAsync(fsHint.cmd).catch(() => {});
                },
              },
            ]
          : []),
        { text: 'Откатить пакеты', style: 'destructive', onPress: () => start('rollback') },
      ],
    );

  const dropLvm = () => {
    const s = getServer(id);
    const ref = info?.backup?.fs?.ref;
    if (!s || !ref) return;
    Alert.alert(
      'Удалить LVM-снимок?',
      'Пока снимок есть, запись на диск чуть медленнее, а при переполнении он становится бесполезным. Удалите его, когда убедитесь, что после обновления всё работает. Откат пакетов по копии останется.',
      [
        { text: 'Отмена', style: 'cancel' },
        {
          text: 'Удалить',
          style: 'destructive',
          onPress: () =>
            removeLvmSnapshot(s, ref)
              .then(() => q.refresh())
              .catch((e: Error) => Alert.alert('Не удалось', e.message)),
        },
      ],
    );
  };

  const support = info ? osSupport(info.osId, info.osVersion, now) : null;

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

        {support && (
          <View style={[styles.safeRow, { borderTopColor: theme.border }]}>
            <SymbolView
              name={
                support.state === 'ok'
                  ? { ios: 'calendar', android: 'event', web: 'event' }
                  : { ios: 'exclamationmark.triangle.fill', android: 'warning', web: 'warning' }
              }
              size={20}
              tintColor={
                support.state === 'ended'
                  ? theme.danger
                  : support.state === 'soon'
                    ? theme.warning
                    : theme.textSecondary
              }
            />
            <View style={styles.flex}>
              <ThemedText style={styles.safeTitle}>{support.name}</ThemedText>
              <ThemedText
                style={[
                  styles.small,
                  {
                    color:
                      support.state === 'ended'
                        ? theme.danger
                        : support.state === 'soon'
                          ? theme.warning
                          : theme.textSecondary,
                  },
                ]}>
                {[
                  supportText(support),
                  support.state === 'soon' ? `осталось ${support.daysLeft} дн.` : '',
                  support.note ?? '',
                  support.state !== 'ok' && support.next ? `переходите на ${support.next}` : '',
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </ThemedText>
            </View>
          </View>
        )}

        {info?.pm && (
          <View style={[styles.safeRow, { borderTopColor: theme.border }]}>
            <SymbolView
              name={{
                ios: 'checkmark.shield.fill',
                android: 'verified_user',
                web: 'verified_user',
              }}
              size={20}
              tintColor={safe ? theme.success : theme.textSecondary}
            />
            <View style={styles.flex}>
              <ThemedText style={styles.safeTitle}>Безопасный режим</ThemedText>
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                {`проверка до, копия /etc и версий${info.fsSnap ? `, снимок ${info.fsSnap === 'snapper' ? 'snapper' : info.fsSnap.toUpperCase()}` : ''}, контроль SSH после, откат`}
              </ThemedText>
            </View>
            <Switch value={safe} onValueChange={(v) => updateSettings({ safeUpdates: v })} />
          </View>
        )}

        {info?.backup && !info.backup.rolledBack && (
          <View style={[styles.safeRow, { borderTopColor: theme.border }]}>
            <SymbolView
              name={{
                ios: 'arrow.uturn.backward.circle',
                android: 'undo',
                web: 'undo',
              }}
              size={20}
              tintColor={theme.accent}
            />
            <View style={styles.flex}>
              <ThemedText style={styles.safeTitle}>Резервная копия</ThemedText>
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                {`перед обновлением ${ago(now - info.backup.at)}${info.backup.fs ? ` · снимок ${info.backup.fs.kind === 'snapper' ? `snapper №${info.backup.fs.ref}` : info.backup.fs.kind.toUpperCase()}` : ''}`}
              </ThemedText>
              {info.backup.fs?.kind === 'lvm' && (
                <Pressable onPress={dropLvm} hitSlop={6}>
                  <ThemedText style={[styles.small, { color: theme.accent }]}>
                    Удалить LVM-снимок
                  </ThemedText>
                </Pressable>
              )}
            </View>
            <Pressable disabled={busy} onPress={confirmRollback} hitSlop={8}>
              <ThemedText style={[styles.link, { color: theme.accent, opacity: busy ? 0.4 : 1 }]}>
                Откатить
              </ThemedText>
            </Pressable>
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
                  : recentJob.preflight
                    ? `не начато: ${recentJob.preflight}`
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
          {!recentJob.running && recentJob.sshRestored && (
            <ThemedText style={[styles.sub, { color: theme.warning }]}>
              Обновление сломало конфиг SSH — он восстановлен из резервной копии.
            </ThemedText>
          )}
          {!recentJob.running && !!recentJob.partial?.length && (
            <ThemedText style={[styles.sub, { color: theme.warning }]}>
              {`Старых версий нет в репозитории, эти пакеты остались новыми: ${recentJob.partial.map((p) => p.split(':')[0]).join(', ')}`}
            </ThemedText>
          )}
          {access && (
            <View style={styles.accessRow}>
              {access.state === 'checking' ? (
                <ActivityIndicator size="small" />
              ) : (
                <SymbolView
                  name={
                    access.state === 'ok'
                      ? { ios: 'lock.shield.fill', android: 'verified_user', web: 'verified_user' }
                      : { ios: 'exclamationmark.triangle.fill', android: 'warning', web: 'warning' }
                  }
                  size={16}
                  tintColor={access.state === 'ok' ? theme.success : theme.danger}
                />
              )}
              <ThemedText
                style={[
                  styles.sub,
                  styles.flex,
                  { color: access.state === 'error' ? theme.danger : theme.textSecondary },
                ]}>
                {access.text}
              </ThemedText>
            </View>
          )}
          {(showLog || (!recentJob.running && recentJob.exit !== 0)) && !!recentJob.log.trim() && (
            <LogBox text={recentJob.log.trim()} />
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

/** Fixed-height log that scrolls inside and follows new lines while at the bottom. */
function LogBox({ text }: { text: string }) {
  const theme = useTheme();
  const ref = useRef<ScrollViewInstance>(null);
  const atBottom = useRef(true);
  return (
    <ScrollView
      ref={ref}
      style={[styles.log, { backgroundColor: theme.backgroundSelected }]}
      contentContainerStyle={styles.logContent}
      nestedScrollEnabled
      scrollEventThrottle={100}
      onScroll={(e) => {
        const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
        atBottom.current = contentOffset.y + layoutMeasurement.height >= contentSize.height - 24;
      }}
      onContentSizeChange={() => {
        if (atBottom.current) ref.current?.scrollToEnd({ animated: false });
      }}>
      <ThemedText style={[styles.logText, { color: theme.text }]} selectable>
        {text}
      </ThemedText>
    </ScrollView>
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
  log: { height: 220, borderRadius: 10 },
  logContent: { padding: 10 },
  safeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  safeTitle: { fontSize: 15, lineHeight: 20, fontWeight: '500' },
  accessRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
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
