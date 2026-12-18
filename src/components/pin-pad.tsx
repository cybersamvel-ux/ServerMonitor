import { tr } from '@/lib/i18n';
import * as Haptics from 'expo-haptics';
import { SymbolView, type SymbolViewProps } from 'expo-symbols';
import { useState } from 'react';
import { Animated, Platform, Pressable, StyleSheet, useWindowDimensions, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { PIN_LENGTH } from '@/lib/app-lock';

type Props = {
  title: string;
  /** Hint or error under the title. */
  message?: string | null;
  error?: boolean;
  /** Called with a full code. Return false to shake and clear. */
  onComplete: (pin: string) => Promise<boolean> | boolean;
  /** Bottom-left key: Face ID / Touch ID. */
  biometric?: { icon: SymbolViewProps['name']; onPress: () => void } | null;
  /** Bottom-left key when there's no biometric one. */
  onCancel?: () => void;
  disabled?: boolean;
  /** Link under the keypad, e.g. "Забыли код?". */
  footer?: { label: string; onPress: () => void } | null;
};

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];

/**
 * iOS-style passcode keypad with dots, shake on a wrong code and haptics.
 * Give it a new `key` for each step so it starts with an empty code.
 */
export function PinPad({
  title,
  message,
  error,
  onComplete,
  biometric,
  onCancel,
  disabled,
  footer,
}: Props) {
  const theme = useTheme();
  const { width, height } = useWindowDimensions();
  // A phone on its side: text left, keypad right, keys sized to the height.
  const side = width > height && height < 600;
  const key = side ? Math.max(48, Math.min(KEY, Math.floor((height - 60 - 3 * 10) / 4))) : KEY;
  const gap = side ? 10 : 16;
  const keyStyle = { width: key, height: key };
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [shake] = useState(() => new Animated.Value(0));

  const runShake = () => {
    if (Platform.OS !== 'web') Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    shake.setValue(0);
    Animated.sequence(
      [14, -14, 10, -10, 5, 0].map((toValue) =>
        Animated.timing(shake, { toValue, duration: 50, useNativeDriver: true }),
      ),
    ).start();
  };

  const press = async (digit: string) => {
    if (busy || disabled || pin.length >= PIN_LENGTH) return;
    if (Platform.OS !== 'web') Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    const next = pin + digit;
    setPin(next);
    if (next.length < PIN_LENGTH) return;
    setBusy(true);
    const ok = await onComplete(next);
    setBusy(false);
    if (!ok) {
      runShake();
      setTimeout(() => setPin(''), 250);
    }
  };

  const erase = () => {
    if (!busy) setPin((p) => p.slice(0, -1));
  };

  return (
    <View style={[styles.wrap, side && styles.wrapSide]}>
      <View style={[styles.top, side && styles.topSide]}>
        <ThemedText style={styles.title}>{title}</ThemedText>
        <Animated.View style={[styles.dots, { transform: [{ translateX: shake }] }]}>
          {Array.from({ length: PIN_LENGTH }, (_, i) => (
            <View
              key={i}
              style={[
                styles.dot,
                { borderColor: theme.text },
                i < pin.length && { backgroundColor: theme.text },
              ]}
            />
          ))}
        </Animated.View>
        <ThemedText
          type="small"
          style={[styles.message, { color: error ? theme.danger : theme.textSecondary }]}>
          {message ?? ' '}
        </ThemedText>
        {side && footer && (
          <Pressable onPress={footer.onPress} hitSlop={10}>
            <ThemedText style={[styles.footer, { color: theme.accent }]}>{footer.label}</ThemedText>
          </Pressable>
        )}
      </View>

      <View style={side ? styles.sideRight : undefined}>
        <View
          style={[
            styles.grid,
            { width: key * 3 + gap * 1.5 * 2, rowGap: gap, columnGap: gap * 1.5 },
          ]}>
          {KEYS.map((k) => (
            <Key key={k} label={k} size={key} onPress={() => press(k)} disabled={disabled} />
          ))}
          {biometric ? (
            <Pressable
              style={[styles.key, keyStyle]}
              onPress={biometric.onPress}
              accessibilityLabel={tr('Биометрия', 'Biometrics')}>
              <SymbolView name={biometric.icon} size={30} tintColor={theme.text} />
            </Pressable>
          ) : onCancel ? (
            <Pressable style={[styles.key, keyStyle]} onPress={onCancel}>
              <ThemedText style={styles.textKey}>{tr('Отмена', 'Cancel')}</ThemedText>
            </Pressable>
          ) : (
            <View style={[styles.key, keyStyle]} />
          )}
          <Key label="0" size={key} onPress={() => press('0')} disabled={disabled} />
          <Pressable
            style={[styles.key, keyStyle]}
            onPress={erase}
            accessibilityLabel={tr('Стереть', 'Delete')}>
            {pin.length > 0 && (
              <SymbolView
                name={{ ios: 'delete.left', android: 'backspace', web: 'backspace' }}
                size={26}
                tintColor={theme.text}
              />
            )}
          </Pressable>
        </View>
      </View>

      {!side && (
        <Pressable onPress={footer?.onPress} disabled={!footer} hitSlop={10}>
          <ThemedText style={[styles.footer, { color: theme.accent }]}>
            {footer?.label ?? ' '}
          </ThemedText>
        </Pressable>
      )}
    </View>
  );
}

function Key({
  label,
  size,
  onPress,
  disabled,
}: {
  label: string;
  size: number;
  onPress: () => void;
  disabled?: boolean;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      style={({ pressed }) => [
        styles.key,
        styles.digitKey,
        { width: size, height: size, borderRadius: size / 2 },
        { backgroundColor: pressed ? theme.border : theme.backgroundSelected },
        disabled && styles.dim,
      ]}>
      <ThemedText style={[styles.digit, size < 64 && styles.digitSmall]}>{label}</ThemedText>
    </Pressable>
  );
}

const KEY = 78;

const styles = StyleSheet.create({
  wrap: { alignItems: 'center', gap: Spacing.four },
  wrapSide: { flexDirection: 'row', gap: 56 },
  topSide: { maxWidth: 260 },
  sideRight: { alignItems: 'center' },
  digitSmall: { fontSize: 26, lineHeight: 32 },
  top: { alignItems: 'center', gap: Spacing.three },
  title: { fontSize: 20, lineHeight: 26, fontWeight: '600', textAlign: 'center' },
  dots: { flexDirection: 'row', gap: 20 },
  dot: { width: 14, height: 14, borderRadius: 7, borderWidth: 1.5 },
  message: { fontSize: 14, lineHeight: 20, textAlign: 'center', minHeight: 20 },
  grid: {
    width: KEY * 3 + 24 * 2,
    flexDirection: 'row',
    flexWrap: 'wrap',
    rowGap: 16,
    columnGap: 24,
  },
  key: { width: KEY, height: KEY, alignItems: 'center', justifyContent: 'center' },
  digitKey: { borderRadius: KEY / 2 },
  digit: { fontSize: 32, lineHeight: 38, fontWeight: '400' },
  textKey: { fontSize: 16 },
  footer: { fontSize: 15, lineHeight: 20 },
  dim: { opacity: 0.4 },
});
