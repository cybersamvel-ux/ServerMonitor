import { DarkTheme, DefaultTheme, Stack, ThemeProvider } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { useColorScheme } from 'react-native';
import { KeyboardProvider } from 'react-native-keyboard-controller';

import { AnimatedSplashOverlay } from '@/components/animated-icon';
import { useAlertNotifications } from '@/hooks/use-alert-notifications';
import { initPurchases } from '@/lib/purchases';

SplashScreen.preventAutoHideAsync();
initPurchases();

export default function RootLayout() {
  const colorScheme = useColorScheme();
  useAlertNotifications();
  return (
    <KeyboardProvider>
      <ThemeProvider value={colorScheme === 'dark' ? DarkTheme : DefaultTheme}>
        <Stack screenOptions={{ headerBackTitle: 'Назад' }}>
          <Stack.Screen name="index" options={{ title: 'Серверы' }} />
          <Stack.Screen name="add-server" options={{ presentation: 'modal', title: 'Сервер' }} />
          <Stack.Screen name="server/[id]/index" options={{ title: 'Сервер' }} />
          <Stack.Screen name="server/[id]/docker" options={{ title: 'Docker' }} />
          <Stack.Screen name="server/[id]/logs" options={{ title: 'Логи' }} />
          <Stack.Screen name="server/[id]/network" options={{ title: 'Порты и файрвол' }} />
          <Stack.Screen name="server/[id]/swap" options={{ title: 'Swap' }} />
          <Stack.Screen name="server/[id]/services" options={{ title: 'Сервисы' }} />
          <Stack.Screen name="server/[id]/alerts" options={{ title: 'Алерты' }} />
        </Stack>
        <AnimatedSplashOverlay />
      </ThemeProvider>
    </KeyboardProvider>
  );
}
