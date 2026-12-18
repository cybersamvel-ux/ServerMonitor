import * as Sharing from 'expo-sharing';
import { Stack, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, Alert, Platform } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { JobLog } from '@/components/job-log';
import { Screen } from '@/components/screen';
import { confirmAction, ErrorText, notify } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { showSheet } from '@/lib/action-sheet';
import { download } from '@/lib/files';
import { when } from '@/lib/history';
import { tr } from '@/lib/i18n';
import type { JobProgress } from '@/lib/jobs';
import { formatBytes } from '@/lib/metrics';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import {
  backupFile,
  backupsCommand,
  backupSite,
  backupTime,
  deleteBackup,
  parseBackups,
  restoreSite,
  WP_BACKUPS,
  type WpBackup,
} from '@/lib/wp';
import { useBusyState } from '@/lib/refresh-tracker';

const KIND: Record<WpBackup['kind'], () => string> = {
  full: () => tr('Полный', 'Full'),
  update: () => tr('Перед обновлением', 'Before an update'),
  replace: () => tr('Перед заменой', 'Before a replace'),
};

/** Site backups on the server: create, restore, download to the phone, delete. */
export default function WpBackupsScreen() {
  const { id, path } = useLocalSearchParams<{ id: string; path: string }>();
  const q = useShellQuery(id, path ? backupsCommand(path) : null, (r) => parseBackups(r.stdout), {
    root: true,
  });
  const [job, setJob] = useState<JobProgress | null>(null);
  const [busy, setBusy] = useBusyState<string | null>(null);

  const make = async () => {
    const s = getServer(id);
    if (!s) return;
    setBusy('make');
    setJob(null);
    try {
      await backupSite(s, path, setJob);
      q.refresh();
    } catch (e) {
      notify(tr('Бэкап не удался', 'Backup failed'), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const restore = async (b: WpBackup) => {
    const s = getServer(id);
    if (!s) return;
    if (
      !(await confirmAction(
        tr('Восстановить сайт?', 'Restore the site?'),
        tr(
          `Состояние на ${when(backupTime(b.ts))}: ${[b.db ? 'база' : '', b.files ? (b.kind === 'full' ? 'весь wp-content' : 'плагины и темы') : ''].filter(Boolean).join(' и ')}. Всё, что изменилось после, пропадёт (текущая база сначала сохранится).`,
          `State of ${when(backupTime(b.ts))}: ${[b.db ? 'database' : '', b.files ? (b.kind === 'full' ? 'all of wp-content' : 'plugins and themes') : ''].filter(Boolean).join(' and ')}. Changes made since are lost (the current database is saved first).`,
        ),
        tr('Восстановить', 'Restore'),
      ))
    )
      return;
    setBusy(b.ts);
    setJob(null);
    try {
      await restoreSite(s, path, b, setJob);
      notify(tr('Восстановлено', 'Restored'), when(backupTime(b.ts)));
      q.refresh();
    } catch (e) {
      notify(tr('Не восстановилось', 'Restore failed'), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const save = async (file: string, kb: number) => {
    const s = getServer(id);
    if (!s) return;
    setBusy(file);
    try {
      const local = await download(s, true, backupFile(path, file), kb * 1024);
      if (Platform.OS === 'web' || !(await Sharing.isAvailableAsync()))
        Alert.alert(tr('Скачано', 'Downloaded'), local.uri);
      else await Sharing.shareAsync(local.uri, { dialogTitle: file });
    } catch (e) {
      notify(tr('Не скачалось', 'Download failed'), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const menu = (b: WpBackup) => {
    const s = getServer(id);
    if (!s) return;
    showSheet(`${KIND[b.kind]()} · ${when(backupTime(b.ts))}`, formatBytes(b.kb * 1024), [
      { text: tr('Восстановить', 'Restore'), run: () => void restore(b) },
      ...(b.db
        ? [
            {
              text: tr('Скачать базу на телефон', 'Download the database'),
              run: () => void save(b.db!, b.dbKb),
            },
          ]
        : []),
      ...(b.files
        ? [
            {
              text: tr('Скачать файлы на телефон', 'Download the files'),
              run: () => void save(b.files!, b.filesKb),
            },
          ]
        : []),
      {
        text: tr('Удалить', 'Delete'),
        destructive: true,
        run: async () => {
          if (
            !(await confirmAction(
              tr('Удалить бэкап?', 'Delete the backup?'),
              b.ts,
              tr('Удалить', 'Delete'),
            ))
          )
            return;
          try {
            await deleteBackup(s, path, b);
            q.refresh();
          } catch (e) {
            notify(tr('Не получилось', 'Failed'), e instanceof Error ? e.message : String(e));
          }
        },
      },
    ]);
  };

  const list = q.data ?? [];

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <Stack.Screen options={{ title: tr('Бэкапы', 'Backups') }} />
      {q.loading && !q.data && <ScreenSkeleton sections={[4]} />}
      <ErrorText error={q.error} />
      <ListSection
        header={tr(`На сервере · ${list.length}`, `On the server · ${list.length}`)}
        footer={tr(
          `Папка ${WP_BACKUPS}. Бэкапы перед обновлением (без uploads) удаляются через 30 дней.`,
          `Folder ${WP_BACKUPS}. Pre-update backups (without uploads) are removed after 30 days.`,
        )}>
        {list.map((b) => (
          <ListRow
            key={`${b.ts}-${b.kind}`}
            icon={
              b.kind === 'full'
                ? { ios: 'externaldrive.fill', android: 'backup', web: 'backup' }
                : { ios: 'clock.arrow.circlepath', android: 'history', web: 'history' }
            }
            iconColor={b.kind === 'full' ? '#FF9500' : '#8E8E93'}
            title={when(backupTime(b.ts))}
            subtitle={`${KIND[b.kind]()} · ${formatBytes(b.kb * 1024)}${b.db ? '' : tr(' · без базы', ' · no database')}${b.files ? '' : tr(' · только база', ' · database only')}`}
            onPress={busy ? undefined : () => menu(b)}
            right={
              busy === b.ts || busy === b.db || busy === b.files ? <ActivityIndicator /> : undefined
            }
          />
        ))}
      </ListSection>
      <Button
        title={tr('Сделать полный бэкап', 'Make a full backup')}
        loading={busy === 'make'}
        disabled={!!busy}
        onPress={make}
      />
      {(job || busy === 'make') && (
        <JobLog title={tr('Бэкап', 'Backup')} job={job} running={!!busy} />
      )}
    </Screen>
  );
}
