import { router, useFocusEffect, type Href } from 'expo-router';
import type { SymbolViewProps } from 'expo-symbols';
import { useCallback, useState } from 'react';

import { ListRow } from '@/components/grouped-list';
import { loadAlertSettings } from '@/lib/background';
import { tr } from '@/lib/i18n';
import { useSettings } from '@/lib/settings';
import { settingsTitle, type SettingsPage } from '@/lib/settings-pages';

const on = () => tr('Вкл.', 'On');
const off = () => tr('Выкл.', 'Off');

/** Rows of what this phone gets and when, each with its current value (for a ListSection). */
export function usePhoneNotifyRows() {
  const { quietHours: quiet, digest, repeatMin } = useSettings();
  const [background, setBackground] = useState<boolean | null>(null);
  // Changed on its own page: read again on the way back.
  useFocusEffect(
    useCallback(() => {
      loadAlertSettings().then((s) => setBackground(s.background));
    }, []),
  );
  const row = (id: SettingsPage, icon: SymbolViewProps['name'], color: string, value?: string) => (
    <ListRow
      key={id}
      icon={icon}
      iconColor={color}
      title={settingsTitle(id)}
      value={value}
      chevron
      onPress={() => router.push(`/settings/${id}` as Href)}
    />
  );
  return [
    row(
      'notifications',
      { ios: 'bell.badge.fill', android: 'notifications', web: 'notifications' },
      '#FF3B30',
      background == null ? undefined : background ? on() : off(),
    ),
    row(
      'quiet',
      { ios: 'moon.fill', android: 'bedtime', web: 'bedtime' },
      '#5856D6',
      quiet.enabled ? `${quiet.start}–${quiet.end}` : off(),
    ),
    row(
      'reminders',
      { ios: 'repeat', android: 'repeat', web: 'repeat' },
      '#FF9500',
      !repeatMin
        ? off()
        : repeatMin === 60
          ? tr('1 час', '1 hour')
          : tr(`${repeatMin} мин`, `${repeatMin} min`),
    ),
    row(
      'digest',
      { ios: 'doc.text.fill', android: 'summarize', web: 'summarize' },
      '#30B0C7',
      digest.every === 'off'
        ? off()
        : digest.every === 'day'
          ? tr('Каждый день', 'Daily')
          : tr('Раз в неделю', 'Weekly'),
    ),
  ];
}
