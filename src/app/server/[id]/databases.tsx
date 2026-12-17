import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ErrorText } from '@/components/ui';
import { showSheet } from '@/lib/action-sheet';
import { DB_COMMAND, DB_NAMES, parseDatabases, restartDb, type Db } from '@/lib/databases';
import { formatBytes } from '@/lib/metrics';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';

const parse = (r: { stdout: string }) => parseDatabases(r.stdout);

const ICONS = {
  postgres: { ios: 'cylinder.split.1x2.fill', android: 'database', web: 'database' },
  mysql: { ios: 'cylinder.fill', android: 'database', web: 'database' },
  redis: { ios: 'bolt.horizontal.fill', android: 'bolt', web: 'bolt' },
} as const;

function summary(d: Db) {
  if (!d.active) return 'остановлена';
  if (d.error) return d.error;
  const parts: string[] = [];
  if (d.conns != null) parts.push(`подключений ${d.conns}${d.maxConns ? ` из ${d.maxConns}` : ''}`);
  if (d.kind === 'redis') {
    if (d.memory != null)
      parts.push(
        `память ${formatBytes(d.memory)}${d.maxMemory ? ` из ${formatBytes(d.maxMemory)}` : ''}`,
      );
    if (d.keys != null) parts.push(`ключей ${d.keys.toLocaleString('ru-RU')}`);
    if (d.role && d.role !== 'master') parts.push(`роль ${d.role}`);
  } else if (d.sizes.length) {
    parts.push(`всего ${formatBytes(d.sizes.reduce((s, x) => s + x.bytes, 0))}`);
  }
  return parts.join(' · ') || 'работает';
}

export default function DatabasesScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const q = useShellQuery(id, DB_COMMAND, parse, { root: true });
  const [busy, setBusy] = useState<string | null>(null);
  const dbs = q.data ?? [];

  const menu = (d: Db) => {
    const s = getServer(id);
    if (!s) return;
    const key = `${d.where}:${d.name}`;
    showSheet(
      `${DB_NAMES[d.kind]} · ${d.name}`,
      d.where === 'docker' ? 'в контейнере Docker' : undefined,
      [
        {
          text: 'Журнал',
          run: () =>
            d.where === 'docker'
              ? router.push({
                  pathname: '/server/[id]/logs',
                  params: { id, container: d.name, name: d.name },
                })
              : router.push({ pathname: '/server/[id]/syslog', params: { id, unit: d.name } }),
        },
        {
          text: d.active ? 'Перезапустить' : 'Запустить',
          destructive: d.active,
          run: () =>
            Alert.alert(
              `${d.active ? 'Перезапустить' : 'Запустить'} ${DB_NAMES[d.kind]}?`,
              d.active
                ? 'Текущие подключения оборвутся, приложения переподключатся через несколько секунд.'
                : undefined,
              [
                { text: 'Отмена', style: 'cancel' },
                {
                  text: d.active ? 'Перезапустить' : 'Запустить',
                  style: d.active ? 'destructive' : 'default',
                  onPress: async () => {
                    setBusy(key);
                    try {
                      await restartDb(s, d);
                      q.refresh();
                    } catch (e) {
                      Alert.alert('Не получилось', e instanceof Error ? e.message : String(e));
                    } finally {
                      setBusy(null);
                    }
                  },
                },
              ],
            ),
        },
      ],
    );
  };

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <ErrorText error={q.error} />
      {q.loading && !q.data && <ActivityIndicator style={styles.loader} />}
      {q.data && !dbs.length && (
        <ListSection footer="Ищу PostgreSQL, MySQL/MariaDB и Redis — установленные на сервере и в контейнерах Docker.">
          <ListRow
            icon={{ ios: 'cylinder', android: 'database', web: 'database' }}
            iconColor="#8E8E93"
            title="Баз данных не нашлось"
          />
        </ListSection>
      )}
      {dbs.map((d) => {
        const key = `${d.where}:${d.name}`;
        const hot = d.conns != null && d.maxConns ? d.conns / d.maxConns >= 0.8 : false;
        const mem = d.memory && d.maxMemory ? d.memory / d.maxMemory >= 0.9 : false;
        return (
          <ListSection
            key={key}
            header={`${DB_NAMES[d.kind]}${d.where === 'docker' ? ` · контейнер ${d.name}` : ''}`}
            footer={
              hot
                ? 'Подключений почти под лимит — новые клиенты скоро начнут получать отказ.'
                : mem
                  ? 'Память Redis почти кончилась — он начнёт выбрасывать ключи или отказывать в записи.'
                  : undefined
            }>
            <ListRow
              icon={ICONS[d.kind]}
              iconColor={!d.active || d.error ? '#FF3B30' : hot || mem ? '#FF9500' : '#34C759'}
              title={
                !d.version
                  ? DB_NAMES[d.kind]
                  : /^[a-z]/i.test(d.version)
                    ? d.version
                    : `${DB_NAMES[d.kind].split(' ')[0]} ${d.version}`
              }
              subtitle={summary(d)}
              right={busy === key ? <ActivityIndicator /> : undefined}
              onPress={() => menu(d)}
            />
            {d.sizes.slice(0, 12).map((x) => (
              <ListRow
                key={x.name}
                icon={{ ios: 'tablecells', android: 'table_chart', web: 'table_chart' }}
                iconColor="#8E8E93"
                title={x.name}
                subtitle={formatBytes(x.bytes)}
              />
            ))}
            {d.sizes.length > 12 && (
              <ListRow
                icon={{ ios: 'ellipsis', android: 'more_horiz', web: 'more_horiz' }}
                iconColor="#8E8E93"
                title={`ещё ${d.sizes.length - 12}`}
              />
            )}
          </ListSection>
        );
      })}
      {dbs.length > 0 && (
        <ListSection footer="Только чтение: версия, подключения, размеры. Вход — как настроили пакеты: postgres через su, MySQL root по сокету или debian.cnf, пароль Redis из redis.conf; в Docker — из переменных контейнера (POSTGRES_USER, MYSQL_ROOT_PASSWORD, REDIS_PASSWORD).">
          <ListRow
            icon={{
              ios: 'arrow.left.arrow.right.circle.fill',
              android: 'swap_horiz',
              web: 'swap_horiz',
            }}
            iconColor="#5856D6"
            title="Открыть веб-панель базы"
            subtitle="pgAdmin, Adminer и т. п. через туннель"
            chevron
            onPress={() => router.push(`/server/${id}/tunnel`)}
          />
        </ListSection>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  loader: { marginTop: 40 },
});
