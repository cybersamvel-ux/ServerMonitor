import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useMemo, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { JobLog } from '@/components/job-log';
import { Screen } from '@/components/screen';
import { Chip, ErrorText, Input, notify } from '@/components/ui';
import { SkeletonSection } from '@/components/skeleton';
import { Spacing } from '@/constants/theme';
import {
  cloneRepo,
  cloneTarget,
  FORGE_NAME,
  parseRemoteRepos,
  remoteReposCommand,
  type Forge,
} from '@/lib/git-forge';
import { when } from '@/lib/history';
import { tr } from '@/lib/i18n';
import type { JobProgress } from '@/lib/jobs';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { useBusyState, useTaskState } from '@/lib/refresh-tracker';

const DIRS = ['/opt', '/srv', '/var/www'];

/** Clone a repository: pick one from the account, or paste a URL. */
export default function GitCloneScreen() {
  const { id, forge, host } = useLocalSearchParams<{ id: string; forge?: Forge; host?: string }>();
  const list = useShellQuery(
    id,
    forge && host ? remoteReposCommand(forge, host) : null,
    (r) => parseRemoteRepos(forge!, r.stdout),
    { root: true },
  );
  const [filter, setFilter] = useState('');
  const [source, setSource] = useState('');
  const [dir, setDir] = useState('/opt');
  const [target, setTarget] = useState('');
  const [branch, setBranch] = useState('');
  const [busy, setBusy] = useBusyState(false, 'busy');
  const [job, setJob] = useTaskState<JobProgress | null>('job', null);
  const [done, setDone] = useState<{ path: string; compose: boolean } | null>(null);

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return (list.data ?? []).filter(
      (r) => !q || r.path.toLowerCase().includes(q) || r.description.toLowerCase().includes(q),
    );
  }, [list.data, filter]);

  const dest = target.trim() || (source.trim() ? cloneTarget(dir, source.trim()) : '');

  const clone = async () => {
    const s = id ? getServer(id) : undefined;
    if (!s) return;
    setBusy(true);
    setJob(null);
    setDone(null);
    try {
      const r = await cloneRepo(
        s,
        { forge, host, source, target: dest, branch: branch.trim() || undefined },
        setJob,
      );
      setDone({ path: dest, compose: r.compose });
    } catch (e) {
      notify(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen refreshing={list.loading && !!list.data} onRefresh={list.refresh}>
      <Stack.Screen options={{ title: tr('Клонировать', 'Clone') }} />
      <ListSection
        header={tr('Что клонировать', 'What to clone')}
        footer={
          forge
            ? tr(
                'Выберите репозиторий из списка ниже или вставьте ссылку.',
                'Pick a repository from the list below or paste a URL.',
              )
            : tr(
                'Ссылка https:// или git@… Для приватных репозиториев сначала войдите в GitHub или GitLab.',
                'An https:// or git@… URL. For private repositories log in to GitHub or GitLab first.',
              )
        }>
        <View style={styles.pad}>
          <Input
            value={source}
            onChangeText={(v) => {
              setSource(v.trim());
              setTarget('');
            }}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder={
              forge
                ? tr('владелец/имя или ссылка', 'owner/name or URL')
                : 'https://github.com/owner/repo.git'
            }
          />
          <View style={styles.row}>
            {DIRS.map((d) => (
              <Chip
                key={d}
                label={d}
                active={dir === d && !target}
                onPress={() => {
                  setDir(d);
                  setTarget('');
                }}
              />
            ))}
          </View>
          <Input
            value={dest}
            onChangeText={setTarget}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder={tr('Папка на сервере', 'Folder on the server')}
          />
          <Input
            value={branch}
            onChangeText={setBranch}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder={tr('Ветка (необязательно)', 'Branch (optional)')}
          />
          <Button
            title={tr('Клонировать', 'Clone')}
            loading={busy}
            disabled={busy || !source.trim() || !dest}
            onPress={clone}
          />
        </View>
      </ListSection>

      {(busy || job) && <JobLog title={tr('Клонирование…', 'Cloning…')} job={job} running={busy} />}

      {done && (
        <ListSection header={tr('Готово', 'Done')}>
          <ListRow
            icon={{ ios: 'arrow.triangle.branch', android: 'fork_right', web: 'fork_right' }}
            iconColor="#34C759"
            title={done.path}
            subtitle={
              done.compose
                ? tr(
                    'Есть docker-compose — можно запустить из репозитория',
                    'Has docker-compose — start it from the repository',
                  )
                : undefined
            }
            onPress={() =>
              router.replace({ pathname: '/server/[id]/git-repo', params: { id, path: done.path } })
            }
            chevron
          />
        </ListSection>
      )}

      {forge && host && (
        <ListSection
          header={`${FORGE_NAME[forge]} · ${host}`}
          footer={
            shown.length > 100
              ? tr(
                  `Показаны 100 из ${shown.length}, остальные найдёт фильтр.`,
                  `100 of ${shown.length} are shown, the filter finds the rest.`,
                )
              : undefined
          }>
          <View style={styles.pad}>
            <Input
              value={filter}
              onChangeText={setFilter}
              placeholder={tr('Фильтр', 'Filter')}
              autoCapitalize="none"
            />
          </View>
          <ErrorText error={list.error} />
          {list.loading && !list.data && <SkeletonSection rows={5} header={false} />}
          {list.data && shown.length === 0 && (
            <ListRow
              icon={{ ios: 'tray', android: 'inbox', web: 'inbox' }}
              iconColor="#8E8E93"
              title={tr('Репозиториев не нашлось', 'No repositories found')}
            />
          )}
          {shown.slice(0, 100).map((r) => (
            <ListRow
              key={r.path}
              icon={
                r.private
                  ? { ios: 'lock.fill', android: 'lock', web: 'lock' }
                  : { ios: 'book.closed.fill', android: 'book', web: 'book' }
              }
              iconColor={r.private ? '#FF9500' : '#0A84FF'}
              title={r.path}
              subtitle={[r.description, r.updated ? when(r.updated / 1000) : '']
                .filter(Boolean)
                .join('\n')}
              onPress={() => {
                setSource(r.path);
                setTarget('');
              }}
              right={source === r.path ? <Chip label="✓" active /> : undefined}
            />
          ))}
        </ListSection>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  pad: { padding: Spacing.three, gap: Spacing.two },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
});
