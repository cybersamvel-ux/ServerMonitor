import { useState, type ReactNode } from 'react';
import { ActivityIndicator, Modal, Pressable, StyleSheet, View } from 'react-native';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';

import { Button } from '@/components/button';
import { ListSection } from '@/components/grouped-list';
import { RowActions, type RowAction } from '@/components/row-actions';
import { ThemedText } from '@/components/themed-text';
import { Chip, ErrorText, Input } from '@/components/ui';
import { ALL_ORIENTATIONS, MaxContentWidth, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import {
  ageText,
  backupTarget,
  copiesProblem,
  isRepository,
  type BackupStatus,
  type Candidate,
  type Copies,
} from '@/lib/backups';
import { pl, tr } from '@/lib/i18n';
import { formatBytes } from '@/lib/metrics';
import { usePrivacy } from '@/lib/privacy';
import { useBusyState } from '@/lib/refresh-tracker';
import { failureText, parseServiceDetail, serviceDetailCommand } from '@/lib/services';
import { useShellQuery } from '@/lib/shell-query';

/** Hours without a copy before the alert; a little over the period, so a long run is no alarm. */
const PERIODS = [
  { value: 8, label: tr('раз в 6 часов', 'every 6 hours'), from: 7, to: 8 },
  { value: 26, label: tr('раз в день', 'daily'), from: 24, to: 30 },
  { value: 170, label: tr('раз в неделю', 'weekly'), from: 168, to: 172 },
  { value: 746, label: tr('раз в месяц', 'monthly'), from: 672, to: 750 },
];
const periodOf = (h: number) => PERIODS.find((p) => h >= p.from && h <= p.to);

/** «раз в день», «не реже чем раз в 74 ч». */
export const periodText = (h: number) =>
  periodOf(h)?.label ??
  tr(`не реже раза в ${ageText(h * 3600)}`, `at least every ${ageText(h * 3600)}`);

export const targetText = (t: string) => t.slice(5);

/** «12 файлов, 340 MB». */
export const copiesText = (c: Copies) =>
  [
    `${c.count} ${pl(c.count, 'файл', 'файла', 'файлов', 'file', 'files')}`,
    c.bytes ? formatBytes(c.bytes) : '',
  ]
    .filter(Boolean)
    .join(', ');

/** When the last copy was made: the files themselves know better than an older agent. */
export const lastCopy = (b: BackupStatus, c?: Copies) => (c && !c.missing ? c.last : b.last);

function Periods({
  value,
  disabled,
  onChange,
}: {
  value: number;
  disabled?: boolean;
  onChange: (h: number) => void;
}) {
  const own = !periodOf(value);
  return (
    <View style={[styles.chips, disabled && styles.dim]}>
      {own && <Chip label={periodText(value)} active />}
      {PERIODS.map((p) => (
        <Chip
          key={p.value}
          label={p.label}
          active={periodOf(value) === p}
          onPress={disabled ? undefined : () => onChange(p.value)}
        />
      ))}
    </View>
  );
}

export function Sheet({
  title,
  subtitle,
  close,
  onClose,
  children,
}: {
  title: string;
  subtitle?: string;
  close: string;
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
      <KeyboardAwareScrollView
        bottomOffset={24}
        style={{ backgroundColor: theme.background }}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled">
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
            <ThemedText style={[styles.close, { color: theme.accent }]}>{close}</ThemedText>
          </Pressable>
        </View>
        {children}
      </KeyboardAwareScrollView>
    </Modal>
  );
}

/** The service's last messages, for a backup made by a systemd service. */
function ServiceLog({ serverId, unit }: { serverId: string; unit: string }) {
  const theme = useTheme();
  const privacy = usePrivacy();
  const q = useShellQuery(serverId, serviceDetailCommand(unit), parseServiceDetail, {
    root: true,
    pollMs: 5000,
  });
  const d = q.data;
  if (!d) return q.loading ? <ActivityIndicator /> : <ErrorText error={q.error} />;
  const running = d.state === 'active' || d.state === 'activating';
  const why = running ? null : failureText(d);
  return (
    <ListSection
      plain
      header={
        running
          ? tr('Выполняется сейчас', 'Running now')
          : tr('Журнал последних запусков', 'Log of the last runs')
      }>
      {!!why && (
        <ThemedText style={[styles.log, styles.small, { color: theme.danger }]}>{why}</ThemedText>
      )}
      <ThemedText
        type="code"
        selectable
        style={[styles.log, !d.log.length && { color: theme.textSecondary }]}>
        {d.log.length
          ? privacy.text(d.log.join('\n'))
          : tr('В журнале пусто', 'Nothing in the log')}
      </ThemedText>
    </ListSection>
  );
}

/** One watched backup: is it fresh, what copies there are, how often to expect them. */
export function BackupSheet({
  serverId,
  backup: b,
  copies,
  now,
  busy,
  onHours,
  onNotify,
  onRun,
  onFolder,
  onRemove,
  onClose,
}: {
  serverId: string;
  backup: BackupStatus;
  copies?: Copies;
  now: number;
  busy: boolean;
  onHours: (h: number) => void;
  onNotify: () => void;
  onRun: () => void;
  onFolder: () => void;
  onRemove: () => void;
  onClose: () => void;
}) {
  const theme = useTheme();
  const privacy = usePrivacy();
  const unit = b.target.startsWith('unit:');
  const last = lastCopy(b, copies);
  const age = last ? Math.max(0, now - last) : null;
  const late = age == null || age > b.hours * 3600;
  const repository = isRepository(b.name, b.target);
  const problem = copies && !repository ? copiesProblem(copies) : null;
  const color = late ? theme.danger : problem ? theme.warning : theme.success;

  const actions: RowAction[] = [];
  if (unit)
    actions.push({
      icon: { ios: 'play.circle', android: 'play_circle', web: 'play_circle' },
      label: tr('Сделать сейчас', 'Back up now'),
      onPress: onRun,
    });
  else
    actions.push({
      icon: { ios: 'folder', android: 'folder', web: 'folder' },
      label: tr('Открыть папку', 'Open the folder'),
      onPress: onFolder,
    });
  actions.push(
    {
      icon: b.enabled
        ? { ios: 'bell.slash', android: 'notifications_off', web: 'notifications_off' }
        : { ios: 'bell', android: 'notifications', web: 'notifications' },
      label: b.enabled
        ? tr('Не уведомлять', 'Turn off alerts')
        : tr('Уведомлять', 'Turn on alerts'),
      onPress: onNotify,
    },
    {
      icon: { ios: 'minus.circle', android: 'remove_circle', web: 'remove_circle' },
      label: tr('Не следить', 'Stop watching'),
      danger: true,
      onPress: onRemove,
    },
  );

  return (
    <Sheet
      title={b.name}
      subtitle={privacy.text(targetText(b.target))}
      close={tr('Готово', 'Done')}
      onClose={onClose}>
      <View style={[styles.state, { backgroundColor: theme.backgroundElement }]}>
        <View style={[styles.dot, { backgroundColor: color }]} />
        <View style={styles.flex}>
          <ThemedText style={[styles.stateText, { color }]}>
            {age == null
              ? tr('Копий ещё не было', 'No copies yet')
              : late
                ? tr(
                    `Устарел: последний ${ageText(age)} назад`,
                    `Overdue: last ${ageText(age)} ago`,
                  )
                : tr(`Свежий: ${ageText(age)} назад`, `Fresh: ${ageText(age)} ago`)}
          </ThemedText>
          {(!!problem || !!b.detail || !b.enabled) && (
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              {[
                problem,
                b.detail && privacy.text(b.detail),
                b.enabled ? null : tr('Уведомления выключены', 'Alerts are off'),
              ]
                .filter(Boolean)
                .join('\n')}
            </ThemedText>
          )}
        </View>
        {busy && <ActivityIndicator />}
      </View>
      <RowActions actions={actions} disabled={busy} />

      <ThemedText style={styles.label}>
        {tr('Как часто делается', 'How often it is made')}
      </ThemedText>
      <Periods value={b.hours} disabled={busy} onChange={onHours} />
      <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
        {tr(
          `Уведомление придёт, если новой копии нет дольше ${ageText(b.hours * 3600)}.`,
          `You get an alert when there is no new copy for over ${ageText(b.hours * 3600)}.`,
        )}
      </ThemedText>

      {unit && <ServiceLog serverId={serverId} unit={targetText(b.target)} />}
      {copies && !copies.single && copies.files.length > 0 && (
        <ListSection
          plain
          header={tr(`Копии: ${copiesText(copies)}`, `Copies: ${copiesText(copies)}`)}
          footer={
            copies.count > copies.files.length
              ? tr(
                  `Показаны последние ${copies.files.length}.`,
                  `The last ${copies.files.length} are shown.`,
                )
              : undefined
          }>
          {copies.files.map((f) => (
            <View key={`${f.name}${f.at}`} style={styles.file}>
              <ThemedText style={styles.fileName} selectable>
                {privacy.text(f.name)}
              </ThemedText>
              <ThemedText
                style={[styles.small, { color: f.bytes ? theme.textSecondary : theme.danger }]}>
                {[
                  tr(
                    `${ageText(Math.max(0, now - f.at))} назад`,
                    `${ageText(Math.max(0, now - f.at))} ago`,
                  ),
                  repository
                    ? ''
                    : f.bytes
                      ? formatBytes(f.bytes)
                      : tr('пустой файл', 'empty file'),
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </ThemedText>
            </View>
          ))}
        </ListSection>
      )}
    </Sheet>
  );
}

/** Adds a backup to watch. Mounted only while open; stays open with the error if it fails. */
export function BackupForm({
  candidate: c,
  now,
  onClose,
  onSave,
}: {
  /** What was found, or an empty one to type by hand. */
  candidate: Candidate;
  now: number;
  onClose: () => void;
  onSave: (name: string, target: string, hours: number) => Promise<void>;
}) {
  const theme = useTheme();
  const privacy = usePrivacy();
  const manual = !c.target;
  const [name, setName] = useState(c.name);
  const [target, setTarget] = useState(c.target && targetText(c.target));
  const [hours, setHours] = useState(26);
  const [saving, setSaving] = useBusyState(false, 'BackupForm.saving');
  const [error, setError] = useState<string | null>(null);
  const small = [styles.small, { color: theme.textSecondary }];

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const t = c.target || backupTarget(target);
      await onSave(name.trim() || targetText(t), t, hours);
    } catch (e) {
      setError(privacy.text(e instanceof Error ? e.message : String(e)));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Sheet
      title={tr('Следить за бэкапом', 'Watch a backup')}
      subtitle={manual ? undefined : `${c.why} · ${privacy.text(targetText(c.target))}`}
      close={tr('Отмена', 'Cancel')}
      onClose={saving ? () => {} : onClose}>
      {c.copies && (
        <ThemedText style={small}>
          {tr(
            `Сейчас там ${copiesText(c.copies)}, последняя копия ${ageText(Math.max(0, now - c.copies.last))} назад.`,
            `There are ${copiesText(c.copies)} now, the last copy ${ageText(Math.max(0, now - c.copies.last))} ago.`,
          )}
        </ThemedText>
      )}
      {manual && (
        <>
          <ThemedText style={styles.label}>{tr('Что проверять', 'What to check')}</ThemedText>
          <Input
            value={target}
            onChangeText={setTarget}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder={tr(
              '/backup или restic-backup.service',
              '/backup or restic-backup.service',
            )}
          />
          <ThemedText style={small}>
            {tr(
              'Папка: смотрю на самый новый непустой файл в ней. Файл: на его дату. Служба systemd: на последний успешный запуск.',
              'A folder: its newest non-empty file is checked. A file: its date. A systemd service: its last successful run.',
            )}
          </ThemedText>
        </>
      )}
      <ThemedText style={styles.label}>{tr('Название', 'Name')}</ThemedText>
      <Input
        value={name}
        onChangeText={setName}
        placeholder={tr('Например, База каждую ночь', 'For example, Nightly database')}
      />
      <ThemedText style={styles.label}>
        {tr('Как часто делается', 'How often it is made')}
      </ThemedText>
      <Periods value={hours} onChange={setHours} />
      <ThemedText style={small}>
        {tr(
          `Если новой копии не будет дольше ${ageText(hours * 3600)}, придёт уведомление.`,
          `If there is no new copy for over ${ageText(hours * 3600)}, you get an alert.`,
        )}
      </ThemedText>
      {error && <ThemedText style={[styles.small, { color: theme.danger }]}>{error}</ThemedText>}
      <Button
        title={tr('Следить', 'Watch')}
        disabled={saving || (manual && !target.trim())}
        loading={saving}
        onPress={() => void save()}
      />
    </Sheet>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: {
    flexGrow: 1,
    padding: Spacing.three,
    paddingTop: 20,
    paddingBottom: 40,
    gap: 14,
    width: '100%',
    maxWidth: MaxContentWidth,
    alignSelf: 'center',
  },
  head: { flexDirection: 'row', alignItems: 'flex-start', gap: 12 },
  title: { fontSize: 22, lineHeight: 28, fontWeight: '700' },
  close: { fontSize: 17, lineHeight: 28, fontWeight: '600' },
  label: { fontSize: 15, lineHeight: 20, fontWeight: '600', marginTop: 6 },
  small: { fontSize: 13, lineHeight: 18 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  dim: { opacity: 0.5 },
  state: { flexDirection: 'row', alignItems: 'center', gap: 12, borderRadius: 16, padding: 16 },
  stateText: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  dot: { width: 10, height: 10, borderRadius: 5 },
  file: { paddingHorizontal: 14, paddingVertical: 10, gap: 2 },
  fileName: { fontSize: 15, lineHeight: 20 },
  log: { fontSize: 12, lineHeight: 17, padding: 14 },
});
