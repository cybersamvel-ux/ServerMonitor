import { tr } from '@/lib/i18n';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  Alert,
  Platform,
  Pressable,
  StyleSheet,
  TextInput,
  View,
  type TextInputProps,
  type ViewStyle,
} from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { releasePasteTarget, setPasteTarget } from '@/lib/paste-bus';

export function Card({ children, style }: { children: ReactNode; style?: ViewStyle }) {
  return (
    <ThemedView type="backgroundElement" style={[styles.card, style]}>
      {children}
    </ThemedView>
  );
}

export function SectionTitle({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <View style={styles.sectionTitle}>
      <ThemedText type="smallBold" themeColor="textSecondary" style={styles.upper}>
        {children}
      </ThemedText>
      {right}
    </View>
  );
}

export function Row({ children, style }: { children: ReactNode; style?: ViewStyle }) {
  return <View style={[styles.row, style]}>{children}</View>;
}

/** Small pill-shaped action, used inline in list rows. */
export function Chip({
  label,
  onPress,
  tone = 'default',
  disabled,
  active,
}: {
  label: string;
  onPress?: () => void;
  tone?: 'default' | 'danger' | 'accent';
  disabled?: boolean;
  active?: boolean;
}) {
  const theme = useTheme();
  const color = tone === 'danger' ? theme.danger : tone === 'accent' ? theme.accent : theme.text;
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      style={({ pressed }) => [
        styles.chip,
        {
          backgroundColor: active ? theme.accent : theme.backgroundSelected,
          opacity: pressed || disabled ? 0.5 : 1,
        },
      ]}>
      <ThemedText type="smallBold" style={{ color: active ? '#fff' : color }}>
        {label}
      </ThemedText>
    </Pressable>
  );
}

export function Badge({
  label,
  tone,
}: {
  label: string;
  tone: 'success' | 'warning' | 'danger' | 'muted';
}) {
  const theme = useTheme();
  const color =
    tone === 'success'
      ? theme.success
      : tone === 'warning'
        ? theme.warning
        : tone === 'danger'
          ? theme.danger
          : theme.textSecondary;
  return (
    <View style={[styles.badge, { borderColor: color }]}>
      <ThemedText type="small" style={{ color, fontSize: 12, lineHeight: 16 }}>
        {label}
      </ThemedText>
    </View>
  );
}

export function Input(props: TextInputProps) {
  const theme = useTheme();
  // The keyboard bar's Paste/Copy act on the field being edited.
  const latest = useRef(props);
  useLayoutEffect(() => {
    latest.current = props;
  });
  const [target] = useState(() => ({
    insert: (text: string) => {
      const p = latest.current;
      if (p.editable === false) return;
      p.onChangeText?.(`${p.value ?? ''}${text}`);
    },
    value: () => latest.current.value ?? '',
  }));
  return (
    <TextInput
      placeholderTextColor={theme.textSecondary}
      autoCapitalize="none"
      autoCorrect={false}
      {...props}
      onFocus={(e) => {
        setPasteTarget(target);
        props.onFocus?.(e);
      }}
      onBlur={(e) => {
        releasePasteTarget(target);
        props.onBlur?.(e);
      }}
      style={[
        styles.input,
        { color: theme.text, backgroundColor: theme.backgroundElement, borderColor: theme.border },
        props.style,
      ]}
    />
  );
}

export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <View style={styles.field}>
      <ThemedText type="smallBold">{label}</ThemedText>
      {children}
      {hint ? (
        <ThemedText type="small" themeColor="textSecondary">
          {hint}
        </ThemedText>
      ) : null}
    </View>
  );
}

export function ErrorText({ error }: { error: unknown }) {
  const theme = useTheme();
  if (!error) return null;
  return (
    <ThemedText type="small" style={{ color: theme.danger }}>
      {error instanceof Error ? error.message : String(error)}
    </ThemedText>
  );
}

/** Cross-platform confirm dialog (Alert on native, window.confirm on web). */
export function confirmAction(
  title: string,
  message: string,
  confirmLabel = 'OK',
  destructive = true,
) {
  return new Promise<boolean>((resolve) => {
    if (Platform.OS === 'web') {
      resolve(window.confirm(`${title}\n\n${message}`));
      return;
    }
    Alert.alert(title, message, [
      { text: tr('Отмена', 'Cancel'), style: 'cancel', onPress: () => resolve(false) },
      {
        text: confirmLabel,
        style: destructive ? 'destructive' : 'default',
        onPress: () => resolve(true),
      },
    ]);
  });
}

export function notify(title: string, message: string) {
  if (Platform.OS === 'web') window.alert(`${title}\n\n${message}`);
  else Alert.alert(title, message);
}

const styles = StyleSheet.create({
  card: { borderRadius: Spacing.three, padding: Spacing.three, gap: Spacing.two },
  sectionTitle: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: Spacing.two,
  },
  upper: { textTransform: 'uppercase', letterSpacing: 0.5, fontSize: 12 },
  row: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  chip: { paddingHorizontal: Spacing.three, paddingVertical: Spacing.one + 2, borderRadius: 999 },
  badge: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: Spacing.two,
    paddingVertical: 1,
    alignSelf: 'flex-start',
  },
  input: {
    minHeight: 44,
    borderRadius: Spacing.two,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: Spacing.three,
    fontSize: 16,
  },
  field: { gap: Spacing.one },
});
