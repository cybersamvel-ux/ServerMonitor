import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ListSection } from '@/components/grouped-list';
import { JobLog } from '@/components/job-log';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Chip, ErrorText, Field, Input } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import {
  appEnvCommand,
  APPS_COMMAND,
  checkSpec,
  envFileToText,
  inspectDirCommand,
  parseApps,
  parseDirInfo,
  parseEnvText,
  saveApp,
  suggestCommands,
  validAppDir,
  type AppSpec,
  type RestartPolicy,
} from '@/lib/apps';
import { tr } from '@/lib/i18n';
import type { JobProgress } from '@/lib/jobs';
import { freePort, parsePortMap, PORT_MAP_COMMAND } from '@/lib/port-map';
import { useBusyState, useTaskState } from '@/lib/refresh-tracker';
import { getServer } from '@/lib/servers';
import { serverChanged } from '@/lib/site-events';
import { useShellQuery } from '@/lib/shell-query';

const parse = (r: { stdout: string }) => parseApps(r.stdout);
const parsePorts = (r: { stdout: string }) => parsePortMap(r.stdout);
const parseDir = (r: { stdout: string }) => parseDirInfo(r.stdout);
const envText = (r: { stdout: string }) => envFileToText(r.stdout.replace(/__ENV_OK__\s*$/, ''));

const RESTART: { v: RestartPolicy; label: string }[] = [
  { v: 'always', label: tr('Всегда', 'Always') },
  { v: 'on-failure', label: tr('При падении', 'On failure') },
  { v: 'no', label: tr('Никогда', 'Never') },
];

/** Setup commands for what the folder holds. */
function setupHints(has: string[]): string[] {
  const h = new Set(has);
  const out: string[] = [];
  if (h.has('bun.lockb')) out.push('bun install', 'bun install && bun run build');
  else if (h.has('package.json')) out.push('npm ci', 'npm ci && npm run build');
  if (h.has('requirements.txt'))
    out.push('python3 -m venv .venv && .venv/bin/pip install -r requirements.txt');
  else if (h.has('pyproject.toml')) out.push('python3 -m venv .venv && .venv/bin/pip install .');
  if (h.has('go.mod')) out.push('go build -o app .');
  if (h.has('Cargo.toml')) out.push('cargo build --release');
  if (h.has('composer.json')) out.push('composer install --no-dev');
  if (h.has('Gemfile')) out.push('bundle install');
  return out;
}

