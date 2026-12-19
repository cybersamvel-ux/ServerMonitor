import { Stack, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { Button } from '@/components/button';
import { InfoRow, ListSection } from '@/components/grouped-list';
import { JobLog } from '@/components/job-log';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Chip, confirmAction, ErrorText, Input, notify } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import {
  composeCommandFor,
  deployStateCommand,
  disableDeploy,
  enableDeploy,
  parseDeployState,
  runDeployNow,
  type DeployConfig,
} from '@/lib/git-deploy';
import { COMPOSE_PROJECTS_COMMAND, composeProjects, gitError, projectsIn } from '@/lib/git-forge';
import { when } from '@/lib/history';
import { tr } from '@/lib/i18n';
import type { JobProgress } from '@/lib/jobs';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { useBusyState, useTaskState } from '@/lib/refresh-tracker';

const parseP = (r: { stdout: string }) => composeProjects(r.stdout);

const EVERY: DeployConfig['every'][] = [1, 5, 15, 60];

/** Autodeploy for one repository: check on a schedule, pull, run a command. */
export default function GitDeployScreen() {
  const { id, path, compose } = useLocalSearchParams<{
    id: string;
    path: string;
    compose?: string;
  }>();
  const theme = useTheme();
  const q = useShellQuery(
    id,
    path ? deployStateCommand(path) : null,
    (r) => parseDeployState(r.stdout),
    {
      root: true,
    },
  );
  const [every, setEvery] = useState<DeployConfig['every'] | null>(null);
  const [command, setCommand] = useState<string | null>(null);
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');
  const [job, setJob] = useTaskState<JobProgress | null>('job', null);

  const projects = useShellQuery(id, COMPOSE_PROJECTS_COMMAND, parseP, { root: true });
  const composeCmd = composeCommandFor(path ? projectsIn(path, projects.data ?? []) : []);

  const st = q.data;
  const curEvery = every ?? ((st?.every as DeployConfig['every']) || 5);
  const curCmd = command ?? (st?.enabled ? st.command : compose === '1' ? composeCmd : '');
  const changed = !!st?.enabled && (curEvery !== st.every || curCmd.trim() !== st.command);

  const server = () => (id ? getServer(id) : undefined);

  const save = async () => {
    const s = server();
    if (!s || !path) return;
    setBusy('save');
    try {
      await enableDeploy(s, path, { every: curEvery, command: curCmd });
      setEvery(null);
      setCommand(null);
      q.refresh();
    } catch (e) {
      notify(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const off = async () => {
    const s = server();
    if (!s || !path) return;
    if (
      !(await confirmAction(
        tr('Выключить автодеплой?', 'Turn autodeploy off?'),
        tr(
          'Задача cron и скрипт удалятся, журнал останется.',
          'The cron job and the script are removed; the log stays.',
        ),
        tr('Выключить', 'Turn off'),
      ))
    )
      return;
    setBusy('off');
    try {
      await disableDeploy(s, path);
      q.refresh();
    } catch (e) {
      notify(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const now = async (force: boolean) => {
    const s = server();
    if (!s || !path) return;
    setBusy(force ? 'force' : 'now');
    setJob(null);
    try {
      await runDeployNow(s, path, force, setJob);
    } catch (e) {
      notify(tr('Деплой не удался', 'Deploy failed'), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
      q.refresh();
    }
  };

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <Stack.Screen options={{ title: tr('Автодеплой', 'Autodeploy') }} />
      <ErrorText error={q.error} />
      {q.loading && !st && <ScreenSkeleton sections={[3, 4]} />}
      {st && (
        <>
          <ListSection
            footer={tr(
              'Сервер сам проверяет репозиторий по расписанию (cron от root). Если в удалённой ветке есть новые коммиты — делает git pull и выполняет команду в папке репозитория. Порты открывать не нужно.',
              'The server checks the repository on a schedule (root cron). When the remote branch has new commits it runs git pull and the command in the repository folder. No ports need to be opened.',
            )}>
            <InfoRow label={tr('Репозиторий', 'Repository')} value={path ?? ''} mono />
            <InfoRow
              label={tr('Статус', 'Status')}
              value={
                st.enabled
                  ? tr(`включён, каждые ${st.every} мин`, `on, every ${st.every} min`)
                  : tr('выключен', 'off')
              }
            />
            {!!st.error && (
              <InfoRow
                label={tr('Проверка не удаётся', 'The check fails')}
                value={gitError(st.error) || st.error}
              />
            )}
            {st.last && (
              <InfoRow
                label={tr('Последний деплой', 'Last deploy')}
                value={`${st.last.ok ? '✓' : '✗'} ${when(st.last.time)} · ${st.last.from} → ${st.last.to}`}
              />
            )}
          </ListSection>

          <ListSection header={tr('Как часто проверять', 'Check every')}>
            <View style={[styles.pad, styles.row]}>
              {EVERY.map((m) => (
                <Chip
                  key={m}
                  label={m === 60 ? tr('1 час', '1 hour') : tr(`${m} мин`, `${m} min`)}
                  active={curEvery === m}
                  onPress={() => setEvery(m)}
                />
              ))}
            </View>
          </ListSection>

          <ListSection
            header={tr('Команда после pull', 'Command after pull')}
            footer={tr(
              'Одна строка, выполняется от root в папке репозитория. Пусто — только git pull.',
              'One line, run as root in the repository folder. Empty — git pull only.',
            )}>
            <View style={styles.pad}>
              <Input
                value={curCmd}
                onChangeText={setCommand}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder={tr(
                  'напр. docker compose up -d --build',
                  'e.g. docker compose up -d --build',
                )}
              />
              <View style={styles.row}>
                <Chip label="docker compose up" onPress={() => setCommand(composeCmd)} />
                <Chip
                  label="npm ci && npm run build"
                  onPress={() => setCommand('npm ci && npm run build')}
                />
              </View>
            </View>
          </ListSection>

          <View style={styles.buttons}>
            {(!st.enabled || changed) && (
              <Button
                title={
                  st.enabled
                    ? tr('Сохранить', 'Save')
                    : tr('Включить автодеплой', 'Turn autodeploy on')
                }
                loading={busy === 'save'}
                disabled={!!busy}
                onPress={save}
              />
            )}
            {st.enabled && (
              <>
                <Button
                  title={tr('Проверить и задеплоить сейчас', 'Check and deploy now')}
                  variant="secondary"
                  loading={busy === 'now'}
                  disabled={!!busy}
                  onPress={() => now(false)}
                />
                <Button
                  title={tr('Выполнить команду без изменений', 'Run the command anyway')}
                  variant="secondary"
                  loading={busy === 'force'}
                  disabled={!!busy}
                  onPress={() => now(true)}
                />
                <Button
                  title={tr('Выключить', 'Turn off')}
                  variant="danger"
                  loading={busy === 'off'}
                  disabled={!!busy}
                  onPress={off}
                />
              </>
            )}
          </View>

          {(busy === 'now' || busy === 'force' || job) && (
            <JobLog
              title={busy ? tr('Деплой…', 'Deploying…') : tr('Готово', 'Done')}
              job={job}
              running={busy === 'now' || busy === 'force'}
            />
          )}

          <ListSection header={tr('Журнал', 'Log')}>
            <View style={styles.pad}>
              {st.log.length === 0 ? (
                <ThemedText type="small" themeColor="textSecondary">
                  {tr('Деплоев ещё не было', 'No deploys yet')}
                </ThemedText>
              ) : (
                <Text selectable style={[styles.log, { color: theme.text }]}>
                  {st.log.slice(-60).join('\n')}
                </Text>
              )}
            </View>
          </ListSection>
        </>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  pad: { padding: Spacing.three, gap: Spacing.two },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  buttons: { gap: Spacing.two },
  log: { fontFamily: 'Menlo', fontSize: 11, lineHeight: 15 },
});
