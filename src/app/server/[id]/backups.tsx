import { useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';
import { ALL_ORIENTATIONS } from '@/constants/theme';
import {
  ActivityIndicator,
  Alert,
  Modal,
  Pressable,
  StyleSheet,
  View,
} from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { SegmentedControl } from '@/components/segmented-control';
import { ThemedText } from '@/components/themed-text';
import { ErrorText, Field, Input } from '@/components/ui';
import { ScreenSkeleton, skeletonRows } from '@/components/skeleton';
import { useTheme } from '@/hooks/use-theme';
import { agentAtLeast, useAgentQuery, type AgentVersion } from '@/lib/agent';
import { LOGINS_MIN_AGENT } from '@/lib/alerts';
import {
  addBackup,
  ageText,
  backupStatus,
  changeBackup,
  DETECT_COMMAND,
  parseCandidates,
  removeBackup,
  type BackupStatus,
  type Candidate,
} from '@/lib/backups';
import { tr } from '@/lib/i18n';
import { isWindowsPath } from '@/lib/os-packages';
import { isWindows, useServerPlatform } from '@/lib/platform';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { useBusyState } from '@/lib/refresh-tracker';

const PERIODS = [
  { value: 26, label: tr('сутки', 'Day') },
  { value: 7 * 24 + 2, label: tr('неделя', 'Week') },
  { value: 31 * 24, label: tr('месяц', 'Month') },
];

const periodText = (h: number) =>
  PERIODS.find((p) => p.value === h)?.label ??
  (h % 24 ? tr(`${h} ч`, `${h} h`) : tr(`${h / 24} дн.`, `${h / 24} d`));

const targetText = (t: string) =>
  t.startsWith('unit:')
    ? tr(`сервис ${t.slice(5)}`, `service ${t.slice(5)}`)
    : t.replace(/^file:/, '');

export default function BackupsScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const version = useAgentQuery<AgentVersion>(id, ['version']);
  const ok = agentAtLeast(version.data?.version, LOGINS_MIN_AGENT);
  const [status, setStatus] = useState<{ now: number; backups: BackupStatus[] } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');
  const [adding, setAdding] = useState<Candidate | null>(null);
  const [hours, setHours] = useState(26);

  const load = useCallback(async () => {
    const s = getServer(id);
    if (!s) return;
    setLoading(true);
    try {
      setStatus(await backupStatus(s));
      setError(null);
    } catch (e) {
      setError(e);
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    if (!ok) return;
    const t = setTimeout(load, 0);
    return () => clearTimeout(t);
  }, [ok, load]);

  const list = status?.backups ?? [];
  const platform = useServerPlatform(id);
  // The detection is a sh script: nothing to look for this way on Windows.
  const detect = useShellQuery(
    id,
    ok && !isWindows(platform) ? DETECT_COMMAND : '',
    (r) => r.stdout,
    { root: true },
  );
  const cand = detect.data
    ? parseCandidates(
        detect.data,
        list.map((b) => b.target),
      )
    : null;

  const act = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    try {
      await fn();
      await load();
    } catch (e) {
      Alert.alert(
        tr('Не получилось', 'Something went wrong'),
        e instanceof Error ? e.message : String(e),
      );
    } finally {
      setBusy(null);
    }
  };

  const open = (b: BackupStatus) => {
    const s = getServer(id);
    if (!s) return;
    Alert.alert(b.name, targetText(b.target), [
      ...PERIODS.filter((p) => p.value !== b.hours).map((p) => ({
        text: tr(`Ожидать раз в ${p.label}`, `Expect every ${p.label.toLowerCase()}`),
        onPress: () => act(b.id, () => changeBackup(s, b.id, { threshold: p.value })),
      })),
      {
        text: b.enabled
          ? tr('Не присылать уведомления', 'Turn off notifications')
          : tr('Присылать уведомления', 'Turn on notifications'),
        onPress: () => act(b.id, () => changeBackup(s, b.id, { enabled: !b.enabled })),
      },
      {
        text: tr('Убрать из списка', 'Remove from list'),
        style: 'destructive',
        onPress: () => act(b.id, () => removeBackup(s, b.id)),
      },
      { text: tr('Отмена', 'Cancel'), style: 'cancel' },
    ]);
  };

  const save = () => {
    const s = getServer(id);
    if (!s || !adding) return;
    let target = adding.target.trim();
    if (isWindowsPath(target.replace(/^file:/, ''))) {
      Alert.alert(
        tr('Путь Windows пока не поддерживается', 'Windows paths aren’t supported yet'),
        tr(
          'Агент пока следит только за путями вида /папка. Обновите агент, когда появится поддержка дисков Windows.',
          'The agent only watches /folder paths for now. Update the agent once Windows drive paths are supported.',
        ),
      );
      return;
    }
    if (target && !/^(file|unit):/.test(target))
      target = target.startsWith('/') ? `file:${target}` : `unit:${target}`;
    if (target.startsWith('unit:') && !target.includes('.')) target += '.service';
    const c = adding;
    setAdding(null);
    act('add', () => addBackup(s, c.name.trim() || targetText(target), target, hours));
  };

  if (!version.data && version.loading)
    return (
      <Screen>
        <ScreenSkeleton sections={[3, 3]} />
      </Screen>
    );

  if (!ok)
    return (
      <Screen>
        <ErrorText error={version.error} />
        <ListSection
          footer={tr(
            `Следить за бэкапами умеет агент версии ${LOGINS_MIN_AGENT} и новее — обновите его на экране сервера.`,
            `Backup monitoring needs agent ${LOGINS_MIN_AGENT} or newer — update it on the server screen.`,
          )}>
          <ListRow
            icon={{ ios: 'externaldrive.badge.timemachine', android: 'backup', web: 'backup' }}
            iconColor="#8E8E93"
            title={tr('Нужен новый агент', 'Newer agent required')}
          />
        </ListSection>
      </Screen>
    );

  const now = status?.now ?? 0;

  return (
    <Screen
      refreshing={loading && !!status}
      onRefresh={() => {
        load();
        detect.refresh();
      }}>
      <ErrorText error={error} />
      <ListSection
        header={tr('Под присмотром', 'Watched')}
        footer={tr(
          'Агент проверяет каждую минуту, даже когда приложение закрыто, и пришлёт уведомление, если свежего бэкапа нет дольше заданного срока. Папка — по самому новому файлу в ней; сервис — по последнему успешному запуску. Нажмите, чтобы изменить срок.',
          'The agent checks every minute, even when the app is closed, and notifies you if there’s no fresh backup for longer than the set period. A folder is judged by its newest file; a service by its last successful run. Tap to change the period.',
        )}>
        {!status && loading ? (
          skeletonRows(3)
        ) : list.length ? (
          list.map((b) => {
            const age = b.last ? now - b.last : null;
            const late = age == null || age > b.hours * 3600;
            return (
              <ListRow
                key={b.id}
                icon={{ ios: 'externaldrive.badge.timemachine', android: 'backup', web: 'backup' }}
                iconColor={!b.enabled ? '#8E8E93' : late ? '#FF3B30' : '#34C759'}
                title={b.name}
                titleColor={b.enabled && late ? theme.danger : undefined}
                subtitle={[
                  age == null
                    ? (b.detail ?? tr('ещё не было успешного', 'no successful run yet'))
                    : tr(`последний ${ageText(age)} назад`, `last ${ageText(age)} ago`),
                  age != null && b.detail ? b.detail : null,
                  tr(
                    `ожидается раз в ${periodText(b.hours)}`,
                    `expected every ${periodText(b.hours).toLowerCase()}`,
                  ),
                  b.enabled ? null : tr('без уведомлений', 'notifications off'),
                ]
                  .filter(Boolean)
                  .join(' · ')}
                right={busy === b.id ? <ActivityIndicator /> : undefined}
                onPress={() => open(b)}
              />
            );
          })
        ) : (
          <ListRow
            icon={{ ios: 'tray', android: 'inbox', web: 'inbox' }}
            iconColor="#8E8E93"
            title={tr('Пока ничего', 'Nothing yet')}
            subtitle={tr(
              'Добавьте найденное ниже или свою папку',
              'Add something found below or your own folder',
            )}
          />
        )}
      </ListSection>

      <ListSection
        header={tr('Найдено на сервере', 'Found on the server')}
        footer={tr(
          'Ищу сервисы systemd с backup, restic, borg и т. п. в имени, репозитории restic и Borg, типовые папки бэкапов. Для своего скрипта: пусть он в конце делает touch /var/backups/.done — и следите за этим файлом.',
          'Looks for systemd services with backup, restic, borg etc. in the name, restic and Borg repositories, and common backup folders. For your own script: have it run touch /var/backups/.done at the end, and watch that file.',
        )}>
        {detect.loading && !cand ? (
          skeletonRows(3)
        ) : cand && cand.found.length ? (
          cand.found.map((c) => (
            <ListRow
              key={c.target}
              icon={{ ios: 'plus.circle.fill', android: 'add_circle', web: 'add_circle' }}
              iconColor="#007AFF"
              title={c.name}
              subtitle={`${c.why} · ${targetText(c.target)}`}
              onPress={() => {
                setHours(26);
                setAdding(c);
              }}
            />
          ))
        ) : (
          <ListRow
            icon={{ ios: 'magnifyingglass', android: 'search', web: 'search' }}
            iconColor="#8E8E93"
            title={tr('Ничего нового не нашлось', 'Nothing new found')}
          />
        )}
        <ListRow
          icon={{ ios: 'square.and.pencil', android: 'edit', web: 'edit' }}
          iconColor="#007AFF"
          title={tr('Добавить вручную', 'Add manually')}
          subtitle={tr(
            'Папка, файл-метка или сервис systemd',
            'A folder, marker file or systemd service',
          )}
          onPress={() => {
            setHours(26);
            setAdding({ target: '', name: '', why: '' });
          }}
        />
      </ListSection>

      {cand && cand.cron.length > 0 && (
        <ListSection
          header={tr('Бэкапы в cron', 'Backups in cron')}
          footer={tr(
            'За cron-задачей напрямую не уследить: добавьте в её конец «&& touch /путь/.backup-ok» и следите за этим файлом.',
            'A cron job can’t be watched directly: append “&& touch /path/.backup-ok” to it and watch that file.',
          )}>
          {cand.cron.map((line, i) => (
            <ListRow
              key={i}
              icon={{ ios: 'clock', android: 'schedule', web: 'schedule' }}
              iconColor="#8E8E93"
              title={line.length > 90 ? `${line.slice(0, 90)}…` : line}
            />
          ))}
        </ListSection>
      )}
      <ErrorText error={detect.error} />

      <Modal
        supportedOrientations={ALL_ORIENTATIONS}
        visible={!!adding}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setAdding(null)}>
        <KeyboardAwareScrollView
          bottomOffset={24}
          style={{ backgroundColor: theme.background }}
          contentContainerStyle={styles.sheet}
          keyboardShouldPersistTaps="handled">
          <View style={styles.sheetHead}>
            <Pressable onPress={() => setAdding(null)} hitSlop={10}>
              <ThemedText style={{ color: theme.accent }}>{tr('Отмена', 'Cancel')}</ThemedText>
            </Pressable>
            <ThemedText style={styles.sheetTitle}>{tr('Бэкап', 'Backup')}</ThemedText>
            <Pressable onPress={save} hitSlop={10} disabled={!adding?.target.trim()}>
              <ThemedText
                style={{
                  color: adding?.target.trim() ? theme.accent : theme.textSecondary,
                  fontWeight: '600',
                }}>
                {tr('Готово', 'Done')}
              </ThemedText>
            </Pressable>
          </View>
          {adding && (
            <>
              <Field label={tr('Название', 'Name')}>
                <Input
                  value={adding.name}
                  onChangeText={(name) => setAdding({ ...adding, name })}
                  placeholder={tr('Например, База каждую ночь', 'For example, Nightly database')}
                />
              </Field>
              <Field
                label={tr('Что проверять', 'What to check')}
                hint={tr(
                  'Путь к папке или файлу (/backup/db) — смотрю на самый новый файл. Или имя сервиса systemd (restic-backup.service) — смотрю на последний успешный запуск.',
                  'A folder or file path (/backup/db) — the newest file is checked. Or a systemd service name (restic-backup.service) — its last successful run is checked.',
                )}>
                <Input
                  value={adding.target.replace(/^file:/, '').replace(/^unit:/, '')}
                  onChangeText={(t) => setAdding({ ...adding, target: t })}
                  autoCapitalize="none"
                  autoCorrect={false}
                  placeholder={tr(
                    '/backup или restic-backup.service',
                    '/backup or restic-backup.service',
                  )}
                />
              </Field>
              <Field label={tr('Как часто должен появляться', 'How often it should appear')}>
                <SegmentedControl<number> value={hours} options={PERIODS} onChange={setHours} />
              </Field>
              <Button
                title={tr('Следить', 'Watch')}
                disabled={!adding.target.trim()}
                onPress={save}
              />
            </>
          )}
        </KeyboardAwareScrollView>
      </Modal>
    </Screen>
  );
}

const styles = StyleSheet.create({
  loader: { marginTop: 40 },
  inner: { padding: 16 },
  sheet: { padding: 16, gap: 16 },
  sheetHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  sheetTitle: { fontWeight: '600', fontSize: 17 },
});
