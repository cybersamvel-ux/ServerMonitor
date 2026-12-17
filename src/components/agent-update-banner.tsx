import { SymbolView } from 'expo-symbols';
import { ActivityIndicator, Pressable, StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { useTheme } from '@/hooks/use-theme';
import { tr } from '@/lib/i18n';

/** "New agent version" strip with an update button. */
export function AgentUpdateBanner({
  title,
  subtitle,
  busy,
  onPress,
}: {
  title: string;
  subtitle: string;
  /** Progress text while updating. */
  busy?: string | null;
  onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <View style={[styles.banner, { backgroundColor: `${theme.accent}18` }]}>
      <View style={[styles.icon, { backgroundColor: theme.accent }]}>
        <SymbolView
          name={{ ios: 'arrow.down.circle.fill', android: 'system_update', web: 'system_update' }}
          size={18}
          tintColor="#fff"
        />
      </View>
      <View style={styles.flex}>
        <ThemedText style={styles.title}>{title}</ThemedText>
        <ThemedText style={[styles.sub, { color: theme.textSecondary }]} numberOfLines={2}>
          {busy ?? subtitle}
        </ThemedText>
      </View>
      {busy ? (
        <ActivityIndicator />
      ) : (
        <Pressable
          onPress={onPress}
          style={({ pressed }) => [
            styles.btn,
            { backgroundColor: theme.accent, opacity: pressed ? 0.8 : 1 },
          ]}>
          <ThemedText style={styles.btnText}>{tr('Обновить', 'Update')}</ThemedText>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  banner: { flexDirection: 'row', alignItems: 'center', gap: 12, borderRadius: 14, padding: 12 },
  icon: { width: 32, height: 32, borderRadius: 9, alignItems: 'center', justifyContent: 'center' },
  title: { fontSize: 15, lineHeight: 20, fontWeight: '600' },
  sub: { fontSize: 12.5, lineHeight: 17 },
  btn: { height: 32, paddingHorizontal: 14, borderRadius: 16, justifyContent: 'center' },
  btnText: { color: '#fff', fontSize: 14, lineHeight: 18, fontWeight: '600' },
});
