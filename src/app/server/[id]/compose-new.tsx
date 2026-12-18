import * as Clipboard from 'expo-clipboard';
import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { StyleSheet, TextInput, View } from 'react-native';

import { Button } from '@/components/button';
import { ListSection } from '@/components/grouped-list';
import { JobLog } from '@/components/job-log';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Chip, ErrorText, Input } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { checkCompose, COMPOSE_EXAMPLE, createComposeProject, STACKS_DIR } from '@/lib/docker-run';
import { tr } from '@/lib/i18n';
import type { JobProgress } from '@/lib/jobs';
import { getServer } from '@/lib/servers';
import { useBusyState, useTaskState } from '@/lib/refresh-tracker';

/** New Compose project: /opt/stacks/<name>/compose.yaml, checked, then `up -d`. */
export default function ComposeNewScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const [name, setName] = useState('');
  const [yaml, setYaml] = useState(COMPOSE_EXAMPLE);
  const [check, setCheck] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useBusyState<'check' | 'up' | null>(null, 'busy');
  const [job, setJob] = useTaskState<JobProgress | null>('job', null);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<{ ok: boolean; log: string } | null>(null);

  const server = () => (id ? getServer(id) : undefined);

  const validate = async () => {
    const s = server();
    if (!s) return false;
    setBusy('check');
    setError(null);
    try {
      const text = await checkCompose(s, name.trim(), yaml);
      setCheck({ ok: !text, text: text || tr('Файл в порядке', 'The file is valid') });
      return !text;
    } catch (e) {
      setError(e);
      return false;
    } finally {
      setBusy(null);
    }
  };

  const up = async () => {
    const s = server();
    if (!s || !(await validate())) return;
    setBusy('up');
    setJob(null);
    setDone(null);
    try {
      const r = await createComposeProject(s, name.trim(), yaml, setJob);
      setDone(r);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Screen>
      <Stack.Screen options={{ title: tr('Новый Compose-проект', 'New Compose project') }} />
      <ListSection
        header={tr('Имя проекта', 'Project name')}
        footer={tr(
          `Файл ляжет в ${STACKS_DIR}/<имя>/compose.yaml. Относительные пути (./data) — внутри этой папки.`,
          `The file goes to ${STACKS_DIR}/<name>/compose.yaml. Relative paths (./data) are inside that folder.`,
        )}>
        <View style={styles.pad}>
          <Input
            value={name}
            onChangeText={(v) => {
              setName(v.toLowerCase().replace(/[^a-z0-9_-]/g, ''));
              setCheck(null);
            }}
            placeholder="myapp"
          />
        </View>
      </ListSection>

      <ListSection header="docker-compose.yml">
        <View style={styles.pad}>
          <TextInput
            value={yaml}
            onChangeText={(v) => {
              setYaml(v);
              setCheck(null);
            }}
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
          <View style={styles.row}>
            <Chip
              label={tr('Из буфера', 'From clipboard')}
              onPress={async () => {
                const t = await Clipboard.getStringAsync().catch(() => '');
                if (t) {
                  setYaml(t);
                  setCheck(null);
                }
              }}
            />
            <Chip
              label={tr('Проверить', 'Validate')}
              disabled={!name || !!busy}
              onPress={validate}
            />
          </View>
          {check && (
            <ThemedText
              type={check.ok ? 'small' : 'code'}
              style={{ color: check.ok ? theme.success : theme.danger, fontSize: 12 }}
              selectable>
              {check.text}
            </ThemedText>
          )}
        </View>
      </ListSection>

      {busy === 'up' && (
        <JobLog title={tr('Запускаю проект…', 'Starting the project…')} job={job} running />
      )}
      <ErrorText error={error} />
      {done && (
        <View style={[styles.note, { backgroundColor: theme.backgroundElement }]}>
          <ThemedText style={{ color: done.ok ? theme.success : theme.danger }}>
            {done.ok
              ? tr('Проект запущен', 'The project is running')
              : tr('Не запустился', 'Did not start')}
          </ThemedText>
          <ThemedText type="code" style={styles.log} selectable numberOfLines={30}>
            {done.log}
          </ThemedText>
          {done.ok && (
            <Chip
              label={tr('К проектам Compose', 'To Compose projects')}
              tone="accent"
              onPress={() => router.replace({ pathname: '/server/[id]/compose', params: { id } })}
            />
          )}
        </View>
      )}
      <Button
        title={tr('Создать и запустить', 'Create and start')}
        loading={busy === 'up'}
        disabled={!name || !yaml.trim() || !!busy}
        onPress={up}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  pad: { padding: Spacing.three, gap: Spacing.two },
  row: { flexDirection: 'row', gap: Spacing.two },
  code: {
    minHeight: 260,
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