/** New project, or editing one (name param). */
export default function AppEditScreen() {
  const { id, name: editName } = useLocalSearchParams<{ id: string; name?: string }>();
  const isNew = !editName;
  const apps = useShellQuery(id, APPS_COMMAND, parse, { root: true });
  const ports = useShellQuery(id, PORT_MAP_COMMAND, parsePorts, { root: true });
  const envQ = useShellQuery(id, editName ? appEnvCommand(editName) : '', envText, { root: true });
  const existing = apps.data?.apps.find((a) => a.spec.name === editName);

  const [name, setName] = useState('');
  const [dir, setDir] = useState('');
  const [checkedDir, setCheckedDir] = useState('');
  const [cmd, setCmd] = useState('');
  const [port, setPort] = useState('');
  const [user, setUser] = useState('');
  const [userTouched, setUserTouched] = useState(false);
  const [env, setEnv] = useState('');
  const [envTouched, setEnvTouched] = useState(false);
  const [restart, setRestart] = useState<RestartPolicy>('always');
  const [mem, setMem] = useState('');
  const [setup, setSetup] = useState('');
  const [busy, setBusy] = useBusyState(false, 'busy');
  const [job, setJob] = useTaskState<JobProgress | null>('job', null);
  const [error, setError] = useState<unknown>(null);
  const [loaded, setLoaded] = useState(false);

  // Fill the form once from the project being edited.
  if (existing && !loaded) {
    const s = existing.spec;
    setLoaded(true);
    setName(s.name);
    setDir(s.dir);
    setCheckedDir(s.dir);
    setCmd(s.cmd);
    setPort(s.port ? String(s.port) : '');
    setUser(s.user);
    setUserTouched(true);
    setRestart(s.restart);
    setMem(s.memMb ? String(s.memMb) : '');
  }
  const [envLoaded, setEnvLoaded] = useState(false);
  if (envQ.data !== undefined && envQ.data !== null && !envLoaded && !envTouched) {
    setEnvLoaded(true);
    // PORT comes from its own field.
    setEnv(
      envQ.data
        .split('\n')
        .filter((l) => !l.startsWith('PORT='))
        .join('\n'),
    );
  }

  const dirQ = useShellQuery(
    id,
    checkedDir && validAppDir(checkedDir) ? inspectDirCommand(checkedDir) : '',
    parseDir,
    { root: true },
  );
  const info = dirQ.data ?? null;
  // The folder owner is the default user, until one is typed.
  const [ownerSeen, setOwnerSeen] = useState('');
  if (info?.owner && info.owner !== ownerSeen && !userTouched) {
    setOwnerSeen(info.owner);
    setUser(info.owner);
  }

  // Ports: taken by others (our own port is fine when editing).
  const taken = new Set(
    (ports.data?.ports ?? []).filter((p) => p.proto === 'tcp').map((p) => p.port),
  );
  for (const a of apps.data?.apps ?? []) if (a.spec.port) taken.add(a.spec.port);
  const own = existing?.spec.port ?? 0;
  const suggested = ports.data ? freePort([...taken].filter((p) => p !== own)) : 0;
  const portNum = Number(port) || 0;
  const busyPort =
    portNum && portNum !== own && taken.has(portNum)
      ? (ports.data?.ports.find((p) => p.port === portNum)?.process ??
        tr('другой проект', 'another project'))
      : null;

  const parsedEnv = parseEnvText(env);
  const spec: AppSpec = {
    name: name.trim(),
    dir: dir.trim().replace(/\/+$/, '') || dir.trim(),
    cmd: cmd.trim(),
    user: user.trim() || 'root',
    port: portNum,
    restart,
    memMb: Number(mem) || 0,
  };
  const specErr = checkSpec(spec);

  const save = async () => {
    const s = getServer(id);
    if (!s || specErr || busy) return;
    setBusy(true);
    setError(null);
    setJob(null);
    try {
      await saveApp(
        s,
        spec,
        {
          env: isNew || envTouched ? parsedEnv.env : null,
          setup: setup.trim() || undefined,
          isNew,
        },
        setJob,
      );
      serverChanged('apps', id);
      if (isNew) router.replace({ pathname: '/server/[id]/app', params: { id, name: spec.name } });
      else router.back();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const commands = suggestCommands(info);
  const setups = setupHints(info?.has ?? []);

  return (
    <Screen skeleton={isNew ? false : undefined}>
      <Stack.Screen
        options={{ title: isNew ? tr('Новый проект', 'New project') : (editName ?? '') }}
      />
      <ErrorText error={apps.error} />
      {apps.data && !apps.data.systemd && (
        <ThemedText style={styles.pad} themeColor="textSecondary">
          {tr(
            'На сервере нет systemd — проекты здесь не работают.',
            'The server has no systemd — projects don’t work here.',
          )}
        </ThemedText>
      )}

      <ListSection>
        <View style={styles.form}>
          {isNew && (
            <Field
              label={tr('Имя', 'Name')}
              hint={tr(
                `Служба будет sm-app-${spec.name || 'имя'}`,
                `The service will be sm-app-${spec.name || 'name'}`,
              )}>
              <Input
                value={name}
                onChangeText={(v) => setName(v.toLowerCase().replace(/[^a-z0-9-]/g, '-'))}
                placeholder="my-api"
              />
            </Field>
          )}
          <Field
            label={tr('Папка с кодом', 'Code folder')}
            hint={
              checkedDir && info
                ? info.exists
                  ? [
                      info.owner && tr(`владелец ${info.owner}`, `owner ${info.owner}`),
                      info.has.length
                        ? info.has.join(', ')
                        : tr('известных файлов нет', 'no known files'),
                    ]
                      .filter(Boolean)
                      .join(' · ')
                  : tr('Такой папки нет', 'No such folder')
                : tr(
                    'Например /var/www/app или /home/user/app — куда склонирован проект',
                    'For example /var/www/app or /home/user/app — where the project is cloned',
                  )
            }>
            <Input
              value={dir}
              onChangeText={setDir}
              onBlur={() => setCheckedDir(dir.trim())}
              onSubmitEditing={() => setCheckedDir(dir.trim())}
              placeholder="/var/www/app"
            />
          </Field>
          <Field
            label={tr('Команда запуска', 'Start command')}
            hint={tr(
              'Запускается в папке проекта. Порт приходит в переменной $PORT.',
              'Runs in the project folder. The port comes in $PORT.',
            )}>
            <Input value={cmd} onChangeText={setCmd} placeholder="npm start" />
            <View style={styles.chips}>
              {commands.slice(0, 6).map((c) => (
                <Chip key={c} label={c} active={cmd === c} onPress={() => setCmd(c)} />
              ))}
            </View>
          </Field>
          <Field
            label={tr('Порт', 'Port')}
            hint={
              busyPort
                ? tr(`Порт занят: ${busyPort}`, `The port is taken: ${busyPort}`)
                : tr(
                    'Приложение должно слушать его на 127.0.0.1 — снаружи откроет домен. Пусто — без порта (бот, воркер).',
                    'The app should listen on it at 127.0.0.1 — a domain opens it outside. Empty: no port (a bot, a worker).',
                  )
            }>
            <Input
              value={port}
              onChangeText={(v) => setPort(v.replace(/\D/g, ''))}
              placeholder={suggested ? String(suggested) : '3000'}
              keyboardType="number-pad"
            />
            {!port && suggested > 0 && (
              <View style={styles.chips}>
                <Chip
                  label={tr(`Свободный: ${suggested}`, `Free: ${suggested}`)}
                  onPress={() => setPort(String(suggested))}
                />
              </View>
            )}
          </Field>
          <Field
            label={tr('Пользователь', 'User')}
            hint={tr(
              'От чьего имени работает. Лучше владелец папки, не root.',
              'Who it runs as. Better the folder owner, not root.',
            )}>
            <Input
              value={user}
              onChangeText={(v) => {
                setUser(v);
                setUserTouched(true);
              }}
              placeholder={info?.owner || 'www-data'}
            />
          </Field>
        </View>
      </ListSection>

      <ListSection
        header={tr('Переменные окружения', 'Environment variables')}
        footer={
          parsedEnv.bad.length
            ? tr(
                `Не понял строки: ${parsedEnv.bad.join(', ')}`,
                `Lines not understood: ${parsedEnv.bad.join(', ')}`,
              )
            : tr(
                'По строке KEY=value, как в .env. Хранятся на сервере в файле, доступном только root.',
                'One KEY=value per line, as in .env. Stored on the server in a root-only file.',
              )
        }>
        <View style={styles.form}>
          <Input
            value={env}
            onChangeText={(v) => {
              setEnv(v);
              setEnvTouched(true);
            }}
            multiline
            placeholder={'NODE_ENV=production\nDATABASE_URL=postgres://…'}
            style={styles.multi}
          />
        </View>
      </ListSection>

      <ListSection
        header={tr('Подготовка (необязательно)', 'Setup (optional)')}
        footer={tr(
          'Выполнится один раз перед запуском от имени пользователя в папке проекта: зависимости, сборка. Ошибка — проект не запускается.',
          'Runs once before the start, as the user in the project folder: dependencies, build. On an error the project isn’t started.',
        )}>
        <View style={styles.form}>
          <Input
            value={setup}
            onChangeText={setSetup}
            multiline
            placeholder="npm ci && npm run build"
            style={styles.multi}
          />
          {setups.length > 0 && (
            <View style={styles.chips}>
              {setups.map((c) => (
                <Chip key={c} label={c} active={setup === c} onPress={() => setSetup(c)} />
              ))}
            </View>
          )}
        </View>
      </ListSection>

      <ListSection header={tr('Перезапуск и память', 'Restart and memory')}>
        <View style={styles.form}>
          <View style={styles.chips}>
            {RESTART.map((r) => (
              <Chip
                key={r.v}
                label={r.label}
                active={restart === r.v}
                onPress={() => setRestart(r.v)}
              />
            ))}
          </View>
          <Input
            value={mem}
            onChangeText={(v) => setMem(v.replace(/\D/g, ''))}
            placeholder={tr(
              'Лимит памяти, МБ (пусто — без лимита)',
              'Memory limit, MB (empty: none)',
            )}
            keyboardType="number-pad"
          />
        </View>
      </ListSection>

      {busy && <JobLog title={tr('Запускаю проект…', 'Starting the project…')} job={job} running />}
      <ErrorText error={error} />
      {!busy && specErr && (name || dir || cmd) ? (
        <ThemedText type="small" themeColor="textSecondary" style={styles.pad}>
          {specErr}
        </ThemedText>
      ) : null}
      <Button
        title={
          isNew
            ? tr('Создать и запустить', 'Create and start')
            : tr('Сохранить и перезапустить', 'Save and restart')
        }
        loading={busy}
        disabled={
          busy ||
          !!specErr ||
          !!busyPort ||
          parsedEnv.bad.length > 0 ||
          apps.data?.systemd === false
        }
        onPress={save}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  pad: { paddingHorizontal: Spacing.three },
  form: { padding: Spacing.three, gap: Spacing.three },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  multi: { minHeight: 96, textAlignVertical: 'top' },
});
