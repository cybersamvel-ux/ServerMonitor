import * as Clipboard from 'expo-clipboard';
import { Stack, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Pressable, StyleSheet, TextInput, View } from 'react-native';

import { Button } from '@/components/button';
import { ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Chip, ErrorText, Input, notify } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import {
  runScriptContainer,
  SCRIPT_TIMEOUT_SEC,
  scriptCommand,
  type ScriptRun,
} from '@/lib/docker-run';
import { tr } from '@/lib/i18n';
import { getServer } from '@/lib/servers';
import { saveSnippet } from '@/lib/snippets';
import { useBusyState } from '@/lib/refresh-tracker';

const IMAGES = ['alpine', 'ubuntu', 'python:3-alpine', 'node:lts-alpine', 'curlimages/curl'];

/** A script piped into a throwaway container (`docker run --rm -i image sh -s`). */
export default function DockerScriptScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const [image, setImage] = useState('alpine');
  const [shell, setShell] = useState<'sh' | 'bash'>('sh');
  const [script, setScript] = useState('');
  const [mount, setMount] = useState('');
  const [network, setNetwork] = useState('');
  const [busy, setBusy] = useBusyState(false, 'busy');
  const [out, setOut] = useState<ScriptRun | null>(null);
  const [error, setError] = useState<unknown>(null);

  const volumes = () => {
    const m = mount.trim();
    if (!m) return [];
    const [source, target] = m.split(':');
    if (!source || !target?.startsWith('/'))
      throw new Error(
        tr(
          'Папка: /путь/на/сервере:/путь/в/контейнере',
          'Folder: /path/on/server:/path/in/container',
        ),
      );
    return [{ source, target, ro: false }];
  };

  const run = async () => {
    const s = id ? getServer(id) : undefined;
    if (!s || !script.trim()) return;
    setBusy(true);
    setError(null);
    setOut(null);
    try {
      setOut(
        await runScriptContainer(s, {
          image,
          script,
          shell,
          volumes: volumes(),
          network: network.trim(),
        }),
      );
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    try {
      const command = scriptCommand({
        image,
        script,
        shell,
        volumes: volumes(),
        network: network.trim(),
      });
      await saveSnippet({
        name: `${image}: ${script.trim().split('\n')[0].slice(0, 40)}`,
        command,
        root: true,
      });
      notify(
        tr('Сохранено', 'Saved'),
        tr('Скрипт добавлен в сниппеты.', 'The script was added to snippets.'),
      );
    } catch (e) {
      notify(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <Screen>
      <Stack.Screen options={{ title: tr('Скрипт в контейнере', 'Script in a container') }} />
      <ListSection
        header={tr('Образ', 'Image')}
        footer={tr(
          'Контейнер создаётся на время скрипта и удаляется после него. Файлы сохраняются только в подключённой папке.',
          'The container exists only while the script runs and is removed afterwards. Files persist only in a mounted folder.',
        )}>
        <View style={styles.pad}>
          <Input value={image} onChangeText={(v) => setImage(v.trim())} placeholder="alpine" />
          <View style={styles.wrap}>
            {IMAGES.map((i) => (
              <Chip key={i} label={i} active={image === i} onPress={() => setImage(i)} />
            ))}
          </View>
          <View style={styles.wrap}>
            <Chip label="sh" active={shell === 'sh'} onPress={() => setShell('sh')} />
            <Chip label="bash" active={shell === 'bash'} onPress={() => setShell('bash')} />
          </View>
        </View>
      </ListSection>

      <ListSection
        header={tr('Скрипт', 'Script')}
        footer={tr(
          `До ${SCRIPT_TIMEOUT_SEC / 60} минут, без интерактивного ввода.`,
          `Up to ${SCRIPT_TIMEOUT_SEC / 60} minutes, no interactive input.`,
        )}>
        <View style={styles.pad}>
          <TextInput
            value={script}
            onChangeText={setScript}
            multiline
            autoCapitalize="none"
            autoCorrect={false}
            placeholder={'apk add --no-cache curl\ncurl -sI https://example.com'}
            placeholderTextColor={theme.textSecondary}
            style={[
              styles.code,
              {
                color: theme.text,
                backgroundColor: theme.backgroundElement,
                borderColor: theme.border,
              },
            ]}
          />
          <Input
            value={mount}
            onChangeText={setMount}
            placeholder={tr(
              'Папка (необязательно): /srv/data:/data',
              'Folder (optional): /srv/data:/data',
            )}
          />
          <Input
            value={network}
            onChangeText={setNetwork}
            placeholder={tr('Сеть Docker (необязательно)', 'Docker network (optional)')}
          />
        </View>
      </ListSection>

      <Button
        title={tr('Выполнить', 'Run')}
        loading={busy}
        disabled={busy || !script.trim()}
        onPress={run}
      />
      <Button
        title={tr('Сохранить как сниппет', 'Save as snippet')}
        variant="secondary"
        disabled={!script.trim()}
        onPress={save}
      />
      <ErrorText error={error} />
      {out && (
        <Pressable onLongPress={() => Clipboard.setStringAsync(out.out)}>
          <ThemedText type="small" style={{ color: out.rc ? theme.danger : theme.textSecondary }}>
            {out.rc === 124
              ? tr('Время вышло', 'Timed out')
              : `${tr('Код выхода', 'Exit code')} ${out.rc} · ${(out.ms / 1000).toFixed(1)} ${tr('с', 's')}`}
          </ThemedText>
          <ThemedText type="code" style={styles.out} selectable>
            {out.out || tr('(пусто)', '(empty)')}
          </ThemedText>
        </Pressable>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  pad: { padding: Spacing.three, gap: Spacing.two },
  wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  code: {
    minHeight: 160,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    padding: 10,
    fontFamily: 'Menlo',
    fontSize: 13,
    textAlignVertical: 'top',
  },
  out: { fontSize: 12, lineHeight: 17 },
});
