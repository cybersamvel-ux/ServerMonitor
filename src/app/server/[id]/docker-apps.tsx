import { router, Stack, useLocalSearchParams } from 'expo-router';
import type { SymbolViewProps } from 'expo-symbols';
import { useState } from 'react';
import { ActivityIndicator, StyleSheet } from 'react-native';

import { EdgeScroll } from '@/components/edge-scroll';
import { ListRow, ListSection } from '@/components/grouped-list';
import { JobLog } from '@/components/job-log';
import { Screen } from '@/components/screen';
import { askText } from '@/components/text-prompt';
import { Chip, confirmAction, Input, notify } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { CATEGORIES, findTemplates, type Category } from '@/lib/docker-catalog';
import { showSheet } from '@/lib/action-sheet';
import { uninstallDocker } from '@/lib/docker-tools';
import { tr } from '@/lib/i18n';
import type { JobProgress } from '@/lib/jobs';
import { isWindows, useServerPlatform } from '@/lib/platform';
import { getServer } from '@/lib/servers';
import { useBusyState, useTaskState } from '@/lib/refresh-tracker';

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
  const [removing, setRemoving] = useBusyState(false, 'removing');
  const [job, setJob] = useTaskState<JobProgress | null>('job', null);

  const removeDocker = () => {
    const s = getServer(id);
    if (!s) return;
    const run = async (withData: boolean) => {
      setRemoving(true);
      setJob(null);
      try {
        await uninstallDocker(s, withData, setJob);
        notify(tr('Docker удалён', 'Docker removed'), '');
        router.dismissTo({ pathname: '/server/[id]', params: { id } });
      } catch (e) {
        notify(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
      } finally {
        setRemoving(false);
      }
    };
    showSheet(
      tr('Удалить Docker с сервера?', 'Remove Docker from the server?'),
      tr(
        'Все контейнеры остановятся. Сайты-прокси для них перестанут открываться.',
        'Every container stops. Proxy sites for them stop working.',
      ),
      [
        {
          text: tr('Удалить Docker, данные оставить', 'Remove Docker, keep the data'),
          destructive: true,
          run: async () => {
            if (
              await confirmAction(
                tr('Удалить Docker?', 'Remove Docker?'),
                tr(
                  'Контейнеры перестанут работать. Тома, образы и контейнеры останутся в /var/lib/docker: если поставить Docker снова, они вернутся.',
                  'Containers stop working. Volumes, images and containers stay in /var/lib/docker: install Docker again and they are back.',
                ),
                tr('Удалить', 'Remove'),
              )
            )
              void run(false);
          },
        },
        {
          text: tr('Удалить Docker и все данные…', 'Remove Docker and all data…'),
          destructive: true,
          run: async () => {
            const typed = await askText({
              title: tr('Удалить все данные Docker?', 'Delete all Docker data?'),
              message: tr(
                `Пропадут все контейнеры, образы и тома, в том числе базы данных. Вернуть будет нельзя. Чтобы подтвердить, введите имя сервера: ${s.name}`,
                `Every container, image and volume goes, databases included. This can’t be undone. To confirm, type the server’s name: ${s.name}`,
              ),
            });
            if (typed == null) return;
            if (typed === s.name.trim()) void run(true);
            else
              notify(
                tr('Ничего не удалено', 'Nothing was deleted'),
                tr('Имя не совпало.', 'The name didn’t match.'),
              );
          },
        },
      ],
    );
  };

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
            onPress={() => go('/server/[id]/site-edit')}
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
      <EdgeScroll contentContainerStyle={styles.cats}>
        <Chip label={tr('Все', 'All')} active={!cat} onPress={() => setCat(null)} />
        {CATEGORIES.map((c) => (
          <Chip
            key={c.id}
            label={c.label}
            active={cat === c.id}
            onPress={() => setCat(cat === c.id ? null : c.id)}
          />
        ))}
      </EdgeScroll>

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

      {!win && (
        <ListSection
          footer={tr(
            'Пакеты Docker Engine, containerd, Compose и репозиторий Docker.',
            'Docker Engine, containerd and Compose packages plus the Docker repository.',
          )}>
          <ListRow
            icon={{ ios: 'trash', android: 'delete', web: 'delete' }}
            iconColor="#FF3B30"
            title={tr('Удалить Docker с сервера', 'Remove Docker from the server')}
            titleColor="#FF3B30"
            onPress={removing ? undefined : removeDocker}
            right={removing ? <ActivityIndicator /> : undefined}
          />
        </ListSection>
      )}
      {(job || removing) && (
        <JobLog title={tr('Удаление Docker', 'Removing Docker')} job={job} running={removing} />
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  cats: { gap: Spacing.two, paddingVertical: Spacing.one },
});
