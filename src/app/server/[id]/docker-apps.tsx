import { router, Stack, useLocalSearchParams } from 'expo-router';
import type { SymbolViewProps } from 'expo-symbols';
import { useState } from 'react';
import { ScrollView, StyleSheet } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { Chip, Input } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { CATEGORIES, findTemplates, type Category } from '@/lib/docker-catalog';
import { tr } from '@/lib/i18n';
import { isWindows, useServerPlatform } from '@/lib/platform';

/** Starting things in Docker: a new container, a pasted command, templates, scripts, Compose. */
export default function DockerAppsScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const platform = useServerPlatform(id);
  const win = isWindows(platform);
  const [query, setQuery] = useState('');
  const [cat, setCat] = useState<Category | null>(null);
  const found = findTemplates(query).filter((t) => !cat || t.category === cat);
  const groups = CATEGORIES.map((c) => ({
    ...c,
    items: found.filter((t) => t.category === c.id),
  })).filter((g) => g.items.length);
  const go = (pathname: string, params: Record<string, string> = {}) =>
    router.push({ pathname: pathname as never, params: { id, ...params } });

  return (
    <Screen>
      <Stack.Screen options={{ title: tr('Запуск в Docker', 'Run in Docker') }} />
      <ListSection>
        <ListRow
          icon={{ ios: 'plus.square.fill', android: 'add_box', web: 'add_box' }}
          iconColor={theme.accent}
          title={tr('Новый контейнер', 'New container')}
          subtitle={tr('Образ, порты, переменные, тома', 'Image, ports, variables, volumes')}
          onPress={() => go('/server/[id]/docker-run')}
          chevron
        />
        <ListRow
          icon={{ ios: 'magnifyingglass', android: 'search', web: 'search' }}
          iconColor="#1D63ED"
          title={tr('Найти на Docker Hub', 'Search Docker Hub')}
          subtitle={tr(
            'Любой образ: тег, порты и тома из образа',
            'Any image: tag, ports and volumes from the image',
          )}
          onPress={() => go('/server/[id]/docker-hub')}
          chevron
        />
        <ListRow
          icon={{ ios: 'doc.on.clipboard.fill', android: 'content_paste', web: 'content_paste' }}
          iconColor="#5E5CE6"
          title={tr('Вставить команду docker run', 'Paste a docker run command')}
          subtitle={tr(
            'Из README или инструкции — разберу в форму',
            'From a README — turned into a form',
          )}
          onPress={() => go('/server/[id]/docker-run', { paste: '1' })}
          chevron
        />
        {!win && (
          <ListRow
            icon={{ ios: 'square.stack.3d.up.fill', android: 'stacks', web: 'stacks' }}
            iconColor="#30B0C7"
            title={tr('Новый Compose-проект', 'New Compose project')}
            subtitle={tr('docker-compose.yml с проверкой', 'docker-compose.yml, validated')}
            onPress={() => go('/server/[id]/compose-new')}
            chevron
          />
        )}
        {!win && (
          <ListRow
            icon={{ ios: 'terminal.fill', android: 'terminal', web: 'terminal' }}
            iconColor="#8E8E93"
            title={tr('Скрипт в одноразовом контейнере', 'Script in a throwaway container')}
            subtitle={tr('docker run --rm, вывод на экране', 'docker run --rm, output on screen')}
            onPress={() => go('/server/[id]/docker-script')}
            chevron
          />
        )}
        {!win && (
          <ListRow
            icon={{ ios: 'hammer.fill', android: 'construction', web: 'construction' }}
            iconColor="#AF52DE"
            title={tr('Сборка образа', 'Build an image')}
            subtitle={tr(
              'docker build из папки или Dockerfile',
              'docker build from a folder or a Dockerfile',
            )}
            onPress={() => go('/server/[id]/docker-build')}
            chevron
          />
        )}
        {!win && (
          <ListRow
            icon={{ ios: 'archivebox.fill', android: 'archive', web: 'archive' }}
            iconColor="#FF9F0A"
            title={tr('Тома и бэкапы', 'Volumes and backups')}
            subtitle={tr(
              'Архив тома, восстановление, скачать',
              'Archive a volume, restore, download',
            )}
            onPress={() => go('/server/[id]/docker-volumes')}
            chevron
          />
        )}
        {!win && (
          <ListRow
            icon={{ ios: 'globe', android: 'language', web: 'language' }}
            iconColor="#34C759"
            title={tr('Сайт для контейнера', 'Website for a container')}
            subtitle={tr('Домен, прокси, HTTPS', 'Domain, proxy, HTTPS')}
            onPress={() => go('/server/[id]/docker-site')}
            chevron
          />
        )}
        <ListRow
          icon={{ ios: 'person.badge.key.fill', android: 'key', web: 'key' }}
          iconColor="#FF9F0A"
          title={tr('Docker Hub и реестры', 'Docker Hub and registries')}
          subtitle={tr('Вход и выход, приватные образы', 'Log in and out, private images')}
          onPress={() => go('/server/[id]/docker-registry')}
          chevron
        />
      </ListSection>

      <Input
        value={query}
        onChangeText={setQuery}
        placeholder={tr(
          'Поиск приложения: wordpress, vpn, логи…',
          'Find an app: wordpress, vpn, logs…',
        )}
      />
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.cats}>
        <Chip label={tr('Все', 'All')} active={!cat} onPress={() => setCat(null)} />
        {CATEGORIES.map((c) => (
          <Chip
            key={c.id}
            label={c.label}
            active={cat === c.id}
            onPress={() => setCat(cat === c.id ? null : c.id)}
          />
        ))}
      </ScrollView>

      {groups.map((g, i) => (
        <ListSection
          key={g.id}
          header={g.label}
          footer={
            i === groups.length - 1
              ? tr(
                  'Порты, тома и пароли уже подобраны — перед запуском всё можно поправить.',
                  'Ports, volumes and passwords are filled in — you can change everything before starting.',
                )
              : undefined
          }>
          {g.items.map((t) => (
            <ListRow
              key={t.id}
              icon={t.icon as SymbolViewProps['name']}
              iconColor={t.color}
              title={t.name}
              subtitle={t.desc}
              onPress={() => go('/server/[id]/docker-run', { template: t.id })}
              chevron
            />
          ))}
        </ListSection>
      ))}

      {query.trim().length >= 2 && (
        <ListSection
          footer={
            groups.length
              ? undefined
              : tr(
                  'В каталоге нет — поищите на Docker Hub.',
                  'Not in the catalog — search Docker Hub.',
                )
          }>
          <ListRow
            icon={{ ios: 'magnifyingglass', android: 'search', web: 'search' }}
            iconColor="#1D63ED"
            title={tr(`«${query.trim()}» на Docker Hub`, `“${query.trim()}” on Docker Hub`)}
            onPress={() => go('/server/[id]/docker-hub', { q: query.trim() })}
            chevron
          />
        </ListSection>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  cats: { gap: Spacing.two, paddingVertical: Spacing.one },
});
