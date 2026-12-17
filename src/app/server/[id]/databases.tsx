import { router, useLocalSearchParams } from 'expo-router';
import * as Sharing from 'expo-sharing';
import { useState } from 'react';
import { ActivityIndicator, Alert, Platform, StyleSheet } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ErrorText } from '@/components/ui';
import { showSheet } from '@/lib/action-sheet';
import {
  DB_COMMAND,
  DB_NAMES,
  deleteDump,
  dumpDatabase,
  DUMPS_COMMAND,
  DUMPS_DIR,
  parseDatabases,
  parseDumps,
  restartDb,
  type Db,
  type DumpFile,
} from '@/lib/databases';
import { download } from '@/lib/files';
import { when } from '@/lib/history';
import { locale, tr } from '@/lib/i18n';
import { formatBytes } from '@/lib/metrics';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';

const parse = (r: { stdout: string }) => parseDatabases(r.stdout);

const ICONS = {
  postgres: { ios: 'cylinder.split.1x2.fill', android: 'database', web: 'database' },
  mysql: { ios: 'cylinder.fill', android: 'database', web: 'database' },
  redis: { ios: 'bolt.horizontal.fill', android: 'bolt', web: 'bolt' },
  mongo: { ios: 'leaf.fill', android: 'eco', web: 'eco' },
} as const;

const parseD = (r: { stdout: string }) => parseDumps(r.stdout);

function summary(d: Db) {
  if (!d.active) return tr('остановлена', 'stopped');
  if (d.error) return d.error;
  const parts: string[] = [];
  const of = tr('из', 'of');
  if (d.conns != null)
    parts.push(
      `${tr('подключений', 'connections')} ${d.conns}${d.maxConns ? ` ${of} ${d.maxConns}` : ''}`,
    );
  if (d.kind === 'redis') {
    if (d.memory != null)
      parts.push(
        `${tr('память', 'memory')} ${formatBytes(d.memory)}${d.maxMemory ? ` ${of} ${formatBytes(d.maxMemory)}` : ''}`,
      );
    if (d.keys != null) parts.push(`${tr('ключей', 'keys')} ${d.keys.toLocaleString(locale)}`);
    if (d.role && d.role !== 'master') parts.push(`${tr('роль', 'role')} ${d.role}`);
  } else if (d.sizes.length) {
    parts.push(`${tr('всего', 'total')} ${formatBytes(d.sizes.reduce((s, x) => s + x.bytes, 0))}`);
  }
  return parts.join(' · ') || tr('работает', 'running');
}

