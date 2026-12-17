import * as Haptics from 'expo-haptics';
import { router, useLocalSearchParams } from 'expo-router';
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
  timerText,
  toggleCronJob,
  validCronSchedule,
  type CronJob,
  type Timer,
} from '@/lib/schedule';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';

const parse = (r: { stdout: string }) => parseSchedule(r.stdout);

type Tab = 'cron' | 'timers';

/** Ready-made schedules for the add form. */
const PRESETS: { label: string; value: string }[] = [
  { label: 'Каждые 5 мин', value: '*/5 * * * *' },
  { label: 'Каждый час', value: '0 * * * *' },
  { label: 'Каждый день в 03:00', value: '0 3 * * *' },
  { label: 'По воскресеньям', value: '0 4 * * 0' },
  { label: 'Раз в месяц', value: '0 5 1 * *' },
  { label: 'При загрузке', value: '@reboot' },
];

const short = (cmd: string, n = 90) => (cmd.length > n ? `${cmd.slice(0, n - 1)}…` : cmd);

export default function ScheduleScreen() {
  const { id, tab: tabParam } = useLocalSearchParams<{ id: string; tab?: Tab }>();
  const theme = useTheme();
  const q = useShellQuery(id, SCHEDULE_COMMAND, parse, { root: true });
  const [tab, setTab] = useState<Tab>(tabParam === 'timers' ? 'timers' : 'cron');
  const [showSystem, setShowSystem] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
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
      'Запустить сейчас?',
      `${short(job.command, 200)}\n\nОт имени ${job.user}, не дольше 2 минут. Приложение покажет вывод.`,
      [
        { text: 'Отмена', style: 'cancel' },
        {
          text: 'Запустить',
          onPress: async () => {
            setBusy(job.key);
            try {
              const r = await runCronNow(s, job);
              setOutput({ title: short(job.command, 60), text: r.output, code: r.code });
            } catch (e) {
              Alert.alert('Не запустилось', e instanceof Error ? e.message : String(e));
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
      { text: 'Запустить сейчас', onPress: () => runNow(job) },
    ];
    if (job.kind === 'user') {
      buttons.push({
        text: job.enabled ? 'Выключить' : 'Включить',
        onPress: () => act(job.key, 'Не получилось', () => toggleCronJob(s, job, !job.enabled)),
      });
      buttons.push({
        text: 'Удалить',
        style: 'destructive',
        onPress: () =>
          Alert.alert('Удалить задачу?', short(job.command, 200), [
            { text: 'Отмена', style: 'cancel' },
            {
              text: 'Удалить',
              style: 'destructive',
              onPress: () => act(job.key, 'Не удалилась', () => removeCronJob(s, job)),
            },
          ]),
      });
    }
    buttons.push({ text: 'Отмена', style: 'cancel' });
    const where =
      job.kind === 'user'
        ? `crontab пользователя ${job.user}`
        : job.kind === 'dir'
          ? `/etc/cron.${job.where}`
          : `${job.where}, от имени ${job.user}`;
    Alert.alert(
      cronText(job.schedule),
      `${job.command}\n\n${where}${job.kind !== 'user' ? '\nСистемную задачу можно изменить в файле на сервере.' : ''}`,
      buttons,
    );
  };

  const openTimer = (t: Timer) => {
    const s = getServer(id);
    if (!s) return;
    Alert.alert(t.id.replace(/\.timer$/, ''), `${t.description}\n\nЗапускает ${t.unit}`, [
      {
        text: 'Запустить сейчас',
        onPress: () => act(t.id, 'Не запустился', () => runTimerNow(s, t)),
      },
      {
        text: 'Журнал запусков',
        onPress: () =>
          router.push({ pathname: '/server/[id]/syslog', params: { id, unit: t.unit } }),
      },
      t.enabled
        ? {
            text: 'Выключить таймер',
            style: 'destructive',
            onPress: () => act(t.id, 'Не получилось', () => setTimerEnabled(s, t, false)),
          }
        : {
            text: 'Включить таймер',
            onPress: () => act(t.id, 'Не получилось', () => setTimerEnabled(s, t, true)),
          },
      { text: 'Отмена', style: 'cancel' },
    ]);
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
      title={`${cronText(j.schedule)}${j.enabled ? '' : ' · выключена'}`}
      titleColor={j.enabled ? undefined : theme.textSecondary}
      subtitle={`${short(j.command)}${j.kind === 'user' ? '' : ` · ${j.user}`}${j.lastRun ? ` · запуск ${relTime(j.lastRun, now)}` : ''}`}
      onPress={busy ? undefined : () => openJob(j)}
      right={busy === j.key ? <ActivityIndicator /> : undefined}
    />
  );

  return (
    <Screen refreshing={q.loading && !!d} onRefresh={q.refresh}>
      <ErrorText error={q.error} />
      {q.loading && !d && <ActivityIndicator style={styles.loader} />}

      {d && (
        <>
          <SegmentedControl
            value={tab}
            onChange={setTab}
            options={[
              { value: 'cron', label: `Cron · ${d.cron.length}` },
              {
                value: 'timers',
                label: `Таймеры · ${d.timers.length}`,
                color: failedTimers.length ? theme.danger : undefined,
              },
            ]}
          />

          {tab === 'cron' && (
            <>
              {!d.crond && d.cron.length > 0 && (
                <View style={[styles.warn, { backgroundColor: theme.backgroundElement }]}>
                  <ThemedText style={[styles.small, { color: theme.warning }]}>
                    Служба cron не запущена — задачи ниже не выполняются.
                  </ThemedText>
                </View>
              )}
              <ListSection
                header="Мои задачи"
                footer={
                  userJobs.length
                    ? `Время — по часам сервера (${d.tz}). Нажмите на задачу, чтобы запустить, выключить или удалить.`
                    : 'Задачи из crontab пользователей сервера.'
                }>
                {userJobs.map(jobRow)}
                <ListRow
                  icon={{ ios: 'plus', android: 'add', web: 'add' }}
                  iconColor="#34C759"
                  title="Добавить задачу"
                  titleColor={theme.accent}
                  onPress={() => setAdding(true)}
                />
              </ListSection>

              {systemJobs.length > 0 && (
                <ListSection
                  header="Системные"
                  footer="Задачи из /etc/crontab, /etc/cron.d и cron.daily/weekly — их ставят пакеты (обновления, сертификаты, ротация логов).">
                  {(showSystem ? systemJobs : systemJobs.slice(0, 4)).map(jobRow)}
                  {systemJobs.length > 4 && (
                    <ListRow
                      icon={{ ios: 'ellipsis', android: 'more_horiz', web: 'more_horiz' }}
                      iconColor="#8E8E93"
                      title={showSystem ? 'Свернуть' : `Показать все (${systemJobs.length})`}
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
              header={failedTimers.length ? `С ошибкой: ${failedTimers.length}` : undefined}
              footer="Таймеры systemd — замена cron: запускают сервис по расписанию. Нажмите, чтобы запустить сейчас, открыть журнал или выключить.">
              {d.timers.length === 0 && (
                <ListRow
                  icon={{ ios: 'timer', android: 'timer', web: 'timer' }}
                  iconColor="#8E8E93"
                  title="Таймеров нет"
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
                  if (!t.enabled && !t.active) parts.push('выключен');
                  else if (t.running) parts.push('выполняется');
                  else if (t.next) parts.push(`следующий ${relTime(t.next, now)}`);
                  if (t.last) parts.push(`был ${relTime(t.last, now)}`);
                  return (
                    <ListRow
                      key={t.id}
                      icon={{ ios: 'timer', android: 'timer', web: 'timer' }}
                      iconColor={failed ? '#FF3B30' : t.enabled || t.active ? '#FF9500' : '#C7C7CC'}
                      title={`${t.id.replace(/\.timer$/, '')}${failed ? ` · ошибка${t.status ? ` (код ${t.status})` : ''}` : ''}`}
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
        visible={!!output}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setOutput(null)}>
        <View style={[styles.sheet, { backgroundColor: theme.background }]}>
          <View style={styles.sheetHead}>
            <ThemedText style={[styles.title, styles.flex]} numberOfLines={1}>
              {output?.code === 0 ? 'Выполнено' : `Код выхода ${output?.code}`}
            </ThemedText>
            <Pressable onPress={() => setOutput(null)} hitSlop={10}>
              <ThemedText style={[styles.link, { color: theme.accent }]}>Готово</ThemedText>
            </Pressable>
          </View>
          <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
            {output?.title}
          </ThemedText>
          <ScrollView
            style={[styles.out, { backgroundColor: theme.backgroundElement }]}
            contentContainerStyle={styles.outInner}>
            <ThemedText style={styles.mono} selectable>
              {output?.text || '(пустой вывод)'}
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
  const [saving, setSaving] = useState(false);
  const ok = validCronSchedule(schedule) && command.trim().length > 0;
  const user = asRoot ? 'root' : me;
  const input = [styles.input, { color: theme.text, backgroundColor: theme.backgroundElement }];

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={onClose}>
      <ScrollView
        style={{ backgroundColor: theme.background }}
        contentContainerStyle={styles.sheet}
        keyboardShouldPersistTaps="handled">
        <View style={styles.sheetHead}>
          <ThemedText style={[styles.title, styles.flex]}>Новая задача</ThemedText>
          <Pressable onPress={onClose} hitSlop={10}>
            <ThemedText style={[styles.link, { color: theme.accent }]}>Отмена</ThemedText>
          </Pressable>
        </View>

        <ThemedText style={styles.label}>Когда</ThemedText>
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
          placeholder="мин час день месяц день_недели"
          placeholderTextColor={theme.textSecondary}
        />
        <ThemedText
          style={[
            styles.small,
            { color: validCronSchedule(schedule) ? theme.textSecondary : theme.danger },
          ]}>
          {validCronSchedule(schedule)
            ? cronText(schedule.trim())
            : 'Формат: минута час день месяц день_недели, например 30 2 * * *'}
        </ThemedText>

        <ThemedText style={styles.label}>Команда</ThemedText>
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
          Пишите полные пути: у cron короткий PATH. Знак % нужно писать как \%.
        </ThemedText>

        <ThemedText style={styles.label}>От имени</ThemedText>
        <View style={styles.presets}>
          <Chip
            label={me || 'мой пользователь'}
            active={!asRoot}
            onPress={() => setAsRoot(false)}
          />
          {me !== 'root' && <Chip label="root" active={asRoot} onPress={() => setAsRoot(true)} />}
        </View>

        <Button
          title="Добавить"
          disabled={!ok || saving || !user}
          loading={saving}
          onPress={async () => {
            setSaving(true);
            try {
              await onAdd(user, schedule.trim(), command.trim().replace(/\s*\n\s*/g, ' '));
              setCommand('');
            } catch (e) {
              Alert.alert('Не добавлена', e instanceof Error ? e.message : String(e));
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
            Перед изменением crontab копия сохраняется в /tmp/sm-crontab-{user || '…'}.bak
          </ThemedText>
        </View>
      </ScrollView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  loader: { marginTop: 40 },
  chip: { borderRadius: 999, paddingHorizontal: 12, paddingVertical: 7 },
  chipText: { fontSize: 14, lineHeight: 18, fontWeight: '500' },
  warn: { borderRadius: 12, padding: 12 },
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
