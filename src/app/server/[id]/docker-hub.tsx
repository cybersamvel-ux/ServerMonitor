import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { SymbolView } from 'expo-symbols';
import { Linking, Pressable, StyleSheet, View } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Chip, ErrorText, Input } from '@/components/ui';
import { SkeletonSection } from '@/components/skeleton';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import {
  fitsServer,
  formatCount,
  hubPage,
  hubTags,
  HUB_MAX,
  searchHub,
  type HubFilter,
  type HubRepo,
  type HubTag,
} from '@/lib/docker-hub';
import { showSheet } from '@/lib/action-sheet';
import { when } from '@/lib/history';
import { tr } from '@/lib/i18n';
import { formatBytes } from '@/lib/metrics';
import { useServerPlatform } from '@/lib/platform';

const FILTERS: [HubFilter, string][] = [
  ['all', tr('Все образы', 'All images')],
  ['official', tr('Официальные ✓', 'Official ✓')],
  ['verified', tr('Проверенные издатели ◆', 'Verified publishers ◆')],
];

/** Search Docker Hub, pick a tag, open the run form with it. */
export default function DockerHubScreen() {
  const { id, q: initial } = useLocalSearchParams<{ id: string; q?: string }>();
  const theme = useTheme();
  const platform = useServerPlatform(id);
  const [query, setQuery] = useState(initial ?? '');
  const [filter, setFilter] = useState<HubFilter>('all');
  const [nonce, setNonce] = useState(0);
  const [repos, setRepos] = useState<HubRepo[]>([]);
  const [total, setTotal] = useState(0);
  const [next, setNext] = useState(0);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [repo, setRepo] = useState<HubRepo | null>(null);
  const [tags, setTags] = useState<HubTag[] | null>(null);
  const [tagFilter, setTagFilter] = useState('');
  const [tagsLoading, setTagsLoading] = useState(false);
  const seq = useRef(0);
  const busy = useRef(false);
  const first = useRef(true);

  // First page: popular images for an empty query, else search (debounced).
  useEffect(() => {
    const n = ++seq.current;
    const delay = first.current ? 0 : 400;
    first.current = false;
    const t = setTimeout(async () => {
      busy.current = true;
      setLoading(true);
      setError(null);
      try {
        const r = await searchHub(query, 0, filter);
        if (n !== seq.current) return;
        setRepos(r.repos);
        setTotal(r.total);
        setNext(r.next);
        setMore(r.more);
      } catch (e) {
        if (n === seq.current) setError(e);
      } finally {
        if (n === seq.current) {
          setLoading(false);
          busy.current = false;
        }
      }
    }, delay);
    return () => clearTimeout(t);
  }, [query, filter, nonce]);

  // Next page when the list is scrolled near the end.
  const loadMore = async () => {
    if (busy.current || !more || error) return;
    const n = seq.current;
    busy.current = true;
    setLoading(true);
    try {
      const r = await searchHub(query, next, filter);
      if (n !== seq.current) return;
      setRepos((x) => {
        const seen = new Set(x.map((i) => i.name));
        return [...x, ...r.repos.filter((i) => !seen.has(i.name))];
      });
      setNext(r.next);
      setMore(r.more);
    } catch (e) {
      if (n === seq.current) setError(e);
    } finally {
      if (n === seq.current) {
        setLoading(false);
        busy.current = false;
      }
    }
  };

  useEffect(() => {
    if (!repo) return;
    let alive = true;
    const t = setTimeout(
      async () => {
        setTagsLoading(true);
        try {
          const list = await hubTags(repo.name, tagFilter);
          if (alive) setTags(list);
        } catch (e) {
          if (alive) setError(e);
        } finally {
          if (alive) setTagsLoading(false);
        }
      },
      tagFilter ? 400 : 0,
    );
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [repo, tagFilter]);

  const use = (image: string) =>
    router.push({ pathname: '/server/[id]/docker-run', params: { id, image, fill: '1' } });

  if (repo)
    return (
      <Screen>
        <Stack.Screen options={{ title: repo.name, headerRight: () => null }} />
        <ListSection>
          <ListRow
            icon={
              repo.official
                ? { ios: 'checkmark.seal.fill', android: 'verified', web: 'verified' }
                : { ios: 'shippingbox.fill', android: 'inventory_2', web: 'inventory_2' }
            }
            iconColor={repo.official ? '#34C759' : '#0A84FF'}
            title={repo.name}
            subtitle={`${repo.description || tr('без описания', 'no description')}\n${repo.pulls} ${tr('скачиваний', 'pulls')} · ★ ${formatCount(repo.stars)}`}
          />
        </ListSection>
        <View style={styles.row}>
          <Chip
            label={tr('← К поиску', '← Back to search')}
            onPress={() => {
              setRepo(null);
              setTags(null);
              setTagFilter('');
            }}
          />
          <Chip
            label={tr('Страница на Docker Hub', 'Docker Hub page')}
            onPress={() => Linking.openURL(hubPage(repo.name)).catch(() => {})}
          />
          <Chip
            label={`${repo.name}:latest`}
            tone="accent"
            onPress={() => use(`${repo.name}:latest`)}
          />
        </View>
        <Input
          value={tagFilter}
          onChangeText={setTagFilter}
          placeholder={tr('Фильтр тегов, напр. alpine', 'Filter tags, e.g. alpine')}
        />
        <ErrorText error={error} />
        {tagsLoading && !tags && <SkeletonSection rows={4} header={false} icon={false} />}
        {tags && (
          <ListSection
            header={tr('Теги', 'Tags')}
            footer={tr(
              'Серым — нет сборки под процессор этого сервера.',
              'Grey — no build for this server’s CPU.',
            )}>
            {tags.length === 0 ? (
              <ListRow
                icon={{ ios: 'tag', android: 'sell', web: 'sell' }}
                iconColor="#8E8E93"
                title={tr('Ничего не нашлось', 'Nothing found')}
              />
            ) : (
              tags.map((t) => {
                const ok = fitsServer(t, platform?.arch);
                return (
                  <ListRow
                    key={t.name}
                    icon={{ ios: 'tag.fill', android: 'sell', web: 'sell' }}
                    iconColor={ok ? theme.accent : '#8E8E93'}
                    title={t.name}
                    titleColor={ok ? undefined : theme.textSecondary}
                    subtitle={[
                      t.updated ? when(t.updated / 1000) : '',
                      t.size ? formatBytes(t.size) : '',
                      t.arches.slice(0, 4).join(', '),
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                    onPress={() => use(`${repo.name}:${t.name}`)}
                    chevron
                  />
                );
              })
            )}
          </ListSection>
        )}
      </Screen>
    );

  const badge = (r: HubRepo) => (r.official ? ' ✓' : r.verified ? ' ◆' : '');

  return (
    <Screen onEndReached={loadMore}>
      <Stack.Screen
        options={{
          title: filter === 'all' ? 'Docker Hub' : FILTERS.find(([f]) => f === filter)![1],
          headerRight: () => (
            <Pressable
              hitSlop={8}
              accessibilityLabel={tr('Фильтр', 'Filter')}
              onPress={() =>
                showSheet(
                  tr('Показывать', 'Show'),
                  undefined,
                  FILTERS.map(([f, label]) => ({
                    text: `${filter === f ? '✓ ' : ''}${label}`,
                    run: () => setFilter(f),
                  })),
                )
              }
              style={styles.headerButton}>
              <SymbolView
                name={
                  filter === 'all'
                    ? {
                        ios: 'line.3.horizontal.decrease.circle',
                        android: 'filter_list',
                        web: 'filter_list',
                      }
                    : {
                        ios: 'line.3.horizontal.decrease.circle.fill',
                        android: 'filter_alt',
                        web: 'filter_alt',
                      }
                }
                size={20}
                weight="medium"
                tintColor={filter === 'all' ? theme.text : theme.accent}
              />
            </Pressable>
          ),
        }}
      />
      <Input
        value={query}
        onChangeText={setQuery}
        placeholder={tr(
          'Поиск образов: postgres, uptime kuma…',
          'Search images: postgres, uptime kuma…',
        )}
        returnKeyType="search"
        autoCapitalize="none"
        autoCorrect={false}
        clearButtonMode="while-editing"
      />
      {repos.length > 0 && (
        <ListSection
          header={
            query.trim()
              ? tr(`Найдено: ${total.toLocaleString()}`, `Found: ${total.toLocaleString()}`)
              : tr('Популярные образы', 'Popular images')
          }>
          {repos.map((r) => (
            <ListRow
              key={r.name}
              icon={
                r.official
                  ? { ios: 'checkmark.seal.fill', android: 'verified', web: 'verified' }
                  : { ios: 'shippingbox.fill', android: 'inventory_2', web: 'inventory_2' }
              }
              iconColor={r.official ? '#34C759' : r.verified ? '#AF52DE' : '#0A84FF'}
              title={`${r.name}${badge(r)}`}
              subtitle={`${r.description ? `${r.description}\n` : ''}${r.pulls ? `${r.pulls} ${tr('скачиваний', 'pulls')}` : ''}${r.stars ? ` · ★ ${formatCount(r.stars)}` : ''}`}
              onPress={() => setRepo(r)}
              chevron
            />
          ))}
        </ListSection>
      )}
      <ErrorText error={error} />
      {error ? (
        <Chip
          label={tr('Повторить', 'Retry')}
          onPress={() => {
            setError(null);
            if (repos.length) loadMore();
            else setNonce((x) => x + 1);
          }}
        />
      ) : null}
      {loading && <SkeletonSection rows={4} header={false} />}
      {!loading && !error && repos.length === 0 && (
        <ThemedText type="small" themeColor="textSecondary">
          {tr('Ничего не нашлось', 'Nothing found')}
        </ThemedText>
      )}
      {!more && !loading && repos.length > 0 && next >= HUB_MAX && (
        <ThemedText type="small" themeColor="textSecondary">
          {tr(
            'Docker Hub показывает первые 1000 результатов — уточните поиск.',
            'Docker Hub shows the first 1000 results — refine the search.',
          )}
        </ThemedText>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  spinner: { paddingVertical: Spacing.three },
  headerButton: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center' },
});
