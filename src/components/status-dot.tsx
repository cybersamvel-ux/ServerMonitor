import { tr } from '@/lib/i18n';
import { View } from 'react-native';

import type { ConnectionStatus } from '@/lib/monitor';
import { useTheme } from '@/hooks/use-theme';

export function statusLabel(status: ConnectionStatus) {
  return status === 'online'
    ? tr('Онлайн', 'Online')
    : status === 'offline'
      ? tr('Офлайн', 'Offline')
      : tr('Подключение…', 'Connecting…');
}

export function StatusDot({ status, size = 10 }: { status: ConnectionStatus; size?: number }) {
  const theme = useTheme();
  const color =
    status === 'online' ? theme.success : status === 'offline' ? theme.danger : theme.textSecondary;
  return (
    <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: color }} />
  );
}
