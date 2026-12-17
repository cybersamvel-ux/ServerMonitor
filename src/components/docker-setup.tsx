import { useEffect, useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet, View } from 'react-native';
import { SymbolView } from 'expo-symbols';

import { Button } from '@/components/button';
import { JobLog } from '@/components/job-log';
import { ThemedText } from '@/components/themed-text';
import { useTheme } from '@/hooks/use-theme';
import {
  installComposePlugin,
  installDocker,
  parseState,
  startDocker,
  STATE_COMMAND,
} from '@/lib/docker-tools';
import type { JobProgress } from '@/lib/jobs';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';

const parse = (r: { stdout: string }) => parseState(r.stdout);

/**
 * Shown on the Docker screen when Docker is missing, stopped or has no
 * Compose: installs it the way Docker documents, or starts it.
 */
export function DockerSetup({
  id,
  onReady,
  onNeedsSetup,
}: {
  id: string;
  onReady: () => void;
  /** true while Docker is missing / stopped / being installed: the screen hides its own errors. */
  onNeedsSetup?: (needs: boolean) => void;
}) {
  const theme = useTheme();
  const q = useShellQuery(id, STATE_COMMAND, parse, { root: true });
  const [job, setJob] = useState<JobProgress | null>(null);
  const [running, setRunning] = useState<'install' | 'compose' | 'start' | null>(null);
  const st = q.data;
  const needs = !!running || (!!st && (!st.installed || !st.running));
  useEffect(() => {
    onNeedsSetup?.(needs);
  }, [needs, onNeedsSetup]);

  const go = async (what: 'install' | 'compose' | 'start') => {
    const s = getServer(id);
    if (!s) return;
    setRunning(what);
    setJob(null);
    try {
      if (what === 'install') await installDocker(s, setJob);
      else if (what === 'compose') await installComposePlugin(s, setJob);
      else await startDocker(s);
      q.refresh();
      onReady();
    } catch (e) {
      Alert.alert('Не получилось', e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(null);
    }
  };

  const confirmInstall = () =>
    Alert.alert(
      'Установить Docker?',
      `Как в официальной инструкции Docker: подключу их репозиторий${st?.os ? ` для ${st.os}` : ''}, поставлю Docker Engine, containerd, Buildx и Compose, включу автозапуск. Конфликтующие пакеты из системы (docker.io, podman-docker) будут удалены. Займёт 1–5 минут.`,
      [
        { text: 'Отмена', style: 'cancel' },
        { text: 'Установить', onPress: () => go('install') },
      ],
    );

  // Nothing until the state is known: the screen shows its own spinner meanwhile.
  if (!st) return null;
  if (st.installed && st.running && st.compose && !running) return null;

  const title = !st.installed
    ? 'Docker не установлен'
    : !st.running
      ? 'Docker не запущен'
      : 'Нет Docker Compose';
  const text = !st.installed
    ? 'Поставлю из официального репозитория Docker — свежие версии и обновления вместе с системой.'
    : !st.running
      ? 'Служба Docker остановлена — контейнеры не работают.'
      : st.composeV1
        ? 'Есть только старый docker-compose (v1) — он больше не поддерживается. Поставлю плагин docker compose.'
        : 'Без плагина compose не работают проекты docker-compose.yml.';

  return (
    <View style={styles.wrap}>
      {!running && (
        <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
          <View style={styles.head}>
            <View style={[styles.icon, { backgroundColor: '#0A84FF' }]}>
              <SymbolView
                name={{ ios: 'shippingbox.fill', android: 'inventory_2', web: 'inventory_2' }}
                size={20}
                tintColor="#fff"
              />
            </View>
            <View style={styles.flex}>
              <ThemedText style={styles.title}>{title}</ThemedText>
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>{text}</ThemedText>
            </View>
          </View>
          <Button
            title={
              !st.installed
                ? 'Установить Docker'
                : !st.running
                  ? 'Запустить Docker'
                  : 'Установить Compose'
            }
            onPress={() =>
              !st.installed ? confirmInstall() : !st.running ? go('start') : go('compose')
            }
          />
          {st.installed && st.distroPackage && (
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              Docker стоит из пакета системы (docker.io) — он обычно старее официального.
            </ThemedText>
          )}
        </View>
      )}
      {running && running !== 'start' && (
        <JobLog
          title={running === 'install' ? 'Устанавливаю Docker…' : 'Устанавливаю Docker Compose…'}
          job={job}
          running
        />
      )}
      {running === 'start' && <ActivityIndicator style={styles.loader} />}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 12 },
  loader: { marginTop: 24 },
  card: { borderRadius: 16, padding: 16, gap: 12 },
  head: { flexDirection: 'row', gap: 12, alignItems: 'center' },
  icon: { width: 40, height: 40, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  flex: { flex: 1, gap: 2 },
  title: { fontSize: 17, fontWeight: '600' },
  small: { fontSize: 13, lineHeight: 18 },
});
