import { DarkTheme, DefaultTheme, Stack, ThemeProvider } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { useColorScheme } from 'react-native';
import { KeyboardProvider } from 'react-native-keyboard-controller';

import { AnimatedSplashOverlay } from '@/components/animated-icon';
import { AppLock } from '@/components/app-lock';
import { Colors } from '@/constants/theme';
import { useAlertNotifications } from '@/hooks/use-alert-notifications';
import { initPurchases } from '@/lib/purchases';

SplashScreen.preventAutoHideAsync();
initPurchases();

const navTheme = (base: typeof DefaultTheme, c: (typeof Colors)['light' | 'dark']) => ({
  ...base,
  colors: { ...base.colors, primary: c.accent, background: c.background, card: c.background },
});
const navLight = navTheme(DefaultTheme, Colors.light);
const navDark = navTheme(DarkTheme, Colors.dark);

export default function RootLayout() {
  const colorScheme = useColorScheme();
  useAlertNotifications();
  return (
    <KeyboardProvider>
      <ThemeProvider value={colorScheme === 'dark' ? navDark : navLight}>
        <Stack
          screenOptions={{
            headerBackButtonDisplayMode: 'minimal',
            headerTitleStyle: { fontSize: 16, fontWeight: '600' },
          }}>
          <Stack.Screen name="index" options={{ title: 'Серверы' }} />
          <Stack.Screen name="settings" options={{ title: 'Настройки' }} />
          <Stack.Screen name="action-log" options={{ title: 'Журнал действий' }} />
          <Stack.Screen name="snippets" options={{ title: 'Команды' }} />
          <Stack.Screen name="add-server" options={{ presentation: 'modal', title: 'Сервер' }} />
          <Stack.Screen name="server/[id]/index" options={{ title: 'Сервер' }} />
          <Stack.Screen name="server/[id]/docker" options={{ title: 'Docker' }} />
          <Stack.Screen name="server/[id]/logs" options={{ title: 'Логи' }} />
          <Stack.Screen name="server/[id]/network" options={{ title: 'Порты и файрвол' }} />
          <Stack.Screen name="server/[id]/swap" options={{ title: 'Swap' }} />
          <Stack.Screen name="server/[id]/services" options={{ title: 'Сервисы' }} />
          <Stack.Screen name="server/[id]/alerts" options={{ title: 'Алерты' }} />
          <Stack.Screen name="server/[id]/history" options={{ title: 'История алертов' }} />
          <Stack.Screen name="server/[id]/syslog" options={{ title: 'Логи сервера' }} />
          <Stack.Screen name="server/[id]/traffic" options={{ title: 'Трафик' }} />
          <Stack.Screen name="server/[id]/ssh-keys" options={{ title: 'SSH-ключи' }} />
          <Stack.Screen name="server/[id]/security" options={{ title: 'Безопасность' }} />
          <Stack.Screen name="server/[id]/updates" options={{ title: 'Обновления' }} />
          <Stack.Screen name="server/[id]/ssl" options={{ title: 'SSL-сертификаты' }} />
          <Stack.Screen name="server/[id]/disk" options={{ title: 'Диск' }} />
          <Stack.Screen name="server/[id]/logins" options={{ title: 'Кто заходил' }} />
          <Stack.Screen name="server/[id]/processes" options={{ title: 'Процессы' }} />
          <Stack.Screen name="server/[id]/sites" options={{ title: 'Сайты' }} />
          <Stack.Screen name="server/[id]/host-key" options={{ title: 'Ключ сервера' }} />
          <Stack.Screen name="server/[id]/ssh-port" options={{ title: 'Порт SSH' }} />
          <Stack.Screen name="server/[id]/two-factor" options={{ title: 'Двухфакторный вход' }} />
          <Stack.Screen name="server/[id]/schedule" options={{ title: 'Расписание' }} />
          <Stack.Screen name="server/[id]/users" options={{ title: 'Пользователи' }} />
          <Stack.Screen name="server/[id]/files" options={{ title: 'Файлы' }} />
          <Stack.Screen name="server/[id]/edit-file" options={{ title: 'Файл' }} />
          <Stack.Screen name="server/[id]/disk-usage" options={{ title: 'Что занимает место' }} />
          <Stack.Screen name="server/[id]/compose" options={{ title: 'Docker Compose' }} />
          <Stack.Screen name="server/[id]/report" options={{ title: 'История и отчёт' }} />
          <Stack.Screen name="server/[id]/notes" options={{ title: 'Заметки и группы' }} />
          <Stack.Screen
            name="server/[id]/docker-images"
            options={{ title: 'Обновления образов' }}
          />
          <Stack.Screen name="server/[id]/container" options={{ title: 'Контейнер' }} />
          <Stack.Screen
            name="server/[id]/docker-network"
            options={{ title: 'Сети и порты Docker' }}
          />
          <Stack.Screen name="server/[id]/webserver" options={{ title: 'Веб-сервер' }} />
          <Stack.Screen name="server/[id]/ssl-issue" options={{ title: 'Новый сертификат' }} />
          <Stack.Screen name="server/[id]/domains" options={{ title: 'Домены' }} />
          <Stack.Screen name="server/[id]/tunnel" options={{ title: 'Туннель' }} />
          <Stack.Screen name="server/[id]/databases" options={{ title: 'Базы данных' }} />
          <Stack.Screen name="site-check" options={{ title: 'Проверка снаружи' }} />
          <Stack.Screen name="compare" options={{ title: 'Сравнение серверов' }} />
          <Stack.Screen name="reorder" options={{ title: 'Порядок серверов' }} />
          <Stack.Screen name="server/[id]/disk-health" options={{ title: 'Состояние дисков' }} />
          <Stack.Screen name="server/[id]/backups" options={{ title: 'Бэкапы' }} />
        </Stack>
        <AnimatedSplashOverlay />
        <AppLock />
      </ThemeProvider>
    </KeyboardProvider>
  );
}
