import { useLocalSearchParams } from 'expo-router';

import { ServerDashboard } from '@/components/server-dashboard';

export default function ServerScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <ServerDashboard id={id} />;
}
