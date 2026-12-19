import * as Haptics from 'expo-haptics';
import { router, useIsFocused, useLocalSearchParams, type Href } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, Platform, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { CronForm } from '@/components/cron-form';
import { ListRow, ListSection } from '@/components/grouped-list';
import { CronJobSheet, TimerSheet, type RunOutput } from '@/components/schedule-sheet';
import { Screen } from '@/components/screen';
import { SegmentedControl } from '@/components/segmented-control';
import { ScreenSkeleton } from '@/components/skeleton';
import { ThemedText } from '@/components/themed-text';
import { confirmAction, ErrorText, notify } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { tr } from '@/lib/i18n';
import { useServerPlatform } from '@/lib/platform';
import { usePrivacy } from '@/lib/privacy';
import { useBusyState } from '@/lib/refresh-tracker';
import {
  SCHEDULE_COMMAND,
  addCronJob,
  changeCronJob,
  cronText,
  nextCron,
  parseSchedule,
  readableSystemJobs,
  relTime,
  removeCronJob,
  runCronNow,
  runTimerNow,
  setTimerEnabled,
  startCron,
  timerText,
  toggleCronJob,
  type CronJob,
  type Timer,
} from '@/lib/schedule';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';

const parse = (r: { stdout: string }) => parseSchedule(r.stdout);

type Tab = 'cron' | 'timers';

const short = (cmd: string, n = 90) => (cmd.length > n ? `${cmd.slice(0, n - 1)}…` : cmd);
const isFailed = (t: Timer) => !t.running && !!t.result && t.result !== 'success';

