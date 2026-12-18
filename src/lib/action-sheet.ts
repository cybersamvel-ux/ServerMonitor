import { tr } from '@/lib/i18n';
import { ActionSheetIOS, Alert, Platform } from 'react-native';

export type SheetOption = { text: string; destructive?: boolean; run: () => void };

/** iOS action sheet, an alert with buttons elsewhere. */
export function showSheet(title: string, message: string | undefined, options: SheetOption[]) {
  if (Platform.OS === 'ios') {
    const d = options.findIndex((o) => o.destructive);
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title,
        message,
        options: [...options.map((o) => o.text), tr('Отмена', 'Cancel')],
        destructiveButtonIndex: d >= 0 ? d : undefined,
        cancelButtonIndex: options.length,
      },
      (i) => options[i]?.run(),
    );
    return;
  }
  // Android shows three buttons at most: with more, Cancel is the tap outside.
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
