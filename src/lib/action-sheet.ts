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
        options: [...options.map((o) => o.text), 'Отмена'],
        destructiveButtonIndex: d >= 0 ? d : undefined,
        cancelButtonIndex: options.length,
      },
      (i) => options[i]?.run(),
    );
    return;
  }
  Alert.alert(title, message, [
    ...options.map((o) => ({
      text: o.text,
      style: o.destructive ? ('destructive' as const) : ('default' as const),
      onPress: o.run,
    })),
    { text: 'Отмена', style: 'cancel' as const },
  ]);
}
