import { tr } from '@/lib/i18n';
import { ActionSheetIOS, Alert, Platform } from 'react-native';

export type SheetOption = { text: string; destructive?: boolean; run: () => void };

export type SheetRequest = { title: string; message?: string; options: SheetOption[] };

let current: SheetRequest | null = null;
const listeners = new Set<() => void>();

/** The sheet waiting for ActionSheetHost (Android and the web). */
export const sheetStore = {
  subscribe: (l: () => void) => {
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  },
  get: () => current,
  close: () => {
    current = null;
    listeners.forEach((l) => l());
  },
};

/**
 * iOS action sheet. Elsewhere a system dialog while it fits: Android drops every button
 * after the third, so longer lists go to our own sheet (ActionSheetHost).
 */
export function showSheet(title: string, message: string | undefined, options: SheetOption[]) {
  if (Platform.OS === 'ios') {
    const red = options.flatMap((o, i) => (o.destructive ? [i] : []));
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title: title || undefined,
        message,
        options: [...options.map((o) => o.text), tr('Отмена', 'Cancel')],
        destructiveButtonIndex: red.length ? red : undefined,
        cancelButtonIndex: options.length,
      },
      (i) => options[i]?.run(),
    );
    return;
  }
  if (options.length > 2) {
    current = { title, message, options };
    listeners.forEach((l) => l());
    return;
  }
  Alert.alert(
    title,
    message,
    [
      ...options.map((o) => ({
        text: o.text,
        style: o.destructive ? ('destructive' as const) : ('default' as const),
        onPress: o.run,
      })),
      { text: tr('Отмена', 'Cancel'), style: 'cancel' as const },
    ],
    { cancelable: true },
  );
}
