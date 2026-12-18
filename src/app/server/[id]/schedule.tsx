import * as Haptics from 'expo-haptics';
import { router, useLocalSearchParams } from 'expo-router';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';
import { ALL_ORIENTATIONS } from '@/constants/theme';
import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { SegmentedControl } from '@/components/segmented-control';
import { ErrorText } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { useTheme } from '@/hooks/use-theme';
import {
  SCHEDULE_COMMAND,
  addCronJob,
  cronText,
  parseSchedule,
  relTime,
  removeCronJob,
  runCronNow,
  runTimerNow,
  setTimerEnabled,
  startCron,
  timerText,
  toggleCronJob,
  validCronSchedule,
  type CronJob,
  type Timer,
} from '@/lib/schedule';
import { tr } from '@/lib/i18n';
import { useServerPlatform } from '@/lib/platform';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { useBusyState } from '@/lib/refresh-tracker';

const parse = (r: { stdout: string }) => parseSchedule(r.stdout);

type Tab = 'cron' | 'timers';

/** Ready-made schedules for the add form. */
const PRESETS: { label: string; value: string }[] = [
  { label: tr('Каждые 5 мин', 'Every 5 min'), value: '*/5 * * * *' },
  { label: tr('Каждый час', 'Hourly'), value: '0 * * * *' },
  { label: tr('Каждый день в 03:00', 'Daily at 03:00'), value: '0 3 * * *' },
  { label: tr('По воскресеньям', 'Sundays'), value: '0 4 * * 0' },
  { label: tr('Раз в месяц', 'Monthly'), value: '0 5 1 * *' },
  { label: tr('При загрузке', 'At boot'), value: '@reboot' },
];

const short = (cmd: string, n = 90) => (cmd.length > n ? `${cmd.slice(0, n - 1)}…` : cmd);

