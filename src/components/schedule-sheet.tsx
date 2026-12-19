import type { ReactNode } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { InfoRow, ListSection } from '@/components/grouped-list';
import { RowActions, type RowAction } from '@/components/row-actions';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { ALL_ORIENTATIONS, MaxContentWidth, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { tr } from '@/lib/i18n';
import { usePrivacy } from '@/lib/privacy';
import {
  cronText,
  nextCron,
  relTime,
  timerText,
  whenText,
  type CronJob,
  type Timer,
} from '@/lib/schedule';
import { failureText, parseServiceDetail, serviceDetailCommand } from '@/lib/services';
import { useShellQuery } from '@/lib/shell-query';

export type Clock = { now: number; tzOffset: number };
export type RunOutput = { text: string; code: number };

const at = (sec: number, c: Clock) => `${whenText(sec, c.now, c.tzOffset)}, ${relTime(sec, c.now)}`;

function Sheet({
  title,
  subtitle,
  onClose,
  children,
}: {
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const theme = useTheme();
  return (
    <Modal
      visible
      animationType="slide"
      presentationStyle="pageSheet"
      supportedOrientations={ALL_ORIENTATIONS}
      onRequestClose={onClose}>
      <ScrollView
        style={{ backgroundColor: theme.background }}
        contentContainerStyle={styles.content}>
        <View style={styles.head}>
          <View style={styles.flex}>
            <ThemedText style={styles.title}>{title}</ThemedText>
            {!!subtitle && (
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                {subtitle}
              </ThemedText>
            )}
          </View>
          <Pressable onPress={onClose} hitSlop={12} accessibilityRole="button">
            <ThemedText style={[styles.close, { color: theme.accent }]}>
              {tr('Готово', 'Done')}
            </ThemedText>
          </Pressable>
        </View>
        {children}
      </ScrollView>
    </Modal>
  );
}

/** One cron job: what and when, its output when started by hand, change, switch off, delete. */
export function CronJobSheet({
  job,
  clock,
  cronRuns,
  busy,
  output,
  onRun,
  onEdit,
  onToggle,
  onDelete,
  onOpenFile,
  onClose,
  children,
}: {
  job: CronJob;
  clock: Clock;
  /** The cron daemon works: without it «next run» would be a lie. */
  cronRuns: boolean;
  busy: boolean;
  output?: RunOutput;
  onRun: () => void;
  onEdit: () => void;
  onToggle: () => void;
  onDelete: () => void;
  onOpenFile: () => void;
  onClose: () => void;
  /** The form that changes the job: opens over this sheet. */
  children?: ReactNode;
}) {
  const theme = useTheme();
  const privacy = usePrivacy();
  const mine = job.kind === 'user';
  const next = job.enabled && cronRuns ? nextCron(job.schedule, clock.now, clock.tzOffset) : 0;
  const text = cronText(job.schedule);

  const actions: RowAction[] = mine
    ? [
        job.enabled
          ? {
              icon: { ios: 'pause.circle', android: 'pause_circle', web: 'pause_circle' },
              label: tr('Выключить', 'Turn off'),
              onPress: onToggle,
            }
          : {
              icon: { ios: 'play.circle', android: 'play_circle', web: 'play_circle' },
              label: tr('Включить', 'Turn on'),
              onPress: onToggle,
            },
        {
          icon: { ios: 'trash', android: 'delete', web: 'delete' },
          label: tr('Удалить', 'Delete'),
          danger: true,
          onPress: onDelete,
        },
      ]
    : [
        {
          icon: { ios: 'doc.text', android: 'article', web: 'article' },
          label: tr('Открыть файл', 'Open the file'),
          onPress: onOpenFile,
        },
      ];

  return (
    <Sheet
      title={text.charAt(0).toUpperCase() + text.slice(1)}
      subtitle={job.enabled ? undefined : tr('Задача выключена', 'The job is off')}
      onClose={onClose}>
      <View style={[styles.command, { backgroundColor: theme.backgroundElement }]}>
        <ThemedText type="code" selectable style={styles.code}>
          {privacy.text(job.command)}
        </ThemedText>
      </View>

      <View style={styles.buttons}>
        <View style={styles.flex}>
          <Button
            title={tr('Запустить сейчас', 'Run now')}
            loading={busy}
            disabled={busy}
            onPress={onRun}
          />
        </View>
        {mine && (
          <View style={styles.flex}>
            <Button
              title={tr('Изменить', 'Change')}
              variant="secondary"
              disabled={busy}
              onPress={onEdit}
            />
          </View>
        )}
      </View>
      <RowActions actions={actions} disabled={busy} />

      {output && (
        <ListSection
          plain
          header={tr('Вывод ручного запуска', 'Output of the manual run')}
          footer={
            output.code === 124
              ? tr(
                  'Не уложилась в 2 минуты, приложение её остановило. По расписанию cron не ограничивает время.',
                  'It did not finish in 2 minutes and the app stopped it. On schedule cron sets no limit.',
                )
              : output.code === 127
                ? tr(
                    'Программа не нашлась. Укажите полный путь: cron ищет только в /usr/bin и /bin.',
                    'The program was not found. Use its full path: cron looks only in /usr/bin and /bin.',
                  )
                : undefined
          }>
          <View style={styles.out}>
            <ThemedText
              style={[styles.result, { color: output.code === 0 ? theme.success : theme.danger }]}>
              {output.code === 0
                ? tr('Выполнено', 'Completed')
                : tr(`Ошибка, код ${output.code}`, `Failed, code ${output.code}`)}
            </ThemedText>
            <ThemedText
              type="code"
              selectable
              style={[styles.code, !output.text && { color: theme.textSecondary }]}>
              {privacy.text(output.text) ||
                tr('Команда ничего не вывела', 'The command printed nothing')}
            </ThemedText>
          </View>
        </ListSection>
      )}

      <ListSection plain>
        {next > 0 && <InfoRow key="next" label={tr('Следующий', 'Next')} value={at(next, clock)} />}
        {!!job.lastRun && (
          <InfoRow
            key="last"
            label={tr('Последний', 'Last')}
            // anacron keeps only the day.
            value={job.kind === 'dir' ? relTime(job.lastRun, clock.now) : at(job.lastRun, clock)}
          />
        )}
        <InfoRow key="user" label={tr('От имени', 'Runs as')} value={job.user} />
        <InfoRow
          key="cron"
          label={tr('Расписание', 'Schedule')}
          value={job.schedule.replace(/\s+/g, ' ')}
        />
        {!mine && (
          <InfoRow
            key="where"
            label={tr('Файл', 'File')}
            value={job.kind === 'dir' ? job.command : job.where}
          />
        )}
      </ListSection>
      {!mine && (
        <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
          {tr(
            'Системную задачу ставит пакет, поэтому меняется она в своём файле на сервере.',
            'A system job comes with a package, so it is changed in its own file on the server.',
          )}
        </ThemedText>
      )}
      {children}
    </Sheet>
  );
}

/** One systemd timer: when it runs, how the last run ended and what it wrote. */
export function TimerSheet({
  serverId,
  timer: t,
  clock,
  busy,
  onRun,
  onToggle,
  onLog,
  onAlert,
  onClose,
}: {
  serverId: string;
  timer: Timer;
  clock: Clock;
  busy: boolean;
  onRun: () => void;
  onToggle: () => void;
  onLog: () => void;
  onAlert: () => void;
  onClose: () => void;
}) {
  const theme = useTheme();
  const privacy = usePrivacy();
  // Faster while it works, so the end of a manual run shows up.
  const q = useShellQuery(serverId, serviceDetailCommand(t.unit), parseServiceDetail, {
    root: true,
    pollMs: 5000,
  });
  const d = q.data;
  const running = d ? d.state === 'active' || d.state === 'activating' : t.running;
  const why = running
    ? null
    : failureText({ result: d?.result ?? t.result, exit: d?.exit ?? t.status, sub: d?.sub });
  const on = t.enabled || t.active;
  const color = why ? theme.danger : running || on ? theme.success : theme.textSecondary;

  const actions: RowAction[] = [];
  if (!t.fixed)
    actions.push(
      on
        ? {
            icon: { ios: 'pause.circle', android: 'pause_circle', web: 'pause_circle' },
            label: tr('Выключить таймер', 'Turn the timer off'),
            onPress: onToggle,
          }
        : {
            icon: { ios: 'play.circle', android: 'play_circle', web: 'play_circle' },
            label: tr('Включить таймер', 'Turn the timer on'),
            onPress: onToggle,
          },
    );
  actions.push(
    {
      icon: { ios: 'doc.text', android: 'article', web: 'article' },
      label: tr('Весь журнал', 'Full log'),
      onPress: onLog,
    },
    {
      icon: { ios: 'bell', android: 'notifications', web: 'notifications' },
      label: tr('Уведомлять, если упадёт', 'Notify if it fails'),
      onPress: onAlert,
    },
  );

  return (
    <Sheet title={t.id.replace(/\.timer$/, '')} subtitle={t.description} onClose={onClose}>
      <View style={[styles.state, { backgroundColor: theme.backgroundElement }]}>
        <View style={[styles.dot, { backgroundColor: color }]} />
        <View style={styles.flex}>
          <ThemedText style={[styles.stateText, { color }]}>
            {running
              ? tr('Выполняется сейчас', 'Running now')
              : why
                ? tr('Последний запуск с ошибкой', 'The last run failed')
                : on
                  ? tr('Работает по расписанию', 'Runs on schedule')
                  : tr('Выключен', 'Off')}
          </ThemedText>
          {!!why && (
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>{why}</ThemedText>
          )}
        </View>
        {(busy || running) && <ActivityIndicator />}
      </View>

      <Button
        title={tr('Запустить сейчас', 'Run now')}
        disabled={busy || running}
        onPress={onRun}
      />
      <RowActions actions={actions} disabled={busy} />

      <ListSection plain>
        {t.next > 0 && on && (
          <InfoRow key="next" label={tr('Следующий', 'Next')} value={at(t.next, clock)} />
        )}
        {t.last > 0 && (
          <InfoRow key="last" label={tr('Последний', 'Last')} value={at(t.last, clock)} />
        )}
        <InfoRow key="when" label={tr('Когда', 'When')} value={timerText(t.schedule)} />
        <InfoRow key="unit" label={tr('Запускает', 'Runs')} value={t.unit} />
      </ListSection>

      {q.loading && !d && <ActivityIndicator />}
      <ErrorText error={q.error && privacy.text(q.error.message)} />
      {d && (
        <ListSection plain header={tr('Последние сообщения', 'Last messages')}>
          <ThemedText
            type="code"
            selectable
            style={[styles.log, !d.log.length && { color: theme.textSecondary }]}>
            {d.log.length
              ? privacy.text(d.log.join('\n'))
              : tr('В журнале пусто', 'Nothing in the log')}
          </ThemedText>
        </ListSection>
      )}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: {
    padding: Spacing.three,
    paddingTop: 20,
    paddingBottom: 40,
    gap: 16,
    width: '100%',
    maxWidth: MaxContentWidth,
    alignSelf: 'center',
  },
  head: { flexDirection: 'row', alignItems: 'flex-start', gap: 12 },
  title: { fontSize: 22, lineHeight: 28, fontWeight: '700' },
  close: { fontSize: 17, lineHeight: 28, fontWeight: '600' },
  small: { fontSize: 13, lineHeight: 18 },
  command: { borderRadius: 16, padding: 14 },
  code: { fontSize: 13, lineHeight: 19 },
  buttons: { flexDirection: 'row', gap: 10 },
  out: { padding: 14, gap: 6 },
  result: { fontSize: 15, lineHeight: 20, fontWeight: '600' },
  state: { flexDirection: 'row', alignItems: 'center', gap: 12, borderRadius: 16, padding: 16 },
  stateText: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  dot: { width: 10, height: 10, borderRadius: 5 },
  log: { fontSize: 12, lineHeight: 17, padding: 14 },
});
