import * as Haptics from 'expo-haptics';
import { router, useIsFocused, useLocalSearchParams, type Href } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, Platform } from 'react-native';

import {
  BackupForm,
  BackupSheet,
  copiesText,
  lastCopy,
  periodText,
  targetText,
} from '@/components/backup-sheet';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ScreenSkeleton, skeletonRows } from '@/components/skeleton';
import { confirmAction, ErrorText, notify } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { agentAtLeast, useAgentQuery, type AgentVersion } from '@/lib/agent';
import { LOGINS_MIN_AGENT } from '@/lib/alerts';
import {
  addBackup,
  ageText,
  APP_FOLDERS,
  changeBackup,
  copiesCommand,
  copiesProblem,
  cronPeriod,
  DETECT_COMMAND,
  isRepository,
  parseCandidates,
  parseCopies,
  removeBackup,
  splitCron,
  startBackup,
  watchCronJob,
  type BackupCron,
  type BackupStatus,
  type Candidate,
} from '@/lib/backups';
import { tr } from '@/lib/i18n';
import { isWindows, useServerPlatform } from '@/lib/platform';
import { usePrivacy } from '@/lib/privacy';
import { useBusyState } from '@/lib/refresh-tracker';
import { cronText } from '@/lib/schedule';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';

const STATUS = ['backups', 'status'];
const ICON = { ios: 'externaldrive.badge.timemachine', android: 'backup', web: 'backup' } as const;
const short = (s: string, n = 90) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const parse = (r: { stdout: string }) => parseCopies(r.stdout);

