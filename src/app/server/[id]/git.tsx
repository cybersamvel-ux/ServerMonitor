import { router, Stack, useFocusEffect, useLocalSearchParams } from 'expo-router';
import type { SymbolViewProps } from 'expo-symbols';
import { useCallback, useRef } from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { JobLog } from '@/components/job-log';
import { Screen } from '@/components/screen';
import { Chip, confirmAction, ErrorText, notify } from '@/components/ui';
import { ScreenSkeleton, SkeletonSection } from '@/components/skeleton';
import { Spacing } from '@/constants/theme';
import {
  FORGE_CLI,
  FORGE_NAME,
  forgeLogout,
  GIT_STATUS_COMMAND,
  installForge,
  installGit,
  uninstallForge,
  LOCAL_REPOS_COMMAND,
  parseGitStatus,
  parseLocalRepos,
  SEARCH_DIRS,
  type Forge,
} from '@/lib/git-forge';
import { when } from '@/lib/history';
import { showSheet } from '@/lib/action-sheet';
import { tr } from '@/lib/i18n';
import type { JobProgress } from '@/lib/jobs';
import { useServerPlatform } from '@/lib/platform';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { useBusyState, useTaskState } from '@/lib/refresh-tracker';

const parseStatus = (r: { stdout: string }) => parseGitStatus(r.stdout);
const parseRepos = (r: { stdout: string }) => parseLocalRepos(r.stdout);

const ICON: Record<Forge, SymbolViewProps['name']> = {
  github: { ios: 'chevron.left.forwardslash.chevron.right', android: 'code', web: 'code' },
  gitlab: { ios: 'flame.fill', android: 'local_fire_department', web: 'local_fire_department' },
};
const COLOR: Record<Forge, string> = { github: '#24292F', gitlab: '#FC6D26' };

