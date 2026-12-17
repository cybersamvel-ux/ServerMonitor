import { ActivityIndicator, Pressable, StyleSheet } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { useTheme } from '@/hooks/use-theme';
import { useBusy } from '@/lib/reboot-state';
import { JOB_ACTIVITY } from '@/lib/updates';

/** «Обновляет пакеты…» / «Обновляю агент…» for a server, or null. */
export function useServerActivity(serverId: string | undefined, job: string | undefined) {
  const busy = useBusy(serverId);
  return busy ?? (job ? (JOB_ACTIVITY[job] ?? 'Идёт обновление…') : null);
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
});
