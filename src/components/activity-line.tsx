import { SymbolView } from 'expo-symbols';
import { ActivityIndicator, Pressable, StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { useTheme } from '@/hooks/use-theme';
import type { Metrics } from '@/lib/metrics';
import { useBusy } from '@/lib/reboot-state';
import { JOB_ACTIVITY } from '@/lib/updates';
import { tr } from '@/lib/i18n';

/** «Обновляет пакеты…» / «Обновляю агент…» for a server, or null. */
export function useServerActivity(serverId: string | undefined, job: string | undefined) {
  const busy = useBusy(serverId);
  return busy ?? (job ? (JOB_ACTIVITY[job] ?? tr('Идёт обновление…', 'Updating…')) : null);
}

/** A tinted line with a spinner: work in progress on the server. */
export function ActivityLine({ text, onPress }: { text: string; onPress?: () => void }) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      disabled={!onPress}
      style={({ pressed }) => [
        activityStyles.box,
        { backgroundColor: `${theme.accent}1A`, opacity: pressed ? 0.7 : 1 },
      ]}>
      <ActivityIndicator size="small" color={theme.accent} />
      <ThemedText
        type="small"
        style={[activityStyles.text, { color: theme.accent }]}
        numberOfLines={1}>
        {text}
      </ThemedText>
    </Pressable>
  );
}

const activityStyles = StyleSheet.create({
  box: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  text: { flex: 1, fontWeight: '600' },
  action: { borderRadius: 8, paddingHorizontal: 8, paddingVertical: 2 },
  actionText: { color: '#fff', fontWeight: '600' },
});

export type JobOutcome = {
  kind: 'reboot' | 'failed' | 'done';
  text: string;
};

/**
 * What the last package job left behind, once it has finished: an error
 * (for a day), a pending reboot (until the server reboots), or a short
 * «Пакеты обновлены» (for an hour).
 */
export function jobOutcome(m: Metrics | null | undefined): JobOutcome | null {
  if (!m || m.job) return null;
  const j = m.lastJob && m.lastJob.kind !== 'refresh' ? m.lastJob : undefined;
  const rollback = j?.kind === 'rollback';
  if (j && !j.ok && j.ageSec < 86_400)
    return {
      kind: 'failed',
      text: rollback
        ? tr('Откат завершился с ошибкой', 'Rollback failed')
        : tr('Обновление завершилось с ошибкой', 'Update failed'),
    };
  if (m.rebootRequired)
    return {
      kind: 'reboot',
      text: j?.ok
        ? `${rollback ? tr('Откат выполнен', 'Rolled back') : tr('Пакеты обновлены', 'Packages updated')} · ${tr('ждёт перезагрузки', 'reboot pending')}`
        : tr('Ждёт перезагрузки, чтобы применить обновления', 'Reboot pending to apply updates'),
    };
  if (j?.ok && j.ageSec < 3600)
    return {
      kind: 'done',
      text: rollback
        ? tr('Откат выполнен', 'Rolled back')
        : tr('Пакеты обновлены', 'Packages updated'),
    };
  return null;
}

/** Static line with the outcome of the last job; optional action on the right. */
export function OutcomeLine({
  outcome,
  onPress,
  action,
}: {
  outcome: JobOutcome;
  onPress?: () => void;
  action?: string;
}) {
  const theme = useTheme();
  const color =
    outcome.kind === 'failed'
      ? theme.danger
      : outcome.kind === 'reboot'
        ? theme.warning
        : theme.success;
  const icon =
    outcome.kind === 'failed'
      ? { ios: 'xmark.octagon.fill', android: 'error', web: 'error' }
      : outcome.kind === 'reboot'
        ? { ios: 'arrow.clockwise.circle.fill', android: 'restart_alt', web: 'restart_alt' }
        : { ios: 'checkmark.circle.fill', android: 'check_circle', web: 'check_circle' };
  return (
    <Pressable
      onPress={onPress}
      disabled={!onPress}
      style={({ pressed }) => [
        activityStyles.box,
        { backgroundColor: `${color}1A`, opacity: pressed ? 0.7 : 1 },
      ]}>
      <SymbolView name={icon as never} size={16} tintColor={color} />
      <ThemedText type="small" style={[activityStyles.text, { color }]} numberOfLines={1}>
        {outcome.text}
      </ThemedText>
      {action && (
        <View style={[activityStyles.action, { backgroundColor: color }]}>
          <ThemedText type="small" style={activityStyles.actionText}>
            {action}
          </ThemedText>
        </View>
      )}
    </Pressable>
  );
}
