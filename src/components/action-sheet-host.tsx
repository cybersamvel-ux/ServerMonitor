import { useSyncExternalStore } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { ThemedText } from '@/components/themed-text';
import { ALL_ORIENTATIONS } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { sheetStore } from '@/lib/action-sheet';
import { tr } from '@/lib/i18n';

/** Mounted once at the root: showSheet's menu on Android, where a dialog fits three buttons. */
export function ActionSheetHost() {
  const sheet = useSyncExternalStore(sheetStore.subscribe, sheetStore.get, sheetStore.get);
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  if (!sheet) return null;
  return (
    <Modal
      supportedOrientations={ALL_ORIENTATIONS}
      visible
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={sheetStore.close}>
      <View style={styles.fill}>
        <Pressable
          style={[StyleSheet.absoluteFill, styles.shade]}
          onPress={sheetStore.close}
          accessibilityLabel={tr('Закрыть', 'Close')}
        />
        <View
          style={[
            styles.sheet,
            { backgroundColor: theme.backgroundElement, paddingBottom: insets.bottom + 8 },
          ]}>
          {(!!sheet.title || !!sheet.message) && (
            <View style={styles.head}>
              {!!sheet.title && <ThemedText style={styles.title}>{sheet.title}</ThemedText>}
              {!!sheet.message && (
                <ThemedText type="small" themeColor="textSecondary">
                  {sheet.message}
                </ThemedText>
              )}
            </View>
          )}
          <ScrollView style={styles.list}>
            {sheet.options.map((o, i) => (
              <Pressable
                key={i}
                onPress={() => {
                  sheetStore.close();
                  o.run();
                }}
                accessibilityRole="button"
                android_ripple={{ color: theme.backgroundSelected }}
                style={styles.row}>
                <ThemedText style={o.destructive ? { color: theme.danger } : undefined}>
                  {o.text}
                </ThemedText>
              </Pressable>
            ))}
          </ScrollView>
          <Pressable
            onPress={sheetStore.close}
            accessibilityRole="button"
            android_ripple={{ color: theme.backgroundSelected }}
            style={styles.row}>
            <ThemedText themeColor="textSecondary">{tr('Отмена', 'Cancel')}</ThemedText>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, justifyContent: 'flex-end' },
  shade: { backgroundColor: 'rgba(0,0,0,0.45)' },
  sheet: {
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    paddingTop: 8,
    maxHeight: '80%',
    width: '100%',
    maxWidth: 600,
    alignSelf: 'center',
  },
  head: { paddingHorizontal: 20, paddingVertical: 10, gap: 4 },
  title: { fontSize: 17, fontWeight: '600' },
  list: { flexGrow: 0 },
  row: { paddingHorizontal: 20, paddingVertical: 14, minHeight: 48, justifyContent: 'center' },
});
