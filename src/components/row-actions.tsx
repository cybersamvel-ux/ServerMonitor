import { SymbolView, type SymbolViewProps } from 'expo-symbols';
import { Pressable, StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { useTheme } from '@/hooks/use-theme';

export type RowAction = {
  icon: SymbolViewProps['name'];
  label: string;
  danger?: boolean;
  onPress: () => void;
};

/** Small buttons under an unfolded row. */
export function RowActions({ actions, disabled }: { actions: RowAction[]; disabled?: boolean }) {
  const theme = useTheme();
  return (
    <View style={styles.actions}>
      {actions.map((a) => {
        const color = a.danger ? theme.danger : theme.accent;
        return (
          <Pressable
            key={a.label}
            onPress={a.onPress}
            disabled={disabled}
            accessibilityRole="button"
            style={({ pressed }) => [
              styles.action,
              { backgroundColor: theme.backgroundSelected },
              (pressed || disabled) && { opacity: 0.5 },
            ]}>
            <SymbolView name={a.icon} size={14} tintColor={color} />
            <ThemedText style={[styles.text, { color }]}>{a.label}</ThemedText>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 8 },
  action: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 36,
    paddingHorizontal: 12,
    borderRadius: 10,
  },
  text: { fontSize: 14, lineHeight: 18, fontWeight: '600' },
});
