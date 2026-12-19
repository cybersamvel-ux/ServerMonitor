import { Stack, useLocalSearchParams } from 'expo-router';
import type { ReactNode } from 'react';

import { FirebaseSection } from '@/components/firebase-section';
import { Screen } from '@/components/screen';
import {
  AboutSection,
  AgentSection,
  ConnectionsSection,
  DigestSection,
  LanguageSection,
  LockSection,
  NotificationsSection,
  PhoneKeySection,
  PrivacySection,
  QuietHoursSection,
  RefreshSection,
  RemindersSection,
  ThemeSection,
} from '@/components/settings-sections';
import { SyncSection } from '@/components/sync-section';
import { TransferSection } from '@/components/transfer-section';
import { settingsTitle, type SettingsPage } from '@/lib/settings-pages';

const CONTENT: Record<SettingsPage, () => ReactNode> = {
  appearance: () => <ThemeSection />,
  language: () => <LanguageSection />,
  refresh: () => <RefreshSection />,
  notifications: () => (
    <>
      <NotificationsSection />
      <FirebaseSection />
    </>
  ),
  quiet: () => <QuietHoursSection />,
  reminders: () => <RemindersSection />,
  digest: () => <DigestSection />,
  security: () => (
    <>
      <LockSection />
      <PrivacySection />
    </>
  ),
  phonekey: () => <PhoneKeySection />,
  agent: () => <AgentSection />,
  connections: () => <ConnectionsSection />,
  sync: () => <SyncSection />,
  transfer: () => <TransferSection />,
  about: () => <AboutSection />,
};

/** One page of the settings; the list of them is settings.tsx. */
export default function SettingsPageScreen() {
  const { section } = useLocalSearchParams<{ section: SettingsPage }>();
  return (
    <Screen skeleton={false}>
      <Stack.Screen options={{ title: settingsTitle(section) }} />
      {CONTENT[section]?.()}
    </Screen>
  );
}
