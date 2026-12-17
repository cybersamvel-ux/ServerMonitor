import { ActivityIndicator, StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { useTheme } from '@/hooks/use-theme';
import { tr } from '@/lib/i18n';
import type { JobProgress } from '@/lib/jobs';

/** Live tail of a server-side job. */
export function JobLog({
  title,
  job,
  running,
}: {
  title: string;
  job: JobProgress | null;
  running: boolean;
}) {
  const theme = useTheme();
  const steps = (job?.lines ?? []).filter((l) => l.startsWith('==> '));
  const tail = (job?.lines ?? []).slice(-8);
  return (
    <View style={[styles.box, { backgroundColor: theme.backgroundElement }]}>
      <View style={styles.head}>
        {running && <ActivityIndicator />}
        <ThemedText style={styles.title}>{title}</ThemedText>
      </View>
      {steps.length > 0 && (
        <ThemedText style={[styles.step, { color: theme.textSecondary }]}>
          {steps[steps.length - 1].slice(4)}
        </ThemedText>
      )}
      {tail.length > 0 && (
        <ThemedText
          type="code"
          style={[styles.mono, { color: theme.textSecondary }]}
          numberOfLines={8}>
          {tail.join('\n')}
        </ThemedText>
      )}
      {running && (
        <ThemedText style={[styles.step, { color: theme.textSecondary }]}>
          {tr(
            'Идёт на сервере в фоне — если связь пропадёт, задача продолжится.',
            'Running in the background on the server. If the connection drops, the task keeps going.',
          )}
        </ThemedText>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { borderRadius: 16, padding: 14, gap: 8 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  title: { fontSize: 15, fontWeight: '600', flex: 1 },
  step: { fontSize: 13, lineHeight: 18 },
  mono: { fontSize: 11, lineHeight: 15 },
});
