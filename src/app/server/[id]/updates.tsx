import { activityDone, activityProgress } from '@/lib/live-activity';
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
import { ScreenSkeleton } from '@/components/skeleton';
import { useTheme } from '@/hooks/use-theme';
import { pl, tr } from '@/lib/i18n';
import { supports, unsupportedText } from '@/lib/capabilities';
import { osSupport, osSupportFor, supportText } from '@/lib/os-eol';
import { usePlatformReady } from '@/lib/platform-ready';
import { refreshServer } from '@/lib/monitor';
import { getServer, useServer } from '@/lib/servers';
import { updateSettings, useSettings } from '@/lib/settings';
import { useShellQuery } from '@/lib/shell-query';
import {
  JOB_LABEL,
  canRollback,
  ensureAccess,
  fsRollbackHint,
  fsSnapName,
  hasSafeMode,
  hasSecurityChannel,
  jobStatus,
  listCommand,
  parseUpdates,
  removeLvmSnapshot,
  startJob,
  upgradable,
  type JobKind,
  type JobStatus,
  type Pkg,
} from '@/lib/updates';

const MONO = Platform.select({ ios: 'Menlo', default: 'monospace' });
const PREVIEW = 12;
const parse = (r: { stdout: string }) => parseUpdates(r.stdout);

function ago(ms: number) {
  const min = Math.round(ms / 60_000);
  if (min < 1) return tr('только что', 'just now');
  if (min < 60) return tr(`${min} мин назад`, `${min} min ago`);
  const h = Math.round(min / 60);
  if (h < 48) return `${h} ${pl(h, 'час', 'часа', 'часов', 'hour', 'hours')} ${tr('назад', 'ago')}`;
  const d = Math.round(h / 24);
  return `${d} ${pl(d, 'день', 'дня', 'дней', 'day', 'days')} ${tr('назад', 'ago')}`;
}

