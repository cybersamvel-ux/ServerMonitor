import { useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { SegmentedControl } from '@/components/segmented-control';
import { ThemedText } from '@/components/themed-text';
import { ErrorText, Field, Input } from '@/components/ui';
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
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';

const PERIODS = [
  { value: 26, label: 'сутки' },
  { value: 7 * 24 + 2, label: 'неделя' },
  { value: 31 * 24, label: 'месяц' },
];

const periodText = (h: number) =>
  PERIODS.find((p) => p.value === h)?.label ?? (h % 24 ? `${h} ч` : `${h / 24} дн.`);

const targetText = (t: string) =>
  t.startsWith('unit:') ? `сервис ${t.slice(5)}` : t.replace(/^file:/, '');

export default function BackupsScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const version = useAgentQuery<AgentVersion>(id, ['version']);
  const ok = agentAtLeast(version.data?.version, LOGINS_MIN_AGENT);
  const [status, setStatus] = useState<{ now: number; backups: BackupStatus[] } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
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
  const detect = useShellQuery(id, ok ? DETECT_COMMAND : '', (r) => r.stdout, { root: true });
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
      Alert.alert('Не получилось', e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const open = (b: BackupStatus) => {
    const s = getServer(id);
    if (!s) return;
    Alert.alert(b.name, targetText(b.target), [
      ...PERIODS.filter((p) => p.value !== b.hours).map((p) => ({
        text: `Ожидать раз в ${p.label}`,
        onPress: () => act(b.id, () => changeBackup(s, b.id, { threshold: p.value })),
      })),
      {
        text: b.enabled ? 'Не присылать уведомления' : 'Присылать уведомления',
        onPress: () => act(b.id, () => changeBackup(s, b.id, { enabled: !b.enabled })),
      },
      {
        text: 'Убрать из списка',
        style: 'destructive',
        onPress: () => act(b.id, () => removeBackup(s, b.id)),
      },
      { text: 'Отмена', style: 'cancel' },
    ]);
  };

  const save = () => {
    const s = getServer(id);
    if (!s || !adding) return;
    let target = adding.target.trim();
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
        <ActivityIndicator style={styles.loader} />
      </Screen>
    );

  if (!ok)
    return (
      <Screen>
        <ErrorText error={version.error} />
        <ListSection
          footer={`Следить за бэкапами умеет агент версии ${LOGINS_MIN_AGENT} и новее — обновите его на экране сервера.`}>
          <ListRow
            icon={{ ios: 'externaldrive.badge.timemachine', android: 'backup', web: 'backup' }}
            iconColor="#8E8E93"
            title="Нужен новый агент"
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
        header="Под присмотром"
        footer="Агент проверяет каждую минуту, даже когда приложение закрыто, и пришлёт уведомление, если свежего бэкапа нет дольше заданного срока. Папка — по самому новому файлу в ней; сервис — по последнему успешному запуску. Нажмите, чтобы изменить срок.">
        {!status && loading ? (
          <ActivityIndicator style={styles.inner} />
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
                    ? (b.detail ?? 'ещё не было успешного')
                    : `последний ${ageText(age)} назад`,
                  age != null && b.detail ? b.detail : null,
                  `ожидается раз в ${periodText(b.hours)}`,
                  b.enabled ? null : 'без уведомлений',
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
            title="Пока ничего"
            subtitle="Добавьте найденное ниже или свою папку"
          />
        )}
      </ListSection>

      <ListSection
        header="Найдено на сервере"
        footer="Ищу сервисы systemd с backup, restic, borg и т. п. в имени, репозитории restic и Borg, типовые папки бэкапов. Для своего скрипта: пусть он в конце делает touch /var/backups/.done — и следите за этим файлом.">
        {detect.loading && !cand ? (
          <ActivityIndicator style={styles.inner} />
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
            title="Ничего нового не нашлось"
          />
        )}
        <ListRow
          icon={{ ios: 'square.and.pencil', android: 'edit', web: 'edit' }}
          iconColor="#007AFF"
          title="Добавить вручную"
          subtitle="Папка, файл-метка или сервис systemd"
          onPress={() => {
            setHours(26);
            setAdding({ target: '', name: '', why: '' });
          }}
        />
      </ListSection>

      {cand && cand.cron.length > 0 && (
        <ListSection
          header="Бэкапы в cron"
          footer="За cron-задачей напрямую не уследить: добавьте в её конец «&& touch /путь/.backup-ok» и следите за этим файлом.">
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
        visible={!!adding}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setAdding(null)}>
        <ScrollView
          style={{ backgroundColor: theme.background }}
          contentContainerStyle={styles.sheet}
          keyboardShouldPersistTaps="handled">
          <View style={styles.sheetHead}>
            <Pressable onPress={() => setAdding(null)} hitSlop={10}>
              <ThemedText style={{ color: theme.accent }}>Отмена</ThemedText>
            </Pressable>
            <ThemedText style={styles.sheetTitle}>Бэкап</ThemedText>
            <Pressable onPress={save} hitSlop={10} disabled={!adding?.target.trim()}>
              <ThemedText
                style={{
                  color: adding?.target.trim() ? theme.accent : theme.textSecondary,
                  fontWeight: '600',
                }}>
                Готово
              </ThemedText>
            </Pressable>
          </View>
          {adding && (
            <>
              <Field label="Название">
                <Input
                  value={adding.name}
                  onChangeText={(name) => setAdding({ ...adding, name })}
                  placeholder="Например, База каждую ночь"
                />
              </Field>
              <Field
                label="Что проверять"
                hint="Путь к папке или файлу (/backup/db) — смотрю на самый новый файл. Или имя сервиса systemd (restic-backup.service) — смотрю на последний успешный запуск.">
                <Input
                  value={adding.target.replace(/^file:/, '').replace(/^unit:/, '')}
                  onChangeText={(t) => setAdding({ ...adding, target: t })}
                  autoCapitalize="none"
                  autoCorrect={false}
                  placeholder="/backup или restic-backup.service"
                />
              </Field>
              <Field label="Как часто должен появляться">
                <SegmentedControl<number> value={hours} options={PERIODS} onChange={setHours} />
              </Field>
              <Button title="Следить" disabled={!adding.target.trim()} onPress={save} />
            </>
          )}
        </ScrollView>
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
