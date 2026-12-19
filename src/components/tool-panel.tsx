import { router } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useState, type ReactNode } from 'react';
import { Pressable, StyleSheet, TextInput, View } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { ThemedText } from '@/components/themed-text';
import { useTheme } from '@/hooks/use-theme';
import { tr } from '@/lib/i18n';
import { updateSettings, useSettings } from '@/lib/settings';
import { dashboardLayout, type Tool } from '@/lib/tools';

/** Container width from which tool sections become a grid of cards (iPad, Mac). */
const GRID_FROM = 560;

/**
 * The server screen's tools: favourite tiles, a search field, then the rest by section
 * (foldable). Lists on a phone, a grid of cards on wide screens.
 */
export function ToolPanel({
  tools,
  subtitle,
  onOpen,
  middle,
}: {
  /** Tools this server has. */
  tools: Tool[];
  /** A live subtitle for a tool (reboot needed, disk full…), or its usual hint. */
  subtitle: (t: Tool) => string;
  onOpen: (t: Tool) => void;
  /** Shown between the favourites and the full list. */
  middle?: ReactNode;
}) {
  const theme = useTheme();
  const s = useSettings();
  const [query, setQuery] = useState('');
  const [width, setWidth] = useState(0);
  const config = {
    favorites: s.dashFavorites,
    hidden: s.dashHidden,
    sectionOrder: s.dashSectionOrder,
    collapsed: s.dashCollapsed,
  };
  const layout = dashboardLayout(tools, config, query);
  // Above the search field: they stay while searching, or the field would jump.
  const { favorites } = dashboardLayout(tools, config);
  const grid = width >= GRID_FROM;
  const tileCols = grid ? Math.max(4, Math.floor(width / 130)) : 4;
  const cardCols = Math.max(2, Math.floor(width / 250));

  const fold = (id: string) =>
    updateSettings({
      dashCollapsed: s.dashCollapsed.includes(id)
        ? s.dashCollapsed.filter((x) => x !== id)
        : [...s.dashCollapsed, id],
    });

  const row = (t: Tool) => (
    <ListRow
      key={t.path}
      icon={t.icon}
      iconColor={t.color}
      title={t.title}
      subtitle={subtitle(t)}
      // One line each keeps the long list short; search results show the whole hint.
      subtitleLines={layout.results ? undefined : 1}
      chevron
      onPress={() => onOpen(t)}
    />
  );

  const cards = (list: Tool[]) => (
    <View style={styles.cards}>
      {list.map((t) => (
        <Pressable
          key={t.path}
          onPress={() => onOpen(t)}
          style={({ pressed }) => [
            styles.card,
            { width: `${100 / cardCols - 1.5}%`, backgroundColor: theme.backgroundElement },
            pressed && { backgroundColor: theme.backgroundSelected },
          ]}>
          <View style={[styles.cardIcon, { backgroundColor: t.color }]}>
            <SymbolView name={t.icon} size={17} tintColor="#fff" />
          </View>
          <View style={styles.flex}>
            <ThemedText style={styles.cardTitle} numberOfLines={1}>
              {t.title}
            </ThemedText>
            <ThemedText
              type="small"
              themeColor="textSecondary"
              style={styles.cardHint}
              numberOfLines={2}>
              {subtitle(t)}
            </ThemedText>
          </View>
        </Pressable>
      ))}
    </View>
  );

  return (
    <View style={styles.wrap} onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
      {favorites.length > 0 && (
        <View style={styles.tiles}>
          {favorites.map((t) => (
            <Pressable
              key={t.path}
              onPress={() => onOpen(t)}
              accessibilityRole="button"
              accessibilityLabel={t.title}
              style={({ pressed }) => [
                styles.tile,
                { width: `${100 / tileCols - 2}%`, backgroundColor: theme.backgroundElement },
                pressed && { backgroundColor: theme.backgroundSelected },
              ]}>
              <View style={[styles.tileIcon, { backgroundColor: t.color }]}>
                <SymbolView name={t.icon} size={20} tintColor="#fff" />
              </View>
              <ThemedText style={styles.tileTitle} numberOfLines={2}>
                {t.title}
              </ThemedText>
            </Pressable>
          ))}
        </View>
      )}

      {middle}

      <View style={[styles.search, { backgroundColor: theme.backgroundElement }]}>
        <SymbolView
          name={{ ios: 'magnifyingglass', android: 'search', web: 'search' }}
          size={15}
          tintColor={theme.textSecondary}
        />
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder={tr('Найти инструмент', 'Find a tool')}
          placeholderTextColor={theme.textSecondary}
          style={[styles.searchInput, { color: theme.text }]}
          autoCapitalize="none"
          autoCorrect={false}
          clearButtonMode="while-editing"
          returnKeyType="search"
        />
      </View>

      {layout.results ? (
        layout.results.length ? (
          grid ? (
            cards(layout.results)
          ) : (
            <ListSection>{layout.results.map(row)}</ListSection>
          )
        ) : (
          <ThemedText themeColor="textSecondary" style={styles.nothing}>
            {tr('Ничего не найдено', 'Nothing found')}
          </ThemedText>
        )
      ) : (
        <>
          {layout.sections.map((sec) => (
            <View key={sec.id} style={styles.section}>
              <ListSection
                header={sec.title}
                collapsed={sec.collapsed}
                onHeaderPress={() => fold(sec.id)}
                headerRight={
                  sec.collapsed ? (
                    <ThemedText type="small" themeColor="textSecondary" style={styles.count}>
                      {sec.tools.length}
                    </ThemedText>
                  ) : undefined
                }>
                {grid ? undefined : sec.tools.map(row)}
              </ListSection>
              {grid && !sec.collapsed && cards(sec.tools)}
            </View>
          ))}
        </>
      )}

      <Pressable
        onPress={() => router.push('/dashboard-layout')}
        hitSlop={6}
        style={({ pressed }) => [styles.customize, pressed && { opacity: 0.6 }]}>
        <SymbolView
          name={{ ios: 'slider.horizontal.3', android: 'tune', web: 'tune' }}
          size={14}
          tintColor={theme.accent}
        />
        <ThemedText type="small" style={[styles.customizeText, { color: theme.accent }]}>
          {tr('Настроить экран', 'Customise this screen')}
        </ThemedText>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 16 },
  flex: { flex: 1 },
  search: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderRadius: 12,
    paddingHorizontal: 12,
    height: 40,
  },
  searchInput: { flex: 1, fontSize: 16, paddingVertical: 0 },
  nothing: { textAlign: 'center', paddingVertical: 12 },
  tiles: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  tile: {
    flexGrow: 1,
    alignItems: 'center',
    gap: 6,
    borderRadius: 14,
    paddingVertical: 12,
    paddingHorizontal: 4,
  },
  tileIcon: {
    width: 40,
    height: 40,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tileTitle: { fontSize: 12, lineHeight: 15, fontWeight: '600', textAlign: 'center' },
  section: { gap: 6 },
  cards: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  card: {
    flexGrow: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderRadius: 12,
    padding: 12,
    minHeight: 64,
  },
  cardIcon: {
    width: 32,
    height: 32,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cardTitle: { fontSize: 15, lineHeight: 19, fontWeight: '600' },
  cardHint: { fontSize: 12, lineHeight: 16 },
  count: { fontSize: 13, lineHeight: 18 },
  customize: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    alignSelf: 'center',
    paddingVertical: 4,
  },
  customizeText: { fontSize: 14, fontWeight: '600' },
});
