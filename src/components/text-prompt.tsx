import { useState, useSyncExternalStore } from 'react';
import { Alert, Modal, Platform, Pressable, StyleSheet, TextInput, View } from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import { ALL_ORIENTATIONS } from '@/constants/theme';

import { ThemedText } from '@/components/themed-text';
import { useTheme } from '@/hooks/use-theme';
import { tr } from '@/lib/i18n';

type Ask = {
  title: string;
  message?: string;
  value?: string;
  placeholder?: string;
  done: (v: string | null) => void;
};

let current: Ask | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

/** Asks for a line of text: the native prompt on iOS, a small dialog elsewhere. */
export function askText(opts: Omit<Ask, 'done'>): Promise<string | null> {
  return new Promise((resolve) => {
    if (Platform.OS === 'ios') {
      Alert.prompt(
        opts.title,
        opts.message,
        [
          { text: tr('Отмена', 'Cancel'), style: 'cancel', onPress: () => resolve(null) },
          { text: tr('Готово', 'Done'), onPress: (v?: string) => resolve(v?.trim() || null) },
        ],
        'plain-text',
        opts.value ?? '',
      );
      return;
    }
    current = { ...opts, done: resolve };
    emit();
  });
}

/** Mounted once at the root: shows askText's dialog on Android and the web. */
export function TextPromptHost() {
  const ask = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
    () => current,
  );
  if (!ask) return null;
  return <PromptDialog key={ask.title + (ask.value ?? '')} ask={ask} />;
}

function PromptDialog({ ask }: { ask: Ask }) {
  const theme = useTheme();
  const [v, setV] = useState(ask.value ?? '');
  const close = (result: string | null) => {
    current = null;
    emit();
    ask.done(result);
  };
  return (
    <Modal
      supportedOrientations={ALL_ORIENTATIONS}
      visible
      transparent
      animationType="fade"
      onRequestClose={() => close(null)}>
      <KeyboardAvoidingView behavior="padding" style={styles.backdrop}>
        <View style={[styles.box, { backgroundColor: theme.backgroundElement }]}>
          <ThemedText style={styles.title}>{ask.title}</ThemedText>
          {!!ask.message && (
            <ThemedText type="small" themeColor="textSecondary">
              {ask.message}
            </ThemedText>
          )}
          <TextInput
            autoFocus
            value={v}
            onChangeText={setV}
            placeholder={ask.placeholder}
            placeholderTextColor={theme.textSecondary}
            style={[styles.input, { color: theme.text, backgroundColor: theme.backgroundSelected }]}
            onSubmitEditing={() => close(v.trim() || null)}
            returnKeyType="done"
          />
          <View style={styles.row}>
            <Pressable onPress={() => close(null)} hitSlop={8}>
              <ThemedText style={{ color: theme.accent }}>{tr('Отмена', 'Cancel')}</ThemedText>
            </Pressable>
            <Pressable onPress={() => close(v.trim() || null)} hitSlop={8}>
              <ThemedText style={[styles.ok, { color: theme.accent }]}>
                {tr('Готово', 'Done')}
              </ThemedText>
            </Pressable>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.4)',
    justifyContent: 'center',
    padding: 32,
  },
  box: {
    borderRadius: 16,
    padding: 20,
    gap: 12,
    width: '100%',
    maxWidth: 420,
    alignSelf: 'center',
  },
  title: { fontSize: 17, fontWeight: '600' },
  input: { borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, fontSize: 16 },
  row: { flexDirection: 'row', justifyContent: 'flex-end', gap: 24 },
  ok: { fontWeight: '600' },
});