export default function ScheduleScreen() {
  const { id, tab: tabParam } = useLocalSearchParams<{ id: string; tab?: Tab }>();
  const theme = useTheme();
  const q = useShellQuery(id, SCHEDULE_COMMAND, parse, { root: true });
  const platform = useServerPlatform(id);
  // systemd timers exist only with systemd (unknown platform: whatever the server reports).
  const hasTimers = !platform || platform.init === 'systemd';
  const [tabState, setTab] = useState<Tab>(tabParam === 'timers' ? 'timers' : 'cron');
  const tab: Tab = hasTimers ? tabState : 'cron';
  const [showSystem, setShowSystem] = useState(false);
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');
  const [adding, setAdding] = useState(false);
  const [output, setOutput] = useState<{ title: string; text: string; code: number } | null>(null);

  const d = q.data;
  const now = d?.now ?? 0;

  const act = async (key: string, title: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    try {
      await fn();
      if (Platform.OS !== 'web') Haptics.selectionAsync().catch(() => {});
    } catch (e) {
      Alert.alert(title, e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
      q.refresh();
    }
  };

  const runNow = (job: CronJob) => {
    const s = getServer(id);
    if (!s) return;
    Alert.alert(
      tr('Запустить сейчас?', 'Run now?'),
      tr(
        `${short(job.command, 200)}\n\nОт имени ${job.user}, в том же окружении, что у cron (PATH=/usr/bin:/bin и переменные из crontab), не дольше 2 минут. Приложение покажет вывод.`,
        `${short(job.command, 200)}\n\nAs ${job.user}, in the same environment cron uses (PATH=/usr/bin:/bin and the crontab's variables), up to 2 minutes. The app will show the output.`,
      ),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        {
          text: tr('Запустить', 'Run'),
          onPress: async () => {
            setBusy(job.key);
            try {
              const r = await runCronNow(s, job);
              setOutput({ title: short(job.command, 60), text: r.output, code: r.code });
            } catch (e) {
              Alert.alert(
                tr('Не запустилось', 'Did not start'),
                e instanceof Error ? e.message : String(e),
              );
            } finally {
              setBusy(null);
            }
          },
        },
      ],
    );
  };

  const openJob = (job: CronJob) => {
    const s = getServer(id);
    if (!s) return;
    const buttons: { text: string; style?: 'cancel' | 'destructive'; onPress?: () => void }[] = [
      { text: tr('Запустить сейчас', 'Run now'), onPress: () => runNow(job) },
    ];
    if (job.kind === 'user') {
      buttons.push({
        text: job.enabled ? tr('Выключить', 'Disable') : tr('Включить', 'Enable'),
        onPress: () =>
          act(job.key, tr('Не получилось', 'Failed'), () => toggleCronJob(s, job, !job.enabled)),
      });
      buttons.push({
        text: tr('Удалить', 'Delete'),
        style: 'destructive',
        onPress: () =>
          Alert.alert(tr('Удалить задачу?', 'Delete job?'), short(job.command, 200), [
            { text: tr('Отмена', 'Cancel'), style: 'cancel' },
            {
              text: tr('Удалить', 'Delete'),
              style: 'destructive',
              onPress: () =>
                act(job.key, tr('Не удалилась', 'Could not delete'), () => removeCronJob(s, job)),
            },
          ]),
      });
    }
    buttons.push({ text: tr('Отмена', 'Cancel'), style: 'cancel' });
    const where =
      job.kind === 'user'
        ? tr(`crontab пользователя ${job.user}`, `crontab of user ${job.user}`)
        : job.kind === 'dir'
          ? job.command.replace(/\/[^/]+$/, '')
          : tr(`${job.where}, от имени ${job.user}`, `${job.where}, as ${job.user}`);
    Alert.alert(
      cronText(job.schedule),
      `${job.command}\n\n${where}${job.kind !== 'user' ? tr('\nСистемную задачу можно изменить в файле на сервере.', '\nA system job can be changed in its file on the server.') : ''}`,
      buttons,
    );
  };

  const openTimer = (t: Timer) => {
    const s = getServer(id);
    if (!s) return;
    Alert.alert(
      t.id.replace(/\.timer$/, ''),
      tr(`${t.description}\n\nЗапускает ${t.unit}`, `${t.description}\n\nRuns ${t.unit}`),
      [
        {
          text: tr('Запустить сейчас', 'Run now'),
          onPress: () => act(t.id, tr('Не запустился', 'Did not start'), () => runTimerNow(s, t)),
        },
        {
          text: tr('Журнал запусков', 'Run log'),
          onPress: () =>
            router.push({ pathname: '/server/[id]/syslog', params: { id, unit: t.unit } }),
        },
        t.enabled
          ? {
              text: tr('Выключить таймер', 'Disable timer'),
              style: 'destructive',
              onPress: () =>
                act(t.id, tr('Не получилось', 'Failed'), () => setTimerEnabled(s, t, false)),
            }
          : {
              text: tr('Включить таймер', 'Enable timer'),
              onPress: () =>
                act(t.id, tr('Не получилось', 'Failed'), () => setTimerEnabled(s, t, true)),
            },
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
      ],
    );
  };

  const userJobs = d?.cron.filter((j) => j.kind === 'user') ?? [];
  const systemJobs = d?.cron.filter((j) => j.kind !== 'user') ?? [];
  const failedTimers = d?.timers.filter((t) => t.result && t.result !== 'success') ?? [];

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
      subtitle={`${short(j.command)}${j.kind === 'user' ? '' : ` · ${j.user}`}${j.lastRun ? ` · ${tr('запуск', 'ran')} ${relTime(j.lastRun, now)}` : ''}`}
      onPress={busy ? undefined : () => openJob(j)}
      right={busy === j.key ? <ActivityIndicator /> : undefined}
    />
  );

  return (
    <Screen refreshing={q.loading && !!d} onRefresh={q.refresh}>
      <ErrorText error={q.error} />
      {q.loading && !d && <ScreenSkeleton sections={[4, 4]} />}

      {d && (
        <>
          {hasTimers && (
            <SegmentedControl
              value={tab}
              onChange={setTab}
              options={[
                { value: 'cron', label: `Cron · ${d.cron.length}` },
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
                        `Время — по часам сервера (${d.tz}). Нажмите на задачу, чтобы запустить, выключить или удалить.`,
                        `Times are in server time (${d.tz}). Tap a job to run, disable or delete it.`,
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
                  titleColor={theme.accent}
                  onPress={() => setAdding(true)}
                />
              </ListSection>

              {systemJobs.length > 0 && (
                <ListSection
                  header={tr('Системные', 'System')}
                  footer={tr(
                    'Задачи из /etc/crontab, /etc/cron.d и cron.daily/weekly — их ставят пакеты (обновления, сертификаты, ротация логов).',
                    'Jobs from /etc/crontab, /etc/cron.d and cron.daily/weekly — installed by packages (updates, certificates, log rotation).',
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
                'Таймеры systemd — замена cron: запускают сервис по расписанию. Нажмите, чтобы запустить сейчас, открыть журнал или выключить.',
                'systemd timers are an alternative to cron: they start a service on a schedule. Tap to run now, open the log or disable.',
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
                    Number(b.result !== '' && b.result !== 'success') -
                      Number(a.result !== '' && a.result !== 'success') ||
                    Number(b.enabled) - Number(a.enabled) ||
                    (a.next || Infinity) - (b.next || Infinity),
                )
                .map((t) => {
                  const failed = t.result && t.result !== 'success';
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
                      onPress={busy ? undefined : () => openTimer(t)}
                      right={busy === t.id ? <ActivityIndicator /> : undefined}
                    />
                  );
                })}
            </ListSection>
          )}
        </>
      )}

      <AddJobModal
        visible={adding}
        me={d?.me ?? ''}
        onClose={() => setAdding(false)}
        onAdd={async (user, schedule, command) => {
          const s = getServer(id);
          if (!s) return;
          await addCronJob(s, user, schedule, command);
          setAdding(false);
          q.refresh();
        }}
      />

      <Modal
        supportedOrientations={ALL_ORIENTATIONS}
        visible={!!output}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setOutput(null)}>
        <View style={[styles.sheet, { backgroundColor: theme.background }]}>
          <View style={styles.sheetHead}>
            <ThemedText style={[styles.title, styles.flex]} numberOfLines={1}>
              {output?.code === 0
                ? tr('Выполнено', 'Completed')
                : tr(`Код выхода ${output?.code}`, `Exit code ${output?.code}`)}
            </ThemedText>
            <Pressable onPress={() => setOutput(null)} hitSlop={10}>
              <ThemedText style={[styles.link, { color: theme.accent }]}>
                {tr('Готово', 'Done')}
              </ThemedText>
            </Pressable>
          </View>
          <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
            {output?.title}
          </ThemedText>
          <ScrollView
            style={[styles.out, { backgroundColor: theme.backgroundElement }]}
            contentContainerStyle={styles.outInner}>
            <ThemedText style={styles.mono} selectable>
              {output?.text || tr('(пустой вывод)', '(no output)')}
            </ThemedText>
          </ScrollView>
        </View>
      </Modal>
    </Screen>
  );
}

function Chip({ label, active, onPress }: { label: string; active: boolean; onPress: () => void }) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      style={[styles.chip, { backgroundColor: active ? theme.text : theme.backgroundElement }]}>
      <ThemedText style={[styles.chipText, { color: active ? theme.background : theme.text }]}>
        {label}
      </ThemedText>
    </Pressable>
  );
}

