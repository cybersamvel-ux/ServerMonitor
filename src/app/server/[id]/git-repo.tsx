import { router, Stack, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useMemo, useRef } from 'react';
import { ActivityIndicator, Linking, StyleSheet, View } from 'react-native';

import { InfoRow, ListRow, ListSection } from '@/components/grouped-list';
import { JobLog } from '@/components/job-log';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Chip, confirmAction, ErrorText, notify } from '@/components/ui';
import { ScreenSkeleton, skeletonRows } from '@/components/skeleton';
import { Spacing } from '@/constants/theme';
import { showSheet } from '@/lib/action-sheet';
import {
  FORGE_NAME,
  forgeInfoCommand,
  GIT_STATUS_COMMAND,
  parseForgeInfo,
  parseGitStatus,
  parseRemote,
  parseRepoDetails,
  repoAction,
  repoDetailsCommand,
  rerunCi,
  type RepoAction,
} from '@/lib/git-forge';
import {
  deployKeyStateCommand,
  deployStateCommand,
  parseDeployState,
  parseKeyState,
  setupDeployKey,
} from '@/lib/git-deploy';
import { when } from '@/lib/history';
import { tr } from '@/lib/i18n';
import type { JobProgress } from '@/lib/jobs';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { useBusyState, useTaskState } from '@/lib/refresh-tracker';

const CI_COLOR = { ok: '#34C759', fail: '#FF3B30', running: '#0A84FF', other: '#8E8E93' };

