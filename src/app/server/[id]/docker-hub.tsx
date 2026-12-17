import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Linking, StyleSheet, View } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Chip, ErrorText, Input } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import {
  fitsServer,
  formatCount,
  hubPage,
  hubTags,
  searchHub,
  type HubRepo,
  type HubTag,
} from '@/lib/docker-hub';
import { when } from '@/lib/history';
import { tr } from '@/lib/i18n';
import { formatBytes } from '@/lib/metrics';
import { useServerPlatform } from '@/lib/platform';

/** Search Docker Hub, pick a tag, open the run form with it. */
export default function DockerHubScreen() {
  const { id, q: initial } = useLocalSearchParams<{ id: string; q?: string }>();
  const theme = useTheme();
  const platform = useServerPlatform(id);
  const [query, setQuery] = useState(initial ?? '');
  const [repos, setRepos] = useState<HubRepo[]>([]);
  const [more, setMore] = useState(false);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [repo, setRepo] = useState<HubRepo | null>(null);
  const [tags, setTags] = useState<HubTag[] | null>(null);
  const [tagFilter, setTagFilter] = useState('');
  const [tagsLoading, setTagsLoading] = useState(false);
  const seq = useRef(0);
  const short = query.trim().length < 2;
  const list = short ? [] : repos;

  // Search as you type (debounced).
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) return;
    const n = ++seq.current;
    const t = setTimeout(async () => {
      setLoading(true);
      setError(null);
      try {
        const r = await searchHub(q, 1);
        if (n !== seq.current) return;
        setRepos(r.repos);
        setMore(r.more);
        setPage(1);
      } catch (e) {
        if (n === seq.current) setError(e);
      } finally {
        if (n === seq.current) setLoading(false);
      }
    }, 450);
    return () => clearTimeout(t);
  }, [query]);

  const loadMore = async () => {
    setLoading(true);
    try {
      const r = await searchHub(query, page + 1);
      setRepos((x) => [...x, ...r.repos]);
      setMore(r.more);
      setPage(page + 1);
    } catch (e) {
      setError(e);
    } finally {
      setLoading(false);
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
        <Stack.Screen options={{ title: repo.name }} />
        <ListSection>
          <ListRow
            icon={
              repo.official
                ? { ios: 'checkmark.seal.fill', android: 'verified', web: 'verified' }
                : { ios: 'shippingbox.fill', android: 'inventory_2', web: 'inventory_2' }
            }
            iconColor={repo.official ? '#34C759' : '#0A84FF'}
            title={repo.name}
            subtitle={`${repo.description || tr('без описания', 'no description')}\n★ ${formatCount(repo.stars)} · ${formatCount(repo.pulls)} ${tr('скачиваний', 'pulls')}`}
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
        {tagsLoading && !tags && <ActivityIndicator />}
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

  return (
    <Screen>
      <Stack.Screen options={{ title: 'Docker Hub' }} />
      <Input
        value={query}
        onChangeText={setQuery}
        placeholder={tr(
          'Поиск образов: postgres, uptime kuma…',
          'Search images: postgres, uptime kuma…',
        )}
        autoFocus={!initial}
        returnKeyType="search"
      />
      <ErrorText error={error} />
      {loading && !list.length && <ActivityIndicator />}
      {query.trim().length >= 2 && !loading && !list.length && !error && (
        <ThemedText type="small" themeColor="textSecondary">
          {tr('Ничего не нашлось', 'Nothing found')}
        </ThemedText>
      )}
      {list.length > 0 && (
        <ListSection
          footer={tr(
            'Сначала самые скачиваемые. Значок ✓ — официальный образ.',
            'Most pulled first. ✓ — official image.',
          )}>
          {list.map((r) => (
            <ListRow
              key={r.name}
              icon={
                r.official
                  ? { ios: 'checkmark.seal.fill', android: 'verified', web: 'verified' }
                  : { ios: 'shippingbox.fill', android: 'inventory_2', web: 'inventory_2' }
              }
              iconColor={r.official ? '#34C759' : '#0A84FF'}
              title={r.name}
              subtitle={`${r.description ? `${r.description}\n` : ''}★ ${formatCount(r.stars)} · ${formatCount(r.pulls)} ${tr('скачиваний', 'pulls')}`}
              onPress={() => setRepo(r)}
              chevron
            />
          ))}
        </ListSection>
      )}
      {more && (
        <Chip label={loading ? '…' : tr('Ещё', 'More')} disabled={loading} onPress={loadMore} />
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
});