/** A status call that hangs (socket died while the app slept) counts as failed. */
function statusWithTimeout(serverId: string, ms: number) {
  const s = getServer(serverId);
  if (!s) return Promise.resolve(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    jobStatus(s),
    new Promise<never>((_, reject) => {
      // The connection's watchdog drops a dead socket by itself; closing it here
      // would also fail every other command in flight.
      timer = setTimeout(() => reject(new Error('timeout')), ms);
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
        const key = `upd:${serverId}`;
        if (st?.running && st.kind !== 'refresh') {
          activityProgress(key, {
            title: JOB_LABEL[st.kind],
            server: s.name,
            serverId,
            step: st.log
              .split('\n')
              .filter((l) => l.trim())
              .at(-1),
          });
        } else if (st && !st.running) {
          activityDone(key, st.exit === 0);
        }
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
  const { platform, ready } = usePlatformReady(id);
  const unsupported = !!platform && !supports(platform, 'updates');
  const q = useShellQuery(id, ready && !unsupported ? listCommand(platform) : null, parse, {
    root: true,
  });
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
      setAccess({
        state: 'checking',
        text: tr('Проверяю, что вход по SSH работает…', 'Checking that SSH login works…'),
      });
      ensureAccess(s).then(
        (note) => {
          if (Platform.OS !== 'web')
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
          setAccess({
            state: 'ok',
            text:
              note ??
              tr('Вход по SSH после обновления проверен', 'SSH login verified after the update'),
          });
        },
        (e: Error) => setAccess({ state: 'error', text: e.message }),
      );
    },
    [id, refresh],
  );
  const { job, watch } = useJob(id, onFinished);
  const { rebooting, reboot: confirmReboot } = useServerReboot(id, refresh);

  const info = q.data;
  const pm = info?.pm ?? null;
  const pkgs = info?.packages ?? [];
  // zypper security patches count for «security» only.
  const all = upgradable(info);
  const security = hasSecurityChannel(pm) ? pkgs.filter((p) => p.security) : [];
  const win = pm === 'winupdate';
  const safeOn = safe && hasSafeMode(pm);
  const unit = (n: number) =>
    win
      ? pl(n, 'обновление', 'обновления', 'обновлений', 'update', 'updates')
      : pl(n, 'пакет', 'пакета', 'пакетов', 'package', 'packages');
  const now = q.updatedAt ?? 0;
  const running = !!job?.running;
  // A finished job stays on screen for half an hour.
  const recentJob = job && (running || job.seenAt - job.startedAt < 30 * 60_000) ? job : null;
  const reboot = !!info?.reboot || !!job?.reboot;

  const start = async (kind: JobKind) => {
    const s = getServer(id);
    if (!s || !info?.pm) return;
    const jobSafe = safeOn;
    try {
      const ok = await startJob(s, info.pm, kind, { safe: jobSafe });
      if (!ok)
        Alert.alert(
          tr('Уже идёт', 'Already running'),
          tr(
            'На сервере уже выполняется операция с пакетами.',
            'A package operation is already running on the server.',
          ),
        );
      else {
        checkAfter.current = (jobSafe && kind !== 'refresh') || kind === 'rollback';
        setAccess(null);
      }
      setShowLog(kind !== 'refresh');
      watch();
    } catch (e) {
      Alert.alert(
        tr('Не запустилось', 'Did not start'),
        e instanceof Error ? e.message : String(e),
      );
    }
  };

  const confirmUpgrade = (kind: 'upgrade-security' | 'upgrade-all') => {
    const n = kind === 'upgrade-all' ? all.length : security.length;
    const patches = pm === 'zypper' && kind === 'upgrade-security';
    Alert.alert(
      kind === 'upgrade-all'
        ? win
          ? tr('Установить все обновления?', 'Install all updates?')
          : tr('Обновить все пакеты?', 'Upgrade all packages?')
        : tr('Установить обновления безопасности?', 'Install security updates?'),
      [
        patches
          ? tr(
              `Будет установлено ${n} ${pl(n, 'исправление', 'исправления', 'исправлений', 'patch', 'patches')} безопасности (zypper patch).`,
              `${n} security ${pl(n, 'patch', 'patch', 'patches', 'patch', 'patches')} will be installed (zypper patch).`,
            )
          : win
            ? tr(`Будет установлено: ${n} ${unit(n)}.`, `${n} ${unit(n)} will be installed.`)
            : tr(`Будет обновлено ${n} ${unit(n)}.`, `${n} ${unit(n)} will be updated.`),
        win
          ? tr(
              'Установка идёт на сервере в фоне (задача планировщика от имени SYSTEM): её не прервёт ни обрыв связи, ни закрытие приложения. Это может занять больше часа.',
              'Installation runs in the background on the server (a SYSTEM scheduled task): a dropped connection or closing the app will not interrupt it. It can take over an hour.',
            )
          : tr(
              'Обновление идёт на сервере в фоне: его не прервёт ни обрыв связи, ни закрытие приложения.',
              'The update runs in the background on the server: a dropped connection or closing the app will not interrupt it.',
            ),
        win
          ? ''
          : safeOn
            ? canRollback(pm)
              ? tr(
                  'Безопасный режим: сначала проверка места и конфига SSH, копия /etc и версий пакетов; после — проверка входа по SSH (если сломался — конфиг SSH вернётся из копии). Можно будет откатить.',
                  'Safe mode: first a disk space and SSH config check, a backup of /etc and package versions; afterwards an SSH login check (if it breaks, the SSH config is restored from the backup). You can roll back.',
                )
              : tr(
                  'Безопасный режим: сначала проверка места и конфига SSH, копия /etc и списка пакетов; после — проверка входа по SSH (если сломался — конфиг SSH вернётся из копии). Автоматического отката пакетов здесь нет.',
                  'Safe mode: first a disk space and SSH config check, a backup of /etc and the package list; afterwards an SSH login check (if it breaks, the SSH config is restored from the backup). There is no automatic package rollback here.',
                )
            : tr(
                'Безопасный режим выключен: без проверок, резервной копии и отката.',
                'Safe mode is off: no checks, backup or rollback.',
              ),
        pm === 'apt'
          ? tr(
              'Изменённые вами конфиги сохраняются, пакеты не удаляются. Службы сами не перезапускаются — для полного эффекта может понадобиться перезагрузка.',
              'Configs you changed are kept, no packages are removed. Services are not restarted automatically — a reboot may be needed for full effect.',
            )
          : win
            ? tr(
                'Windows может потребовать перезагрузку — приложение покажет это, но само не перезагрузит.',
                'Windows may require a reboot — the app will show it but won’t reboot by itself.',
              )
            : tr(
                'Службы сами не перезапускаются — для полного эффекта может понадобиться перезагрузка.',
                'Services are not restarted automatically — a reboot may be needed for full effect.',
              ),
      ]
        .filter(Boolean)
        .join('\n\n'),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        { text: tr('Обновить', 'Update'), onPress: () => start(kind) },
      ],
    );
  };

  const fsHint = info?.backup?.fs ? fsRollbackHint(info.backup.fs) : null;
  const confirmRollback = () =>
    Alert.alert(
      tr('Откатить последнее обновление?', 'Roll back the last update?'),
      (pm === 'dnf' || pm === 'yum'
        ? tr(
            `${pm} вернёт пакеты к состоянию до обновления (${pm} history rollback).`,
            `${pm} will return packages to their pre-update state (${pm} history rollback).`,
          )
        : tr(
            'Обновлённые пакеты вернутся к версиям из резервной копии — если старые версии ещё есть в репозитории. Новые пакеты (например, новое ядро) останутся. Копия /etc остаётся на сервере в /var/backups/servermonitor.',
            'Updated packages return to the versions in the backup, if the old versions are still in the repository. New packages (such as a new kernel) stay. The /etc backup stays on the server in /var/backups/servermonitor.',
          )) +
        (fsHint
          ? tr(
              `\n\nЕсть и снимок файловой системы — он вернёт всё целиком. ${fsHint.text}\n${fsHint.cmd}`,
              `\n\nThere is also a filesystem snapshot — it restores everything. ${fsHint.text}\n${fsHint.cmd}`,
            )
          : ''),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        ...(fsHint
          ? [
              {
                text: tr('Скопировать команду снимка', 'Copy snapshot command'),
                onPress: () => {
                  Clipboard.setStringAsync(fsHint.cmd).catch(() => {});
                },
              },
            ]
          : []),
        {
          text: tr('Откатить пакеты', 'Roll back packages'),
          style: 'destructive',
          onPress: () => start('rollback'),
        },
      ],
    );

  const dropLvm = () => {
    const s = getServer(id);
    const ref = info?.backup?.fs?.ref;
    if (!s || !ref) return;
    Alert.alert(
      tr('Удалить LVM-снимок?', 'Delete the LVM snapshot?'),
      tr(
        'Пока снимок есть, запись на диск чуть медленнее, а при переполнении он становится бесполезным. Удалите его, когда убедитесь, что после обновления всё работает. Откат пакетов по копии останется.',
        'While the snapshot exists, disk writes are a bit slower, and once it fills up it becomes useless. Delete it once you are sure everything works after the update. Package rollback from the backup stays available.',
      ),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        {
          text: tr('Удалить', 'Delete'),
          style: 'destructive',
          onPress: () =>
            removeLvmSnapshot(s, ref)
              .then(() => q.refresh())
              .catch((e: Error) => Alert.alert(tr('Не удалось', 'Failed'), e.message)),
        },
      ],
    );
  };

  /** Package rollback isn't possible here, but there is a filesystem snapshot to go back to. */
  const showFsHint = () => {
    if (!fsHint) return;
    Alert.alert(tr('Как откатить', 'How to roll back'), `${fsHint.text}\n\n${fsHint.cmd}`, [
      { text: tr('Закрыть', 'Close'), style: 'cancel' },
      {
        text: tr('Скопировать команду', 'Copy command'),
        onPress: () => {
          Clipboard.setStringAsync(fsHint.cmd).catch(() => {});
        },
      },
    ]);
  };

  const confirmBase = () =>
    Alert.alert(
      tr('Обновить базовую систему FreeBSD?', 'Update the FreeBSD base system?'),
      [
        tr(
          'freebsd-update скачает и установит исправления ядра и базовой системы текущего выпуска (без перехода на новый выпуск). Пакеты pkg это не затрагивает.',
          'freebsd-update downloads and installs kernel and base system fixes for the current release (no upgrade to a new release). pkg packages are not touched.',
        ),
        tr(
          'Идёт на сервере в фоне. Если обновится ядро — понадобится перезагрузка.',
          'Runs in the background on the server. If the kernel is updated, a reboot is needed.',
        ),
        info?.fsSnap === 'bectl'
          ? tr(
              'Перед обновлением будет создана среда загрузки ZFS — в неё можно вернуться.',
              'A ZFS boot environment is created first — you can boot back into it.',
            )
          : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        { text: tr('Обновить', 'Update'), onPress: () => start('base-update') },
      ],
    );

  const support =
    osSupportFor(platform) ?? (info ? osSupport(info.osId, info.osVersion, now) : null);

  const busy = running || !!rebooting;
  const shown = showAll ? pkgs : pkgs.slice(0, PREVIEW);
  const count = all.length || security.length;
  const statusColor = !info
    ? theme.textSecondary
    : security.length
      ? theme.warning
      : count
        ? theme.accent
        : theme.success;

  if (unsupported)
    return (
      <Screen>
        <ThemedText style={[styles.sub, styles.footer, { color: theme.textSecondary }]}>
          {unsupportedText(platform)}
        </ThemedText>
      </Screen>
    );

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      {/* Summary */}
      <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
        <View style={styles.head}>
          <View style={[styles.icon, { backgroundColor: statusColor }]}>
            <SymbolView
              name={
                info && !count && !info.neverChecked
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
                ? tr('Проверяю…', 'Checking…')
                : count
                  ? `${count} ${pl(count, 'обновление', 'обновления', 'обновлений', 'update', 'updates')}`
                  : info.neverChecked
                    ? tr('Ещё не проверялось', 'Not checked yet')
                    : tr('Всё обновлено', 'Up to date')}
            </ThemedText>
            <ThemedText style={[styles.sub, { color: theme.textSecondary }]} numberOfLines={2}>
              {info
                ? [
                    security.length
                      ? tr(`${security.length} безопасности`, `${security.length} security`)
                      : '',
                    info.os,
                    info.listsAt
                      ? tr(`списки ${ago(now - info.listsAt)}`, `lists ${ago(now - info.listsAt)}`)
                      : '',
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
            {tr(
              'Поддерживаются apt, dnf, yum, zypper, pacman, apk, pkg (FreeBSD) и Windows Update.',
              'Supported: apt, dnf, yum, zypper, pacman, apk, pkg (FreeBSD) and Windows Update.',
            )}
          </ThemedText>
        )}

        {info?.neverChecked && !count && (
          <Button
            primary
            disabled={busy}
            title={tr('Проверить обновления', 'Check for updates')}
            onPress={() => start('refresh')}
          />
        )}

        {info?.pm && count > 0 && (
          <View style={styles.actions}>
            {security.length > 0 && (
              <Button
                primary
                disabled={busy}
                title={tr(`Безопасность (${security.length})`, `Security (${security.length})`)}
                onPress={() => confirmUpgrade('upgrade-security')}
              />
            )}
            {all.length > 0 && (
              <Button
                primary={!security.length}
                disabled={busy}
                title={tr(`Обновить всё (${all.length})`, `Update all (${all.length})`)}
                onPress={() => confirmUpgrade('upgrade-all')}
              />
            )}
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
                  support.state === 'soon'
                    ? tr(`осталось ${support.daysLeft} дн.`, `${support.daysLeft} days left`)
                    : '',
                  support.note ?? '',
                  support.state !== 'ok' && support.next
                    ? tr(`переходите на ${support.next}`, `upgrade to ${support.next}`)
                    : '',
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </ThemedText>
            </View>
          </View>
        )}

        {info?.freebsd && pm === 'pkg' && (
          <View style={[styles.safeRow, { borderTopColor: theme.border }]}>
            <SymbolView
              name={{ ios: 'cpu', android: 'memory', web: 'memory' }}
              size={20}
              tintColor={theme.textSecondary}
            />
            <View style={styles.flex}>
              <ThemedText style={styles.safeTitle}>
                {tr('Базовая система FreeBSD', 'FreeBSD base system')}
              </ThemedText>
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                {info.freebsd.kernel === info.freebsd.user
                  ? info.freebsd.kernel
                  : tr(
                      `ядро ${info.freebsd.kernel}, система ${info.freebsd.user}`,
                      `kernel ${info.freebsd.kernel}, userland ${info.freebsd.user}`,
                    )}
                {info.freebsd.canUpdate
                  ? tr(' · обновляется через freebsd-update', ' · updated with freebsd-update')
                  : tr(
                      ' · не RELEASE: freebsd-update не поддерживает',
                      ' · not a RELEASE: freebsd-update doesn’t support it',
                    )}
              </ThemedText>
            </View>
            {info.freebsd.canUpdate && (
              <Pressable disabled={busy} onPress={confirmBase} hitSlop={8}>
                <ThemedText style={[styles.link, { color: theme.accent, opacity: busy ? 0.4 : 1 }]}>
                  {tr('Обновить', 'Update')}
                </ThemedText>
              </Pressable>
            )}
          </View>
        )}

        {info?.pm && hasSafeMode(pm) && (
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
              <ThemedText style={styles.safeTitle}>
                {tr('Безопасный режим', 'Safe mode')}
              </ThemedText>
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                {(() => {
                  const snap = info.fsSnap ? fsSnapName(info.fsSnap) : '';
                  const back = canRollback(pm);
                  return tr(
                    `проверка до, копия /etc и версий${snap ? `, снимок ${snap}` : ''}, контроль SSH после${back ? ', откат' : ''}`,
                    `pre-check, /etc and version backup${snap ? `, ${snap} snapshot` : ''}, SSH check after${back ? ', rollback' : ''}`,
                  );
                })()}
              </ThemedText>
            </View>
            <Switch value={safe} onValueChange={(v) => updateSettings({ safeUpdates: v })} />
          </View>
        )}

        {info?.backup && !info.backup.rolledBack && (canRollback(pm) || !!info.backup.fs) && (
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
              <ThemedText style={styles.safeTitle}>{tr('Резервная копия', 'Backup')}</ThemedText>
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                {`${tr('перед обновлением', 'before update')} ${ago(now - info.backup.at)}${info.backup.fs ? ` · ${tr('снимок', 'snapshot')} ${info.backup.fs.kind === 'snapper' ? `snapper ${tr('№', '#')}${info.backup.fs.ref}` : fsSnapName(info.backup.fs.kind)}` : ''}`}
              </ThemedText>
              {info.backup.fs?.kind === 'lvm' && (
                <Pressable onPress={dropLvm} hitSlop={6}>
                  <ThemedText style={[styles.small, { color: theme.accent }]}>
                    {tr('Удалить LVM-снимок', 'Delete LVM snapshot')}
                  </ThemedText>
                </Pressable>
              )}
            </View>
            <Pressable
              disabled={busy}
              onPress={canRollback(pm) ? confirmRollback : showFsHint}
              hitSlop={8}>
              <ThemedText style={[styles.link, { color: theme.accent, opacity: busy ? 0.4 : 1 }]}>
                {canRollback(pm) ? tr('Откатить', 'Roll back') : tr('Как откатить', 'How to undo')}
              </ThemedText>
            </Pressable>
          </View>
        )}
      </View>

      <ErrorText error={q.error} />
      {q.loading && !q.data && <ScreenSkeleton card={110} sections={[6]} />}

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
                {rebooting
                  ? tr('Перезагрузка', 'Rebooting')
                  : tr('Нужна перезагрузка', 'Reboot required')}
              </ThemedText>
              <ThemedText style={[styles.sub, { color: theme.textSecondary }]} numberOfLines={3}>
                {rebooting ??
                  (info?.rebootPkgs.length
                    ? `${tr('Ждут перезагрузки:', 'Waiting for reboot:')} ${info.rebootPkgs.slice(0, 4).join(', ')}${info.rebootPkgs.length > 4 ? tr(` и ещё ${info.rebootPkgs.length - 4}`, ` and ${info.rebootPkgs.length - 4} more`) : ''}`
                    : tr(
                        'Новое ядро или библиотеки начнут работать после перезагрузки',
                        'The new kernel or libraries take effect after a reboot',
                      ))}
              </ThemedText>
            </View>
            {rebooting && <ActivityIndicator />}
          </View>
          {!rebooting && (
            <Button
              title={tr('Перезагрузить сервер', 'Reboot server')}
              disabled={busy}
              onPress={confirmReboot}
              danger
            />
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
                  ? tr(
                      `идёт ${Math.max(0, Math.round((recentJob.seenAt - recentJob.startedAt) / 1000))} с · можно закрыть приложение`,
                      `running ${Math.max(0, Math.round((recentJob.seenAt - recentJob.startedAt) / 1000))} s · you can close the app`,
                    )
                  : recentJob.preflight
                    ? tr(`не начато: ${recentJob.preflight}`, `not started: ${recentJob.preflight}`)
                    : recentJob.exit === 0
                      ? tr('готово', 'done')
                      : recentJob.exit === -1
                        ? tr(
                            'процесс пропал (сервер перезагружался?)',
                            'the process vanished (did the server reboot?)',
                          )
                        : tr(`ошибка, код ${recentJob.exit}`, `error, code ${recentJob.exit}`)}
              </ThemedText>
            </View>
            {!!recentJob.log.trim() && (
              <Pressable onPress={() => setShowLog((v) => !v)} hitSlop={8}>
                <ThemedText style={[styles.link, { color: theme.accent }]}>
                  {showLog ? tr('Скрыть', 'Hide') : tr('Лог', 'Log')}
                </ThemedText>
              </Pressable>
            )}
          </View>
          {!recentJob.running && recentJob.sshRestored && (
            <ThemedText style={[styles.sub, { color: theme.warning }]}>
              {tr(
                'Обновление сломало конфиг SSH — он восстановлен из резервной копии.',
                'The update broke the SSH config — it was restored from the backup.',
              )}
            </ThemedText>
          )}
          {!recentJob.running && !!recentJob.partial?.length && (
            <ThemedText style={[styles.sub, { color: theme.warning }]}>
              {`${tr('Старых версий нет в репозитории, эти пакеты остались новыми:', 'Old versions are not in the repository; these packages stayed new:')} ${recentJob.partial.map((p) => p.split(':')[0]).join(', ')}`}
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
            {tr('ПАКЕТЫ', 'PACKAGES')}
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
                  {showAll
                    ? tr('Свернуть', 'Show less')
                    : tr(`Показать все ${pkgs.length}`, `Show all ${pkgs.length}`)}
                </ThemedText>
              </Pressable>
            )}
          </View>
        </View>
      )}

      {info && (
        <ThemedText style={[styles.small, styles.footer, { color: theme.textSecondary }]}>
          {tr(
            `${win ? 'Сборка' : 'Ядро'} ${info.kernel}. Список берётся из последней проверки на сервере — кнопка ↻ обновит его.`,
            `${win ? 'Build' : 'Kernel'} ${info.kernel}. The list comes from the last check on the server — tap ↻ to refresh it.`,
          )}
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
          <ThemedText
            style={[styles.pkgName, styles.shrink]}
            numberOfLines={pkg.source === 'Windows Update' ? 2 : 1}>
            {pkg.name}
          </ThemedText>
          {pkg.security && (
            <View style={[styles.badge, { backgroundColor: `${theme.warning}26` }]}>
              <ThemedText style={[styles.badgeText, { color: theme.warning }]}>
                {pkg.severity
                  ? `${tr('безопасность', 'security')} · ${pkg.severity}`
                  : tr('безопасность', 'security')}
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
  // Side by side while both fit, one under the other on a narrow screen.
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  button: {
    flexGrow: 1,
    flexBasis: 160,
    minHeight: 44,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  buttonText: { fontSize: 15, lineHeight: 20, fontWeight: '600', textAlign: 'center' },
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
