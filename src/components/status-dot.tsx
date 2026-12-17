import { View } from 'react-native';

import type { ConnectionStatus } from '@/lib/monitor';
import { useTheme } from '@/hooks/use-theme';

export function statusLabel(status: ConnectionStatus) {
  return status === 'online' ? 'Онлайн' : status === 'offline' ? 'Офлайн' : 'Подключение…';
}

export function StatusDot({ status, size = 10 }: { status: ConnectionStatus; size?: number }) {
  const theme = useTheme();
  const color =
    status === 'online' ? theme.success : status === 'offline' ? theme.danger : theme.textSecondary;
  return (
    <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: color }} />
  );
}
