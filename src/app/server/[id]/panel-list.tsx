import { useLocalSearchParams } from 'expo-router';

import { openPanelPage } from '@/components/panel-open';
import { SectionList } from '@/components/section-list';
import { ADAPTERS } from '@/lib/panel-adapters';
import { PANELS_COMMAND, parsePanels, type PanelId } from '@/lib/panels';
import { useShellQuery } from '@/lib/shell-query';

const parse = (r: { stdout: string }) => parsePanels(r.stdout);

/** One section of a hosting panel (sites, databases, mail…). */
export default function PanelListScreen() {
  const { id, panel, section } = useLocalSearchParams<{
    id: string;
    panel: PanelId;
    section: string;
  }>();
  const panels = useShellQuery(id, PANELS_COMMAND, parse, { root: true });
  const p = panels.data?.find((x) => x.id === panel);
  return (
    <SectionList
      id={id}
      sec={ADAPTERS[panel]?.sections.find((s) => s.key === section)}
      onLogin={p ? (r) => openPanelPage(id, p, r) : undefined}
    />
  );
}
