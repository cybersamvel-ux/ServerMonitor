import { router } from 'expo-router';
import { Pressable, StyleSheet } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { useTheme } from '@/hooks/use-theme';
import { tr } from '@/lib/i18n';
import { PANELS_COMMAND, panelsOwning, parsePanels, type PanelArea } from '@/lib/panels';
import { isWindows, useServerPlatform } from '@/lib/platform';
import { useShellQuery } from '@/lib/shell-query';

const parse = (r: { stdout: string }) => parsePanels(r.stdout);

const WHAT: Record<PanelArea, string> = {
  sites: tr('сайтами', 'the sites'),
  webserver: tr('веб-сервером', 'the web server'),
  ssl: tr('сертификатами', 'the certificates'),
  firewall: tr('файрволом', 'the firewall'),
  databases: tr('базами данных', 'the databases'),
  mail: tr('почтой', 'the mail'),
};

/**
 * "This part of the server is run by <panel>": changes made here directly can
 * be overwritten by the panel. Renders nothing when no panel owns the area.
 */
export function PanelNotice({ serverId, area }: { serverId: string; area: PanelArea }) {
  const theme = useTheme();
  const platform = useServerPlatform(serverId);
  const q = useShellQuery(serverId, isWindows(platform) ? null : PANELS_COMMAND, parse, {
    root: true,
  });
  const owners = panelsOwning(q.data, area);
  if (!owners.length) return null;
  const names = owners.map((p) => p.name).join(', ');
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => router.push({ pathname: '/server/[id]/panel', params: { id: serverId } })}
      style={[styles.box, { backgroundColor: `${theme.warning}1F` }]}>
      <ThemedText style={[styles.title, { color: theme.warning }]}>
        {tr(`${WHAT[area]} управляет ${names}`, `${names} manages ${WHAT[area]}`).replace(
          /^./,
          (c) => c.toUpperCase(),
        )}
      </ThemedText>
      <ThemedText style={[styles.text, { color: theme.textSecondary }]}>
        {tr(
          `Изменения, сделанные здесь в обход панели, она может перезаписать или перестать видеть. Надёжнее делать это в самой панели. Открыть ${names} →`,
          `Changes made here behind the panel’s back may be overwritten, or the panel may lose track of them. It’s safer to do this in the panel itself. Open ${names} →`,
        )}
      </ThemedText>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  box: { borderRadius: 12, padding: 14, gap: 4, marginBottom: 12 },
  title: { fontSize: 15, fontWeight: '600' },
  text: { fontSize: 13, lineHeight: 18 },
});
