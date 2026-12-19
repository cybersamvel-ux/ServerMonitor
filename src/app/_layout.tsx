import { tr } from '@/lib/i18n';
import { DarkTheme, DefaultTheme, Stack, ThemeProvider } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { useColorScheme } from 'react-native';
import { KeyboardProvider } from 'react-native-keyboard-controller';

import { AnimatedSplashOverlay } from '@/components/animated-icon';
import { ActionSheetHost } from '@/components/action-sheet-host';
import { AppLock } from '@/components/app-lock';
import { KeyboardBar } from '@/components/keyboard-bar';
import { useAppShortcuts } from '@/hooks/use-app-shortcuts';
import { TerminalDock } from '@/components/terminal-dock';
import { TextPromptHost } from '@/components/text-prompt';
import { Colors } from '@/constants/theme';
import { useAlertNotifications } from '@/hooks/use-alert-notifications';
import { initPurchases } from '@/lib/purchases';
import { initGlobalChannels } from '@/lib/global-channels';
import { initSync } from '@/lib/sync';
import { endOrphanActivities, watchIncidents } from '@/lib/live-activity';
import '@/lib/domain-reminder';
import { resumeLeftoverJobs } from '@/lib/job-resume';
import { initWidgetData } from '@/lib/widget-data';
import { SiriIntents } from '@/lib/siri';

SplashScreen.preventAutoHideAsync();
initPurchases();
initSync();
initGlobalChannels();
initWidgetData();
endOrphanActivities();
watchIncidents();
resumeLeftoverJobs();

const navTheme = (base: typeof DefaultTheme, c: (typeof Colors)['light' | 'dark']) => ({
  ...base,
  colors: { ...base.colors, primary: c.accent, background: c.background, card: c.background },
});
const navLight = navTheme(DefaultTheme, Colors.light);
const navDark = navTheme(DarkTheme, Colors.dark);