export default function BackupsScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const privacy = usePrivacy();
  const focused = useIsFocused();
  const platform = useServerPlatform(id);
  // Everything here is sh: nothing to look for this way on Windows.
  const windows = isWindows(platform);
  const version = useAgentQuery<AgentVersion>(id, ['version']);
  const ok = !windows && agentAtLeast(version.data?.version, LOGINS_MIN_AGENT);
  const status = useAgentQuery<{ now: number; backups: BackupStatus[] }>(
    ok ? id : undefined,
    STATUS,
    {
      root: true,
      pollMs: focused ? 60_000 : 0,
    },
  );
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');
  const [adding, setAdding] = useState<Candidate | null>(null);
  const [opened, setOpened] = useState<string | null>(null);

  const list = status.data?.backups ?? [];
  const now = status.data?.now ?? Math.floor((version.updatedAt ?? 0) / 1000);
  const paths = list.filter((b) => b.target.startsWith('file:')).map((b) => targetText(b.target));
  const copies = useShellQuery(id, paths.length ? copiesCommand(paths, 12) : null, parse, {
    root: true,
    pollMs: focused ? 120_000 : 0,
  });
  const copiesOf = (b: BackupStatus) =>
    copies.data?.find((c) => `file:${c.path}` === b.target) ?? undefined;

  const detect = useShellQuery(id, windows ? null : DETECT_COMMAND, (r) => r.stdout, {
    root: true,
  });
  const cand = detect.data
    ? parseCandidates(
        detect.data,
        list.map((b) => b.target),
      )
    : null;

  const refresh = () => {
    status.refresh();
    copies.refresh();
    detect.refresh();
  };
  const errorOf = (e: unknown) => privacy.text(e instanceof Error ? e.message : String(e));
  const done = () => {
    if (Platform.OS !== 'web')
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    refresh();
  };
  const act = async (key: string, fn: () => Promise<unknown>) => {
    if (busy) return false;
    setBusy(key);
    try {
      await fn();
      done();
      return true;
    } catch (e) {
      notify(tr('Не получилось', 'Didn’t work'), errorOf(e));
      return false;
    } finally {
      setBusy(null);
    }
  };
  const go = (screen: string, params: Record<string, string> = {}) => {
    setOpened(null);
    router.push({
      pathname: `/server/[id]/${screen}`,
      params: { id, ...params },
    } as unknown as Href);
  };

  const needAgent = () =>
    notify(
      tr('Нужен агент', 'The agent is needed'),
      tr(
        `Следит за бэкапами агент ${LOGINS_MIN_AGENT} или новее. Поставьте или обновите его на экране сервера.`,
        `Backups are watched by the agent ${LOGINS_MIN_AGENT} or newer. Install or update it on the server screen.`,
      ),
    );
  const add = (c: Candidate) => (ok ? setAdding(c) : needAgent());

  const remove = async (b: BackupStatus) => {
    const s = getServer(id);
    if (!s || busy) return;
    if (
      !(await confirmAction(
        tr('Больше не следить?', 'Stop watching?'),
        tr(
          `«${b.name}»: уведомлений больше не будет. Сами копии останутся на сервере.`,
          `“${b.name}”: there will be no more alerts. The copies stay on the server.`,
        ),
        tr('Не следить', 'Stop watching'),
      ))
    )
      return;
    if (await act(b.id, () => removeBackup(s, b.id))) setOpened(null);
  };

  const run = async (b: BackupStatus) => {
    const s = getServer(id);
    if (!s || busy) return;
    if (
      !(await confirmAction(
        tr('Сделать бэкап сейчас?', 'Back up now?'),
        tr(
          `Запустится служба ${targetText(b.target)}. Ход работы виден в журнале ниже.`,
          `The service ${targetText(b.target)} starts. Its log below shows the progress.`,
        ),
        tr('Запустить', 'Start'),
        false,
      ))
    )
      return;
    await act(b.id, () => startBackup(s, targetText(b.target)));
  };

  const openCron = async (c: BackupCron) => {
    const s = getServer(id);
    if (!s || busy) return;
    const job = c.user ? splitCron(c.line) : null;
    if (!job || !c.user) {
      if (c.file) go('edit-file', { path: c.file, root: '1' });
      else go('schedule');
      return;
    }
    if (!ok) return needAgent();
    const user = c.user;
    const hours = cronPeriod(job.schedule, now) || 26;
    if (
      !(await confirmAction(
        tr('Следить за этой задачей?', 'Watch this job?'),
        tr(
          `В конец команды добавится отметка об успехе, ${short(privacy.text(job.command), 120)} останется как есть. Если отметки не будет дольше ${ageText(hours * 3600)}, придёт уведомление.`,
          `A success mark is added after the command; ${short(privacy.text(job.command), 120)} stays as it is. If there is no mark for over ${ageText(hours * 3600)}, you get an alert.`,
        ) +
          (/\|/.test(job.command)
            ? tr(
                '\n\nВ команде есть «|»: cron увидит ошибку только последней программы в цепочке. Надёжнее следить ещё и за папкой с копиями.',
                '\n\nThe command has “|”: cron only sees an error of the last program in the chain. Watch the folder with the copies too.',
              )
            : ''),
        tr('Следить', 'Watch'),
        false,
      ))
    )
      return;
    await act(c.line, () => watchCronJob(s, user, c.line, hours));
  };

  if (!version.data && version.loading)
    return (
      <Screen>
        <ScreenSkeleton sections={[3, 3]} />
      </Screen>
    );

  if (windows)
    return (
      <Screen>
        <ListSection
          footer={tr(
            'За бэкапами на Windows приложение пока не следит.',
            'Backups on Windows are not watched yet.',
          )}>
          <ListRow
            icon={ICON}
            iconColor="#8E8E93"
            title={tr('Недоступно на Windows', 'Not available on Windows')}
          />
        </ListSection>
      </Screen>
    );

  const sheet = opened ? list.find((b) => b.id === opened) : undefined;
  const appCopies = cand?.app ?? [];

  return (
    <Screen refreshing={status.loading && !!status.data} onRefresh={refresh}>
      <ErrorText
        error={(version.error ?? status.error) && errorOf(version.error ?? status.error)}
      />
      <ListSection
        header={tr('Под присмотром', 'Watched')}
        footer={
          ok
            ? tr(
                'Агент проверяет каждую минуту, даже когда приложение закрыто. Нет свежей копии дольше срока: придёт уведомление.',
                'The agent checks every minute, even when the app is closed. No fresh copy in time: you get an alert.',
              )
            : undefined
        }>
        {!ok ? (
          <ListRow
            icon={ICON}
            iconColor="#8E8E93"
            title={tr('Нужен агент', 'The agent is needed')}
            subtitle={tr(
              `Следит за бэкапами агент ${LOGINS_MIN_AGENT} или новее. Найденное ниже видно и без него.`,
              `Backups are watched by the agent ${LOGINS_MIN_AGENT} or newer. What is found below shows without it.`,
            )}
          />
        ) : !status.data ? (
          status.loading ? (
            skeletonRows(3)
          ) : (
            <ListRow
              icon={{ ios: 'arrow.clockwise', android: 'refresh', web: 'refresh' }}
              iconColor="#8E8E93"
              title={tr('Не загрузилось, повторить', 'Could not load, try again')}
              onPress={refresh}
            />
          )
        ) : list.length ? (
          list.map((b) => {
            const c = copiesOf(b);
            const last = lastCopy(b, c);
            const age = last ? Math.max(0, now - last) : null;
            const late = age == null || age > b.hours * 3600;
            const problem = c && !isRepository(b.name, b.target) ? copiesProblem(c) : null;
            return (
              <ListRow
                key={b.id}
                icon={ICON}
                iconColor={
                  late
                    ? theme.danger
                    : problem
                      ? theme.warning
                      : b.enabled
                        ? theme.success
                        : '#8E8E93'
                }
                title={b.name}
                titleColor={late ? theme.danger : undefined}
                subtitle={[
                  age == null
                    ? b.detail
                      ? privacy.text(b.detail)
                      : tr('копий ещё не было', 'no copies yet')
                    : tr(`последний ${ageText(age)} назад`, `last ${ageText(age)} ago`),
                  age != null && b.detail ? privacy.text(b.detail) : null,
                  problem,
                  periodText(b.hours),
                  b.enabled ? null : tr('без уведомлений', 'alerts off'),
                ]
                  .filter(Boolean)
                  .join(' · ')}
                right={busy === b.id ? <ActivityIndicator /> : undefined}
                chevron={busy !== b.id}
                onPress={() => setOpened(b.id)}
              />
            );
          })
        ) : (
          <ListRow
            icon={{ ios: 'tray', android: 'inbox', web: 'inbox' }}
            iconColor="#8E8E93"
            title={tr('Пока ничего', 'Nothing yet')}
            subtitle={tr(
              'Выберите из найденного ниже или добавьте своё',
              'Pick from what is found below or add your own',
            )}
          />
        )}
        {ok && (
          <ListRow
            icon={{ ios: 'plus', android: 'add', web: 'add' }}
            iconColor={theme.accent}
            title={tr('Добавить вручную', 'Add by hand')}
            titleColor={theme.accent}
            onPress={() => setAdding({ target: '', name: '', why: '' })}
          />
        )}
      </ListSection>

      {detect.loading && !cand ? (
        <ListSection header={tr('Найдено на сервере', 'Found on the server')}>
          {skeletonRows(3)}
        </ListSection>
      ) : cand ? (
        <ListSection
          header={tr('Найдено на сервере', 'Found on the server')}
          footer={tr(
            'Ищу службы и репозитории restic, Borg и похожих программ, а также обычные папки с копиями.',
            'Looks for services and repositories of restic, Borg and the like, and the usual folders with copies.',
          )}>
          {cand.found.length ? (
            cand.found.map((c) => (
              <ListRow
                key={c.target}
                icon={{ ios: 'plus.circle.fill', android: 'add_circle', web: 'add_circle' }}
                iconColor={theme.accent}
                title={privacy.text(c.name)}
                subtitle={[
                  c.why,
                  c.copies && copiesText(c.copies),
                  c.copies?.last &&
                    tr(
                      `последний ${ageText(Math.max(0, now - c.copies.last))} назад`,
                      `last ${ageText(Math.max(0, now - c.copies.last))} ago`,
                    ),
                ]
                  .filter(Boolean)
                  .join(' · ')}
                onPress={() => add(c)}
              />
            ))
          ) : (
            <ListRow
              icon={{ ios: 'magnifyingglass', android: 'search', web: 'search' }}
              iconColor="#8E8E93"
              title={
                list.length || appCopies.length
                  ? tr('Больше ничего не нашлось', 'Nothing else found')
                  : tr('Бэкапов не нашлось', 'No backups found')
              }
            />
          )}
        </ListSection>
      ) : null}

      {cand && cand.cron.length > 0 && (
        <ListSection
          header={tr('Бэкапы в cron', 'Backups in cron')}
          footer={tr(
            'Нажмите на задачу: приложение допишет в неё отметку об успехе и будет за ней следить. Задачи из системных файлов откроются для правки: допишите в конец «&& touch /путь/отметка» и добавьте этот файл вручную.',
            'Tap a job: the app adds a success mark to it and watches the mark. Jobs from system files open for editing: append “&& touch /path/mark” and add that file by hand.',
          )}>
          {cand.cron.map((c, i) => {
            const job = c.user ? splitCron(c.line) : null;
            return (
              <ListRow
                key={`${i}${c.line}`}
                icon={{ ios: 'clock', android: 'schedule', web: 'schedule' }}
                iconColor="#8E8E93"
                title={short(privacy.text(job ? job.command : c.line))}
                subtitle={
                  job && c.user ? `${cronText(job.schedule)} · ${c.user}` : (c.file ?? c.user)
                }
                right={busy === c.line ? <ActivityIndicator /> : undefined}
                chevron={busy !== c.line}
                onPress={() => void openCron(c)}
              />
            );
          })}
        </ListSection>
      )}

      {appCopies.length > 0 && (
        <ListSection
          header={tr('Сделано в приложении', 'Made in the app')}
          footer={tr(
            'Эти копии лежат на том же сервере. Если сервер пропадёт, пропадут и они: скачивайте важное.',
            'These copies are on the same server. If the server is lost, so are they: download what matters.',
          )}>
          {APP_FOLDERS.map((f) => {
            const c = appCopies.find((x) => x.path === f.path);
            return c ? (
              <ListRow
                key={f.path}
                icon={{ ios: 'archivebox', android: 'inventory_2', web: 'inventory_2' }}
                iconColor="#8E8E93"
                title={f.title}
                subtitle={[
                  copiesText(c),
                  c.last &&
                    tr(
                      `последний ${ageText(Math.max(0, now - c.last))} назад`,
                      `last ${ageText(Math.max(0, now - c.last))} ago`,
                    ),
                ]
                  .filter(Boolean)
                  .join(' · ')}
                chevron
                onPress={() => go(f.screen)}
              />
            ) : null;
          })}
        </ListSection>
      )}
      <ErrorText error={detect.error && errorOf(detect.error)} />

      {sheet && (
        <BackupSheet
          serverId={id}
          backup={sheet}
          copies={copiesOf(sheet)}
          now={now}
          busy={busy === sheet.id}
          onHours={(h) => {
            const s = getServer(id);
            if (s) void act(sheet.id, () => changeBackup(s, sheet.id, { threshold: h }));
          }}
          onNotify={() => {
            const s = getServer(id);
            if (s) void act(sheet.id, () => changeBackup(s, sheet.id, { enabled: !sheet.enabled }));
          }}
          onRun={() => void run(sheet)}
          onFolder={() => {
            const path = targetText(sheet.target);
            const single = copiesOf(sheet)?.single;
            go('files', { path: (single && path.replace(/\/[^/]+$/, '')) || path, root: '1' });
          }}
          onRemove={() => void remove(sheet)}
          onClose={() => setOpened(null)}
        />
      )}
      {adding && (
        <BackupForm
          candidate={adding}
          now={now}
          onClose={() => setAdding(null)}
          onSave={async (name, target, hours) => {
            const s = getServer(id);
            if (!s) return;
            await addBackup(s, name, target, hours);
            setAdding(null);
            done();
          }}
        />
      )}
    </Screen>
  );
}
