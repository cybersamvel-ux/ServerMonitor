import { useLocalSearchParams } from 'expo-router';

import { SectionList } from '@/components/section-list';
import { RUNTIMES, type RuntimeId } from '@/lib/runtimes';

/** One section of a runtime (PM2 processes, LXD containers, Laravel projects…). */
export default function RuntimeListScreen() {
  const { id, runtime, section } = useLocalSearchParams<{
    id: string;
    runtime: RuntimeId;
    section: string;
  }>();
  return <SectionList id={id} sec={RUNTIMES[runtime]?.sections.find((s) => s.key === section)} />;
}