export default function RootLayout() {
  const colorScheme = useColorScheme();
  useAlertNotifications();
  useAppShortcuts();
  return (
    <KeyboardProvider>
      <ThemeProvider value={colorScheme === 'dark' ? navDark : navLight}>
        <Stack
          screenOptions={{
            headerBackButtonDisplayMode: 'minimal',
            headerTitleStyle: { fontSize: 16, fontWeight: '600' },
          }}>
          <Stack.Screen name="index" options={{ title: tr('Серверы', 'Servers') }} />
          <Stack.Screen name="settings" options={{ title: tr('Настройки', 'Settings') }} />
          <Stack.Screen
            name="action-log"
            options={{ title: tr('Журнал действий', 'Activity log') }}
          />
          <Stack.Screen name="snippets" options={{ title: tr('Команды', 'Commands') }} />
          <Stack.Screen
            name="add-server"
            options={{ presentation: 'modal', title: tr('Сервер', 'Server') }}
          />
          <Stack.Screen name="alerts" options={{ title: tr('Алерты и боты', 'Alerts and bots') }} />
          <Stack.Screen
            name="alerts-rules"
            options={{ title: tr('Правила алертов', 'Alert rules') }}
          />
          <Stack.Screen name="mute" options={{ title: tr('Тишина', 'Mute') }} />
          <Stack.Screen name="bot" options={{ title: tr('Бот', 'Bot') }} />
          <Stack.Screen name="server/[id]/index" options={{ title: tr('Сервер', 'Server') }} />
          <Stack.Screen name="server/[id]/docker" options={{ title: 'Docker' }} />
          <Stack.Screen
            name="server/[id]/terminal"
            options={{ title: tr('Терминал', 'Terminal') }}
          />
          <Stack.Screen name="server/[id]/logs" options={{ title: tr('Логи', 'Logs') }} />
          <Stack.Screen
            name="server/[id]/network"
            options={{ title: tr('Порты и файрвол', 'Ports & firewall') }}
          />
          <Stack.Screen name="server/[id]/swap" options={{ title: 'Swap' }} />
          <Stack.Screen
            name="server/[id]/services"
            options={{ title: tr('Сервисы', 'Services') }}
          />
          <Stack.Screen name="server/[id]/alerts" options={{ title: tr('Алерты', 'Alerts') }} />
          <Stack.Screen
            name="server/[id]/channels"
            options={{ title: tr('Боты и каналы', 'Bots and channels') }}
          />
          <Stack.Screen
            name="server/[id]/channel-edit"
            options={{ title: tr('Канал', 'Channel') }}
          />
          <Stack.Screen
            name="server/[id]/history"
            options={{ title: tr('История алертов', 'Alert history') }}
          />
          <Stack.Screen
            name="server/[id]/syslog"
            options={{ title: tr('Логи сервера', 'Server logs') }}
          />
          <Stack.Screen name="server/[id]/traffic" options={{ title: tr('Трафик', 'Traffic') }} />
          <Stack.Screen
            name="server/[id]/ssh-keys"
            options={{ title: tr('SSH-ключи', 'SSH keys') }}
          />
          <Stack.Screen
            name="server/[id]/security"
            options={{ title: tr('Безопасность', 'Security') }}
          />
          <Stack.Screen
            name="server/[id]/updates"
            options={{ title: tr('Обновления', 'Updates') }}
          />
          <Stack.Screen
            name="server/[id]/ssl"
            options={{ title: tr('SSL-сертификаты', 'SSL certificates') }}
          />
          <Stack.Screen name="server/[id]/disk" options={{ title: tr('Диск', 'Disk') }} />
          <Stack.Screen
            name="server/[id]/logins"
            options={{ title: tr('Кто заходил', 'Logins') }}
          />
          <Stack.Screen
            name="server/[id]/blocked"
            options={{ title: tr('Заблокированные', 'Blocked') }}
          />
          <Stack.Screen
            name="server/[id]/trusted"
            options={{ title: tr('Исключения из бана', 'Ban exceptions') }}
          />
          <Stack.Screen
            name="server/[id]/fail2ban"
            options={{ title: tr('Правила fail2ban', 'fail2ban rules') }}
          />
          <Stack.Screen name="server/[id]/iptables" options={{ title: 'iptables' }} />
          <Stack.Screen
            name="server/[id]/processes"
            options={{ title: tr('Процессы', 'Processes') }}
          />
          <Stack.Screen name="server/[id]/sites" options={{ title: tr('Сайты', 'Sites') }} />
          <Stack.Screen
            name="server/[id]/host-key"
            options={{ title: tr('Ключ сервера', 'Host key') }}
          />
          <Stack.Screen
            name="server/[id]/ssh-port"
            options={{ title: tr('Порт SSH', 'SSH port') }}
          />
          <Stack.Screen
            name="server/[id]/two-factor"
            options={{ title: tr('Двухфакторный вход', 'Two-factor login') }}
          />
          <Stack.Screen
            name="server/[id]/schedule"
            options={{ title: tr('Расписание', 'Schedule') }}
          />
          <Stack.Screen name="server/[id]/users" options={{ title: tr('Пользователи', 'Users') }} />
          <Stack.Screen name="server/[id]/files" options={{ title: tr('Файлы', 'Files') }} />
          <Stack.Screen name="server/[id]/edit-file" options={{ title: tr('Файл', 'File') }} />
          <Stack.Screen
            name="server/[id]/disk-usage"
            options={{ title: tr('Что занимает место', 'Disk usage') }}
          />
          <Stack.Screen name="server/[id]/compose" options={{ title: 'Docker Compose' }} />
          <Stack.Screen
            name="server/[id]/report"
            options={{ title: tr('История и отчёт', 'History & report') }}
          />
          <Stack.Screen
            name="server/[id]/notes"
            options={{ title: tr('Группа и заметки', 'Group & notes') }}
          />
          <Stack.Screen
            name="server/[id]/docker-images"
            options={{ title: tr('Обновления образов', 'Image updates') }}
          />
          <Stack.Screen
            name="server/[id]/container"
            options={{ title: tr('Контейнер', 'Container') }}
          />
          <Stack.Screen
            name="server/[id]/docker-network"
            options={{ title: tr('Сети и порты Docker', 'Docker networks & ports') }}
          />
          <Stack.Screen
            name="server/[id]/webserver"
            options={{ title: tr('Веб-сервер', 'Web server') }}
          />
          <Stack.Screen
            name="server/[id]/ssl-issue"
            options={{ title: tr('Новый сертификат', 'New certificate') }}
          />
          <Stack.Screen name="server/[id]/domains" options={{ title: tr('Домены', 'Domains') }} />
          <Stack.Screen name="server/[id]/tunnel" options={{ title: tr('Туннель', 'Tunnel') }} />
          <Stack.Screen
            name="server/[id]/panel"
            options={{ title: tr('Панель хостинга', 'Hosting panel') }}
          />
          <Stack.Screen
            name="server/[id]/runtimes"
            options={{ title: tr('Среды запуска', 'Runtimes') }}
          />
          <Stack.Screen
            name="server/[id]/databases"
            options={{ title: tr('Базы данных', 'Databases') }}
          />
          <Stack.Screen
            name="site-check"
            options={{ title: tr('Проверка снаружи', 'External check') }}
          />
          <Stack.Screen
            name="compare"
            options={{ title: tr('Сравнение серверов', 'Compare servers') }}
          />
          <Stack.Screen
            name="reorder"
            options={{ title: tr('Порядок серверов', 'Server order') }}
          />
          <Stack.Screen
            name="server/[id]/disk-health"
            options={{ title: tr('Состояние дисков', 'Disk health') }}
          />
          <Stack.Screen name="server/[id]/backups" options={{ title: tr('Бэкапы', 'Backups') }} />
          <Stack.Screen name="groups" options={{ title: tr('Группы', 'Groups') }} />
          <Stack.Screen
            name="fleet"
            options={{ title: tr('Массовые операции', 'Bulk operations') }}
          />
          <Stack.Screen
            name="import-servers"
            options={{ presentation: 'modal', title: tr('Импорт серверов', 'Import servers') }}
          />
          <Stack.Screen
            name="search"
            options={{ presentation: 'modal', title: tr('Поиск', 'Search') }}
          />
          <Stack.Screen
            name="dashboard-layout"
            options={{ title: tr('Экран сервера', 'Server screen') }}
          />
        </Stack>
        <SiriIntents />
        <AnimatedSplashOverlay />
        <TerminalDock />
        <KeyboardBar />
        <TextPromptHost />
        <ActionSheetHost />
        <AppLock />
      </ThemeProvider>
    </KeyboardProvider>
  );
}
