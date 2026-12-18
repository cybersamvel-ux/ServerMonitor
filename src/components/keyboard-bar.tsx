import * as Clipboard from 'expo-clipboard';
import { usePathname } from 'expo-router';
import { Platform, Pressable, StyleSheet, useColorScheme, View } from 'react-native';
import { KeyboardToolbar } from 'react-native-keyboard-controller';

import { ThemedText } from '@/components/themed-text';
import { useTheme } from '@/hooks/use-theme';
import { tr } from '@/lib/i18n';
import { usePasteTarget } from '@/lib/paste-bus';

/**
 * Bar above the keyboard for the app's text fields: Paste (the system paste button on
 * iOS 16+, no permission prompt), Copy the field, previous/next field and Done.
 * The terminal has its own key bar.
 */
export function KeyboardBar() {
  const path = usePathname();
  const target = usePasteTarget();
  const theme = useTheme();
  const scheme = useColorScheme();
  if (Platform.OS === 'web' || path.endsWith('/terminal')) return null;
  const nativePaste = Platform.OS === 'ios' && Clipboard.isPasteButtonAvailable;
  return (
    <KeyboardToolbar>
      <KeyboardToolbar.Prev />
      <KeyboardToolbar.Next />
      <KeyboardToolbar.Content>
        <View style={styles.row}>
          {target &&
            (nativePaste ? (
              <Clipboard.ClipboardPasteButton
                style={styles.native}
                acceptedContentTypes={['plain-text']}
                displayMode="iconAndLabel"
                cornerStyle="capsule"
                backgroundColor={scheme === 'dark' ? '#3a3a3c' : '#e5e5ea'}
                foregroundColor={theme.text}
                onPress={(d) => d.type === 'text' && target.insert(d.text)}
              />
            ) : (
              <Pressable
                onPress={async () => {
                  const t = await Clipboard.getStringAsync();
                  if (t) target.insert(t);
                }}
                style={({ pressed }) => [
                  styles.btn,
                  { backgroundColor: theme.backgroundSelected },
                  pressed && { opacity: 0.6 },
                ]}>
                <ThemedText style={styles.btnText}>{tr('Вставить', 'Paste')}</ThemedText>
              </Pressable>
            ))}
          {target && (
            <Pressable
              onPress={() => {
                const v = target.value();
                if (v) void Clipboard.setStringAsync(v);
              }}
              style={({ pressed }) => [
                styles.btn,
                { backgroundColor: theme.backgroundSelected },
                pressed && { opacity: 0.6 },
              ]}>
              <ThemedText style={styles.btnText}>{tr('Копировать', 'Copy')}</ThemedText>
            </Pressable>
          )}
        </View>
      </KeyboardToolbar.Content>
      <KeyboardToolbar.Done text={tr('Готово', 'Done')} />
    </KeyboardToolbar>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  native: { width: 110, height: 32 },
  btn: { height: 32, paddingHorizontal: 14, borderRadius: 16, justifyContent: 'center' },
  btnText: { fontSize: 14, fontWeight: '600' },
});
