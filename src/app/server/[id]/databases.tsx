import { router, useLocalSearchParams } from 'expo-router';
import * as Sharing from 'expo-sharing';
import { ActivityIndicator, Alert, Platform, StyleSheet } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { confirmAction, ErrorText } from '@/components/ui';
import { PanelNotice } from '@/components/panel-notice';
import { ScreenSkeleton } from '@/components/skeleton';
import { showSheet } from '@/lib/action-sheet';
import {
  ADMINER_PORT,
  DB_COMMAND,
  DB_CONFIGS_COMMAND,
  DB_NAMES,
  DB_PANELS_COMMAND,
  DB_PORTS,
  DB_PRECHECK_COMMAND,
  parseDbPrecheck,
  INSTALL_DB_TEXT,
  installAdminer,
  installDb,
  panelTitle,
  parseDbConfigs,
  parseDbPanels,
  removeAdminer,
  SM_ADMINER,
  uninstallDb,
  type DbKind,
  type InstallableDb,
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
import { useTheme } from '@/hooks/use-theme';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { useBusyState } from '@/lib/refresh-tracker';

const parse = (r: { stdout: string }) => parseDatabases(r.stdout);

const ICONS = {
  postgres: { ios: 'cylinder.split.1x2.fill', android: 'database', web: 'database' },
  mysql: { ios: 'cylinder.fill', android: 'database', web: 'database' },
  redis: { ios: 'bolt.horizontal.fill', android: 'bolt', web: 'bolt' },
  mongo: { ios: 'leaf.fill', android: 'eco', web: 'eco' },
} as const;

const parseD = (r: { stdout: string }) => parseDumps(r.stdout);
const parseC = (r: { stdout: string }) => parseDbConfigs(r.stdout);
const parseP = (r: { stdout: string }) => parseDbPanels(r.stdout);
const parsePre = (r: { stdout: string }) => parseDbPrecheck(r.stdout);

const baseName = (f: string) => f.split('/').pop() ?? f;
const dirName = (f: string) => f.slice(0, f.lastIndexOf('/')) || '/';

/** Docker catalog template per database. */
const DOCKER_TEMPLATE: Record<DbKind, string> = {
  postgres: 'postgres',
  mysql: 'mariadb',
  redis: 'redis',
  mongo: 'mongo',
};

const INSTALL_ROWS: { kind: DbKind; color: string; about: string }[] = [
  {
    kind: 'postgres',
    color: '#336791',
    about: tr('Надёжная SQL-база для большинства приложений', 'A solid SQL database for most apps'),
  },
  {
    kind: 'mysql',
    color: '#C0765A',
    about: tr('MySQL-совместимая: WordPress, PHP-сайты', 'MySQL-compatible: WordPress, PHP sites'),
  },
  {
    kind: 'redis',
    color: '#DC382D',
    about: tr('Кэш и очереди в памяти', 'In-memory cache and queues'),
  },
  {
    kind: 'mongo',
    color: '#47A248',
    about: tr('Документная база (JSON). Только в Docker', 'Document database (JSON). Docker only'),
  },
];

const ROW_TITLE: Record<DbKind, string> = {
  postgres: 'PostgreSQL',
  mysql: 'MariaDB / MySQL',
  redis: 'Redis',
  mongo: 'MongoDB',
};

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
  const theme = useTheme();
  const q = useShellQuery(id, DB_COMMAND, parse, { root: true });
  const dumps = useShellQuery(id, DUMPS_COMMAND, parseD, { root: true });
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');
  const dbs = q.data ?? [];
  const conf = useShellQuery(id, DB_CONFIGS_COMMAND, parseC, { root: true });
  const panels = useShellQuery(id, DB_PANELS_COMMAND, parseP, { root: true });
  const pre = useShellQuery(id, DB_PRECHECK_COMMAND, parsePre, { root: true });
  const refreshAll = () => {
    q.refresh();
    conf.refresh();
    panels.refresh();
    pre.refresh();
  };

  /** Runs an action with a spinner on `key`; errors go to an alert. */
  const act = async (key: string, fn: () => Promise<unknown>, done?: string) => {
    setBusy(key);
    try {
      await fn();
      if (done) Alert.alert(done);
      refreshAll();
      return true;
    } catch (e) {
      Alert.alert(
        tr('Не получилось', 'Something went wrong'),
        e instanceof Error ? e.message : String(e),
      );
      return false;
    } finally {
      setBusy(null);
    }
  };

  const install = async (kind: InstallableDb) => {
    const s = getServer(id);
    if (!s || busy) return;
    const ok = await confirmAction(
      tr(`Установить ${INSTALL_DB_TEXT[kind]}?`, `Install ${INSTALL_DB_TEXT[kind]}?`),
      tr(
        'Пакет из репозитория системы. База будет слушать только этот сервер (127.0.0.1) — снаружи её не видно. Займёт до пары минут.',
        'A package from the system repositories. It listens on this server only (127.0.0.1), not visible from outside. Takes up to a couple of minutes.',
      ),
      tr('Установить', 'Install'),
      false,
    );
    if (ok) await act(`install-${kind}`, () => installDb(s, kind), tr('Установлено', 'Installed'));
  };

  const remove = (d: Db) => {
    const s = getServer(id);
    if (!s || busy) return;
    const key = `rm-${d.where}:${d.name}`;
    showSheet(
      tr(`Удалить ${DB_NAMES[d.kind]}?`, `Remove ${DB_NAMES[d.kind]}?`),
      tr(
        'Приложения, которые с ней работают, перестанут работать. Сначала сделайте дампы нужных баз.',
        'Apps using it will stop working. Dump the databases you need first.',
      ),
      [
        {
          text: tr('Удалить программу, данные оставить', 'Remove the program, keep data'),
          destructive: true,
          run: () => act(key, () => uninstallDb(s, d, false), tr('Удалено', 'Removed')),
        },
        {
          text: tr('Удалить вместе со всеми данными', 'Remove with all data'),
          destructive: true,
          run: () =>
            Alert.alert(
              tr('Удалить все базы безвозвратно?', 'Delete all databases for good?'),
              tr(
                'Папка с данными и конфиги будут стёрты. Вернуть можно только из дампа.',
                'The data folder and configs are wiped. Only a dump can bring them back.',
              ),
              [
                { text: tr('Отмена', 'Cancel'), style: 'cancel' },
                {
                  text: tr('Удалить всё', 'Delete everything'),
                  style: 'destructive',
                  onPress: () => act(key, () => uninstallDb(s, d, true), tr('Удалено', 'Removed')),
                },
              ],
            ),
        },
      ],
    );
  };

  const openPanel = (port: number, title: string) =>
    router.push({ pathname: '/server/[id]/tunnel', params: { id, port: String(port), title } });

  /** Where this kind of database already is: "on the server", "container pg1"… */
  const existing = (kind: DbKind) =>
    dbs
      .filter((d) => d.kind === kind)
      .map((d) =>
        d.where === 'host'
          ? tr('на сервере', 'on the server')
          : tr(`в Docker (${d.name})`, `in Docker (${d.name})`),
      );

  /** Install: on the host or in Docker, minding what exists and which ports are taken. */
  const installMenu = (kind: DbKind) => {
    const pc = pre.data;
    if (!pc || busy) return;
    const port = DB_PORTS[kind];
    const have = existing(kind);
    const hostHas = dbs.some((d) => d.kind === kind && d.where === 'host') || pc.pkgs.has(kind);
    const portBusy = pc.busy.has(port);
    const holder = pc.byContainer[port]
      ? tr(`контейнер ${pc.byContainer[port]}`, `container ${pc.byContainer[port]}`)
      : hostHas
        ? tr(`${ROW_TITLE[kind]} на сервере`, `${ROW_TITLE[kind]} on the server`)
        : tr('другая программа', 'another program');

    const onHost = () => {
      if (portBusy)
        Alert.alert(
          tr(`Порт ${port} уже занят`, `Port ${port} is taken`),
          tr(
            `Его держит ${holder}. Вторая база на сервере на этом порту не запустится. Пользуйтесь существующей или поставьте новую в Docker на другом порту.`,
            `${holder} holds it. A second database on the server won’t start on this port. Use the existing one or put a new one in Docker on another port.`,
          ),
        );
      else void install(kind as InstallableDb);
    };
    const inDocker = () => {
      if (!pc.docker) {
        Alert.alert(
          tr('Docker не установлен', 'Docker isn’t installed'),
          tr(
            'Поставьте Docker в разделе «Docker» или установите базу на сервер.',
            'Install Docker in the Docker section, or install the database on the server.',
          ),
          [
            { text: tr('Отмена', 'Cancel'), style: 'cancel' },
            {
              text: tr('Открыть Docker', 'Open Docker'),
              onPress: () => router.push({ pathname: '/server/[id]/docker-apps', params: { id } }),
            },
          ],
        );
        return;
      }
      const go = () =>
        router.push({
          pathname: '/server/[id]/docker-run',
          params: { id, template: DOCKER_TEMPLATE[kind] },
        });
      if (portBusy)
        Alert.alert(
          tr(`Порт ${port} уже занят`, `Port ${port} is taken`),
          tr(
            `Его держит ${holder}. В форме контейнера поменяйте внешний порт на свободный, например ${port + 1}.`,
            `${holder} holds it. In the container form change the outside port to a free one, e.g. ${port + 1}.`,
          ),
          [{ text: tr('Понятно', 'OK'), onPress: go }],
        );
      else go();
    };

    showSheet(
      tr(`Установить ${ROW_TITLE[kind]}`, `Install ${ROW_TITLE[kind]}`),
      have.length
        ? tr(
            `Уже есть: ${have.join(', ')}. Обычно вторая не нужна — новую базу данных можно создать в существующей (например, через Adminer).`,
            `Already here: ${have.join(', ')}. Usually you don’t need a second one — create a new database inside the existing one (e.g. with Adminer).`,
          )
        : hostHas
          ? tr(
              'Пакет уже стоит на сервере, но сервис не найден или не запущен.',
              'The package is already on the server, but the service isn’t found or running.',
            )
          : undefined,
      [
        ...(kind !== 'mongo' && !hostHas
          ? [
              {
                text: portBusy
                  ? tr(`На сервер (порт ${port} занят)`, `On the server (port ${port} taken)`)
                  : tr('На сервер — пакетом из системы', 'On the server — system package'),
                run: onHost,
              },
            ]
          : []),
        {
          text: pc.docker
            ? tr('В Docker — контейнером', 'In Docker — as a container')
            : tr('В Docker (Docker не установлен)', 'In Docker (Docker isn’t installed)'),
          run: inDocker,
        },
      ],
    );
  };
  const panelList = panels.data ?? [];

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
    <Screen refreshing={q.loading && !!q.data} onRefresh={refreshAll}>
      <PanelNotice serverId={id} area="databases" />
      <ErrorText error={q.error} />
      {q.loading && !q.data && <ScreenSkeleton sections={[3, 3]} />}
      {q.data && !dbs.length && (
        <ListSection
          footer={tr(
            'Искал PostgreSQL, MySQL/MariaDB, Redis и MongoDB — на сервере и в контейнерах Docker (и остановленные). Поставить можно ниже.',
            'Looked for PostgreSQL, MySQL/MariaDB, Redis and MongoDB — on the server and in Docker containers (stopped ones too). You can install one below.',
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
            {d.where === 'host' &&
              (conf.data?.[d.kind] ?? []).map((f) => (
                <ListRow
                  key={f}
                  icon={{ ios: 'doc.text', android: 'description', web: 'description' }}
                  iconColor="#007AFF"
                  title={tr(`Конфиг: ${baseName(f)}`, `Config: ${baseName(f)}`)}
                  subtitle={dirName(f)}
                  chevron
                  onPress={() =>
                    router.push({
                      pathname: '/server/[id]/edit-file',
                      params: { id, path: f, root: '1' },
                    })
                  }
                />
              ))}
            {d.where === 'docker' ? (
              <ListRow
                icon={{ ios: 'shippingbox', android: 'inventory_2', web: 'inventory_2' }}
                iconColor="#0db7ed"
                title={tr('Контейнер', 'Container')}
                subtitle={tr(
                  'Настройки, журнал, удаление — на экране контейнера',
                  'Settings, log, removal — on the container screen',
                )}
                chevron
                onPress={() =>
                  router.push({ pathname: '/server/[id]/container', params: { id, cid: d.name } })
                }
              />
            ) : (
              <ListRow
                icon={{ ios: 'trash', android: 'delete', web: 'delete' }}
                iconColor="#FF3B30"
                title={tr(`Удалить ${DB_NAMES[d.kind]}`, `Remove ${DB_NAMES[d.kind]}`)}
                titleColor="#FF3B30"
                right={busy === `rm-${d.where}:${d.name}` ? <ActivityIndicator /> : undefined}
                onPress={() => remove(d)}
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
      {q.data && (
        <ListSection
          header={tr('Веб-панель', 'Web panel')}
          footer={tr(
            'Таблицы, запросы и пользователи в браузере. Панель открывается через SSH-туннель — в интернет ничего не выставляется. В Adminer сервер базы — 127.0.0.1 (для контейнеров — их опубликованный порт).',
            'Tables, queries and users in a browser. The panel opens through the SSH tunnel — nothing is exposed to the internet. In Adminer the database server is 127.0.0.1 (for containers, their published port).',
          )}>
          {panelList.map((p) => (
            <ListRow
              key={p.name}
              icon={{ ios: 'safari', android: 'open_in_browser', web: 'open_in_browser' }}
              iconColor="#5856D6"
              title={tr(`Открыть ${panelTitle(p)}`, `Open ${panelTitle(p)}`)}
              subtitle={
                p.port
                  ? tr(
                      `контейнер ${p.name} · порт ${p.port}`,
                      `container ${p.name} · port ${p.port}`,
                    )
                  : tr(
                      `контейнер ${p.name} · порт не опубликован`,
                      `container ${p.name} · port not published`,
                    )
              }
              chevron={!!p.port}
              onPress={p.port ? () => openPanel(p.port!, panelTitle(p)) : undefined}
            />
          ))}
          {!panelList.some((p) => p.name === SM_ADMINER) ? (
            <ListRow
              icon={{ ios: 'plus.circle.fill', android: 'add_circle', web: 'add_circle' }}
              iconColor="#34C759"
              title={tr('Поставить Adminer', 'Set up Adminer')}
              subtitle={tr(
                'Одна панель для PostgreSQL, MySQL, MongoDB. Нужен Docker',
                'One panel for PostgreSQL, MySQL, MongoDB. Needs Docker',
              )}
              right={busy === 'adminer' ? <ActivityIndicator /> : undefined}
              onPress={() => {
                const s = getServer(id);
                if (!s || busy) return;
                act('adminer', () => installAdminer(s)).then(
                  (ok) => ok && openPanel(ADMINER_PORT, 'Adminer'),
                );
              }}
            />
          ) : (
            <ListRow
              icon={{ ios: 'trash', android: 'delete', web: 'delete' }}
              iconColor="#FF3B30"
              title={tr('Убрать Adminer', 'Remove Adminer')}
              titleColor="#FF3B30"
              right={busy === 'adminer-rm' ? <ActivityIndicator /> : undefined}
              onPress={() => {
                const s = getServer(id);
                if (s && !busy) act('adminer-rm', () => removeAdminer(s));
              }}
            />
          )}
        </ListSection>
      )}

      {q.data && (
        <ListSection
          header={tr('Установить базу', 'Install a database')}
          footer={tr(
            'На сервер — пакетом из репозитория системы, слушает только 127.0.0.1. В Docker — контейнером из каталога, порт и пароль можно поменять в форме. Уже установленные и занятые порты учитываются.',
            'On the server — a system package, listening on 127.0.0.1 only. In Docker — a container from the catalog; the port and password can be changed in the form. Existing databases and taken ports are taken into account.',
          )}>
          {INSTALL_ROWS.map((r) => {
            const have = existing(r.kind);
            return (
              <ListRow
                key={r.kind}
                icon={
                  have.length
                    ? { ios: 'checkmark.circle.fill', android: 'check_circle', web: 'check_circle' }
                    : { ios: 'plus.circle.fill', android: 'add_circle', web: 'add_circle' }
                }
                iconColor={have.length ? '#8E8E93' : r.color}
                title={ROW_TITLE[r.kind]}
                subtitle={
                  have.length
                    ? tr(`уже есть: ${have.join(', ')}`, `already here: ${have.join(', ')}`)
                    : r.about
                }
                right={
                  busy === `install-${r.kind}` || (!pre.data && pre.loading) ? (
                    <ActivityIndicator />
                  ) : undefined
                }
                onPress={() => installMenu(r.kind)}
              />
            );
          })}
        </ListSection>
      )}

      {dbs.length > 0 && (
        <ThemedText style={[styles.note, { color: theme.textSecondary }]}>
          {tr(
            'Нажмите на базу: перезапуск, журнал, дампы. Вход — как настроили пакеты: postgres через su, MySQL root по сокету или debian.cnf, пароль Redis из redis.conf; в Docker — из переменных контейнера.',
            'Tap a database: restart, log, dumps. Login uses what the packages set up: postgres via su, MySQL root via socket or debian.cnf, the Redis password from redis.conf; in Docker, the container variables.',
          )}
        </ThemedText>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  loader: { marginTop: 40 },
  note: { fontSize: 13, lineHeight: 18, textAlign: 'center', paddingHorizontal: 12 },
});
