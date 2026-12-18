import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, Linking, StyleSheet, View } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { JobLog } from '@/components/job-log';
import { Screen } from '@/components/screen';
import { Chip, ErrorText, Input, notify } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { Spacing } from '@/constants/theme';
import { showSheet } from '@/lib/action-sheet';
import {
  downloadAsset,
  extractDir,
  isArchive,
  parseReleases,
  releasesCommand,
  type Release,
} from '@/lib/git-deploy';
import type { Forge } from '@/lib/git-forge';
import { when } from '@/lib/history';
import { tr } from '@/lib/i18n';
import type { JobProgress } from '@/lib/jobs';
import { formatBytes } from '@/lib/metrics';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { useBusyState, useTaskState } from '@/lib/refresh-tracker';

/** Releases of a GitHub / GitLab repository; download assets to the server. */
export default function GitReleasesScreen() {
  const { id, forge, host, slug, path } = useLocalSearchParams<{
    id: string;
    forge: Forge;
    host: string;
    slug: string;
    path?: string;
  }>();
  const remote = { forge, host, slug };
  const q = useShellQuery(
    id,
    forge && host && slug ? releasesCommand(remote) : null,
    (r) => parseReleases(forge, r.stdout),
    {
      root: true,
    },
  );
  const [open, setOpen] = useState<string | null>(null);
  const [dir, setDir] = useState(path ? `${path}/releases` : '/opt/downloads');
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');
  const [job, setJob] = useTaskState<JobProgress | null>('job', null);
  const [saved, setSaved] = useState<string | null>(null);
  const [savedDir, setSavedDir] = useState(false);

  const download = async (rel: Release, asset: string, extract = false) => {
    const s = id ? getServer(id) : undefined;
    if (!s) return;
    setBusy(`${rel.tag}/${asset}`);
    setJob(null);
    setSaved(null);
    try {
      setSavedDir(extract && isArchive(asset));
      setSaved(await downloadAsset(s, remote, rel.tag, asset, dir.trim(), setJob, { extract }));
    } catch (e) {
      notify(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <Stack.Screen options={{ title: tr('Релизы', 'Releases') }} />
      <ListSection
        header={tr('Куда скачивать на сервере', 'Download to (on the server)')}
        footer={tr(`Репозиторий ${slug} · ${host}`, `Repository ${slug} · ${host}`)}>
        <View style={styles.pad}>
          <Input value={dir} onChangeText={setDir} autoCapitalize="none" autoCorrect={false} />
        </View>
      </ListSection>

      {(busy || job) && (
        <JobLog
          title={busy ? tr('Скачиваю…', 'Downloading…') : tr('Готово', 'Done')}
          job={job}
          running={!!busy}
        />
      )}
      {saved && (
        <ListSection header={tr('Скачано', 'Downloaded')}>
          <ListRow
            icon={{ ios: 'checkmark.circle.fill', android: 'check_circle', web: 'check_circle' }}
            iconColor="#34C759"
            title={saved}
            onPress={() =>
              router.push({
                pathname: '/server/[id]/files',
                params: {
                  id,
                  path: savedDir ? saved : saved.slice(0, saved.lastIndexOf('/')) || '/',
                },
              })
            }
            chevron
          />
        </ListSection>
      )}

      <ErrorText error={q.error} />
      {q.loading && !q.data && <ScreenSkeleton sections={[5]} />}
      {q.data && q.data.length === 0 && (
        <ListSection>
          <ListRow
            icon={{ ios: 'tag', android: 'sell', web: 'sell' }}
            iconColor="#8E8E93"
            title={tr('Релизов нет', 'No releases')}
          />
        </ListSection>
      )}
      {q.data?.map((rel) => (
        <ListSection key={rel.tag}>
          <ListRow
            icon={{ ios: 'tag.fill', android: 'sell', web: 'sell' }}
            iconColor={rel.draft ? '#8E8E93' : rel.prerelease ? '#FF9500' : '#34C759'}
            title={`${rel.name}${rel.name !== rel.tag ? ` (${rel.tag})` : ''}`}
            subtitle={[
              rel.time ? when(rel.time / 1000) : '',
              rel.draft
                ? tr('черновик', 'draft')
                : rel.prerelease
                  ? tr('пре-релиз', 'pre-release')
                  : '',
              tr(`файлов: ${rel.assets.length}`, `${rel.assets.length} files`),
            ]
              .filter(Boolean)
              .join(' · ')}
            onPress={() => setOpen(open === rel.tag ? null : rel.tag)}
            right={
              rel.url ? (
                <Chip label="↗" onPress={() => Linking.openURL(rel.url).catch(() => {})} />
              ) : undefined
            }
          />
          {open === rel.tag &&
            (rel.assets.length === 0 ? (
              <ListRow
                icon={{ ios: 'doc', android: 'description', web: 'description' }}
                iconColor="#8E8E93"
                title={tr('Нет прикреплённых файлов', 'No attached files')}
              />
            ) : (
              rel.assets.map((a) => (
                <ListRow
                  key={a.name}
                  icon={{
                    ios: 'arrow.down.doc.fill',
                    android: 'file_download',
                    web: 'file_download',
                  }}
                  iconColor="#0A84FF"
                  title={a.name}
                  subtitle={[
                    a.size ? formatBytes(a.size) : '',
                    a.downloads ? tr(`скачиваний: ${a.downloads}`, `${a.downloads} downloads`) : '',
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                  right={busy === `${rel.tag}/${a.name}` ? <ActivityIndicator /> : undefined}
                  onPress={
                    busy
                      ? undefined
                      : () =>
                          showSheet(
                            a.name,
                            tr(`Скачать в ${dir.trim()}?`, `Download to ${dir.trim()}?`),
                            [
                              ...(isArchive(a.name)
                                ? [
                                    {
                                      text: tr(
                                        `Скачать и распаковать в ${extractDir(dir.trim(), a.name).split('/').pop()}/`,
                                        `Download and unpack into ${extractDir(dir.trim(), a.name).split('/').pop()}/`,
                                      ),
                                      run: () => download(rel, a.name, true),
                                    },
                                  ]
                                : []),
                              {
                                text: tr('Только скачать', 'Just download'),
                                run: () => download(rel, a.name),
                              },
                            ],
                          )
                  }
                />
              ))
            ))}
        </ListSection>
      ))}
    </Screen>
  );
}

const styles = StyleSheet.create({
  pad: { padding: Spacing.three },
});
