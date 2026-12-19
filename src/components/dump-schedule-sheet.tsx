import { useState } from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';

import { Sheet } from '@/components/backup-sheet';
import { Button } from '@/components/button';
import { ListSection } from '@/components/grouped-list';
import { RowActions } from '@/components/row-actions';
import { ThemedText } from '@/components/themed-text';
import { Chip, Input } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { ageText } from '@/lib/backups';
import {
  AUTO_DIR,
  dumpCron,
  fromDumpCron,
  parseTime,
  type DumpJob,
  type DumpPeriod,
} from '@/lib/dump-schedule';
import { tr } from '@/lib/i18n';
import { formatBytes } from '@/lib/metrics';
import { cronText } from '@/lib/schedule';

const PERIODS: { value: DumpPeriod; label: string }[] = [
  { value: '6h', label: tr('раз в 6 часов', 'every 6 hours') },
  { value: 'day', label: tr('раз в день', 'daily') },
  { value: 'week', label: tr('раз в неделю', 'weekly') },
];
const KEEPS = [3, 7, 14, 30];

/** How one database server's dumps are doing. */
export function dumpJobState(j: DumpJob, now: number): { text: string; bad: boolean } {
  if (j.running) return { text: tr('выполняется сейчас', 'running now'), bad: false };
  if (!j.schedule) return { text: tr('расписание выключено', 'the schedule is off'), bad: true };
  if (j.rc) return { text: tr('последний раз не получилось', 'the last run failed'), bad: true };
  return {
    text: j.lastRun
      ? tr(
          `последний ${ageText(Math.max(0, now - j.lastRun))} назад`,
          `last ${ageText(Math.max(0, now - j.lastRun))} ago`,
        )
      : tr('ещё не запускался', 'not run yet'),
    bad: false,
  };
}

/** The schedule of one database server's dumps. Mounted only while open. */
export function DumpScheduleSheet({
  title,
  job,
  bytes,
  now,
  busy,
  missing,
  onSave,
  onRun,
  onOff,
  onClose,
}: {
  title: string;
  job?: DumpJob;
  /** The size of all its databases. */
  bytes: number;
  now: number;
  busy: boolean;
  /** The database server is gone: only switching off makes sense. */
  missing: boolean;
  onSave: (schedule: string, keep: number) => void;
  onRun: () => void;
  onOff: () => void;
  onClose: () => void;
}) {
  const theme = useTheme();
  const was = job?.schedule ? fromDumpCron(job.schedule) : null;
  const [period, setPeriod] = useState<DumpPeriod>(was?.period ?? 'day');
  const [time, setTime] = useState(was?.time ?? '03:30');
  const [keep, setKeep] = useState(job?.keep || 7);
  const small = [styles.small, { color: theme.textSecondary }];
  const state = job && dumpJobState(job, now);
  const valid = !!parseTime(time);
  const schedule = valid ? dumpCron(period, time) : '';
  const changed = !job || schedule !== job.schedule || keep !== job.keep;

  return (
    <Sheet
      title={tr('Дампы по расписанию', 'Scheduled dumps')}
      subtitle={title}
      close={tr('Закрыть', 'Close')}
      onClose={onClose}>
      {job && state && (
        <>
          <View style={[styles.state, { backgroundColor: theme.backgroundElement }]}>
            <View
              style={[
                styles.dot,
                { backgroundColor: state.bad || missing ? theme.danger : theme.success },
              ]}
            />
            <ThemedText style={styles.stateText}>
              {missing
                ? tr('Этой базы на сервере больше нет', 'This database is no longer on the server')
                : state.text[0].toUpperCase() + state.text.slice(1)}
            </ThemedText>
            {(busy || job.running) && <ActivityIndicator />}
          </View>
          <RowActions
            disabled={busy || job.running}
            actions={[
              ...(missing
                ? []
                : [
                    {
                      icon: {
                        ios: 'play.circle',
                        android: 'play_circle',
                        web: 'play_circle',
                      } as const,
                      label: tr('Сделать сейчас', 'Dump now'),
                      onPress: onRun,
                    },
                  ]),
              {
                icon: { ios: 'minus.circle', android: 'remove_circle', web: 'remove_circle' },
                label: tr('Выключить', 'Switch off'),
                danger: true,
                onPress: onOff,
              },
            ]}
          />
        </>
      )}

      {!missing && (
        <>
          <ThemedText style={styles.label}>{tr('Как часто', 'How often')}</ThemedText>
          <View style={styles.chips}>
            {PERIODS.map((p) => (
              <Chip
                key={p.value}
                label={p.label}
                active={period === p.value}
                onPress={() => setPeriod(p.value)}
              />
            ))}
          </View>
          <ThemedText style={styles.label}>{tr('Время сервера', 'Server time')}</ThemedText>
          <Input
            value={time}
            onChangeText={setTime}
            placeholder="03:30"
            keyboardType="numbers-and-punctuation"
            maxLength={5}
          />
          <ThemedText style={valid ? small : [styles.small, { color: theme.danger }]}>
            {valid ? cronText(schedule) : tr('Время в виде 03:30', 'Time as 03:30')}
          </ThemedText>
          <ThemedText style={styles.label}>
            {tr('Сколько копий хранить', 'Copies to keep')}
          </ThemedText>
          <View style={styles.chips}>
            {(KEEPS.includes(keep) ? KEEPS : [...KEEPS, keep]).map((k) => (
              <Chip key={k} label={String(k)} active={keep === k} onPress={() => setKeep(k)} />
            ))}
          </View>
          <ThemedText style={small}>
            {tr(
              `По ${keep} последних дампов каждой базы${bytes ? `, все вместе не больше ${formatBytes(bytes * keep)}, обычно намного меньше` : ''}. Более старые удаляются, но только после удачного нового. Дампы, сделанные вручную, не удаляются.`,
              `The last ${keep} dumps of each database${bytes ? `, at most ${formatBytes(bytes * keep)} together, usually far less` : ''}. Older ones are deleted, but only after a new one succeeds. Dumps made by hand are never deleted.`,
            )}
          </ThemedText>
          <Button
            title={job ? tr('Сохранить', 'Save') : tr('Включить', 'Switch on')}
            disabled={!valid || busy || !changed}
            loading={busy && !job}
            onPress={() => onSave(schedule, keep)}
          />
          <ThemedText style={small}>
            {tr(
              `Дампы лежат на этом же сервере, в ${AUTO_DIR}. Важные скачивайте: если пропадёт сервер, пропадут и они.`,
              `The dumps are on this same server, in ${AUTO_DIR}. Download what matters: if the server is lost, so are they.`,
            )}
          </ThemedText>
        </>
      )}

      {!!job?.log.length && (
        <ListSection plain header={tr('Последний запуск', 'Last run')}>
          <ThemedText type="code" selectable style={styles.log}>
            {job.log.join('\n')}
          </ThemedText>
        </ListSection>
      )}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  label: { fontSize: 15, lineHeight: 20, fontWeight: '600', marginTop: 6 },
  small: { fontSize: 13, lineHeight: 18 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  state: { flexDirection: 'row', alignItems: 'center', gap: 12, borderRadius: 16, padding: 16 },
  stateText: { flex: 1, fontSize: 17, lineHeight: 22, fontWeight: '600' },
  dot: { width: 10, height: 10, borderRadius: 5 },
  log: { fontSize: 12, lineHeight: 17, padding: 14 },
});
