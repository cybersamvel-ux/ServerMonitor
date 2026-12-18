import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { StyleSheet, TextInput, View } from 'react-native';

import { Button } from '@/components/button';
import { ListSection } from '@/components/grouped-list';
import { JobLog } from '@/components/job-log';
import { Screen } from '@/components/screen';
import { SegmentedControl } from '@/components/segmented-control';
import { ThemedText } from '@/components/themed-text';
import { Chip, ErrorText, Input } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { buildImage, BUILDS_DIR, DOCKERFILE_EXAMPLE } from '@/lib/docker-extras';
import { tr } from '@/lib/i18n';
import type { JobProgress } from '@/lib/jobs';
import { formatBytes } from '@/lib/metrics';
import { getServer } from '@/lib/servers';
import { useBusyState, useTaskState } from '@/lib/refresh-tracker';

type Mode = 'folder' | 'write';

/** `docker build` on the server: from a folder there, or from a Dockerfile typed here. */
export default function DockerBuildScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const [mode, setMode] = useState<Mode>('folder');
  const [tag, setTag] = useState('');
  const [context, setContext] = useState('');
  const [dockerfile, setDockerfile] = useState(DOCKERFILE_EXAMPLE);
  const [noCache, setNoCache] = useState(false);
  const [pull, setPull] = useState(true);
  const [busy, setBusy] = useBusyState(false, 'busy');
  const [job, setJob] = useTaskState<JobProgress | null>('job', null);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<{ ok: boolean; size?: number; log: string } | null>(null);

  const build = async () => {
    const s = id ? getServer(id) : undefined;
    if (!s) return;
    setBusy(true);
    setError(null);
    setDone(null);
    setJob(null);
    try {
      const r = await buildImage(
        s,
        {
          tag,
          context,
          dockerfile: mode === 'write' ? dockerfile : undefined,
          noCache,
          pull,
        },
        setJob,
      );
      const text = r.lines.join('\n');
      const size = Number(text.match(/__SIZE__(\d+)/)?.[1] ?? 0) || undefined;
      setDone({ ok: r.rc === 0 && !!size, size, log: text.replace(/__SIZE__\d+/, '').trim() });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen>
      <Stack.Screen options={{ title: tr('Сборка образа', 'Build an image') }} />
      <SegmentedControl
        value={mode}
        onChange={setMode}
        options={[
          { value: 'folder', label: tr('Папка на сервере', 'Folder on the server') },
          { value: 'write', label: tr('Написать Dockerfile', 'Write a Dockerfile') },
        ]}
      />
      <ListSection
        header={tr('Образ', 'Image')}
        footer={
          mode === 'folder'
            ? tr(
                'Папка с Dockerfile и кодом, например клон репозитория: /srv/myapp.',
                'A folder with a Dockerfile and code, e.g. a repo clone: /srv/myapp.',
              )
            : tr(
                `Dockerfile ляжет в указанную папку или в ${BUILDS_DIR}/<имя>. COPY берёт файлы из этой папки.`,
                `The Dockerfile goes to the given folder or ${BUILDS_DIR}/<name>. COPY takes files from that folder.`,
              )
        }>
        <View style={styles.pad}>
          <Input
            value={tag}
            onChangeText={(v) => setTag(v.toLowerCase().trim())}
            placeholder={tr('Имя образа, напр. myapp:latest', 'Image name, e.g. myapp:latest')}
          />
          <Input
            value={context}
            onChangeText={(v) => setContext(v.trim())}
            placeholder={
              mode === 'folder' ? '/srv/myapp' : tr('Папка (необязательно)', 'Folder (optional)')
            }
          />
          <View style={styles.row}>
            <Chip
              label={tr('Без кеша', 'No cache')}
              active={noCache}
              onPress={() => setNoCache(!noCache)}
            />
            <Chip
              label={tr('Обновить базовый образ', 'Pull base image')}
              active={pull}
              onPress={() => setPull(!pull)}
            />
          </View>
        </View>
      </ListSection>

      {mode === 'write' && (
        <ListSection header="Dockerfile">
          <View style={styles.pad}>
            <TextInput
              value={dockerfile}
              onChangeText={setDockerfile}
              multiline
              autoCapitalize="none"
              autoCorrect={false}
              spellCheck={false}
              style={[
                styles.code,
                {
                  color: theme.text,
                  backgroundColor: theme.backgroundElement,
                  borderColor: theme.border,
                },
              ]}
            />
          </View>
        </ListSection>
      )}

      {busy && <JobLog title={tr('Собираю…', 'Building…')} job={job} running />}
      <ErrorText error={error} />
      {done && (
        <View style={[styles.note, { backgroundColor: theme.backgroundElement }]}>
          <ThemedText style={{ color: done.ok ? theme.success : theme.danger }}>
            {done.ok
              ? tr(`Образ ${tag} собран`, `Image ${tag} built`) +
                (done.size ? ` · ${formatBytes(done.size)}` : '')
              : tr('Сборка не удалась', 'The build failed')}
          </ThemedText>
          <ThemedText type="code" style={styles.log} selectable numberOfLines={done.ok ? 8 : 30}>
            {done.log.split('\n').slice(-40).join('\n')}
          </ThemedText>
          {done.ok && (
            <Chip
              label={tr('Запустить контейнер', 'Start a container')}
              tone="accent"
              onPress={() =>
                router.push({ pathname: '/server/[id]/docker-run', params: { id, image: tag } })
              }
            />
          )}
        </View>
      )}
      <Button
        title={tr('Собрать', 'Build')}
        loading={busy}
        disabled={
          busy ||
          !tag ||
          (mode === 'folder' && !context) ||
          (mode === 'write' && !dockerfile.trim())
        }
        onPress={build}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  pad: { padding: Spacing.three, gap: Spacing.two },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  code: {
    minHeight: 200,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    padding: 10,
    fontFamily: 'Menlo',
    fontSize: 13,
    textAlignVertical: 'top',
  },
  note: { borderRadius: 12, padding: Spacing.three, gap: 6 },
  log: { fontSize: 12, lineHeight: 17 },
});
