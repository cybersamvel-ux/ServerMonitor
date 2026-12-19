import * as Sharing from 'expo-sharing';
import { Stack, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, Alert, Platform, StyleSheet, View } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { JobLog } from '@/components/job-log';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Chip, confirmAction, ErrorText, notify } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { Spacing } from '@/constants/theme';
import { showSheet } from '@/lib/action-sheet';
import {
  backupPath,
  backupVolume,
  deleteVolumeBackup,
  parseVolumes,
  restoreVolume,
  VOLUME_BACKUPS,
  VOLUMES_COMMAND,
  type DockerVolume,
  type VolumeBackup,
} from '@/lib/docker-extras';
import { download } from '@/lib/files';
import { when } from '@/lib/history';
import { tr } from '@/lib/i18n';
import type { JobProgress } from '@/lib/jobs';
import { formatBytes } from '@/lib/metrics';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { useBusyState, useTaskState } from '@/lib/refresh-tracker';

const parse = (r: { stdout: string }) => parseVolumes(r.stdout);

/** Docker volumes: size, who uses them, archive to /var/backups/docker-volumes, restore, download. */
export default function DockerVolumesScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const q = useShellQuery(id, VOLUMES_COMMAND, parse, { root: true });
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');
  const [job, setJob] = useTaskState<JobProgress | null>('job', null);
  const [error, setError] = useState<unknown>(null);
  const [dl, setDl] = useState<{ file: string; pct: number } | null>(null);

  const running = (v: DockerVolume) => v.containers.filter((c) => c.running).map((c) => c.name);

  const backup = async (v: DockerVolume) => {
    const s = id ? getServer(id) : undefined;
    if (!s || busy) return;
    let stop: string[] = [];
    const live = running(v);
    if (live.length) {
      const choice = await new Promise<'stop' | 'live' | null>((resolve) =>
        Alert.alert(
          tr('Остановить контейнеры?', 'Stop the containers?'),
          tr(
            `Том используют работающие контейнеры: ${live.join(', ')}. Для баз данных копия «на ходу» может быть неполной — лучше остановить их на время копирования.`,
            `Running containers use this volume: ${live.join(', ')}. For databases a live copy may be inconsistent — better stop them while copying.`,
          ),
          [
            { text: tr('Отмена', 'Cancel'), style: 'cancel', onPress: () => resolve(null) },
            { text: tr('На ходу', 'Live'), onPress: () => resolve('live') },
            { text: tr('Остановить', 'Stop'), onPress: () => resolve('stop') },
          ],
        ),
      );
      if (!choice) return;
      if (choice === 'stop') stop = live;
    }
    await runIt(v.name, () => backupVolume(s, v.name, stop, setJob));
  };

  const restore = async (b: VolumeBackup) => {
    const s = id ? getServer(id) : undefined;
    const v = q.data?.volumes.find((x) => x.name === b.volume);
    if (!s || busy) return;
    if (!v) {
      notify(
        tr('Тома нет', 'No such volume'),
        tr(
          `Том ${b.volume} не найден. Создайте его (запустите контейнер) и повторите.`,
          `Volume ${b.volume} not found. Create it (start the container) and try again.`,
        ),
      );
      return;
    }
    const live = running(v);
    if (
      !(await confirmAction(
        tr('Восстановить том?', 'Restore the volume?'),
        tr(
          `Всё содержимое тома ${v.name} заменится архивом от ${when(b.at / 1000)}. То, что в нём сейчас, сначала сохранится отдельным архивом.${live.length ? ` Контейнеры ${live.join(', ')} будут остановлены и запущены снова.` : ''}`,
          `Everything in volume ${v.name} is replaced by the archive from ${when(b.at / 1000)}. What is in it now is saved as a separate archive first.${live.length ? ` Containers ${live.join(', ')} will be stopped and started again.` : ''}`,
        ),
        tr('Восстановить', 'Restore'),
      ))
    )
      return;
    await runIt(b.file, () => restoreVolume(s, v.name, b.file, live, setJob));
  };

  const runIt = async (key: string, fn: () => Promise<JobProgress>) => {
    setBusy(key);
    setJob(null);
    setError(null);
    try {
      const r = await fn();
      if (r.rc !== 0)
        throw new Error(
          r.lines
            .filter((l) => !l.startsWith('==> '))
            .slice(-6)
            .join('\n') || tr('Не получилось', "Didn't work"),
        );
      q.refresh();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };

  const save = async (b: VolumeBackup) => {
    const s = id ? getServer(id) : undefined;
    if (!s) return;
    setDl({ file: b.file, pct: 0 });
    try {
      const f = await download(s, true, backupPath(b.file), b.kb * 1024, (done, total) =>
        setDl({ file: b.file, pct: total ? done / total : 0 }),
      );
      setDl(null);
      if (Platform.OS === 'web' || !(await Sharing.isAvailableAsync()))
        Alert.alert(tr('Скачано', 'Downloaded'), f.uri);
      else await Sharing.shareAsync(f.uri, { dialogTitle: b.file });
    } catch (e) {
      setDl(null);
      notify(tr('Не скачалось', 'Download failed'), e instanceof Error ? e.message : String(e));
    }
  };

  const backupMenu = (b: VolumeBackup) =>
    showSheet(b.file, undefined, [
      { text: tr('Восстановить в том', 'Restore into the volume'), run: () => restore(b) },
      { text: tr('Скачать на телефон', 'Download to the phone'), run: () => save(b) },
      {
        text: tr('Удалить архив', 'Delete the archive'),
        destructive: true,
        run: async () => {
          const s = id ? getServer(id) : undefined;
          if (!s) return;
          if (
            !(await confirmAction(
              tr('Удалить архив?', 'Delete the archive?'),
              b.file,
              tr('Удалить', 'Delete'),
            ))
          )
            return;
          await deleteVolumeBackup(s, b.file).catch((e) =>
            notify(tr('Не получилось', "Didn't work"), String(e?.message ?? e)),
          );
          q.refresh();
        },
      },
    ]);

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <Stack.Screen options={{ title: tr('Тома и бэкапы', 'Volumes and backups') }} />
      <ErrorText error={q.error} />
      {q.loading && !q.data && <ScreenSkeleton sections={[5]} />}
      {busy && <JobLog title={tr('Выполняю…', 'Working…')} job={job} running />}
      {dl && (
        <ThemedText type="small" themeColor="textSecondary">
          {tr('Скачиваю', 'Downloading')} {dl.file} · {Math.round(dl.pct * 100)}%
        </ThemedText>
      )}
      <ErrorText error={error} />
      {q.data && (
        <>
          <ListSection
            header={tr('Тома', 'Volumes')}
            footer={tr(
              `Архивы кладутся в ${VOLUME_BACKUPS} на сервере. Папки, подключённые к контейнерам напрямую (/srv/...), бэкапьте в разделе «Бэкапы».`,
              `Archives go to ${VOLUME_BACKUPS} on the server. Folders mounted directly (/srv/...) are backed up in Backups.`,
            )}>
            {q.data.volumes.length === 0 ? (
              <ListRow
                icon={{ ios: 'tray', android: 'inbox', web: 'inbox' }}
                iconColor="#8E8E93"
                title={tr('Томов нет', 'No volumes')}
              />
            ) : (
              q.data.volumes.map((v) => (
                <ListRow
                  key={v.name}
                  icon={{ ios: 'externaldrive.fill', android: 'storage', web: 'storage' }}
                  iconColor={v.containers.length ? '#0A84FF' : '#8E8E93'}
                  title={v.name}
                  subtitle={`${formatBytes(v.kb * 1024)} · ${v.containers.length ? v.containers.map((c) => c.name + (c.running ? '' : ` (${tr('стоп', 'stopped')})`)).join(', ') : tr('не используется', 'unused')}`}
                  right={
                    busy === v.name ? (
                      <ActivityIndicator />
                    ) : (
                      <Chip
                        label={tr('Бэкап', 'Back up')}
                        disabled={!!busy}
                        onPress={() => backup(v)}
                      />
                    )
                  }
                />
              ))
            )}
          </ListSection>

          {q.data.backups.length > 0 && (
            <ListSection header={tr('Архивы', 'Archives')}>
              {q.data.backups.map((b) => (
                <ListRow
                  key={b.file}
                  icon={{ ios: 'archivebox.fill', android: 'archive', web: 'archive' }}
                  iconColor="#FF9F0A"
                  title={b.volume}
                  subtitle={`${when(b.at / 1000)} · ${formatBytes(b.kb * 1024)}`}
                  onPress={() => backupMenu(b)}
                  chevron
                />
              ))}
            </ListSection>
          )}
        </>
      )}
      <View style={styles.space} />
    </Screen>
  );
}

const styles = StyleSheet.create({
  space: { height: Spacing.two },
});