export default function DatabasesScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const q = useShellQuery(id, DB_COMMAND, parse, { root: true });
  const dumps = useShellQuery(id, DUMPS_COMMAND, parseD, { root: true });
  const [busy, setBusy] = useState<string | null>(null);
  const dbs = q.data ?? [];

  const dump = async (d: Db, dbName: string) => {
    const s = getServer(id);
    if (!s || busy) return;
    const key = `dump:${d.where}:${d.name}:${dbName}`;
    setBusy(key);
    try {
      const file = await dumpDatabase(s, d, dbName);
      dumps.refresh();
      Alert.alert(tr('Дамп готов', 'Dump ready'), file);
    } catch (e) {
      Alert.alert(
        tr('Не получилось', 'Something went wrong'),
        e instanceof Error ? e.message : String(e),
      );
    } finally {
      setBusy(null);
    }
  };

  const dumpMenu = (f: DumpFile) => {
    const s = getServer(id);
    if (!s) return;
    showSheet(f.file, `${when(f.at / 1000)} · ${formatBytes(f.kb * 1024)}`, [
      {
        text: tr('Скачать на телефон', 'Download to the phone'),
        run: async () => {
          setBusy(f.file);
          try {
            const local = await download(s, true, f.path, f.kb * 1024);
            if (Platform.OS === 'web' || !(await Sharing.isAvailableAsync()))
              Alert.alert(tr('Скачано', 'Downloaded'), local.uri);
            else await Sharing.shareAsync(local.uri, { dialogTitle: f.file });
          } catch (e) {
            Alert.alert(
              tr('Не скачалось', 'Download failed'),
              e instanceof Error ? e.message : String(e),
            );
          } finally {
            setBusy(null);
          }
        },
      },
      {
        text: tr('Удалить', 'Delete'),
        destructive: true,
        run: () =>
          Alert.alert(tr('Удалить дамп?', 'Delete the dump?'), f.file, [
            { text: tr('Отмена', 'Cancel'), style: 'cancel' },
            {
              text: tr('Удалить', 'Delete'),
              style: 'destructive',
              onPress: () =>
                deleteDump(s, f.file)
                  .then(dumps.refresh)
                  .catch((e) =>
                    Alert.alert(
                      tr('Не получилось', 'Something went wrong'),
                      String(e?.message ?? e),
                    ),
                  ),
            },
          ]),
      },
    ]);
  };

  const menu = (d: Db) => {
    const s = getServer(id);
    if (!s) return;
    const key = `${d.where}:${d.name}`;
    showSheet(
      `${DB_NAMES[d.kind]} · ${d.name}`,
      d.where === 'docker' ? tr('в контейнере Docker', 'in a Docker container') : undefined,
      [
        ...(d.active && !d.error && d.kind === 'redis'
          ? [{ text: tr('Снимок данных (RDB)', 'Data snapshot (RDB)'), run: () => dump(d, 'all') }]
          : []),
        ...(d.active && !d.error && d.kind !== 'redis'
          ? d.sizes.slice(0, 6).map((x) => ({
              text: tr(`Дамп базы ${x.name}`, `Dump database ${x.name}`),
              run: () => dump(d, x.name),
            }))
          : []),
        {
          text: tr('Журнал', 'Log'),
          run: () =>
            d.where === 'docker'
              ? router.push({
                  pathname: '/server/[id]/logs',
                  params: { id, container: d.name, name: d.name },
                })
              : router.push({ pathname: '/server/[id]/syslog', params: { id, unit: d.name } }),
        },
        {
          text: d.active ? tr('Перезапустить', 'Restart') : tr('Запустить', 'Start'),
          destructive: d.active,
          run: () =>
            Alert.alert(
              `${d.active ? tr('Перезапустить', 'Restart') : tr('Запустить', 'Start')} ${DB_NAMES[d.kind]}?`,
              d.active
                ? tr(
                    'Текущие подключения оборвутся, приложения переподключатся через несколько секунд.',
                    'Current connections will drop; apps will reconnect in a few seconds.',
                  )
                : undefined,
              [
                { text: tr('Отмена', 'Cancel'), style: 'cancel' },
                {
                  text: d.active ? tr('Перезапустить', 'Restart') : tr('Запустить', 'Start'),
                  style: d.active ? 'destructive' : 'default',
                  onPress: async () => {
                    setBusy(key);
                    try {
                      await restartDb(s, d);
                      q.refresh();
                    } catch (e) {
                      Alert.alert(
                        tr('Не получилось', 'Something went wrong'),
                        e instanceof Error ? e.message : String(e),
                      );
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
        <ListSection
          footer={tr(
            'Ищу PostgreSQL, MySQL/MariaDB, Redis и MongoDB — установленные на сервере и в контейнерах Docker (и остановленные).',
            'Looks for PostgreSQL, MySQL/MariaDB, Redis and MongoDB — installed on the server or in Docker containers (stopped ones too).',
          )}>
          <ListRow
            icon={{ ios: 'cylinder', android: 'database', web: 'database' }}
            iconColor="#8E8E93"
            title={tr('Баз данных не нашлось', 'No databases found')}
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
            header={`${DB_NAMES[d.kind]}${d.where === 'docker' ? tr(` · контейнер ${d.name}`, ` · container ${d.name}`) : ''}`}
            footer={
              hot
                ? tr(
                    'Подключений почти под лимит — новые клиенты скоро начнут получать отказ.',
                    'Connections are near the limit — new clients will soon be refused.',
                  )
                : mem
                  ? tr(
                      'Память Redis почти кончилась — он начнёт выбрасывать ключи или отказывать в записи.',
                      'Redis is almost out of memory — it will start evicting keys or refusing writes.',
                    )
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
                subtitle={`${formatBytes(x.bytes)}${d.active ? tr(' · нажмите для дампа', ' · tap to dump') : ''}`}
                right={
                  busy === `dump:${d.where}:${d.name}:${x.name}` ? <ActivityIndicator /> : undefined
                }
                onPress={
                  d.active && !d.error
                    ? () =>
                        Alert.alert(
                          tr(`Сделать дамп ${x.name}?`, `Dump ${x.name}?`),
                          tr(
                            `Файл ляжет в ${DUMPS_DIR} на сервере, его можно будет скачать.`,
                            `The file goes to ${DUMPS_DIR} on the server; you can download it.`,
                          ),
                          [
                            { text: tr('Отмена', 'Cancel'), style: 'cancel' },
                            { text: tr('Сделать дамп', 'Dump'), onPress: () => dump(d, x.name) },
                          ],
                        )
                    : undefined
                }
              />
            ))}
            {d.sizes.length > 12 && (
              <ListRow
                icon={{ ios: 'ellipsis', android: 'more_horiz', web: 'more_horiz' }}
                iconColor="#8E8E93"
                title={tr(`ещё ${d.sizes.length - 12}`, `${d.sizes.length - 12} more`)}
              />
            )}
          </ListSection>
        );
      })}
      {!!dumps.data?.length && (
        <ListSection header={tr('Дампы', 'Dumps')} footer={DUMPS_DIR}>
          {dumps.data.map((f) => (
            <ListRow
              key={f.file}
              icon={{ ios: 'doc.zipper', android: 'folder_zip', web: 'folder_zip' }}
              iconColor="#FF9F0A"
              title={f.file}
              subtitle={`${when(f.at / 1000)} · ${formatBytes(f.kb * 1024)}`}
              right={busy === f.file ? <ActivityIndicator /> : undefined}
              onPress={() => dumpMenu(f)}
              chevron
            />
          ))}
        </ListSection>
      )}
      {dbs.length > 0 && (
        <ListSection
          footer={tr(
            'Версия, подключения, размеры; дамп — по нажатию на базу. Вход — как настроили пакеты: postgres через su, MySQL root по сокету или debian.cnf, пароль Redis из redis.conf; в Docker — из переменных контейнера (POSTGRES_USER, MYSQL_ROOT_PASSWORD, MONGO_INITDB_ROOT_*, REDIS_PASSWORD или --requirepass).',
            'Version, connections, sizes; tap a database to dump it. Login uses what the packages set up: postgres via su, MySQL root via socket or debian.cnf, the Redis password from redis.conf; in Docker, the container variables (POSTGRES_USER, MYSQL_ROOT_PASSWORD, MONGO_INITDB_ROOT_*, REDIS_PASSWORD или --requirepass).',
          )}>
          <ListRow
            icon={{
              ios: 'arrow.left.arrow.right.circle.fill',
              android: 'swap_horiz',
              web: 'swap_horiz',
            }}
            iconColor="#5856D6"
            title={tr('Открыть веб-панель базы', 'Open database web panel')}
            subtitle={tr(
              'pgAdmin, Adminer и т. п. через туннель',
              'pgAdmin, Adminer, etc. via a tunnel',
            )}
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
