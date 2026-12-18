import { useEffect } from 'react';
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
  stateCommand,
} from '@/lib/docker-tools';
import { tr } from '@/lib/i18n';
import { useBusyState, useTaskState } from '@/lib/refresh-tracker';
import type { JobProgress } from '@/lib/jobs';
import { distroFamily, isWindows, useServerPlatform } from '@/lib/platform';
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
  const platform = useServerPlatform(id);
  const win = isWindows(platform);
  // Docker's own repository exists for Debian/Ubuntu/Raspberry Pi OS and Fedora/RHEL; elsewhere the distro's packages.
  const fam = distroFamily(platform);
  const ownRepo = !platform || fam === 'debian' || fam === 'rhel';
  const q = useShellQuery(id, stateCommand(platform), parse, { root: true });
  const [job, setJob] = useTaskState<JobProgress | null>('DockerSetup.job', null);
  const [running, setRunning] = useBusyState<'install' | 'compose' | 'start' | null>(
    null,
    'DockerSetup.running',
  );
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
      Alert.alert(
        tr('Не получилось', 'Something went wrong'),
        e instanceof Error ? e.message : String(e),
      );
    } finally {
      setRunning(null);
    }
  };

  const confirmInstall = () =>
    Alert.alert(
      tr('Установить Docker?', 'Install Docker?'),
      ownRepo
        ? tr(
            `Как в официальной инструкции Docker: подключу их репозиторий${st?.os ? ` для ${st.os}` : ''}, поставлю Docker Engine, containerd, Buildx и Compose, включу автозапуск. Конфликтующие пакеты из системы (docker.io, podman-docker) будут удалены. Займёт 1–5 минут.`,
            `Following Docker’s official guide: adds their repository${st?.os ? ` for ${st.os}` : ''}, installs Docker Engine, containerd, Buildx and Compose, and enables autostart. Conflicting system packages (docker.io, podman-docker) will be removed. Takes 1–5 minutes.`,
          )
        : tr(
            `Поставлю Docker и Compose из репозитория ${platform?.pretty ?? 'системы'} и включу автозапуск. Займёт 1–5 минут.`,
            `Installs Docker and Compose from the ${platform?.pretty ?? 'system'} repository and enables autostart. Takes 1–5 minutes.`,
          ),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        { text: tr('Установить', 'Install'), onPress: () => go('install') },
      ],
    );

  // Nothing until the state is known: the screen shows its own spinner meanwhile.
  if (!st) return null;
  if (st.installed && st.running && st.compose && !running) return null;

  const title = !st.installed
    ? tr('Docker не установлен', 'Docker is not installed')
    : !st.running
      ? tr('Docker не запущен', 'Docker is not running')
      : tr('Нет Docker Compose', 'No Docker Compose');
  const text = !st.installed
    ? win
      ? tr(
          'Поставьте Docker Desktop или Docker Engine для Windows Server вручную — приложение подхватит его сам.',
          'Install Docker Desktop or Docker Engine for Windows Server by hand — the app will pick it up.',
        )
      : ownRepo
        ? tr(
            'Поставлю из официального репозитория Docker — свежие версии и обновления вместе с системой.',
            'Installs from Docker’s official repository: current versions, updated along with the system.',
          )
        : tr(
            'Поставлю из репозитория системы — обновления вместе с системой.',
            'Installs from the system repository, updated along with the system.',
          )
    : st.podman
      ? tr(
          'Здесь вместо Docker — Podman. Контейнеры, образы и логи работают, а проекты docker-compose.yml — только с Podman 4.7 и новее (podman compose). Обновите Podman из репозитория системы.',
          'Podman stands in for Docker here. Containers, images and logs work; docker-compose.yml projects need Podman 4.7 or newer (podman compose). Update Podman from the system repository.',
        )
      : !st.running
        ? tr(
            'Служба Docker остановлена — контейнеры не работают.',
            'The Docker service is stopped, so containers are not running.',
          )
        : win
          ? tr(
              'Нет docker compose — обновите Docker Desktop / Docker Engine.',
              'No docker compose — update Docker Desktop / Docker Engine.',
            )
          : st.composeV1
            ? tr(
                'Есть только старый docker-compose (v1) — он больше не поддерживается. Поставлю плагин docker compose.',
                'Only the old docker-compose (v1) is installed, and it is no longer supported. Installs the docker compose plugin.',
              )
            : tr(
                'Без плагина compose не работают проекты docker-compose.yml.',
                'docker-compose.yml projects need the compose plugin.',
              );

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
          {!(win && st.running) && !(win && !st.installed) && !st.podman && (
            <Button
              title={
                !st.installed
                  ? tr('Установить Docker', 'Install Docker')
                  : !st.running
                    ? tr('Запустить Docker', 'Start Docker')
                    : tr('Установить Compose', 'Install Compose')
              }
              onPress={() =>
                !st.installed ? confirmInstall() : !st.running ? go('start') : go('compose')
              }
            />
          )}
          {st.installed && st.distroPackage && (
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              {tr(
                'Docker стоит из пакета системы (docker.io) — он обычно старее официального.',
                'Docker comes from the system package (docker.io), which is usually older than the official one.',
              )}
            </ThemedText>
          )}
        </View>
      )}
      {running && running !== 'start' && (
        <JobLog
          title={
            running === 'install'
              ? tr('Устанавливаю Docker…', 'Installing Docker…')
              : tr('Устанавливаю Docker Compose…', 'Installing Docker Compose…')
          }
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
