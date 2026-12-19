import { useState } from 'react';
import { Modal, Pressable, StyleSheet, View } from 'react-native';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';

import { Button } from '@/components/button';
import { ThemedText } from '@/components/themed-text';
import { Chip, Input } from '@/components/ui';
import { ALL_ORIENTATIONS, Fonts, MaxContentWidth, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { cronToPlan, EVERY, NEW_PLAN, planToCron, type CronPlan } from '@/lib/cron-plan';
import { tr } from '@/lib/i18n';
import { usePrivacy } from '@/lib/privacy';
import { useBusyState } from '@/lib/refresh-tracker';
import {
  cronText,
  hasBarePercent,
  nextCron,
  relTime,
  validCronSchedule,
  whenText,
  type CronJob,
} from '@/lib/schedule';

const MODES: { mode: CronPlan['mode']; label: string }[] = [
  { mode: 'minutes', label: tr('Каждые N минут', 'Every N minutes') },
  { mode: 'hourly', label: tr('Каждый час', 'Hourly') },
  { mode: 'daily', label: tr('Каждый день', 'Daily') },
  { mode: 'weekly', label: tr('По дням недели', 'Weekly') },
  { mode: 'monthly', label: tr('Раз в месяц', 'Monthly') },
  { mode: 'boot', label: tr('При загрузке', 'At boot') },
  { mode: 'own', label: tr('Своё', 'Custom') },
];

const WEEK: { day: number; label: string }[] = [
  { day: 1, label: tr('Пн', 'Mon') },
  { day: 2, label: tr('Вт', 'Tue') },
  { day: 3, label: tr('Ср', 'Wed') },
  { day: 4, label: tr('Чт', 'Thu') },
  { day: 5, label: tr('Пт', 'Fri') },
  { day: 6, label: tr('Сб', 'Sat') },
  { day: 0, label: tr('Вс', 'Sun') },
];

/** Adds a cron job or changes one. Mounted only while open, so it always starts afresh. */
export function CronForm({
  job,
  me,
  clock,
  onClose,
  onSave,
}: {
  /** The job to change; none: a new one. */
  job?: CronJob;
  /** The user the app connects as. */
  me: string;
  /** The server's clock: its time and how far it is from UTC. */
  clock: { now: number; tz: string; tzOffset: number };
  onClose: () => void;
  onSave: (user: string, schedule: string, command: string) => Promise<void>;
}) {
  const theme = useTheme();
  const privacy = usePrivacy();
  const [plan, setPlan] = useState<CronPlan>(() => (job ? cronToPlan(job.schedule) : NEW_PLAN));
  const [command, setCommand] = useState(job?.command ?? '');
  const [asRoot, setAsRoot] = useState(!me || me === 'root');
  const [saving, setSaving] = useBusyState(false, 'CronForm.saving');
  const [error, setError] = useState<string | null>(null);
  const set = (p: Partial<CronPlan>) => setPlan((v) => ({ ...v, ...p }));

  const schedule = planToCron(plan);
  const valid = !!schedule && validCronSchedule(schedule);
  const user = job?.user ?? (asRoot ? 'root' : me);
  const next = valid ? nextCron(schedule, clock.now, clock.tzOffset) : 0;
  const line = command.trim().replace(/\s*\n\s*/g, ' ');
  const withTime = plan.mode === 'daily' || plan.mode === 'weekly' || plan.mode === 'monthly';

  const save = async () => {
    if (!valid) return;
    setSaving(true);
    setError(null);
    try {
      await onSave(user, schedule, line);
    } catch (e) {
      setError(privacy.text(e instanceof Error ? e.message : String(e)));
    } finally {
      setSaving(false);
    }
  };

  const digits = (value: string, onChange: (v: string) => void, label: string) => (
    <Input
      value={value}
      onChangeText={(v) => onChange(v.replace(/\D/g, '').slice(0, 2))}
      keyboardType="number-pad"
      selectTextOnFocus
      accessibilityLabel={label}
      style={styles.digits}
    />
  );
  const small = [styles.small, { color: theme.textSecondary }];

  return (
    <Modal
      visible
      supportedOrientations={ALL_ORIENTATIONS}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={saving ? () => {} : onClose}>
      <KeyboardAwareScrollView
        bottomOffset={24}
        style={{ backgroundColor: theme.background }}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled">
        <View style={styles.head}>
          <ThemedText style={styles.title}>
            {job ? tr('Изменить задачу', 'Change job') : tr('Новая задача', 'New job')}
          </ThemedText>
          <Pressable onPress={onClose} disabled={saving} hitSlop={12} accessibilityRole="button">
            <ThemedText style={[styles.close, { color: theme.accent }]}>
              {tr('Отмена', 'Cancel')}
            </ThemedText>
          </Pressable>
        </View>

        <ThemedText style={styles.label}>{tr('Как часто', 'How often')}</ThemedText>
        <View style={styles.chips}>
          {MODES.map((m) => (
            <Chip
              key={m.mode}
              label={m.label}
              active={plan.mode === m.mode}
              // «Custom» starts from what is chosen now.
              onPress={() =>
                set(
                  m.mode === 'own' ? { mode: 'own', raw: schedule ?? plan.raw } : { mode: m.mode },
                )
              }
            />
          ))}
        </View>

        {plan.mode === 'minutes' && (
          <View style={styles.chips}>
            {EVERY.map((n) => (
              <Chip
                key={n}
                label={n === 1 ? tr('каждую', 'every') : `${n} ${tr('мин', 'min')}`}
                active={plan.every === n}
                onPress={() => set({ every: n })}
              />
            ))}
          </View>
        )}
        {plan.mode === 'weekly' && (
          <View style={styles.chips}>
            {WEEK.map((w) => (
              <Chip
                key={w.day}
                label={w.label}
                active={plan.days.includes(w.day)}
                onPress={() =>
                  set({
                    days: plan.days.includes(w.day)
                      ? plan.days.filter((x) => x !== w.day)
                      : [...plan.days, w.day],
                  })
                }
              />
            ))}
          </View>
        )}
        {(withTime || plan.mode === 'hourly') && (
          <View style={styles.time}>
            {plan.mode === 'monthly' && (
              <>
                <ThemedText style={styles.word}>{tr('числа', 'on day')}</ThemedText>
                {digits(plan.day, (day) => set({ day }), tr('День месяца', 'Day of the month'))}
              </>
            )}
            <ThemedText style={styles.word}>
              {withTime ? tr('в', 'at') : tr('в минуту', 'at minute')}
            </ThemedText>
            {withTime && (
              <>
                {digits(plan.hour, (hour) => set({ hour }), tr('Часы', 'Hours'))}
                <ThemedText style={styles.word}>:</ThemedText>
              </>
            )}
            {digits(plan.minute, (minute) => set({ minute }), tr('Минуты', 'Minutes'))}
          </View>
        )}
        {plan.mode === 'own' && (
          <Input
            value={plan.raw}
            onChangeText={(raw) => set({ raw })}
            style={styles.mono}
            placeholder={tr('мин час день месяц день_недели', 'min hour day month weekday')}
          />
        )}
        <ThemedText style={valid ? small : [styles.small, { color: theme.danger }]}>
          {valid
            ? [
                cronText(schedule),
                next
                  ? tr(
                      `ближайший запуск ${whenText(next, clock.now, clock.tzOffset)}, ${relTime(next, clock.now)}`,
                      `next run ${whenText(next, clock.now, clock.tzOffset)}, ${relTime(next, clock.now)}`,
                    )
                  : schedule === '@reboot'
                    ? ''
                    : tr('такой даты не бывает', 'there is no such date'),
                next && clock.tz ? tr(`часы сервера: ${clock.tz}`, `server time: ${clock.tz}`) : '',
              ]
                .filter(Boolean)
                .join(' · ')
            : plan.mode === 'own'
              ? tr(
                  'Пять полей: минута, час, день, месяц, день недели. Например 30 2 * * *',
                  'Five fields: minute, hour, day, month, weekday. For example 30 2 * * *',
                )
              : plan.mode === 'weekly' && !plan.days.length
                ? tr('Выберите хотя бы один день', 'Choose at least one day')
                : tr('Проверьте время', 'Check the time')}
        </ThemedText>

        <ThemedText style={styles.label}>{tr('Команда', 'Command')}</ThemedText>
        <Input
          value={command}
          onChangeText={setCommand}
          multiline
          style={[styles.mono, styles.command]}
          placeholder="/home/user/backup.sh >> /var/log/backup.log 2>&1"
        />
        <ThemedText
          style={hasBarePercent(command) ? [styles.small, { color: theme.warning }] : small}>
          {hasBarePercent(command)
            ? tr(
                'cron обрежет команду на знаке %. Напишите его как \\%.',
                'cron cuts the command at the % sign. Write it as \\%.',
              )
            : tr(
                'Пишите полные пути: cron ищет программы только в /usr/bin и /bin.',
                'Use full paths: cron looks for programs only in /usr/bin and /bin.',
              )}
        </ThemedText>

        {!job && !!me && me !== 'root' && (
          <>
            <ThemedText style={styles.label}>{tr('От имени', 'Run as')}</ThemedText>
            <View style={styles.chips}>
              <Chip label={me} active={!asRoot} onPress={() => setAsRoot(false)} />
              <Chip label="root" active={asRoot} onPress={() => setAsRoot(true)} />
            </View>
          </>
        )}

        {error && <ThemedText style={[styles.small, { color: theme.danger }]}>{error}</ThemedText>}
        <Button
          title={job ? tr('Сохранить', 'Save') : tr('Добавить', 'Add')}
          disabled={!valid || !line || saving}
          loading={saving}
          onPress={() => void save()}
        />
        <ThemedText style={small}>
          {tr(
            `Прежний crontab сохранится на сервере: /var/backups/servermonitor/crontab-${user}.bak`,
            `The previous crontab is kept on the server: /var/backups/servermonitor/crontab-${user}.bak`,
          )}
        </ThemedText>
      </KeyboardAwareScrollView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  content: {
    flexGrow: 1,
    padding: Spacing.three,
    paddingTop: 20,
    paddingBottom: 40,
    gap: 12,
    width: '100%',
    maxWidth: MaxContentWidth,
    alignSelf: 'center',
  },
  head: { flexDirection: 'row', alignItems: 'flex-start', gap: 12 },
  title: { flex: 1, fontSize: 22, lineHeight: 28, fontWeight: '700' },
  close: { fontSize: 17, lineHeight: 28, fontWeight: '600' },
  label: { fontSize: 15, lineHeight: 20, fontWeight: '600', marginTop: 8 },
  small: { fontSize: 13, lineHeight: 18 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  time: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  word: { fontSize: 17, lineHeight: 22 },
  digits: { width: 60, textAlign: 'center', fontSize: 17 },
  mono: { fontFamily: Fonts.mono, fontSize: 14 },
  command: { minHeight: 80, textAlignVertical: 'top' },
});
