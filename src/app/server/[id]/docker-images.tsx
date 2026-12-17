import { useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { JobLog } from '@/components/job-log';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ErrorText } from '@/components/ui';
import {
  COMPOSE_COMMAND,
  composeAction,
  parseCompose,
  parseUpdates,
  pullImage,
  UPDATES_COMMAND,
  type ImageInfo,
} from '@/lib/docker-tools';
import type { JobProgress } from '@/lib/jobs';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';

const parseU = (r: { stdout: string }) => parseUpdates(r.stdout);
const parseC = (r: { stdout: string }) => parseCompose(r.stdout);

const STATUS: Record<ImageInfo['status'], { text: string; color: string }> = {
  update: { text: 'есть новая версия', color: '#FF9500' },
  current: { text: 'свежий', color: '#34C759' },
  local: { text: 'собран на сервере — не проверить', color: '#8E8E93' },
  auth: { text: 'приватный реестр — нужен вход', color: '#8E8E93' },
  pinned: { text: 'закреплён по digest', color: '#8E8E93' },
  unknown: { text: 'реестр не ответил', color: '#8E8E93' },
};

export default function DockerImagesScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const q = useShellQuery(id, UPDATES_COMMAND, parseU, { root: true });
  const compose = useShellQuery(id, COMPOSE_COMMAND, parseC, { root: true });
  const [job, setJob] = useState<JobProgress | null>(null);
  const [running, setRunning] = useState<string | null>(null);
  const data = q.data === 'no-curl' ? null : q.data;
  const updates = (data ?? []).filter((i) => i.status === 'update');
  const rest = (data ?? []).filter((i) => i.status !== 'update');

  const update = async (img: ImageInfo) => {
    const s = getServer(id);
    if (!s) return;
    setRunning(img.image);
    setJob(null);
    try {
      // Compose services are pulled and recreated by compose; the rest only pulled.
      const byProject = new Map<string, string[]>();
      for (const c of img.containers)
        if (c.project && c.service)
          byProject.set(c.project, [...(byProject.get(c.project) ?? []), c.service]);
      const projects = compose.data ?? [];
      for (const [name, services] of byProject) {
        const p = projects.find((x) => x.name === name);
        if (!p) continue;
        for (const svc of new Set(services)) await composeAction(s, p, 'update', setJob, svc);
      }
      const standalone = img.containers.filter((c) => !c.project);
      if (standalone.length || !byProject.size) {
        await pullImage(s, img.image, setJob);
        if (standalone.length)
          Alert.alert(
            'Образ скачан',
            `${standalone.map((c) => c.name).join(', ')} — запущен без Compose, поэтому пересоздать его с прежними настройками приложение не может. Пересоздайте контейнер той же командой docker run, что и раньше.`,
          );
      }
      q.refresh();
    } catch (e) {
      Alert.alert('Не обновлено', e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(null);
    }
  };

  const updateAll = () =>
    Alert.alert(
      `Обновить ${updates.length}?`,
      'Скачаю новые версии и пересоздам контейнеры Compose. Сервисы будут недоступны несколько секунд, данные в томах сохранятся.',
      [
        { text: 'Отмена', style: 'cancel' },
        {
          text: 'Обновить',
          onPress: async () => {
            for (const img of updates) await update(img);
          },
        },
      ],
    );

  const row = (img: ImageInfo) => (
    <ListRow
      key={img.image}
      icon={{ ios: 'shippingbox.fill', android: 'inventory_2', web: 'inventory_2' }}
      iconColor={STATUS[img.status].color}
      title={img.image}
      subtitle={`${STATUS[img.status].text} · ${img.containers.map((c) => c.name).join(', ') || 'не используется'}`}
      right={running === img.image ? <ActivityIndicator /> : undefined}
      onPress={
        img.status === 'update' && !running
          ? () =>
              Alert.alert(
                `Обновить ${img.image}?`,
                img.containers.some((c) => c.project)
                  ? 'Скачаю новую версию и пересоздам контейнер через Compose.'
                  : 'Скачаю новую версию образа.',
                [
                  { text: 'Отмена', style: 'cancel' },
                  { text: 'Обновить', onPress: () => update(img) },
                ],
              )
          : undefined
      }
    />
  );

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <ErrorText error={q.error} />
      {q.data === 'no-curl' && (
        <ErrorText error="На сервере нет curl — поставьте его, чтобы проверять образы." />
      )}
      {q.loading && !q.data && (
        <ListSection footer="Спрашиваю реестры о текущих версиях тегов. Это не скачивание и не тратит лимит Docker Hub.">
          <ActivityIndicator style={styles.inner} />
        </ListSection>
      )}
      {running && <JobLog title={`Обновляю ${running}`} job={job} running />}
      {data && (
        <>
          <ListSection
            header={updates.length ? `Есть обновления: ${updates.length}` : 'Обновлений нет'}
            footer="Для тега (например, nginx:latest или postgres:16) проверяется, не выпустили ли под ним новую сборку. Переход на новый мажорный тег (16 → 17) — вручную в compose-файле.">
            {updates.length ? (
              updates.map(row)
            ) : (
              <ListRow
                icon={{
                  ios: 'checkmark.circle.fill',
                  android: 'check_circle',
                  web: 'check_circle',
                }}
                iconColor="#34C759"
                title="Все образы свежие"
              />
            )}
          </ListSection>
          {updates.length > 1 && !running && (
            <View style={styles.pad}>
              <Button title={`Обновить всё (${updates.length})`} onPress={updateAll} />
            </View>
          )}
          {rest.length > 0 && <ListSection header="Остальные">{rest.map(row)}</ListSection>}
        </>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  inner: { padding: 16 },
  pad: { paddingHorizontal: 4 },
});
