import * as Clipboard from 'expo-clipboard';
import { router, useLocalSearchParams } from 'expo-router';
import * as Sharing from 'expo-sharing';
import { useState } from 'react';
import { ActivityIndicator, Alert, Platform } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { askText } from '@/components/text-prompt';
import { confirmAction, ErrorText } from '@/components/ui';
import { DumpScheduleSheet, dumpJobState } from '@/components/dump-schedule-sheet';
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
  createDb,
  dumpDatabases,
  dumpSource,
  restoreDump,
  DUMPS_COMMAND,
  DUMPS_DIR,
  parseDatabases,
  parseDumps,
  restartDb,
  type Db,
  type DumpFile,
} from '@/lib/databases';
import { genPassword } from '@/lib/docker-run';
import {
  DUMP_JOBS_COMMAND,
  dumpJobId,
  parseDumpJobs,
  removeDumpJob,
  runDumpJob,
  setDumpJob,
  type DumpJob,
} from '@/lib/dump-schedule';
import { download } from '@/lib/files';
import { when } from '@/lib/history';
import { locale, tr } from '@/lib/i18n';
import { formatBytes } from '@/lib/metrics';
import { cronText } from '@/lib/schedule';
import { getServer, type Server } from '@/lib/servers';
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
const parseJ = (r: { stdout: string }) => parseDumpJobs(r.stdout);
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
  const q = useShellQuery(id, DB_COMMAND, parse, { root: true });
  const dumps = useShellQuery(id, DUMPS_COMMAND, parseD, { root: true });
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');
  const dbs = q.data ?? [];
  /** The database server whose whole list is open. */
  const [all, setAll] = useState('');
  const jobs = useShellQuery(id, DUMP_JOBS_COMMAND, parseJ, { root: true });
  const [allDumps, setAllDumps] = useState(false);
  /** The database server whose dump schedule is open. */
  const [plan, setPlan] = useState<{ id: string; title: string } | null>(null);
  const conf = useShellQuery(id, DB_CONFIGS_COMMAND, parseC, { root: true });
  const panels = useShellQuery(id, DB_PANELS_COMMAND, parseP, { root: true });
  const pre = useShellQuery(id, DB_PRECHECK_COMMAND, parsePre, { root: true });
  const refreshAll = () => {
    q.refresh();
    dumps.refresh();
    jobs.refresh();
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

  /** Deletes or overwrites data: the name has to be typed. */
  const typedOk = async (title: string, text: string, word: string, what: string) => {
    const typed = await askText({
      title,
      message: `${text} ${tr(`Чтобы подтвердить, введите ${what}: ${word}`, `To confirm, type ${what}: ${word}`)}`,
    });
    if (typed != null && typed !== word)
      Alert.alert(
        tr('Ничего не сделано', 'Nothing was done'),
        tr('Имя не совпало.', 'The name didn’t match.'),
      );
    return typed === word;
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

  /** Its dump schedule goes with it: there is nothing to dump any more. The dumps stay. */
  const uninstall = async (s: Server, d: Db, withData: boolean) => {
    await uninstallDb(s, d, withData);
    const job = jobs.data?.find((j) => j.id === dumpJobId(d));
    if (job) await removeDumpJob(s, job);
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
          run: async () => {
            if (
              await confirmAction(
                tr(`Удалить ${DB_NAMES[d.kind]}?`, `Remove ${DB_NAMES[d.kind]}?`),
                tr(
                  'База остановится. Файлы данных останутся на диске: если поставить ту же версию снова, базы вернутся.',
                  'The database stops. Its data files stay on the disk: install the same version again and the databases are back.',
                ),
                tr('Удалить', 'Remove'),
              )
            )
              void act(key, () => uninstall(s, d, false), tr('Удалено', 'Removed'));
          },
        },
        {
          text: tr('Удалить вместе со всеми данными…', 'Remove with all data…'),
          destructive: true,
          run: async () => {
            const list = d.sizes.map((x) => x.name).join(', ');
            if (
              await typedOk(
                tr('Удалить все базы безвозвратно?', 'Delete all databases for good?'),
                tr(
                  `Сотрутся все данные и конфиги${list ? `, в том числе базы ${list}` : ''}. Вернуть можно только из дампа.`,
                  `All data and configs are wiped${list ? `, including ${list}` : ''}. Only a dump can bring them back.`,
                ),
                s.name.trim(),
                tr('имя сервера', 'the server’s name'),
              )
            )
              void act(key, () => uninstall(s, d, true), tr('Удалено', 'Removed'));
          },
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
            `Уже есть: ${have.join(', ')}. Обычно вторая не нужна — новую базу данных можно создать в существующей: нажмите на неё и выберите «Создать базу».`,
            `Already here: ${have.join(', ')}. Usually you don’t need a second one — create a new database inside the existing one: tap it and choose “New database”.`,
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

  const where = (d: Pick<Db, 'kind' | 'where' | 'name'>) =>
    d.where === 'host' ? DB_NAMES[d.kind] : d.name;
  /** Database servers that can be dumped, and schedules whose server is gone. */
  const plans: { id: string; title: string; db?: Db; job?: DumpJob }[] = [
    ...dbs
      .filter((d) => (d.active && !d.error) || jobs.data?.some((j) => j.id === dumpJobId(d)))
      .map((d) => ({
        id: dumpJobId(d),
        title: where(d),
        db: d,
        job: jobs.data?.find((j) => j.id === dumpJobId(d)),
      })),
    ...(jobs.data ?? [])
      .filter((j) => !dbs.some((d) => dumpJobId(d) === j.id))
      .map((j) => ({ id: j.id, title: where(j), job: j })),
  ];
  const open = plan && plans.find((p) => p.id === plan.id);
  const now = Math.floor((jobs.updatedAt ?? 0) / 1000);

  const runPlan = async (key: string, fn: () => Promise<string | null | undefined>) => {
    if (busy) return;
    setBusy(key);
    try {
      const note = await fn();
      if (note) Alert.alert(tr('Готово', 'Done'), note);
    } catch (e) {
      Alert.alert(
        tr('Не получилось', 'Something went wrong'),
        e instanceof Error ? e.message : String(e),
      );
    } finally {
      jobs.refresh();
      dumps.refresh();
      setBusy(null);
    }
  };

  /** "shop · a-chat-postgres-1" instead of a file name that doesn't fit. */
  const dumpTitle = (f: DumpFile) => {
    const src = dumpSource(f.file, dbs);
    return src.db
      ? `${src.kind === 'redis' ? 'Redis' : src.name} · ${src.db.where === 'host' ? DB_NAMES[src.db.kind] : src.db.name}`
      : baseName(f.file);
  };

  const dump = async (d: Db, names: string[]) => {
    const s = getServer(id);
    if (!s || busy) return;
    const one = names.length === 1 && d.kind !== 'redis';
    setBusy(one ? `dump:${d.where}:${d.name}:${names[0]}` : `${d.where}:${d.name}`);
    try {
      const files = await dumpDatabases(s, d, names);
      Alert.alert(
        tr('Дамп готов', 'Dump ready'),
        files.length === 1
          ? files[0]
          : tr(`Файлов: ${files.length}, в ${DUMPS_DIR}`, `${files.length} files in ${DUMPS_DIR}`),
      );
    } catch (e) {
      Alert.alert(
        tr('Не получилось', 'Something went wrong'),
        (e instanceof Error ? e.message : String(e)).replace(/^__FILE__/gm, '✓ '),
      );
    } finally {
      dumps.refresh();
      setBusy(null);
    }
  };

  /** A new database with its own user; the password is shown once. */
  const create = async (d: Db) => {
    const s = getServer(id);
    if (!s || busy) return;
    const name = (
      await askText({
        title: tr('Новая база', 'New database'),
        message: tr(
          'Имя латиницей. Создам базу и пользователя с таким же именем и своим паролем.',
          'A name in Latin letters. Creates the database and a user of the same name with its own password.',
        ),
      })
    )?.trim();
    if (!name) return;
    setBusy(`${d.where}:${d.name}`);
    try {
      const url = await createDb(s, d, name, genPassword());
      q.refresh();
      Alert.alert(
        tr(`База ${name} создана`, `Database ${name} created`),
        `${url}\n\n${
          d.where === 'docker'
            ? tr(
                'Этот адрес для контейнеров в той же сети Docker. Пароль больше нигде не показывается, сохраните его.',
                'This address is for containers in the same Docker network. The password isn’t shown again, save it.',
              )
            : tr(
                'Адрес для программ на этом сервере. Пароль больше нигде не показывается, сохраните его.',
                'The address for programs on this server. The password isn’t shown again, save it.',
              )
        }`,
        [
          { text: tr('Закрыть', 'Close'), style: 'cancel' },
          { text: tr('Скопировать', 'Copy'), onPress: () => void Clipboard.setStringAsync(url) },
        ],
      );
    } catch (e) {
      Alert.alert(
        tr('Не получилось', 'Something went wrong'),
        e instanceof Error ? e.message : String(e),
      );
    } finally {
      setBusy(null);
    }
  };

  const restore = async (f: DumpFile, d: Db, from: string | undefined, replace: boolean) => {
    const s = getServer(id);
    if (!s || busy) return;
    let into = from ?? '';
    if (replace) {
      const ok = await typedOk(
        tr(`Вернуть ${into} из дампа?`, `Restore ${into} from the dump?`),
        tr(
          `Таблицы базы заменятся на те, что были ${when(f.at / 1000)}: всё, что записано позже, пропадёт. Текущее содержимое сначала сохранится отдельным дампом. Приложения на это время лучше остановить.`,
          `The database’s tables are replaced with the ones from ${when(f.at / 1000)}: anything written later is gone. The current content is saved to a separate dump first. Better stop the apps meanwhile.`,
        ),
        into,
        tr('имя базы', 'the database’s name'),
      );
      if (!ok) return;
    } else {
      const free = from && !d.sizes.some((x) => x.name === from);
      const typed = await askText({
        title: tr('Восстановить в новую базу', 'Restore to a new database'),
        message: tr(
          'Существующие базы не изменятся. Имя новой базы:',
          'Existing databases don’t change. The new database’s name:',
        ),
        value: from ? (free ? from : `${from}_restored`) : '',
      });
      into = typed?.trim() ?? '';
      if (!into) return;
      if (d.sizes.some((x) => x.name === into)) {
        Alert.alert(
          tr('Такая база уже есть', 'This database exists'),
          tr('Выберите другое имя.', 'Choose another name.'),
        );
        return;
      }
    }
    setBusy(f.file);
    try {
      const old = await restoreDump(s, d, f.file, from, into, replace);
      Alert.alert(
        tr('Восстановлено', 'Restored'),
        replace
          ? tr(
              `База ${into}. Прежнее содержимое: ${old}`,
              `Database ${into}. Previous content: ${old}`,
            )
          : d.kind === 'mysql'
            ? tr(
                `База ${into}. Доступ к ней пока только у администратора.`,
                `Database ${into}. Only the administrator has access to it for now.`,
              )
            : tr(`База ${into}`, `Database ${into}`),
      );
    } catch (e) {
      Alert.alert(
        tr('Не восстановлено', 'Not restored'),
        e instanceof Error ? e.message : String(e),
      );
    } finally {
      q.refresh();
      dumps.refresh();
      setBusy(null);
    }
  };

  const dumpMenu = (f: DumpFile) => {
    const s = getServer(id);
    if (!s) return;
    const src = dumpSource(f.file, dbs);
    const usable = dbs.filter((d) => d.active && !d.error && d.kind === src.kind);
    // Known where it came from: back there. Otherwise into any database server of its kind.
    const targets = src.db
      ? usable.filter((d) => d === src.db)
      : src.kind === 'postgres' || src.kind === 'mysql'
        ? usable
        : [];
    const about =
      src.kind === 'redis'
        ? tr(
            ' Снимок Redis восстанавливается вручную: остановите Redis и положите файл вместо dump.rdb.',
            ' A Redis snapshot is restored by hand: stop Redis and put the file in place of dump.rdb.',
          )
        : !targets.length && q.data
          ? tr(
              ' Чтобы восстановить, нужна работающая база, из которой он сделан.',
              ' To restore it, the database it was made from has to be running.',
            )
          : '';
    showSheet(baseName(f.file), `${when(f.at / 1000)} · ${formatBytes(f.kb * 1024)}.${about}`, [
      ...(src.kind === 'redis'
        ? []
        : targets.slice(0, 4).map((d) => ({
            text:
              targets.length > 1
                ? tr(`В новую базу на ${d.name}`, `To a new database on ${d.name}`)
                : tr('Восстановить в новую базу', 'Restore to a new database'),
            run: () => void restore(f, d, src.name, false),
          }))),
      ...(src.db && src.name && targets.length && src.db.sizes.some((x) => x.name === src.name)
        ? [
            {
              text: tr(`Заменить базу ${src.name}…`, `Replace the database ${src.name}…`),
              destructive: true,
              run: () => void restore(f, src.db!, src.name, true),
            },
          ]
        : []),
      {
        text: tr('Скачать на телефон', 'Download to the phone'),
        run: async () => {
          setBusy(f.file);
          try {
            const local = await download(s, true, f.path, f.kb * 1024);
            if (Platform.OS === 'web' || !(await Sharing.isAvailableAsync()))
              Alert.alert(tr('Скачано', 'Downloaded'), local.uri);
            else await Sharing.shareAsync(local.uri, { dialogTitle: baseName(f.file) });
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
          Alert.alert(tr('Удалить дамп?', 'Delete the dump?'), baseName(f.file), [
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
          ? [
              {
                text: tr('Снимок данных (RDB)', 'Data snapshot (RDB)'),
                run: () => void dump(d, ['all']),
              },
            ]
          : []),
        ...(d.active && !d.error && (d.kind === 'postgres' || d.kind === 'mysql')
          ? [{ text: tr('Создать базу…', 'New database…'), run: () => void create(d) }]
          : []),
        ...(d.active && !d.error && d.kind !== 'redis' && d.sizes.length
          ? [
              {
                text:
                  d.sizes.length > 1
                    ? tr(
                        `Дамп всех баз (${d.sizes.length})`,
                        `Dump all databases (${d.sizes.length})`,
                      )
                    : tr(`Дамп базы ${d.sizes[0].name}`, `Dump database ${d.sizes[0].name}`),
                run: () =>
                  void dump(
                    d,
                    d.sizes.map((x) => x.name),
                  ),
              },
            ]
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
              chevron={busy !== key}
              onPress={() => menu(d)}
            />
            {d.sizes.slice(0, all === key ? undefined : 12).map((x) => (
              <ListRow
                key={x.name}
                icon={{ ios: 'tablecells', android: 'table_chart', web: 'table_chart' }}
                iconColor="#8E8E93"
                title={x.name}
                subtitle={`${formatBytes(x.bytes)}${d.active && !d.error ? tr(' · нажмите для дампа', ' · tap to dump') : ''}`}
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
                            {
                              text: tr('Сделать дамп', 'Dump'),
                              onPress: () => void dump(d, [x.name]),
                            },
                          ],
                        )
                    : undefined
                }
              />
            ))}
            {d.sizes.length > 12 && all !== key && (
              <ListRow
                icon={{ ios: 'ellipsis', android: 'more_horiz', web: 'more_horiz' }}
                iconColor="#8E8E93"
                title={tr(`ещё ${d.sizes.length - 12}`, `${d.sizes.length - 12} more`)}
                onPress={() => setAll(key)}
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
      {q.data && jobs.data && plans.length > 0 && (
        <ListSection
          header={tr('Дампы по расписанию', 'Scheduled dumps')}
          footer={tr(
            'Все базы сами, старые копии удаляются. Если дамп не сделается, придёт уведомление.',
            'All databases by themselves, old copies are deleted. If a dump fails, you get an alert.',
          )}>
          {plans.map((p) => {
            const st = p.job && dumpJobState(p.job, now);
            const bad = st?.bad || (p.job && !p.db);
            return (
              <ListRow
                key={p.id}
                icon={{ ios: 'clock.arrow.circlepath', android: 'schedule', web: 'schedule' }}
                iconColor={bad ? '#FF3B30' : p.job ? '#34C759' : '#8E8E93'}
                title={p.title}
                subtitle={
                  !p.job
                    ? tr('не настроено', 'not set up')
                    : !p.db
                      ? tr('базы на сервере больше нет', 'the database is no longer on the server')
                      : [p.job.schedule && cronText(p.job.schedule), st!.text]
                          .filter(Boolean)
                          .join(' · ')
                }
                right={busy === `plan:${p.id}` ? <ActivityIndicator /> : undefined}
                chevron={busy !== `plan:${p.id}`}
                onPress={() => setPlan({ id: p.id, title: p.title })}
              />
            );
          })}
        </ListSection>
      )}
      {open && (
        <DumpScheduleSheet
          key={open.id}
          title={open.title}
          job={open.job}
          bytes={
            open.db?.kind === 'redis'
              ? (open.db.memory ?? 0)
              : (open.db?.sizes.reduce((n, x) => n + x.bytes, 0) ?? 0)
          }
          now={now}
          busy={!!busy}
          missing={!open.db}
          onClose={() => setPlan(null)}
          onSave={(schedule, keep) => {
            const s = getServer(id);
            const d = open.db;
            if (!s || !d) return;
            const first = !open.job;
            setPlan(null);
            void runPlan(`plan:${open.id}`, async () => {
              const note = await setDumpJob(s, d, schedule, keep);
              // The first one at once: it shows whether everything works.
              if (first) await runDumpJob(s, { id: open.id, name: d.name });
              return (
                note ??
                (first
                  ? tr(
                      'Расписание включено, первые дампы уже сделаны.',
                      'The schedule is on, the first dumps are made.',
                    )
                  : null)
              );
            });
          }}
          onRun={() => {
            const s = getServer(id);
            const j = open.job;
            if (!s || !j) return;
            setPlan(null);
            void runPlan(`plan:${open.id}`, async () => {
              await runDumpJob(s, j);
              return tr('Дампы сделаны.', 'The dumps are made.');
            });
          }}
          onOff={() => {
            const s = getServer(id);
            const j = open.job;
            if (!s || !j) return;
            Alert.alert(
              tr('Выключить дампы по расписанию?', 'Switch scheduled dumps off?'),
              tr(
                'Новых не будет. Уже сделанные останутся на сервере.',
                'No new ones are made. Those already made stay on the server.',
              ),
              [
                { text: tr('Отмена', 'Cancel'), style: 'cancel' },
                {
                  text: tr('Выключить', 'Switch off'),
                  style: 'destructive',
                  onPress: () => {
                    setPlan(null);
                    void runPlan(`plan:${j.id}`, async () => {
                      await removeDumpJob(s, j);
                      return null;
                    });
                  },
                },
              ],
            );
          }}
        />
      )}
      {!!dumps.data?.length && (
        <ListSection
          header={tr('Дампы', 'Dumps')}
          footer={tr(
            `Нажмите на дамп, чтобы скачать его или восстановить. Лежат в ${DUMPS_DIR}.`,
            `Tap a dump to download or restore it. Kept in ${DUMPS_DIR}.`,
          )}>
          {dumps.data.slice(0, allDumps ? undefined : 10).map((f) => (
            <ListRow
              key={f.file}
              icon={{ ios: 'doc.zipper', android: 'folder_zip', web: 'folder_zip' }}
              iconColor="#FF9F0A"
              title={dumpTitle(f)}
              subtitle={`${when(f.at / 1000)} · ${formatBytes(f.kb * 1024)}${f.file.startsWith('auto/') ? tr(' · по расписанию', ' · scheduled') : ''}`}
              right={busy === f.file ? <ActivityIndicator /> : undefined}
              onPress={() => dumpMenu(f)}
              chevron
            />
          ))}
          {dumps.data.length > 10 && !allDumps && (
            <ListRow
              icon={{ ios: 'ellipsis', android: 'more_horiz', web: 'more_horiz' }}
              iconColor="#8E8E93"
              title={tr(`ещё ${dumps.data.length - 10}`, `${dumps.data.length - 10} more`)}
              onPress={() => setAllDumps(true)}
            />
          )}
        </ListSection>
      )}
      {q.data && (
        <ListSection
          header={tr('Веб-панель', 'Web panel')}
          footer={tr(
            'Открывается через SSH-туннель, в интернет ничего не выставляется. Для входа в Adminer: сервер 127.0.0.1, пользователь и пароль базы.',
            'Opens through the SSH tunnel, nothing is exposed to the internet. To log in to Adminer: server 127.0.0.1, the database’s user and password.',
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
                'Одна панель для PostgreSQL и MySQL. Нужен Docker',
                'One panel for PostgreSQL and MySQL. Needs Docker',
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
            'Пакетом на сервер или контейнером в Docker. Занятые порты учитываются.',
            'As a package on the server or a container in Docker. Taken ports are taken into account.',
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
    </Screen>
  );
}
