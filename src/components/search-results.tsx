import { router, type Href } from 'expo-router';
import { useMemo } from 'react';
import { StyleSheet, View } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { ThemedText } from '@/components/themed-text';
import { useTheme } from '@/hooks/use-theme';
import { tr } from '@/lib/i18n';
import { useRecentServers } from '@/lib/recent';
import { searchAll, type SearchItem } from '@/lib/search';
import { useServers } from '@/lib/servers';
import { useSnippets } from '@/lib/snippets';

const KINDS: [SearchItem['kind'], () => string][] = [
  ['server', () => tr('Серверы', 'Servers')],
  ['tool', () => tr('Инструменты', 'Tools')],
  ['setting', () => tr('Настройки', 'Settings')],
  ['screen', () => tr('Разделы', 'Screens')],
  ['command', () => tr('Команды', 'Commands')],
];

/** Results of the app-wide search, grouped by kind. `onOpen` runs before navigating. */
export function SearchResults({ query, onOpen }: { query: string; onOpen?: () => void }) {
  const theme = useTheme();
  const { servers } = useServers();
  const snippets = useSnippets();
  const recent = useRecentServers();
  const items = useMemo(
    () => searchAll(query, { servers, snippets: snippets ?? [], recent }),
    [query, servers, snippets, recent],
  );
  if (!query.trim()) return null;
  if (!items.length)
    return (
      <View style={styles.empty}>
        <ThemedText style={{ color: theme.textSecondary }}>
          {tr('Ничего не найдено', 'Nothing found')}
        </ThemedText>
      </View>
    );
  return (
    <>
      {KINDS.map(([kind, label]) => {
        const rows = items.filter((i) => i.kind === kind);
        if (!rows.length) return null;
        return (
          <ListSection key={kind} header={label()}>
            {rows.map((it) => (
              <ListRow
                key={it.id}
                icon={it.icon}
                iconColor={it.color}
                title={it.title}
                subtitle={it.subtitle}
                chevron
                onPress={() => {
                  onOpen?.();
                  router.push(it.href as Href);
                }}
              />
            ))}
          </ListSection>
        );
      })}
    </>
  );
}

const styles = StyleSheet.create({
  empty: { padding: 32, alignItems: 'center' },
});
