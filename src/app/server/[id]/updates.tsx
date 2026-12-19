import { activityDone, activityProgress } from '@/lib/live-activity';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { router, useFocusEffect, useLocalSearchParams, type Href } from 'expo-router';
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

import { Button } from '@/components/button';
import { FoldIcon, ListRow, ListSection } from '@/components/grouped-list';
import { RowActions, type RowAction } from '@/components/row-actions';
import { Screen } from '@/components/screen';
import { useServerReboot } from '@/components/server-reboot';
import { ThemedText } from '@/components/themed-text';
import { confirmAction, ErrorText, notify } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { useTheme } from '@/hooks/use-theme';
import { pl, tr } from '@/lib/i18n';
import { supports, unsupportedText } from '@/lib/capabilities';
import { osSupport, osSupportFor, supportText } from '@/lib/os-eol';
import { usePlatformReady } from '@/lib/platform-ready';
import { usePrivacy } from '@/lib/privacy';
import { useBusyState } from '@/lib/refresh-tracker';
import { isSshService, serviceAction, shortService } from '@/lib/services';
import { refreshServer } from '@/lib/monitor';
import { getServer, useServer } from '@/lib/servers';
import { updateSettings, useSettings } from '@/lib/settings';
import { useShellQuery } from '@/lib/shell-query';
import {
  JOB_LABEL,
  WAIT_TEXT,
  canPick,
  canRollback,
  ensureAccess,
  fsRollbackHint,
  fsSnapName,
  hasSafeMode,
  jobStatus,
  listCommand,
  parseUpdates,
  removeLvmSnapshot,
  restartableNow,
  rollbackPlan,
  securityUpdates,
  setHold,
  startJob,
  upgradable,
  type JobKind,
  type JobStatus,
  type Pkg,
  type UpdPm,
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

/** apt tells the same package of two architectures apart as "libc6:i386". */
const aptName = (p: Pkg, pm: UpdPm | null) =>
  pm === 'apt' && p.arch && p.arch !== 'all' ? `${p.name}:${p.arch}` : p.name;

function lasted(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 90 ? `${s} ${tr('с', 's')}` : `${Math.round(s / 60)} ${tr('мин', 'min')}`;
}

/** «a, b, c и ещё 4» */
function names(list: string[], max = 6) {
  const rest = list.length - max;
  return (
    list.slice(0, max).join(', ') + (rest > 0 ? tr(` и ещё ${rest}`, ` and ${rest} more`) : '')
  );
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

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
  /** Looks once more: something else (a bulk update) may have started a job meanwhile. */
  const check = useCallback(() => {
    setPolling(true);
    setRun((n) => n + 1);
  }, []);
  return { job, watch, check };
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
  const [opened, setOpened] = useState<string | null>(null);
  const [working, setWorking] = useBusyState<string | null>(null, 'updates.working');
  const privacy = usePrivacy();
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
  const { job, watch, check } = useJob(id, onFinished);
  // Back from another screen: a bulk update or the security screen may have changed things.
  const left = useRef<'security' | 'other' | null>(null);
  useFocusEffect(
    useCallback(() => {
      if (left.current) check();
      if (left.current === 'security') refresh();
      left.current = null;
      return () => {
        left.current ??= 'other';
      };
    }, [check, refresh]),
  );
  const { rebooting, reboot: confirmReboot } = useServerReboot(id, refresh);

  const info = q.data;
  const pm = info?.pm ?? null;
  const pkgs = info?.packages ?? [];
  // zypper security patches count for «security» only.
  const all = upgradable(info);
  const security = securityUpdates(info);
  const waiting = pkgs.filter((p) => p.wait);
  const win = pm === 'winupdate';
  const safeOn = safe && hasSafeMode(pm);
  const unit = (n: number) =>
    win
      ? pl(n, 'обновление', 'обновления', 'обновлений', 'update', 'updates')
      : pl(n, 'пакет', 'пакета', 'пакетов', 'package', 'packages');
  const now = q.updatedAt ?? 0;
  const running = !!job?.running;
  // A finished job stays on screen for half an hour after its end, a failed one for a day.
  // A check that went well has nothing to add to the list itself.
  const recentJob =
    job &&
    (running ||
      (job.seenAt - (job.endedAt ?? job.startedAt) < (job.exit === 0 ? 30 : 24 * 60) * 60_000 &&
        (job.kind !== 'refresh' || job.exit !== 0 || !!job.repoErrors)))
      ? job
      : null;
  const reboot = !!info?.reboot || !!job?.reboot;

  const start = async (kind: JobKind, packages?: string[]) => {
    const s = getServer(id);
    if (!s || !info?.pm) return;
    const jobSafe = safeOn;
    try {
      const ok = await startJob(s, info.pm, kind, { safe: jobSafe, packages });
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
      Alert.alert(tr('Не запустилось', 'Did not start'), privacy.text(errorText(e)));
    }
  };

  const confirmUpgrade = (
    kind: 'upgrade-security' | 'upgrade-all' | 'upgrade-packages',
    pkg?: string,
  ) => {
    const n = kind === 'upgrade-all' ? all.length : security.length;
    const patches = pm === 'zypper' && kind === 'upgrade-security';
    Alert.alert(
      kind === 'upgrade-all'
        ? win
          ? tr('Установить все обновления?', 'Install all updates?')
          : tr('Обновить все пакеты?', 'Upgrade all packages?')
        : pkg
          ? tr(`Обновить ${pkg.split(':')[0]}?`, `Update ${pkg.split(':')[0]}?`)
          : tr('Установить обновления безопасности?', 'Install security updates?'),
      [
        pkg
          ? tr(
              'Вместе с ним обновятся пакеты, без новых версий которых он не работает.',
              'Packages it cannot work without in their new versions are updated with it.',
            )
          : patches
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
        { text: tr('Обновить', 'Update'), onPress: () => start(kind, pkg ? [pkg] : undefined) },
      ],
    );
  };

  const fsHint = info?.backup?.fs ? fsRollbackHint(info.backup.fs) : null;
  const snapshotToo = fsHint
    ? tr(
        `\n\nЕсть и снимок файловой системы — он вернёт всё целиком. ${fsHint.text}\n${fsHint.cmd}`,
        `\n\nThere is also a filesystem snapshot — it restores everything. ${fsHint.text}\n${fsHint.cmd}`,
      )
    : '';
  const copySnapshot = fsHint
    ? [
        {
          text: tr('Скопировать команду снимка', 'Copy snapshot command'),
          onPress: () => {
            Clipboard.setStringAsync(fsHint.cmd).catch(() => {});
          },
        },
      ]
    : [];
  const confirmRollback = async () => {
    const s = getServer(id);
    if (!s) return;
    let text = tr(
      `${pm} вернёт пакеты к состоянию до обновления (${pm} history rollback).`,
      `${pm} will return packages to their pre-update state (${pm} history rollback).`,
    );
    if (pm === 'apt') {
      // Ubuntu and Debian drop old versions quickly: say beforehand what can come back.
      setWorking('rollback');
      let plan;
      try {
        plan = await rollbackPlan(s);
      } catch (e) {
        notify(tr('Не удалось проверить', 'Could not check'), privacy.text(errorText(e)));
        return;
      } finally {
        setWorking(null);
      }
      if (!plan.back.length) {
        const gone = plan.gone.length > 0;
        Alert.alert(
          gone
            ? tr('Вернуть пакеты нельзя', 'Packages can’t be rolled back')
            : tr('Откатывать нечего', 'Nothing to roll back'),
          gone
            ? tr(
                `Прежних версий уже нет в репозитории: ${names(plan.gone)}. Копия /etc лежит на сервере в /var/backups/servermonitor.`,
                `The previous versions are no longer in the repository: ${names(plan.gone)}. The /etc backup is on the server in /var/backups/servermonitor.`,
              ) + snapshotToo
            : tr(
                'Версии пакетов те же, что в резервной копии.',
                'Package versions are the same as in the backup.',
              ),
          [{ text: tr('Закрыть', 'Close'), style: 'cancel' }, ...(gone ? copySnapshot : [])],
        );
        return;
      }
      text = [
        tr(
          `Вернутся к прежним версиям: ${names(plan.back)}.`,
          `Back to the previous versions: ${names(plan.back)}.`,
        ),
        plan.gone.length
          ? tr(
              `Останутся новыми, старых версий уже нет в репозитории: ${names(plan.gone)}.`,
              `Stay new, the old versions are no longer in the repository: ${names(plan.gone)}.`,
            )
          : '',
        tr(
          'Добавленные при обновлении пакеты (например, новое ядро) не удаляются. Копия /etc остаётся на сервере в /var/backups/servermonitor.',
          'Packages the update added (such as a new kernel) are not removed. The /etc backup stays on the server in /var/backups/servermonitor.',
        ),
      ]
        .filter(Boolean)
        .join('\n\n');
    }
    Alert.alert(
      tr('Откатить последнее обновление?', 'Roll back the last update?'),
      text + snapshotToo,
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        ...copySnapshot,
        {
          text: tr('Откатить пакеты', 'Roll back packages'),
          style: 'destructive',
          onPress: () => start('rollback'),
        },
      ],
    );
  };

  const hold = async (pkg: Pkg, on: boolean) => {
    const s = getServer(id);
    if (!s) return;
    if (
      on &&
      !(await confirmAction(
        tr(`Заморозить ${pkg.name}?`, `Put ${pkg.name} on hold?`),
        tr(
          'Пакет останется на текущей версии: его не тронут ни приложение, ни автообновления. Исправления безопасности он тоже не получит, пока вы его не разморозите.',
          'The package stays at its current version: neither the app nor automatic updates touch it. It gets no security fixes either until you release it.',
        ),
        tr('Заморозить', 'Hold'),
        false,
      ))
    )
      return;
    setWorking(pkg.name);
    try {
      await setHold(s, aptName(pkg, pm), on);
      setOpened(null);
      refresh();
    } catch (e) {
      notify(tr('Не получилось', 'Didn’t work'), privacy.text(errorText(e)));
    } finally {
      setWorking(null);
    }
  };

  const stale = (info?.stale ?? []).map(shortService);
  // SSH last: were it to fail, the others are done by then.
  const staleNow = stale
    .filter(restartableNow)
    .sort((a, b) => Number(isSshService(a)) - Number(isSshService(b)));
  const staleLater = stale.filter((x) => !restartableNow(x));
  const restartStale = async () => {
    const s = getServer(id);
    if (!s || !staleNow.length) return;
    if (
      !(await confirmAction(
        tr('Перезапустить службы?', 'Restart the services?'),
        tr(
          `${names(staleNow, 12)}.\n\nКаждая будет недоступна несколько секунд. Если в настройках nginx, Apache или SSH есть ошибка, приложение их не тронет.`,
          `${names(staleNow, 12)}.\n\nEach one is unavailable for a few seconds. If the nginx, Apache or SSH configuration has an error, the app leaves it alone.`,
        ),
        tr('Перезапустить', 'Restart'),
        false,
      ))
    )
      return;
    const failed: string[] = [];
    for (const name of staleNow) {
      setWorking(`svc:${name}`);
      try {
        await serviceAction(s, name, 'restart');
      } catch (e) {
        failed.push(`${name}: ${errorText(e)}`);
      }
    }
    setWorking(null);
    refresh();
    if (failed.length)
      notify(
        tr('Не все службы перезапустились', 'Some services did not restart'),
        privacy.text(failed.join('\n\n')),
      );
    else if (Platform.OS !== 'web')
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
  };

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
              .catch((e: Error) =>
                Alert.alert(tr('Не удалось', 'Failed'), privacy.text(e.message)),
              ),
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

  const busy = running || !!rebooting || !!working;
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

  const snap = info?.fsSnap ? fsSnapName(info.fsSnap) : '';
  const backup =
    info?.backup && !info.backup.rolledBack && (canRollback(pm) || !!info.backup.fs)
      ? info.backup
      : null;
  const checking = running && job?.kind === 'refresh';
  const both = security.length > 0 && security.length < count;

  return (
    <Screen
      refreshing={q.loading && !!q.data}
      onRefresh={() => {
        refresh();
        check();
      }}>
      {/* Summary */}
      <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
        <View style={styles.head}>
          <View style={[styles.icon, { backgroundColor: statusColor }]}>
            <SymbolView
              name={
                info?.pm && !count && !info.neverChecked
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
                ? q.error
                  ? tr('Не удалось проверить', 'Could not check')
                  : tr('Смотрю, что можно обновить…', 'Looking for updates…')
                : !info.pm
                  ? tr('Обновления недоступны', 'Updates not available')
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
                    waiting.length
                      ? tr(`${waiting.length} отложено`, `${waiting.length} deferred`)
                      : '',
                    info.listsAt
                      ? tr(
                          `проверено ${ago(now - info.listsAt)}`,
                          `checked ${ago(now - info.listsAt)}`,
                        )
                      : info.os,
                  ]
                    .filter(Boolean)
                    .join(' · ')
                : (server?.name ?? '')}
            </ThemedText>
          </View>
        </View>

        {info && !info.pm && (
          <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
            {tr(
              'Поддерживаются apt, dnf, yum, zypper, pacman, apk, pkg (FreeBSD) и Windows Update.',
              'Supported: apt, dnf, yum, zypper, pacman, apk, pkg (FreeBSD) and Windows Update.',
            )}
          </ThemedText>
        )}

        {info?.pm && (
          <View style={styles.actions}>
            {both && (
              <Button
                disabled={busy}
                title={tr(
                  `Только безопасность (${security.length})`,
                  `Security only (${security.length})`,
                )}
                onPress={() => confirmUpgrade('upgrade-security')}
              />
            )}
            {count > 0 && (
              <Button
                variant={both ? 'secondary' : 'primary'}
                disabled={busy}
                title={tr(`Обновить всё (${count})`, `Update all (${count})`)}
                onPress={() => confirmUpgrade(all.length ? 'upgrade-all' : 'upgrade-security')}
              />
            )}
            <Button
              variant={info.neverChecked && !count ? 'primary' : 'secondary'}
              disabled={busy}
              title={
                checking
                  ? tr('Проверяю…', 'Checking…')
                  : tr('Проверить обновления', 'Check for updates')
              }
              onPress={() => start('refresh')}
            />
          </View>
        )}
      </View>

      <ErrorText error={q.error && privacy.text(q.error.message)} />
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
                    ? `${tr('Ждут перезагрузки:', 'Waiting for reboot:')} ${names(info.rebootPkgs, 4)}`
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
              onPress={() => void confirmReboot()}
              variant="danger"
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
                  recentJob.exit !== 0
                    ? { ios: 'xmark.octagon.fill', android: 'error', web: 'error' }
                    : recentJob.repoErrors
                      ? { ios: 'exclamationmark.triangle.fill', android: 'warning', web: 'warning' }
                      : {
                          ios: 'checkmark.circle.fill',
                          android: 'check_circle',
                          web: 'check_circle',
                        }
                }
                size={24}
                tintColor={
                  recentJob.exit !== 0
                    ? theme.danger
                    : recentJob.repoErrors
                      ? theme.warning
                      : theme.success
                }
              />
            )}
            <View style={styles.flex}>
              <ThemedText style={styles.jobTitle}>{JOB_LABEL[recentJob.kind]}</ThemedText>
              <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                {recentJob.running
                  ? tr(
                      `идёт ${lasted(recentJob.seenAt - recentJob.startedAt)} · приложение можно закрыть`,
                      `running for ${lasted(recentJob.seenAt - recentJob.startedAt)} · you can close the app`,
                    )
                  : recentJob.preflight
                    ? tr(`не начато: ${recentJob.preflight}`, `not started: ${recentJob.preflight}`)
                    : recentJob.exit === 0
                      ? recentJob.endedAt
                        ? tr(
                            `готово ${ago(recentJob.seenAt - recentJob.endedAt)} · заняло ${lasted(recentJob.endedAt - recentJob.startedAt)}`,
                            `done ${ago(recentJob.seenAt - recentJob.endedAt)} · took ${lasted(recentJob.endedAt - recentJob.startedAt)}`,
                          )
                        : tr('готово', 'done')
                      : recentJob.exit === -1
                        ? tr(
                            'прервалось: сервер перезагрузили или процесс остановили',
                            'interrupted: the server was rebooted or the process was stopped',
                          )
                        : tr(
                            `не получилось, причина в конце журнала (код ${recentJob.exit})`,
                            `failed, the reason is at the end of the log (code ${recentJob.exit})`,
                          )}
              </ThemedText>
            </View>
            {!!recentJob.log.trim() && (recentJob.running || recentJob.exit === 0) && (
              <TextLink
                title={showLog ? tr('Скрыть', 'Hide') : tr('Журнал', 'Log')}
                onPress={() => setShowLog((v) => !v)}
              />
            )}
          </View>
          {!recentJob.running && !!recentJob.repoErrors && (
            <ThemedText style={[styles.sub, { color: theme.warning }]}>
              {`${tr('Не ответили репозитории, их обновлений в списке может не быть:', 'Repositories that did not respond, their updates may be missing from the list:')}\n${privacy.text(recentJob.repoErrors.join('\n'))}`}
            </ThemedText>
          )}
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
              {`${tr('Эти пакеты вернуть не удалось, они остались новыми:', 'These packages could not be rolled back and stayed new:')} ${recentJob.partial.map((p) => p.split(':')[0]).join(', ')}`}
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
                {privacy.text(access.text)}
              </ThemedText>
            </View>
          )}
          {(showLog || (!recentJob.running && recentJob.exit !== 0)) && !!recentJob.log.trim() && (
            <LogBox text={privacy.text(recentJob.log.trim())} />
          )}
        </View>
      )}

      {/* Services on old libraries */}
      {stale.length > 0 && !reboot && !running && (
        <ListSection
          header={tr('Работают на старых версиях', 'Running old versions')}
          footer={[
            tr(
              'Библиотеки обновлены, но эти службы запущены раньше и ещё держат старые.',
              'The libraries are updated, but these services started earlier and still use the old ones.',
            ),
            staleLater.length
              ? tr(
                  `Подхватят новые после перезагрузки сервера: ${names(staleLater)}.`,
                  `Pick up the new ones after a server reboot: ${names(staleLater)}.`,
                )
              : '',
          ]
            .filter(Boolean)
            .join(' ')}>
          {staleNow.length > 0 ? (
            <ListRow
              key="restart"
              icon={{ ios: 'arrow.triangle.2.circlepath', android: 'sync', web: 'sync' }}
              iconColor="#FF9500"
              title={`${tr('Перезапустить', 'Restart')} ${staleNow.length} ${pl(staleNow.length, 'службу', 'службы', 'служб', 'service', 'services')}`}
              titleColor={busy ? undefined : theme.accent}
              subtitle={
                working?.startsWith('svc:')
                  ? tr(`перезапускаю ${working.slice(4)}…`, `restarting ${working.slice(4)}…`)
                  : names(staleNow)
              }
              onPress={busy ? undefined : () => void restartStale()}
              right={working?.startsWith('svc:') ? <ActivityIndicator /> : undefined}
            />
          ) : (
            <ListRow
              key="reboot"
              icon={{ ios: 'arrow.clockwise', android: 'restart_alt', web: 'restart_alt' }}
              iconColor="#FF9500"
              title={tr('Перезагрузить сервер', 'Reboot server')}
              titleColor={busy ? undefined : theme.danger}
              subtitle={tr('когда будет удобно, это не срочно', 'when it suits you, no hurry')}
              onPress={busy ? undefined : () => void confirmReboot()}
            />
          )}
        </ListSection>
      )}

      {/* Packages */}
      {pkgs.length > 0 && (
        <ListSection
          plain
          header={win ? tr('Обновления', 'Updates') : tr('Пакеты', 'Packages')}
          footer={
            waiting.length
              ? tr(
                  '«Обновить всё» отложенные пакеты не тронет: так решает сам менеджер пакетов.',
                  '“Update all” leaves deferred packages alone: the package manager decides so.',
                )
              : undefined
          }>
          {shown.map((p) => {
            const key = `${p.name}.${p.arch}`;
            return (
              <PkgRow
                key={key}
                pkg={p}
                pm={pm}
                open={opened === key}
                onPress={() => setOpened((v) => (v === key ? null : key))}
                onUpdate={(name) => confirmUpgrade('upgrade-packages', name)}
                onHold={(on) => void hold(p, on)}
                disabled={busy}
                working={working === p.name}
              />
            );
          })}
          {pkgs.length > PREVIEW && (
            <Pressable key="more" onPress={() => setShowAll((v) => !v)} style={styles.more}>
              <ThemedText style={[styles.link, { color: theme.accent }]}>
                {showAll
                  ? tr('Свернуть', 'Show less')
                  : tr(`Показать все ${pkgs.length}`, `Show all ${pkgs.length}`)}
              </ThemedText>
            </Pressable>
          )}
        </ListSection>
      )}

      {/* How updates are made */}
      {info?.pm && (hasSafeMode(pm) || !!info.auto || !!backup) && (
        <ListSection header={tr('Как обновляется', 'How it updates')}>
          {hasSafeMode(pm) && (
            <ListRow
              key="safe"
              icon={{
                ios: 'checkmark.shield.fill',
                android: 'verified_user',
                web: 'verified_user',
              }}
              iconColor={safe ? '#34C759' : '#8E8E93'}
              title={tr('Безопасный режим', 'Safe mode')}
              subtitle={
                safe
                  ? tr(
                      `проверит место и SSH, сохранит /etc и версии пакетов${snap ? `, сделает снимок ${snap}` : ''}, потом проверит вход`,
                      `checks disk space and SSH, saves /etc and package versions${snap ? `, makes a ${snap} snapshot` : ''}, then checks the login`,
                    )
                  : tr(
                      'выключен: без проверок, копии и отката',
                      'off: no checks, backup or rollback',
                    )
              }
              right={
                <Switch
                  style={styles.switch}
                  value={safe}
                  onValueChange={(v) => updateSettings({ safeUpdates: v })}
                />
              }
            />
          )}
          {info.auto && (
            <ListRow
              key="auto"
              icon={{ ios: 'clock.arrow.circlepath', android: 'autorenew', web: 'autorenew' }}
              iconColor={info.auto.on ? '#34C759' : '#FF9500'}
              title={tr('Автообновления', 'Automatic updates')}
              subtitle={
                info.auto.on
                  ? tr(
                      'сервер сам ставит исправления безопасности',
                      'the server installs security fixes by itself',
                    ) +
                    (info.auto.lastAt
                      ? tr(
                          `, последний раз проверял ${ago(now - info.auto.lastAt)}`,
                          `, last looked ${ago(now - info.auto.lastAt)}`,
                        )
                      : '')
                  : tr(
                      'выключены, включить можно на экране «Безопасность»',
                      'off, turn them on in Security',
                    )
              }
              chevron={!info.auto.on}
              onPress={
                info.auto.on
                  ? undefined
                  : () => {
                      left.current = 'security';
                      router.push(`/server/${id}/security` as Href);
                    }
              }
            />
          )}
          {backup && (
            <ListRow
              key="backup"
              icon={{ ios: 'arrow.uturn.backward', android: 'undo', web: 'undo' }}
              iconColor="#007AFF"
              title={tr('Резервная копия', 'Backup')}
              subtitle={`${tr('перед обновлением', 'before the update')} ${ago(now - backup.at)}${backup.fs ? ` · ${tr('снимок', 'snapshot')} ${backup.fs.kind === 'snapper' ? `snapper ${tr('№', '#')}${backup.fs.ref}` : fsSnapName(backup.fs.kind)}` : ''}`}
              extra={
                backup.fs?.kind === 'lvm' ? (
                  <RowActions
                    disabled={busy}
                    actions={[
                      {
                        icon: { ios: 'trash', android: 'delete', web: 'delete' },
                        label: tr('Удалить LVM-снимок', 'Delete LVM snapshot'),
                        danger: true,
                        onPress: dropLvm,
                      },
                    ]}
                  />
                ) : undefined
              }
              right={
                working === 'rollback' ? (
                  <ActivityIndicator />
                ) : canRollback(pm) ? (
                  <TextLink
                    title={tr('Откатить', 'Roll back')}
                    disabled={busy}
                    onPress={() => void confirmRollback()}
                  />
                ) : (
                  <TextLink
                    title={tr('Как откатить', 'How to undo')}
                    disabled={busy}
                    onPress={showFsHint}
                  />
                )
              }
            />
          )}
        </ListSection>
      )}

      {/* System */}
      {(support || info) && (
        <ListSection header={tr('Система', 'System')}>
          <ListRow
            key="os"
            icon={
              !support || support.state === 'ok'
                ? { ios: 'calendar', android: 'event', web: 'event' }
                : { ios: 'exclamationmark.triangle.fill', android: 'warning', web: 'warning' }
            }
            iconColor={
              support?.state === 'ended'
                ? theme.danger
                : support?.state === 'soon'
                  ? theme.warning
                  : '#8E8E93'
            }
            title={support?.name ?? info?.os ?? ''}
            subtitle={[
              support ? supportText(support) : '',
              support?.state === 'soon'
                ? tr(`осталось ${support.daysLeft} дн.`, `${support.daysLeft} days left`)
                : '',
              support?.note ?? '',
              support && support.state !== 'ok' && support.next
                ? tr(`переходите на ${support.next}`, `upgrade to ${support.next}`)
                : '',
              info?.kernel
                ? `${win ? tr('сборка', 'build') : tr('ядро', 'kernel')} ${info.kernel}`
                : '',
            ]
              .filter(Boolean)
              .join(' · ')}
          />
          {info?.freebsd && pm === 'pkg' && (
            <ListRow
              key="fbsd"
              icon={{ ios: 'cpu', android: 'memory', web: 'memory' }}
              iconColor="#8E8E93"
              title={tr('Базовая система FreeBSD', 'FreeBSD base system')}
              subtitle={
                (info.freebsd.kernel === info.freebsd.user
                  ? info.freebsd.kernel
                  : tr(
                      `ядро ${info.freebsd.kernel}, система ${info.freebsd.user}`,
                      `kernel ${info.freebsd.kernel}, userland ${info.freebsd.user}`,
                    )) +
                (info.freebsd.canUpdate
                  ? tr(' · обновляется через freebsd-update', ' · updated with freebsd-update')
                  : tr(
                      ' · не RELEASE: freebsd-update не поддерживает',
                      ' · not a RELEASE: freebsd-update doesn’t support it',
                    ))
              }
              right={
                info.freebsd.canUpdate ? (
                  <TextLink
                    title={tr('Обновить', 'Update')}
                    disabled={busy}
                    onPress={confirmBase}
                  />
                ) : undefined
              }
            />
          )}
        </ListSection>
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

/** A tappable word at the right of a row. */
function TextLink({
  title,
  onPress,
  disabled,
}: {
  title: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  const theme = useTheme();
  return (
    <Pressable disabled={disabled} onPress={onPress} hitSlop={10} accessibilityRole="button">
      <ThemedText style={[styles.link, { color: theme.accent, opacity: disabled ? 0.4 : 1 }]}>
        {title}
      </ThemedText>
    </Pressable>
  );
}

/** A package; unfolds into «update only this» and «hold» where the manager can do it. */
function PkgRow({
  pkg,
  pm,
  open,
  onPress: toggle,
  onUpdate,
  onHold,
  disabled,
  working,
}: {
  pkg: Pkg;
  pm: UpdPm | null;
  open: boolean;
  onPress: () => void;
  onUpdate: (name: string) => void;
  onHold: (on: boolean) => void;
  disabled: boolean;
  working: boolean;
}) {
  const theme = useTheme();
  const held = pkg.wait === 'held';
  const actions: RowAction[] = [];
  if (canPick(pm) && !pkg.patch && !held)
    actions.push({
      icon: { ios: 'arrow.down.circle', android: 'download', web: 'download' },
      label:
        pkg.wait === 'phased'
          ? tr('Обновить сейчас', 'Update now')
          : tr('Обновить только его', 'Update only this'),
      onPress: () => onUpdate(aptName(pkg, pm)),
    });
  if (pm === 'apt')
    actions.push({
      icon: held
        ? { ios: 'lock.open', android: 'lock_open', web: 'lock_open' }
        : { ios: 'lock', android: 'lock', web: 'lock' },
      label: held ? tr('Разморозить', 'Release') : tr('Заморозить', 'Hold'),
      onPress: () => onHold(!held),
    });
  const onPress = actions.length ? toggle : undefined;
  return (
    <Pressable
      onPress={onPress}
      disabled={!onPress}
      accessibilityState={onPress ? { expanded: open } : undefined}
      style={({ pressed }) => [styles.row, pressed && { opacity: 0.6 }]}>
      <View style={styles.nameRow}>
        <ThemedText
          style={[styles.pkgName, styles.shrink]}
          numberOfLines={open ? undefined : pkg.source === 'Windows Update' ? 2 : 1}>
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
        <View style={styles.spacer} />
        {working ? <ActivityIndicator size="small" /> : onPress && <FoldIcon open={open} />}
      </View>
      <ThemedText
        style={[styles.small, { color: theme.textSecondary, fontFamily: MONO }]}
        numberOfLines={open ? undefined : 1}>
        {pkg.from ? `${pkg.from} → ${pkg.version}` : pkg.version}
      </ThemedText>
      {pkg.wait && (
        <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
          {WAIT_TEXT[pkg.wait]}
        </ThemedText>
      )}
      {open && <RowActions actions={actions} disabled={disabled} />}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  shrink: { flexShrink: 1 },
  card: { borderRadius: 16, padding: 16, gap: 12 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  icon: { width: 40, height: 40, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  title: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  jobTitle: { fontSize: 16, lineHeight: 21, fontWeight: '600' },
  sub: { fontSize: 13, lineHeight: 18 },
  small: { fontSize: 12, lineHeight: 16 },
  link: { fontSize: 15, lineHeight: 20, fontWeight: '500' },
  log: { height: 220, borderRadius: 10 },
  logContent: { padding: 10 },
  accessRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  logText: { fontFamily: MONO, fontSize: 11, lineHeight: 15 },
  actions: { gap: 8 },
  switch: { alignSelf: 'center' },
  spacer: { flexGrow: 1 },
  row: { paddingHorizontal: 16, paddingVertical: 10, gap: 2, minHeight: 52 },
  nameRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  pkgName: { fontSize: 15, lineHeight: 20, fontWeight: '500' },
  badge: { paddingHorizontal: 6, height: 18, borderRadius: 9, justifyContent: 'center' },
  badgeText: { fontSize: 10.5, lineHeight: 13, fontWeight: '600' },
  more: { paddingVertical: 12, alignItems: 'center' },
  footer: { textAlign: 'center', paddingHorizontal: 16 },
});