/** One repository on the server: status, pull, branches, log, CI and PRs. */
export default function GitRepoScreen() {
  const { id, path } = useLocalSearchParams<{ id: string; path: string }>();
  const q = useShellQuery(
    id,
    path ? repoDetailsCommand(path) : null,
    (r) => parseRepoDetails(r.stdout),
    {
      root: true,
    },
  );
  const st = useShellQuery(id, GIT_STATUS_COMMAND, (r) => parseGitStatus(r.stdout), { root: true });
  const remote = useMemo(() => {
    if (!q.data?.repo.remote || !st.data) return null;
    return parseRemote(q.data.repo.remote, {
      github: st.data.github.accounts.map((a) => a.host),
      gitlab: st.data.gitlab.accounts.map((a) => a.host),
    });
  }, [q.data, st.data]);
  const loggedIn =
    !!remote && !!st.data?.[remote.forge].accounts.some((a) => a.host === remote.host && a.user);
  const info = useShellQuery(
    id,
    remote && loggedIn ? forgeInfoCommand(remote) : null,
    (r) => parseForgeInfo(remote!.forge, r.stdout),
    { root: true },
  );
  const [busy, setBusy] = useBusyState<RepoAction['kind'] | null>(null, 'busy');
  const [job, setJob] = useTaskState<JobProgress | null>('job', null);

  const run = async (a: RepoAction) => {
    const s = id ? getServer(id) : undefined;
    if (!s || !path) return;
    setBusy(a.kind);
    setJob(null);
    try {
      await repoAction(s, path, a, setJob);
      q.refresh();
    } catch (e) {
      notify(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const pull = async () => {
    const r = q.data?.repo;
    if (r?.dirty) {
      notify(
        tr('Есть локальные изменения', 'There are local changes'),
        tr(
          'Сначала отложите их (кнопка «Отложить изменения») — потом подтяните и при желании верните.',
          'Stash them first (“Stash changes”) — then pull and restore them if you want.',
        ),
      );
      return;
    }
    await run({ kind: 'pull' });
  };

  const switchBranch = () => {
    const d = q.data;
    if (!d) return;
    if (d.repo.dirty) {
      notify(
        tr('Есть локальные изменения', 'There are local changes'),
        tr('Отложите их, прежде чем менять ветку.', 'Stash them before switching branches.'),
      );
      return;
    }
    const local = d.branches.filter((b) => !b.remote && !b.current);
    const remoteOnly = d.branches.filter(
      (b) => b.remote && !d.branches.some((x) => !x.remote && b.name.endsWith(`/${x.name}`)),
    );
    showSheet(
      tr('Сменить ветку', 'Switch branch'),
      tr(`Сейчас: ${d.repo.branch}`, `Now: ${d.repo.branch}`),
      [...local, ...remoteOnly].slice(0, 20).map((b) => ({
        text: b.name,
        run: () => run({ kind: 'switch', branch: b.name }),
      })),
    );
  };

  const stash = async () => {
    if (
      !(await confirmAction(
        tr('Отложить изменения?', 'Stash changes?'),
        tr(
          'Локальные изменения уберутся в git stash — их можно вернуть кнопкой «Вернуть изменения».',
          'Local changes go to git stash — bring them back with “Restore changes”.',
        ),
        tr('Отложить', 'Stash'),
        false,
      ))
    )
      return;
    await run({ kind: 'stash' });
  };

  const composeUp = async () => {
    if (
      !(await confirmAction(
        tr('Пересобрать и запустить?', 'Rebuild and start?'),
        tr(
          'docker compose up -d --build в папке репозитория: изменившиеся сервисы пересоберутся и перезапустятся.',
          'docker compose up -d --build in the repository folder: changed services are rebuilt and restarted.',
        ),
        tr('Запустить', 'Start'),
        false,
      ))
    )
      return;
    await run({ kind: 'compose-up' });
  };

  const deploy = useShellQuery(
    id,
    path ? deployStateCommand(path) : null,
    (r) => parseDeployState(r.stdout),
    {
      root: true,
    },
  );
  const key = useShellQuery(
    id,
    path ? deployKeyStateCommand(path) : null,
    (r) => parseKeyState(r.stdout),
    {
      root: true,
    },
  );
  const [keyBusy, setKeyBusy] = useBusyState(false, 'keyBusy');
  // Back from the autodeploy screen: show its new state.
  const seen = useRef(false);
  const refreshDeploy = deploy.refresh;
  useFocusEffect(
    useCallback(() => {
      if (seen.current) refreshDeploy();
      seen.current = true;
    }, [refreshDeploy]),
  );

  const addKey = () => {
    const s = id ? getServer(id) : undefined;
    if (!s || !path || !remote) return;
    const go = async (write: boolean) => {
      setKeyBusy(true);
      setJob(null);
      try {
        await setupDeployKey(s, path, remote, write, setJob);
        key.refresh();
        q.refresh();
      } catch (e) {
        notify(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
      } finally {
        setKeyBusy(false);
      }
    };
    showSheet(
      tr('Ключ развёртывания', 'Deploy key'),
      tr(
        `На сервере создастся SSH-ключ только для этого репозитория и добавится в ${FORGE_NAME[remote.forge]}. Дальше git тянет репозиторий по ключу, а не по вашему токену. Нужны права администратора репозитория.`,
        `An SSH key just for this repository is created on the server and added to ${FORGE_NAME[remote.forge]}. Git then pulls with the key instead of your token. Repository admin rights are needed.`,
      ),
      [
        {
          text: tr('Только чтение (рекомендуется)', 'Read-only (recommended)'),
          run: () => go(false),
        },
        { text: tr('Чтение и запись', 'Read and write'), run: () => go(true) },
      ],
    );
  };

  const rerun = async (runId: string) => {
    const s = id ? getServer(id) : undefined;
    if (!s || !remote) return;
    try {
      await rerunCi(s, remote, runId);
      setTimeout(info.refresh, 3000);
    } catch (e) {
      notify(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
    }
  };

  const d = q.data;
  const r = d?.repo;

  return (
    <Screen
      refreshing={q.loading && !!q.data}
      onRefresh={() => {
        q.refresh();
        info.refresh();
        deploy.refresh();
        key.refresh();
      }}>
      <Stack.Screen options={{ title: path?.split('/').pop() ?? 'git' }} />
      <ErrorText error={q.error} />
      {q.loading && !q.data && <ScreenSkeleton card={110} sections={[4, 3]} />}
      {d === null && (
        <ThemedText themeColor="textSecondary">
          {tr('Это не git-репозиторий', 'Not a git repository')}
        </ThemedText>
      )}

      {r && d && (
        <>
          <ListSection>
            <InfoRow label={tr('Папка', 'Folder')} value={r.path} mono />
            <InfoRow label={tr('Ветка', 'Branch')} value={r.branch} />
            {!!r.remote && <InfoRow label="origin" value={r.remote} mono />}
            <InfoRow
              label={tr('Статус', 'Status')}
              value={
                !r.hasUpstream
                  ? tr('нет связи с удалённой веткой', 'no upstream branch')
                  : r.behind || r.ahead
                    ? [
                        r.behind ? tr(`отстаёт на ${r.behind}`, `${r.behind} behind`) : '',
                        r.ahead ? tr(`впереди на ${r.ahead}`, `${r.ahead} ahead`) : '',
                      ]
                        .filter(Boolean)
                        .join(', ')
                    : tr('актуально (на момент проверки)', 'up to date (as of last fetch)')
              }
            />
            {r.dirty > 0 && (
              <InfoRow label={tr('Изменено файлов', 'Changed files')} value={String(r.dirty)} />
            )}
          </ListSection>

          <View style={styles.row}>
            <Chip
              label={tr('Проверить обновления', 'Fetch')}
              disabled={!!busy}
              onPress={() => run({ kind: 'fetch' })}
            />
            <Chip
              label={tr(
                `Подтянуть${r.behind ? ` (${r.behind})` : ''}`,
                `Pull${r.behind ? ` (${r.behind})` : ''}`,
              )}
              tone="accent"
              disabled={!!busy}
              onPress={pull}
            />
            <Chip
              label={tr('Сменить ветку', 'Switch branch')}
              disabled={!!busy}
              onPress={switchBranch}
            />
            {r.dirty > 0 && (
              <Chip
                label={tr('Отложить изменения', 'Stash changes')}
                disabled={!!busy}
                onPress={stash}
              />
            )}
            {d.stashes > 0 && (
              <Chip
                label={tr(`Вернуть изменения (${d.stashes})`, `Restore changes (${d.stashes})`)}
                disabled={!!busy}
                onPress={() => run({ kind: 'stash-pop' })}
              />
            )}
            {r.compose && (
              <Chip
                label={tr('docker compose up', 'docker compose up')}
                disabled={!!busy}
                onPress={composeUp}
              />
            )}
            <Chip
              label={tr('Файлы', 'Files')}
              onPress={() =>
                router.push({ pathname: '/server/[id]/files', params: { id, path: r.path } })
              }
            />
          </View>

          {(busy || job) && !keyBusy && (
            <JobLog
              title={busy ? tr('Выполняю…', 'Running…') : tr('Готово', 'Done')}
              job={job}
              running={!!busy}
            />
          )}

          {d.changes.length > 0 && (
            <ListSection header={tr('Изменения', 'Changes')}>
              {d.changes.slice(0, 50).map((c) => (
                <ListRow
                  key={c.file}
                  icon={{
                    ios: 'doc.badge.ellipsis',
                    android: 'edit_document',
                    web: 'edit_document',
                  }}
                  iconColor={
                    c.code === '??' ? '#8E8E93' : c.code.includes('D') ? '#FF3B30' : '#FF9500'
                  }
                  title={c.file}
                  subtitle={
                    c.code === '??'
                      ? tr('новый файл', 'new file')
                      : c.code.includes('D')
                        ? tr('удалён', 'deleted')
                        : tr('изменён', 'modified')
                  }
                />
              ))}
            </ListSection>
          )}

          <ListSection
            header={tr('Развёртывание', 'Deployment')}
            footer={
              remote && !loggedIn
                ? tr(
                    `Ключ развёртывания и релизы доступны после входа в ${FORGE_NAME[remote.forge]}.`,
                    `Deploy key and releases are available after logging in to ${FORGE_NAME[remote.forge]}.`,
                  )
                : undefined
            }>
            <ListRow
              icon={{ ios: 'arrow.triangle.2.circlepath', android: 'autorenew', web: 'autorenew' }}
              iconColor={deploy.data?.enabled ? '#34C759' : '#8E8E93'}
              title={tr('Автодеплой', 'Autodeploy')}
              subtitle={
                deploy.data?.enabled
                  ? [
                      tr(`каждые ${deploy.data.every} мин`, `every ${deploy.data.every} min`),
                      deploy.data.last
                        ? `${deploy.data.last.ok ? '✓' : '✗'} ${when(deploy.data.last.time)}`
                        : '',
                    ]
                      .filter(Boolean)
                      .join(' · ')
                  : tr('pull и команда при новых коммитах', 'pull and a command on new commits')
              }
              onPress={() =>
                router.push({
                  pathname: '/server/[id]/git-deploy',
                  params: { id, path: r.path, compose: r.compose ? '1' : '0' },
                })
              }
              chevron
            />
            {remote && loggedIn && (
              <ListRow
                icon={{ ios: 'key.fill', android: 'key', web: 'key' }}
                iconColor={key.data?.inUse ? '#34C759' : '#FF9500'}
                title={tr('Ключ развёртывания', 'Deploy key')}
                subtitle={
                  key.data?.inUse
                    ? tr(
                        'репозиторий тянется по своему SSH-ключу',
                        'the repository pulls with its own SSH key',
                      )
                    : tr(
                        'SSH-ключ только для этого репозитория',
                        'an SSH key just for this repository',
                      )
                }
                right={keyBusy ? <ActivityIndicator /> : undefined}
                onPress={keyBusy || busy ? undefined : addKey}
                chevron={!key.data?.inUse}
              />
            )}
            {remote && loggedIn && (
              <ListRow
                icon={{ ios: 'shippingbox.fill', android: 'inventory_2', web: 'inventory_2' }}
                iconColor="#AF52DE"
                title={tr('Релизы', 'Releases')}
                subtitle={tr(
                  'Список и скачивание файлов на сервер',
                  'List and download files to the server',
                )}
                onPress={() =>
                  router.push({
                    pathname: '/server/[id]/git-releases',
                    params: {
                      id,
                      forge: remote.forge,
                      host: remote.host,
                      slug: remote.slug,
                      path: r.path,
                    },
                  })
                }
                chevron
              />
            )}
          </ListSection>
          {keyBusy && <JobLog title={tr('Ключ развёртывания…', 'Deploy key…')} job={job} running />}

          {remote && !loggedIn && st.data && (
            <ListSection
              footer={tr(
                `Войдите в ${FORGE_NAME[remote.forge]} (${remote.host}), чтобы видеть CI и ${remote.forge === 'github' ? 'pull request' : 'merge request'}.`,
                `Log in to ${FORGE_NAME[remote.forge]} (${remote.host}) to see CI and ${remote.forge === 'github' ? 'pull requests' : 'merge requests'}.`,
              )}>
              <ListRow
                icon={{ ios: 'key.fill', android: 'key', web: 'key' }}
                iconColor="#0A84FF"
                title={tr(
                  `Войти в ${FORGE_NAME[remote.forge]}`,
                  `Log in to ${FORGE_NAME[remote.forge]}`,
                )}
                onPress={() =>
                  router.push({
                    pathname: '/server/[id]/git-login',
                    params: { id, forge: remote.forge },
                  })
                }
                chevron
              />
            </ListSection>
          )}

          {remote && loggedIn && (
            <>
              <ListSection header={remote.forge === 'github' ? 'GitHub Actions' : 'GitLab CI'}>
                {info.loading && !info.data && skeletonRows(3)}
                <ErrorText error={info.error} />
                {typeof info.data?.runs === 'string' && (
                  <ListRow
                    icon={{ ios: 'info.circle', android: 'info', web: 'info' }}
                    iconColor="#8E8E93"
                    title={info.data.runs}
                  />
                )}
                {Array.isArray(info.data?.runs) &&
                  (info.data.runs.length === 0 ? (
                    <ListRow
                      icon={{ ios: 'info.circle', android: 'info', web: 'info' }}
                      iconColor="#8E8E93"
                      title={tr('Запусков нет', 'No runs')}
                    />
                  ) : (
                    info.data.runs.map((c) => (
                      <ListRow
                        key={c.id}
                        icon={
                          c.status === 'ok'
                            ? {
                                ios: 'checkmark.circle.fill',
                                android: 'check_circle',
                                web: 'check_circle',
                              }
                            : c.status === 'fail'
                              ? { ios: 'xmark.circle.fill', android: 'cancel', web: 'cancel' }
                              : { ios: 'clock.fill', android: 'schedule', web: 'schedule' }
                        }
                        iconColor={CI_COLOR[c.status]}
                        title={c.title || c.id}
                        subtitle={[c.branch, c.label, c.time ? when(c.time / 1000) : '']
                          .filter(Boolean)
                          .join(' · ')}
                        onPress={() =>
                          showSheet(c.title || c.id, c.label, [
                            ...(c.status === 'fail'
                              ? [
                                  {
                                    text: tr('Перезапустить упавшее', 'Re-run failed'),
                                    run: () => rerun(c.id),
                                  },
                                ]
                              : []),
                            ...(c.url
                              ? [
                                  {
                                    text: tr('Открыть в браузере', 'Open in the browser'),
                                    run: () => Linking.openURL(c.url).catch(() => {}),
                                  },
                                ]
                              : []),
                          ])
                        }
                      />
                    ))
                  ))}
              </ListSection>

              <ListSection header={remote.forge === 'github' ? 'Pull requests' : 'Merge requests'}>
                {typeof info.data?.prs === 'string' && (
                  <ListRow
                    icon={{ ios: 'info.circle', android: 'info', web: 'info' }}
                    iconColor="#8E8E93"
                    title={info.data.prs}
                  />
                )}
                {Array.isArray(info.data?.prs) &&
                  (info.data.prs.length === 0 ? (
                    <ListRow
                      icon={{ ios: 'info.circle', android: 'info', web: 'info' }}
                      iconColor="#8E8E93"
                      title={tr('Открытых нет', 'None open')}
                    />
                  ) : (
                    info.data.prs.map((p) => (
                      <ListRow
                        key={p.id}
                        icon={{
                          ios: 'arrow.triangle.pull',
                          android: 'call_merge',
                          web: 'call_merge',
                        }}
                        iconColor={p.draft ? '#8E8E93' : '#34C759'}
                        title={`#${p.id} ${p.title}`}
                        subtitle={[p.author, p.branch, p.draft ? tr('черновик', 'draft') : '']
                          .filter(Boolean)
                          .join(' · ')}
                        onPress={p.url ? () => Linking.openURL(p.url).catch(() => {}) : undefined}
                      />
                    ))
                  ))}
              </ListSection>
            </>
          )}

          <ListSection header={tr('История', 'History')}>
            {d.log.map((c) => (
              <ListRow
                key={c.hash}
                icon={{ ios: 'smallcircle.filled.circle', android: 'commit', web: 'commit' }}
                iconColor="#8E8E93"
                title={c.subject}
                subtitle={`${c.hash} · ${c.author} · ${when(c.time)}`}
              />
            ))}
          </ListSection>
        </>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  pad: { padding: Spacing.three },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
});