/** GitHub / GitLab accounts on the server and git repositories found on it. */
export default function GitScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const platform = useServerPlatform(id);
  const st = useShellQuery(id, GIT_STATUS_COMMAND, parseStatus, { root: true });
  const repos = useShellQuery(id, LOCAL_REPOS_COMMAND, parseRepos, { root: true });
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');
  const [job, setJob] = useTaskState<JobProgress | null>('job', null);

  const refreshSt = st.refresh;
  const refreshRepos = repos.refresh;
  // Back from another screen: a login or a clone made there must show here.
  const seen = useRef(false);
  useFocusEffect(
    useCallback(() => {
      if (seen.current) {
        refreshSt();
        refreshRepos();
      }
      seen.current = true;
    }, [refreshSt, refreshRepos]),
  );

  const go = (pathname: string, params: Record<string, string> = {}) =>
    router.push({ pathname: pathname as never, params: { id, ...params } });

  const install = async (forge: Forge | 'git') => {
    const s = id ? getServer(id) : undefined;
    if (!s) return;
    setBusy(`install-${forge}`);
    setJob(null);
    try {
      await (forge === 'git'
        ? installGit(s, platform, setJob)
        : installForge(s, platform, forge, setJob));
      st.refresh();
      repos.refresh();
    } catch (e) {
      notify(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const logout = async (forge: Forge, host: string) => {
    const s = id ? getServer(id) : undefined;
    if (!s) return;
    if (
      !(await confirmAction(
        tr('Выйти?', 'Log out?'),
        tr(
          `Сервер забудет токен ${FORGE_NAME[forge]} (${host}). Приватные репозитории перестанут подтягиваться.`,
          `The server forgets the ${FORGE_NAME[forge]} token (${host}). Private repositories will stop pulling.`,
        ),
        tr('Выйти', 'Log out'),
      ))
    )
      return;
    setBusy(`${forge}:${host}`);
    try {
      await forgeLogout(s, forge, host);
      st.refresh();
    } catch (e) {
      notify(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const uninstall = (forge: Forge) => {
    const s = id ? getServer(id) : undefined;
    if (!s) return;
    const cli = FORGE_CLI[forge];
    const go = async (withLogin: boolean) => {
      setBusy(`rm-${forge}`);
      try {
        await uninstallForge(s, forge, withLogin);
        st.refresh();
      } catch (e) {
        notify(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
      } finally {
        setBusy(null);
      }
    };
    showSheet(
      tr(`Удалить ${cli}?`, `Remove ${cli}?`),
      tr(
        `Склонированные репозитории и git останутся. Но приватные из ${FORGE_NAME[forge]} перестанут обновляться по токену, автодеплой тоже. Репозитории с ключом развёртывания продолжат работать.`,
        `Cloned repositories and git itself stay. But private ones from ${FORGE_NAME[forge]} stop updating with the token, autodeploy too. Repositories with a deploy key keep working.`,
      ),
      [
        {
          text: tr(`Удалить ${cli} и выйти из аккаунтов`, `Remove ${cli} and log out`),
          destructive: true,
          run: () => go(true),
        },
        { text: tr(`Удалить только ${cli}`, `Remove only ${cli}`), run: () => go(false) },
      ],
    );
  };

  const forgeSection = (forge: Forge) => {
    const f = st.data?.[forge];
    if (!f) return null;
    return (
      <ListSection
        key={forge}
        header={FORGE_NAME[forge]}
        footer={
          f.installed
            ? tr(
                `${FORGE_CLI[forge]} ${f.version}. Вход по токену — git на сервере тоже получает доступ к приватным репозиториям.`,
                `${FORGE_CLI[forge]} ${f.version}. Token login — git on the server gets access to private repositories too.`,
              )
            : tr(
                `Поставлю ${FORGE_CLI[forge]} из пакетов системы или официальный релиз (с проверкой контрольной суммы).`,
                `${FORGE_CLI[forge]} is installed from system packages or the official release (checksum verified).`,
              )
        }>
        {!f.installed ? (
          <ListRow
            icon={ICON[forge]}
            iconColor={COLOR[forge]}
            title={tr(`Установить ${FORGE_CLI[forge]}`, `Install ${FORGE_CLI[forge]}`)}
            onPress={busy ? undefined : () => install(forge)}
            right={busy === `install-${forge}` ? <ActivityIndicator /> : undefined}
            chevron
          />
        ) : (
          <>
            {f.accounts.map((a) => (
              <ListRow
                key={a.host}
                icon={{
                  ios: 'person.crop.circle.fill',
                  android: 'account_circle',
                  web: 'account_circle',
                }}
                iconColor={a.user ? '#34C759' : '#FF9500'}
                title={
                  a.user ??
                  (a.bad
                    ? tr('Токен не работает', 'The token does not work')
                    : tr('Не удалось проверить', 'Could not check'))
                }
                subtitle={
                  a.user
                    ? a.host
                    : a.bad
                      ? tr(`${a.host} · войти заново`, `${a.host} · log in again`)
                      : tr(`${a.host} не ответил серверу`, `${a.host} did not answer the server`)
                }
                onPress={() =>
                  go(a.bad ? '/server/[id]/git-login' : '/server/[id]/git-clone', {
                    forge,
                    host: a.host,
                  })
                }
                right={
                  busy === `${forge}:${a.host}` ? (
                    <ActivityIndicator />
                  ) : (
                    <Chip
                      label={tr('Выйти', 'Log out')}
                      tone="danger"
                      onPress={() => logout(forge, a.host)}
                    />
                  )
                }
              />
            ))}
            <ListRow
              icon={{ ios: 'key.fill', android: 'key', web: 'key' }}
              iconColor={COLOR[forge]}
              title={
                f.accounts.length
                  ? tr('Войти в другой аккаунт или сервер', 'Log in to another account or server')
                  : tr(`Войти в ${FORGE_NAME[forge]}`, `Log in to ${FORGE_NAME[forge]}`)
              }
              onPress={() => go('/server/[id]/git-login', { forge })}
              chevron
            />
            <ListRow
              icon={{ ios: 'trash', android: 'delete', web: 'delete' }}
              iconColor="#FF3B30"
              title={tr(`Удалить ${FORGE_CLI[forge]}`, `Remove ${FORGE_CLI[forge]}`)}
              titleColor="#FF3B30"
              onPress={busy ? undefined : () => uninstall(forge)}
              right={busy === `rm-${forge}` ? <ActivityIndicator /> : undefined}
            />
          </>
        )}
      </ListSection>
    );
  };

  return (
    <Screen
      refreshing={(st.loading && !!st.data) || (repos.loading && repos.data !== undefined)}
      onRefresh={() => {
        st.refresh();
        repos.refresh();
      }}>
      <Stack.Screen options={{ title: 'GitHub / GitLab' }} />
      <ErrorText error={st.error} />
      {st.loading && !st.data && <ScreenSkeleton sections={[3]} />}
      {busy?.startsWith('install-') && (
        <JobLog title={tr('Установка…', 'Installing…')} job={job} running />
      )}
      {forgeSection('github')}
      {forgeSection('gitlab')}

      <ListSection
        header={tr('Репозитории на сервере', 'Repositories on the server')}
        footer={tr(
          `Ищу в ${SEARCH_DIRS.join(', ')} и папках запущенных проектов Compose. «↓» — сколько коммитов не подтянуто по последней проверке.`,
          `Searching ${SEARCH_DIRS.join(', ')} and the folders of running Compose projects. “↓” is how many commits are not pulled as of the last fetch.`,
        )}>
        <ListRow
          icon={{ ios: 'square.and.arrow.down.fill', android: 'download', web: 'download' }}
          iconColor="#0A84FF"
          title={tr('Клонировать репозиторий', 'Clone a repository')}
          subtitle={tr('Из аккаунта или по ссылке', 'From an account or by URL')}
          onPress={() => go('/server/[id]/git-clone')}
          chevron
        />
        {repos.loading && repos.data === undefined && <SkeletonSection rows={4} header={false} />}
        {repos.error ? (
          <View style={styles.pad}>
            <ErrorText error={repos.error} />
          </View>
        ) : null}
        {repos.data === null && (
          <ListRow
            icon={{ ios: 'exclamationmark.triangle', android: 'warning', web: 'warning' }}
            iconColor="#FF9500"
            title={tr('git не установлен', 'git is not installed')}
            subtitle={tr('Нажмите, чтобы установить', 'Tap to install')}
            right={busy === 'install-git' ? <ActivityIndicator /> : undefined}
            onPress={busy ? undefined : () => install('git')}
          />
        )}
        {repos.data?.map((r) => (
          <ListRow
            key={r.path}
            icon={{ ios: 'arrow.triangle.branch', android: 'fork_right', web: 'fork_right' }}
            iconColor={r.behind ? '#FF9500' : r.dirty ? '#FFCC00' : '#34C759'}
            title={r.path}
            subtitle={[
              `${r.branch === 'HEAD' ? tr('без ветки', 'no branch') : r.branch}${r.behind ? ` · ↓${r.behind}` : ''}${r.ahead ? ` · ↑${r.ahead}` : ''}${r.dirty ? ` · ${tr('изменено', 'changed')} ${r.dirty}` : ''}`,
              r.subject ? `${r.subject}${r.lastCommit ? ` · ${when(r.lastCommit)}` : ''}` : '',
            ]
              .filter(Boolean)
              .join('\n')}
            onPress={() => go('/server/[id]/git-repo', { path: r.path })}
            chevron
          />
        ))}
        {repos.data && repos.data.length === 0 && (
          <ListRow
            icon={{ ios: 'tray', android: 'inbox', web: 'inbox' }}
            iconColor="#8E8E93"
            title={tr('Репозиториев не нашлось', 'No repositories found')}
          />
        )}
      </ListSection>
    </Screen>
  );
}

const styles = StyleSheet.create({
  pad: { padding: Spacing.three },
});
