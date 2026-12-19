import Constants from 'expo-constants';
import { router, type Href } from 'expo-router';
import type { SymbolViewProps } from 'expo-symbols';
import { useState, useSyncExternalStore } from 'react';
import { Platform } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { usePhoneNotifyRows } from '@/components/phone-notify-rows';
import { Screen } from '@/components/screen';
import { SearchResults } from '@/components/search-results';
import { Input } from '@/components/ui';
import { useDeviceKey } from '@/lib/device-key';
import { getLanguageSetting, tr } from '@/lib/i18n';
import { useSettings } from '@/lib/settings';
import { settingsTitle, type SettingsPage } from '@/lib/settings-pages';
import { openConnectionCount, subscribeConnections } from '@/lib/ssh/connection-manager';
import { useSyncStatus } from '@/lib/sync';

const on = () => tr('Вкл.', 'On');
const off = () => tr('Выкл.', 'Off');

/** The list of settings: every row shows its current value and opens its own page. */
export default function SettingsScreen() {
  const [query, setQuery] = useState('');
  const settings = useSettings();
  const sync = useSyncStatus();
  const { key: phoneKey, ready: keyReady } = useDeviceKey();
  const connections = useSyncExternalStore(
    subscribeConnections,
    openConnectionCount,
    openConnectionCount,
  );
  const phoneRows = usePhoneNotifyRows();
  const language = getLanguageSetting();
  const mobile = Platform.OS !== 'web';

  const page = (
    id: SettingsPage,
    icon: SymbolViewProps['name'],
    iconColor: string,
    value?: string,
  ) => (
    <ListRow
      key={id}
      icon={icon}
      iconColor={iconColor}
      title={settingsTitle(id)}
      value={value}
      chevron
      onPress={() => router.push(`/settings/${id}` as Href)}
    />
  );

  return (
    <Screen skeleton={false}>
      <Input
        value={query}
        onChangeText={setQuery}
        placeholder={tr('Поиск по приложению', 'Search the app')}
        returnKeyType="search"
        clearButtonMode="while-editing"
      />
      {query.trim() ? (
        <SearchResults query={query} onOpen={() => setQuery('')} />
      ) : (
        <>
          <ListSection header={tr('Уведомления', 'Notifications')}>
            <ListRow
              icon={{ ios: 'message.fill', android: 'chat', web: 'chat' }}
              iconColor="#1A62F2"
              title={tr('Алерты и боты', 'Alerts and bots')}
              subtitle={tr('A-chat, Telegram и правила', 'A-chat, Telegram and rules')}
              chevron
              onPress={() => router.push('/alerts')}
            />
            {phoneRows}
          </ListSection>

          <ListSection header={tr('Вид', 'Display')}>
            {page(
              'appearance',
              { ios: 'paintbrush.fill', android: 'palette', web: 'palette' },
              '#AF52DE',
              {
                auto: tr('Авто', 'Auto'),
                light: tr('Светлая', 'Light'),
                dark: tr('Тёмная', 'Dark'),
              }[settings.theme],
            )}
            {page(
              'language',
              { ios: 'globe', android: 'language', web: 'language' },
              '#007AFF',
              language === 'auto'
                ? tr('Как в системе', 'System')
                : language === 'ru'
                  ? 'Русский'
                  : 'English',
            )}
            <ListRow
              icon={{ ios: 'square.grid.2x2.fill', android: 'grid_view', web: 'grid_view' }}
              iconColor="#FF9500"
              title={tr('Экран сервера', 'Server screen')}
              chevron
              onPress={() => router.push('/dashboard-layout')}
            />
            {page(
              'refresh',
              { ios: 'arrow.clockwise', android: 'refresh', web: 'refresh' },
              '#34C759',
              tr(`${settings.refreshSeconds} с`, `${settings.refreshSeconds} s`),
            )}
          </ListSection>

          <ListSection header={tr('Безопасность', 'Security')}>
            {page(
              'security',
              { ios: 'lock.fill', android: 'lock', web: 'lock' },
              '#34C759',
              settings.pinEnabled ? on() : off(),
            )}
            {mobile &&
              page(
                'phonekey',
                { ios: 'key.fill', android: 'key', web: 'key' },
                '#FF9500',
                keyReady ? (phoneKey ? tr('Создан', 'Created') : tr('Нет', 'None')) : undefined,
              )}
          </ListSection>

          <ListSection header={tr('Серверы', 'Servers')}>
            {page(
              'agent',
              { ios: 'cpu', android: 'memory', web: 'memory' },
              '#5856D6',
              settings.autoUpdateAgent ? tr('Авто', 'Auto') : tr('Вручную', 'Manual'),
            )}
            {page(
              'connections',
              { ios: 'network', android: 'lan', web: 'lan' },
              '#007AFF',
              String(connections),
            )}
            <ListRow
              icon={{ ios: 'terminal.fill', android: 'terminal', web: 'terminal' }}
              iconColor="#3A3A3C"
              title={tr('Команды', 'Commands')}
              chevron
              onPress={() => router.push('/snippets')}
            />
            <ListRow
              icon={{ ios: 'list.bullet.rectangle.fill', android: 'list_alt', web: 'list_alt' }}
              iconColor="#8E8E93"
              title={tr('Журнал действий', 'Activity log')}
              chevron
              onPress={() => router.push('/action-log')}
            />
          </ListSection>

          <ListSection header={tr('Данные', 'Data')}>
            {Platform.OS === 'ios' &&
              page(
                'sync',
                { ios: 'icloud.fill', android: 'cloud', web: 'cloud' },
                '#0A84FF',
                sync.enabled ? (sync.error ? tr('Ошибка', 'Error') : on()) : off(),
              )}
            {page(
              'transfer',
              { ios: 'arrow.left.arrow.right', android: 'swap_horiz', web: 'swap_horiz' },
              '#34C759',
            )}
          </ListSection>

          <ListSection>
            {page(
              'about',
              { ios: 'info.circle.fill', android: 'info', web: 'info' },
              '#8E8E93',
              Constants.expoConfig?.version,
            )}
          </ListSection>
        </>
      )}
    </Screen>
  );
}