export default function ScheduleScreen() {
  const { id, tab: tabParam } = useLocalSearchParams<{ id: string; tab?: Tab }>();
  const theme = useTheme();
  const privacy = usePrivacy();
  const focused = useIsFocused();
  const q = useShellQuery(id, SCHEDULE_COMMAND, parse, {
    root: true,
    pollMs: focused ? 60_000 : 0,
  });
  const platform = useServerPlatform(id);
  // systemd timers exist only with systemd (unknown platform: whatever the server reports).
  const hasTimers = !platform || platform.init === 'systemd';
  const [tabState, setTab] = useState<Tab>(tabParam === 'timers' ? 'timers' : 'cron');
  const tab: Tab = hasTimers ? tabState : 'cron';
  const [showSystem, setShowSystem] = useState(false);
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');
  const [form, setForm] = useState<{ job?: CronJob } | null>(null);
  const [openJob, setOpenJob] = useState<CronJob | null>(null);
  const [openTimer, setOpenTimer] = useState<string | null>(null);
  const [outputs, setOutputs] = useState<Record<string, RunOutput>>({});

  const d = q.data;
  const now = d?.now ?? 0;
  const errorOf = (e: unknown) => privacy.text(e instanceof Error ? e.message : String(e));
  const ok = () => {
    if (Platform.OS !== 'web')
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
  };

  /** Runs an action; true when it worked. */
  const act = async (key: string, title: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    try {
      await fn();
      ok();
      return true;
    } catch (e) {
      notify(title, errorOf(e));
      return false;
    } finally {
      setBusy(null);
      q.refresh();
    }
  };

  const runNow = async (job: CronJob) => {
    const s = getServer(id);
    if (!s || busy) return;
    if (
      !(await confirmAction(
        tr('Запустить сейчас?', 'Run now?'),
        tr(
          `${short(privacy.text(job.command), 200)}\n\nОт имени ${job.user} и с теми же переменными, что у cron. Если за 2 минуты не закончит, приложение её остановит.`,
          `${short(privacy.text(job.command), 200)}\n\nAs ${job.user} and with the same variables cron uses. If it isn't done in 2 minutes, the app stops it.`,
        ),
        tr('Запустить', 'Run'),
        false,
      ))
    )
      return;
    setBusy(job.key);
    try {
      const r = await runCronNow(s, job);
      setOutputs((o) => ({ ...o, [job.key]: { text: r.output, code: r.code } }));
      if (r.code === 0) ok();
    } catch (e) {
      notify(tr('Не запустилась', 'Did not start'), errorOf(e));
    } finally {
      setBusy(null);
    }
  };

  const toggle = async (job: CronJob) => {
    const s = getServer(id);
    if (!s || busy) return;
    await act(job.key, tr('Не получилось', 'Didn’t work'), () =>
      toggleCronJob(s, job, !job.enabled),
    );
  };

  const remove = async (job: CronJob) => {
    const s = getServer(id);
    if (!s || busy) return;
    if (
      !(await confirmAction(
        tr('Удалить задачу?', 'Delete the job?'),
        short(privacy.text(job.command), 200),
        tr('Удалить', 'Delete'),
      ))
    )
      return;
    if (await act(job.key, tr('Не удалилась', 'Could not delete'), () => removeCronJob(s, job)))
      setOpenJob(null);
  };

  const runTimer = async (t: Timer) => {
    const s = getServer(id);
    if (!s || busy) return;
    if (
      !(await confirmAction(
        tr('Запустить сейчас?', 'Run now?'),
        tr(
          `${t.description || t.unit}. Расписание от этого не изменится.`,
          `${t.description || t.unit}. The schedule stays the same.`,
        ),
        tr('Запустить', 'Run'),
        false,
      ))
    )
      return;
    await act(t.id, tr('Не запустился', 'Did not start'), () => runTimerNow(s, t));
  };

  const toggleTimer = async (t: Timer) => {
    const s = getServer(id);
    if (!s || busy) return;
    const on = !(t.enabled || t.active);
    if (
      !on &&
      !(await confirmAction(
        tr(
          `Выключить ${t.id.replace(/\.timer$/, '')}?`,
          `Turn off ${t.id.replace(/\.timer$/, '')}?`,
        ),
        tr(
          `${t.description || t.unit}: больше не будет запускаться по расписанию, пока вы не включите таймер снова.`,
          `${t.description || t.unit}: it won’t run on schedule until you turn the timer on again.`,
        ),
        tr('Выключить', 'Turn off'),
      ))
    )
      return;
    await act(t.id, tr('Не получилось', 'Didn’t work'), () => setTimerEnabled(s, t, on));
  };

  const go = (screen: string, params: Record<string, string>) => {
    setOpenJob(null);
    setOpenTimer(null);
    router.push({
      pathname: `/server/[id]/${screen}`,
      params: { id, ...params },
    } as unknown as Href);
  };

  const userJobs = d?.cron.filter((j) => j.kind === 'user') ?? [];
  const systemJobs = d ? readableSystemJobs(d.cron) : [];
  const failedTimers = d?.timers.filter(isFailed) ?? [];
  const cronRuns = !!d?.crond;
  // The sheets follow the list: a refresh brings them the new last run and state.
  const job = openJob && (d?.cron.find((j) => j.key === openJob.key) ?? openJob);
  const shownJob = job && openJob ? { ...job, schedule: openJob.schedule } : null;
  const timer = openTimer ? d?.timers.find((t) => t.id === openTimer) : undefined;

  const jobText = (j: CronJob) => {
    const next = j.enabled && cronRuns && d ? nextCron(j.schedule, now, d.tzOffset) : 0;
    return [
      short(privacy.text(j.command)),
      j.user !== d?.me && j.user !== 'root' ? j.user : '',
      next ? tr(`следующий ${relTime(next, now)}`, `next ${relTime(next, now)}`) : '',
      j.lastRun ? tr(`был ${relTime(j.lastRun, now)}`, `ran ${relTime(j.lastRun, now)}`) : '',
    ]
      .filter(Boolean)
      .join(' · ');
  };

  const jobRow = (j: CronJob) => (
    <ListRow
      key={j.key}
      icon={
        j.schedule === '@reboot'
          ? { ios: 'power', android: 'power_settings_new', web: 'power_settings_new' }
          : { ios: 'clock.fill', android: 'schedule', web: 'schedule' }
      }
      iconColor={j.enabled ? (j.kind === 'user' ? '#5856D6' : '#8E8E93') : '#C7C7CC'}
      title={`${cronText(j.schedule)}${j.enabled ? '' : tr(' · выключена', ' · disabled')}`}
      titleColor={j.enabled ? undefined : theme.textSecondary}
      subtitle={jobText(j)}
      onPress={() => setOpenJob(j)}
      chevron={busy !== j.key}
      right={busy === j.key ? <ActivityIndicator /> : undefined}
    />
  );

  const cronForm = form && d && (
    <CronForm
      job={form.job}
      me={d.me}
      clock={d}
      onClose={() => setForm(null)}
      onSave={async (user, schedule, command) => {
        const s = getServer(id);
        if (!s) return;
        const old = form.job;
        if (old) {
          const line = await changeCronJob(s, old, schedule, command);
          setOpenJob({ ...old, schedule, command, raw: line, key: `U:${user}:${line}` });
        } else await addCronJob(s, user, schedule, command);
        ok();
        setForm(null);
        q.refresh();
      }}
    />
  );

  return (
    <Screen refreshing={q.loading && !!d} onRefresh={q.refresh}>
      <ErrorText error={q.error && privacy.text(q.error.message)} />
      {q.loading && !d && <ScreenSkeleton sections={[4, 4]} />}

      {d && (
        <>
          {hasTimers && (
            <SegmentedControl
              value={tab}
              onChange={setTab}
              options={[
                { value: 'cron', label: `Cron · ${userJobs.length + systemJobs.length}` },
                {
                  value: 'timers',
                  label: `${tr('Таймеры', 'Timers')} · ${d.timers.length}`,
                  color: failedTimers.length ? theme.danger : undefined,
                },
              ]}
            />
          )}

          {tab === 'cron' && (
            <>
              {(!d.crond || !d.crontab) && (d.cron.length > 0 || !d.crontab) && (
                <View style={[styles.warn, { backgroundColor: theme.backgroundElement }]}>
                  <ThemedText style={[styles.small, { color: theme.warning }]}>
                    {!d.crontab
                      ? tr(
                          'На сервере не установлен cron — задачи по расписанию не выполняются.',
                          'cron is not installed on the server, so scheduled jobs do not run.',
                        )
                      : tr(
                          'Служба cron не запущена — задачи ниже не выполняются.',
                          'The cron service is not running — the jobs below do not run.',
                        )}
                  </ThemedText>
                  <Button
                    title={
                      !d.crontab
                        ? tr('Установить и запустить cron', 'Install and start cron')
                        : tr('Запустить cron', 'Start cron')
                    }
                    variant="secondary"
                    loading={busy === 'crond'}
                    disabled={!!busy}
                    onPress={() => {
                      const s = getServer(id);
                      if (s)
                        act('crond', tr('cron не запустился', 'cron did not start'), () =>
                          startCron(s),
                        );
                    }}
                  />
                </View>
              )}
              <ListSection
                header={tr('Мои задачи', 'My jobs')}
                footer={
                  userJobs.length
                    ? tr(
                        `Время по часам сервера (${d.tz}). Нажмите на задачу, чтобы запустить, изменить или выключить.`,
                        `Times are in server time (${d.tz}). Tap a job to run, change or turn it off.`,
                      )
                    : tr(
                        'Задачи из crontab пользователей сервера.',
                        'Jobs from user crontabs on the server.',
                      )
                }>
                {userJobs.map(jobRow)}
                <ListRow
                  icon={{ ios: 'plus', android: 'add', web: 'add' }}
                  iconColor="#34C759"
                  title={tr('Добавить задачу', 'Add job')}
                  titleColor={d.crontab ? theme.accent : theme.textSecondary}
                  onPress={d.crontab ? () => setForm({}) : undefined}
                />
              </ListSection>

              {systemJobs.length > 0 && (
                <ListSection
                  header={tr('Системные', 'System')}
                  footer={tr(
                    'Их ставят пакеты: обновления, сертификаты, чистка журналов.',
                    'Packages bring them: updates, certificates, log cleanup.',
                  )}>
                  {(showSystem ? systemJobs : systemJobs.slice(0, 4)).map(jobRow)}
                  {systemJobs.length > 4 && (
                    <ListRow
                      icon={{ ios: 'ellipsis', android: 'more_horiz', web: 'more_horiz' }}
                      iconColor="#8E8E93"
                      title={
                        showSystem
                          ? tr('Свернуть', 'Show less')
                          : tr(
                              `Показать все (${systemJobs.length})`,
                              `Show all (${systemJobs.length})`,
                            )
                      }
                      titleColor={theme.accent}
                      onPress={() => setShowSystem((v) => !v)}
                    />
                  )}
                </ListSection>
              )}
            </>
          )}

          {tab === 'timers' && (
            <ListSection
              header={
                failedTimers.length
                  ? tr(`С ошибкой: ${failedTimers.length}`, `Failed: ${failedTimers.length}`)
                  : undefined
              }
              footer={tr(
                'Таймеры делают то же, что cron: запускают службу по расписанию. Нажмите, чтобы запустить сейчас, посмотреть журнал или выключить.',
                'Timers do the same as cron: they start a service on a schedule. Tap to run now, see the log or turn off.',
              )}>
              {d.timers.length === 0 && (
                <ListRow
                  icon={{ ios: 'timer', android: 'timer', web: 'timer' }}
                  iconColor="#8E8E93"
                  title={tr('Таймеров нет', 'No timers')}
                />
              )}
              {[...d.timers]
                .sort(
                  (a, b) =>
                    Number(isFailed(b)) - Number(isFailed(a)) ||
                    Number(b.enabled) - Number(a.enabled) ||
                    (a.next || Infinity) - (b.next || Infinity),
                )
                .map((t) => {
                  const failed = isFailed(t);
                  const parts = [timerText(t.schedule)];
                  if (!t.enabled && !t.active) parts.push(tr('выключен', 'disabled'));
                  else if (t.running) parts.push(tr('выполняется', 'running'));
                  else if (t.next) parts.push(`${tr('следующий', 'next')} ${relTime(t.next, now)}`);
                  if (t.last) parts.push(`${tr('был', 'ran')} ${relTime(t.last, now)}`);
                  return (
                    <ListRow
                      key={t.id}
                      icon={{ ios: 'timer', android: 'timer', web: 'timer' }}
                      iconColor={failed ? '#FF3B30' : t.enabled || t.active ? '#FF9500' : '#C7C7CC'}
                      title={`${t.id.replace(/\.timer$/, '')}${failed ? ` · ${tr('ошибка', 'failed')}${t.status ? ` (${tr('код', 'code')} ${t.status})` : ''}` : ''}`}
                      titleColor={failed ? theme.danger : undefined}
                      subtitle={`${t.description ? `${t.description} · ` : ''}${parts.join(' · ')}`}
                      onPress={() => setOpenTimer(t.id)}
                      chevron={busy !== t.id}
                      right={busy === t.id ? <ActivityIndicator /> : undefined}
                    />
                  );
                })}
            </ListSection>
          )}
        </>
      )}

      {shownJob && d && (
        <CronJobSheet
          job={shownJob}
          clock={d}
          cronRuns={cronRuns}
          busy={busy === shownJob.key}
          output={outputs[shownJob.key]}
          onRun={() => void runNow(shownJob)}
          onEdit={() => setForm({ job: shownJob })}
          onToggle={() => void toggle(shownJob)}
          onDelete={() => void remove(shownJob)}
          onOpenFile={() =>
            go('edit-file', {
              path: shownJob.kind === 'dir' ? shownJob.command : shownJob.where,
              root: '1',
            })
          }
          onClose={() => setOpenJob(null)}>
          {cronForm}
        </CronJobSheet>
      )}
      {timer && d && (
        <TimerSheet
          serverId={id}
          timer={timer}
          clock={d}
          busy={busy === timer.id}
          onRun={() => void runTimer(timer)}
          onToggle={() => void toggleTimer(timer)}
          onLog={() => go('syslog', { unit: timer.unit })}
          onAlert={() => go('alerts', { service: timer.unit })}
          onClose={() => setOpenTimer(null)}
        />
      )}
      {!shownJob && cronForm}
    </Screen>
  );
}

const styles = StyleSheet.create({
  warn: { borderRadius: 12, padding: 12, gap: 10 },
  small: { fontSize: 13, lineHeight: 18 },
});