function AddJobModal({
  visible,
  me,
  onClose,
  onAdd,
}: {
  visible: boolean;
  me: string;
  onClose: () => void;
  onAdd: (user: string, schedule: string, command: string) => Promise<void>;
}) {
  const theme = useTheme();
  const [schedule, setSchedule] = useState('0 3 * * *');
  const [command, setCommand] = useState('');
  const [asRoot, setAsRoot] = useState(false);
  const [saving, setSaving] = useBusyState(false, 'AddJobModal.saving');
  const ok = validCronSchedule(schedule) && command.trim().length > 0;
  const user = asRoot ? 'root' : me;
  const input = [styles.input, { color: theme.text, backgroundColor: theme.backgroundElement }];

  return (
    <Modal
      supportedOrientations={ALL_ORIENTATIONS}
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={saving ? () => {} : onClose}>
      <KeyboardAwareScrollView
        bottomOffset={24}
        style={{ backgroundColor: theme.background }}
        contentContainerStyle={styles.sheet}
        keyboardShouldPersistTaps="handled">
        <View style={styles.sheetHead}>
          <ThemedText style={[styles.title, styles.flex]}>
            {tr('Новая задача', 'New job')}
          </ThemedText>
          <Pressable onPress={onClose} disabled={saving} hitSlop={10}>
            <ThemedText style={[styles.link, { color: theme.accent }]}>
              {tr('Отмена', 'Cancel')}
            </ThemedText>
          </Pressable>
        </View>

        <ThemedText style={styles.label}>{tr('Когда', 'When')}</ThemedText>
        <View style={styles.presets}>
          {PRESETS.map((p) => (
            <Chip
              key={p.value}
              label={p.label}
              active={schedule === p.value}
              onPress={() => setSchedule(p.value)}
            />
          ))}
        </View>
        <TextInput
          value={schedule}
          onChangeText={setSchedule}
          autoCapitalize="none"
          autoCorrect={false}
          style={[...input, styles.mono]}
          placeholder={tr('мин час день месяц день_недели', 'min hour day month weekday')}
          placeholderTextColor={theme.textSecondary}
        />
        <ThemedText
          style={[
            styles.small,
            { color: validCronSchedule(schedule) ? theme.textSecondary : theme.danger },
          ]}>
          {validCronSchedule(schedule)
            ? cronText(schedule.trim())
            : tr(
                'Формат: минута час день месяц день_недели, например 30 2 * * *',
                'Format: minute hour day month weekday, e.g. 30 2 * * *',
              )}
        </ThemedText>

        <ThemedText style={styles.label}>{tr('Команда', 'Command')}</ThemedText>
        <TextInput
          value={command}
          onChangeText={setCommand}
          autoCapitalize="none"
          autoCorrect={false}
          multiline
          style={[...input, styles.mono, styles.cmd]}
          placeholder="/home/user/backup.sh >> /var/log/backup.log 2>&1"
          placeholderTextColor={theme.textSecondary}
        />
        <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
          {tr(
            'Пишите полные пути: у cron короткий PATH. Знак % нужно писать как \\%.',
            'Use full paths: cron has a short PATH. Write % as \\%.',
          )}
        </ThemedText>

        <ThemedText style={styles.label}>{tr('От имени', 'Run as')}</ThemedText>
        <View style={styles.presets}>
          <Chip
            label={me || tr('мой пользователь', 'my user')}
            active={!asRoot}
            onPress={() => setAsRoot(false)}
          />
          {me !== 'root' && <Chip label="root" active={asRoot} onPress={() => setAsRoot(true)} />}
        </View>

        <Button
          title={tr('Добавить', 'Add')}
          disabled={!ok || saving || !user}
          loading={saving}
          onPress={async () => {
            setSaving(true);
            try {
              await onAdd(user, schedule.trim(), command.trim().replace(/\s*\n\s*/g, ' '));
              setCommand('');
            } catch (e) {
              Alert.alert(
                tr('Не добавлена', 'Not added'),
                e instanceof Error ? e.message : String(e),
              );
            } finally {
              setSaving(false);
            }
          }}
        />
        <View style={styles.hint}>
          <SymbolView
            name={{ ios: 'info.circle', android: 'info', web: 'info' }}
            size={14}
            tintColor={theme.textSecondary}
          />
          <ThemedText style={[styles.small, styles.flex, { color: theme.textSecondary }]}>
            {tr(
              'Перед изменением crontab копия сохраняется в',
              'Before changing the crontab, a copy is saved to',
            )}{' '}
            /var/backups/servermonitor/crontab-{user || '…'}.bak
          </ThemedText>
        </View>
      </KeyboardAwareScrollView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  loader: { marginTop: 40 },
  chip: { borderRadius: 999, paddingHorizontal: 12, paddingVertical: 7 },
  chipText: { fontSize: 14, lineHeight: 18, fontWeight: '500' },
  warn: { borderRadius: 12, padding: 12, gap: 10 },
  small: { fontSize: 13, lineHeight: 18 },
  title: { fontSize: 18, lineHeight: 23, fontWeight: '700' },
  label: { fontSize: 15, lineHeight: 20, fontWeight: '600', marginTop: 8 },
  link: { fontSize: 16, lineHeight: 21, fontWeight: '600' },
  sheet: { flexGrow: 1, padding: 20, gap: 10 },
  sheetHead: { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 4 },
  presets: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  input: { borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, fontSize: 15 },
  cmd: { minHeight: 70, textAlignVertical: 'top' },
  mono: {
    fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }),
    fontSize: 13,
    lineHeight: 18,
  },
  out: { flex: 1, borderRadius: 12 },
  outInner: { padding: 12 },
  hint: { flexDirection: 'row', gap: 6, alignItems: 'flex-start' },
});
