import * as Clipboard from 'expo-clipboard';
import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Linking, StyleSheet, TextInput, View } from 'react-native';

import { Button } from '@/components/button';
import { ListSection } from '@/components/grouped-list';
import { JobLog } from '@/components/job-log';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Chip, confirmAction, ErrorText, Input, notify } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { runShell, useAgentQuery } from '@/lib/agent';
import {
  emptySpec,
  isLocalBind,
  parseDockerRun,
  portConflicts,
  recreateContainer,
  RESTART_LABEL,
  runContainer,
  runPreview,
  SECRET_ENV,
  specFromContainer,
  validateSpec,
  type ListenPort,
  type RestartPolicy,
  type RunResult,
  type RunSpec,
  nameClash,
  parseUsedNames,
  USED_NAMES_COMMAND,
  withFreeNames,
} from '@/lib/docker-run';
import { TEMPLATES } from '@/lib/docker-catalog';
import { imageDefaults } from '@/lib/docker-hub';
import { canRandom, seedEntropy } from '@/lib/random';
import type { Firewall } from '@/lib/firewall';
import { tr } from '@/lib/i18n';
import type { JobProgress } from '@/lib/jobs';
import { getServer, useServer } from '@/lib/servers';
import { showSheet } from '@/lib/action-sheet';
import { isWindows, psCommand, useServerPlatform } from '@/lib/platform';
import { useShellQuery } from '@/lib/shell-query';
import { useBusyState, useTaskState } from '@/lib/refresh-tracker';

/** Docker's default network: `bridge`, or `nat` with Windows containers. */
const DEFAULT_NETS = new Set(['bridge', 'nat']);

const parseUsed = (r: { stdout: string }) => parseUsedNames(r.stdout);

/**
 * New container (blank, from a template, from a pasted `docker run`) or an
 * existing one re-created with changed settings (`cid`).
 */
export default function DockerRunScreen() {
  const { id, template, paste, cid, image, fill } = useLocalSearchParams<{
    id: string;
    template?: string;
    paste?: string;
    cid?: string;
    image?: string;
    /** Read ports and volumes from the image right away (from Docker Hub). */
    fill?: string;
  }>();
  const theme = useTheme();
  const server = useServer(id);
  const tpl = TEMPLATES.find((t) => t.id === template);
  // Template passwords need secure random bytes; a build without ExpoCrypto
  // gets them from the server's /dev/urandom first.
  const [entropy, setEntropy] = useState<'ok' | 'wait' | 'fail'>(() =>
    !tpl || canRandom(4096) ? 'ok' : 'wait',
  );
  const [specState, setSpec] = useState<RunSpec>(() =>
    tpl && entropy === 'ok' ? tpl.spec() : { ...emptySpec(), image: tpl ? '' : (image ?? '') },
  );
  useEffect(() => {
    if (entropy !== 'wait' || !tpl || !id) return;
    const s = getServer(id);
    if (!s) return;
    let alive = true;
    runShell(s, "head -c 3072 /dev/urandom | od -An -v -tx1 | tr -d ' \\n'")
      .then((r) => {
        const hex = r.stdout.trim().match(/^[0-9a-f]+$/)?.[0] ?? '';
        const b = new Uint8Array(hex.length >> 1);
        for (let i = 0; i < b.length; i++) b[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
        if (b.length < 3000) throw new Error('short');
        seedEntropy(b);
        if (!alive) return;
        setSpec(tpl.spec());
        setEntropy('ok');
      })
      .catch(() => alive && setEntropy('fail'));
    return () => {
      alive = false;
    };
  }, [entropy, tpl, id]);
  const spec = specState;
  const [pasteText, setPasteText] = useState('');
  const [notes, setNotes] = useState<string[]>([]);
  const [moreNets, setMoreNets] = useState<string[]>([]);
  const [reveal, setReveal] = useState(false);
  const [loadErr, setLoadErr] = useState<unknown>(null);
  const [current, setCurrent] = useState<string | null>(null);
  const [compose, setCompose] = useState<string | undefined>();
  const [loading, setLoading] = useState(!!cid);
  const [job, setJob] = useTaskState<JobProgress | null>('job', null);
  const [running, setRunning] = useBusyState(false, 'running');
  const [result, setResult] = useState<RunResult | null>(null);
  const [error, setError] = useState<unknown>(null);

  const ports = useAgentQuery<ListenPort[]>(id, ['ports'], { root: true });
  const fw = useAgentQuery<Firewall>(id, ['firewall', 'status'], { root: true });
  const platform = useServerPlatform(id);
  // Names and volumes already in use: a second copy of an existing app must not share them.
  const used = useShellQuery(
    id,
    cid || isWindows(platform) ? null : USED_NAMES_COMMAND,
    parseUsed,
    { root: true },
  );

  // Existing networks to pick from (built-in host/none/bridge aside).
  const nets = useShellQuery(
    id,
    isWindows(platform)
      ? psCommand("docker network ls --format '{{.Name}}' 2>$null; '__NETS_OK__'")
      : "docker network ls --format '{{.Name}}' 2>/dev/null; echo __NETS_OK__",
    (r) =>
      r.stdout
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && l !== '__NETS_OK__' && l !== 'none' && l !== 'host'),
    { root: true },
  );

  useEffect(() => {
    if (!cid || !id) return;
    const s = getServer(id);
    if (!s) return;
    specFromContainer(s, cid)
      .then((r) => {
        setSpec(r.spec);
        setCurrent(r.current);
        setCompose(r.compose);
        setNotes(r.notes);
        setMoreNets(r.moreNetworks);
      })
      .catch(setLoadErr)
      .finally(() => setLoading(false));
  }, [cid, id]);

  const set = (patch: Partial<RunSpec>) => setSpec((s) => ({ ...s, ...patch }));

  const [filling, setFilling] = useBusyState(false, 'filling');
  const [fillJob, setFillJob] = useTaskState<JobProgress | null>('fillJob', null);
  const fromImage = async () => {
    const s = id ? getServer(id) : undefined;
    if (!s || !spec.image.trim() || filling) return;
    setFilling(true);
    setFillJob(null);
    try {
      const name = spec.name || spec.image.split('/').pop()!.split(':')[0];
      const d = await imageDefaults(s, spec.image, name, setFillJob);
      setSpec((cur) => ({
        ...cur,
        name: cur.name || name.replace(/[^a-zA-Z0-9_.-]/g, '-'),
        ports: [
          ...cur.ports,
          ...d.ports.filter(
            (p) => !cur.ports.some((q) => q.container === p.container && q.proto === p.proto),
          ),
        ],
        volumes: [
          ...cur.volumes,
          ...d.volumes.filter((v) => !cur.volumes.some((q) => q.target === v.target)),
        ],
      }));
      setNotes((n) => [
        ...n.filter((x) => !x.startsWith('⤓')),
        `⤓ ${tr(
          `Из образа: портов ${d.ports.length}, томов ${d.volumes.length}. Проверьте порты на сервере — по умолчанию такие же, как в контейнере.`,
          `From the image: ${d.ports.length} ports, ${d.volumes.length} volumes. Check the host ports — they default to the container ones.`,
        )}`,
      ]);
    } catch (e) {
      notify(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
    } finally {
      setFilling(false);
    }
  };
  const autoFilled = useRef(false);
  useEffect(() => {
    if (fill === '1' && image && !autoFilled.current) {
      autoFilled.current = true;
      fromImage();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fill, image]);
  const errors = useMemo(() => validateSpec(spec), [spec]);
  const conflicts = useMemo(() => {
    // Re-creating: the container's own ports are about to be freed.
    const own = new Set(current ? spec.ports.map((p) => `${p.proto}:${p.host}`) : []);
    const listening = (ports.data ?? []).filter(
      (l) => !(own.has(`${l.proto.slice(0, 3)}:${l.port}`) && /docker/i.test(l.process)),
    );
    return portConflicts(spec, listening);
  }, [spec, ports.data, current]);
  const preview = useMemo(() => runPreview(spec, reveal), [spec, reveal]);
  const publicPorts = spec.ports.filter((p) => !isLocalBind(p.ip) && spec.network !== 'host');
  const ufwOn = fw.data?.backend === 'ufw' && fw.data.active;

  const doParse = (text: string) => {
    try {
      const r = parseDockerRun(text);
      setSpec(r.spec);
      setNotes(r.notes);
      setPasteText('');
    } catch (e) {
      notify(tr('Не разобрать', 'Could not parse'), e instanceof Error ? e.message : String(e));
    }
  };

  const start = async (override?: RunSpec) => {
    const spec = override ?? specState;
    const s = id ? getServer(id) : undefined;
    if (!s || errors.length) return;
    // A copy of something that exists: same name fails, same volume mixes two apps' data.
    if (!current && !override && used.data) {
      const c = nameClash(spec, used.data);
      if (c.name || c.shared.length || c.leftover.length) {
        const fixed = withFreeNames(spec, used.data);
        const lines = [
          c.name
            ? tr(
                `Контейнер «${spec.name}» уже есть на сервере — Docker не даст создать второй с тем же именем.`,
                `A container “${spec.name}” already exists — Docker won’t create a second one with that name.`,
              )
            : '',
          ...c.shared.map((x) =>
            tr(
              `Том «${x.volume}» уже использует ${x.by.join(', ')}. Две программы на одних файлах испортят данные.`,
              `Volume “${x.volume}” is already used by ${x.by.join(', ')}. Two programs on the same files will corrupt the data.`,
            ),
          ),
          ...c.leftover.map((v) =>
            tr(
              `Том «${v}» остался от прежнего контейнера — новый начнёт с его данными (и старыми паролями).`,
              `Volume “${v}” is left from an earlier container — the new one starts with its data (and old passwords).`,
            ),
          ),
        ].filter(Boolean);
        const danger = c.name || c.shared.length > 0;
        showSheet(tr('Такое уже есть', 'This already exists'), lines.join('\n\n'), [
          {
            text: tr(`Создать отдельный: ${fixed.name}`, `Create a separate one: ${fixed.name}`),
            run: () => {
              setSpec(fixed);
              void start(fixed);
            },
          },
          ...(c.name
            ? [
                {
                  text: tr('Открыть существующий', 'Open the existing one'),
                  run: () =>
                    router.push({
                      pathname: '/server/[id]/container',
                      params: { id, cid: spec.name },
                    }),
                },
              ]
            : []),
          ...(!danger
            ? [
                {
                  text: tr('Запустить со старыми данными', 'Start with the old data'),
                  destructive: true,
                  run: () => void start(spec),
                },
              ]
            : []),
        ]);
        return;
      }
    }
    if (conflicts.length) {
      const ok = await confirmAction(
        tr('Порт занят', 'Port in use'),
        tr(
          `Порт ${conflicts[0].port.host} уже занят (${conflicts[0].by[0]?.process || '?'}). Docker не сможет его открыть. Всё равно запустить?`,
          `Port ${conflicts[0].port.host} is already in use (${conflicts[0].by[0]?.process || '?'}). Docker won't be able to bind it. Start anyway?`,
        ),
        tr('Запустить', 'Start'),
      );
      if (!ok) return;
    }
    if (current) {
      const ok = await confirmAction(
        tr('Пересоздать контейнер?', 'Re-create the container?'),
        tr(
          `«${current}» остановится, вместо него запустится новый с этими настройками. Данные в именованных томах и папках сохранятся. Если новый не запустится — вернётся старый.`,
          `“${current}” stops and a new one starts with these settings. Data in named volumes and folders stays. If the new one fails, the old one comes back.`,
        ),
        tr('Пересоздать', 'Re-create'),
      );
      if (!ok) return;
    }
    setRunning(true);
    setResult(null);
    setError(null);
    setJob(null);
    try {
      const r = current
        ? await recreateContainer(s, current, spec, setJob, moreNets)
        : await runContainer(s, spec, setJob);
      setResult(r);
      ports.refresh();
    } catch (e) {
      setError(e);
    } finally {
      setRunning(false);
    }
  };

  const openUrl = (() => {
    if (!result?.ok || !tpl?.open || !server) return null;
    if (!tpl.open.includes('{port')) return tpl.open.replace('{host}', server.host);
    const pub = spec.ports.filter((p) => !isLocalBind(p.ip) && p.host);
    if (!pub.length) return null;
    return tpl.open
      .replace('{host}', server.host)
      .replace('{port}', pub[0].host)
      .replace('{port2}', (pub[1] ?? pub[0]).host);
  })();

  const title = current
    ? tr('Изменить контейнер', 'Edit container')
    : tpl
      ? tpl.name
      : tr('Новый контейнер', 'New container');

  if (entropy !== 'ok')
    return (
      <Screen>
        <Stack.Screen options={{ title }} />
        {entropy === 'wait' ? (
          <ScreenSkeleton sections={[3]} icon={false} />
        ) : (
          <ErrorText
            error={tr(
              'Не удалось сгенерировать пароли для шаблона: в этой сборке нет модуля криптографии, а сервер не ответил. Обновите приложение или запустите контейнер без шаблона.',
              'Could not generate passwords for the template: this build has no crypto module and the server did not answer. Update the app or start the container without a template.',
            )}
          />
        )}
      </Screen>
    );
  if (loading)
    return (
      <Screen>
        <Stack.Screen options={{ title }} />
        <ScreenSkeleton sections={[2, 4, 3]} icon={false} />
      </Screen>
    );
  if (loadErr)
    return (
      <Screen>
        <Stack.Screen options={{ title }} />
        <ErrorText error={loadErr} />
      </Screen>
    );
  if (compose)
    return (
      <Screen>
        <Stack.Screen options={{ title }} />
        <ThemedText themeColor="textSecondary">
          {tr(
            `Контейнер из Compose-проекта «${compose}». Меняйте его в docker-compose.yml и перезапускайте проект — иначе Compose вернёт старые настройки.`,
            `This container belongs to the Compose project “${compose}”. Change it in docker-compose.yml and restart the project, or Compose will bring the old settings back.`,
          )}
        </ThemedText>
        <Button
          title={tr('Открыть Compose', 'Open Compose')}
          variant="secondary"
          onPress={() => router.replace({ pathname: '/server/[id]/compose', params: { id } })}
        />
      </Screen>
    );

  const mono = {
    color: theme.text,
    backgroundColor: theme.backgroundElement,
    borderColor: theme.border,
  };

  return (
    <Screen>
      <Stack.Screen options={{ title }} />

      {(paste === '1' || pasteText) && !current && (
        <ListSection
          header={tr('Команда docker run', 'docker run command')}
          footer={tr(
            'Вставьте команду целиком, можно с переносами строк (\\). Она превратится в форму ниже.',
            'Paste the whole command, line breaks (\\) are fine. It becomes the form below.',
          )}>
          <View style={styles.pad}>
            <TextInput
              value={pasteText}
              onChangeText={setPasteText}
              multiline
              autoCapitalize="none"
              autoCorrect={false}
              placeholder="docker run -d -p 8080:80 nginx"
              placeholderTextColor={theme.textSecondary}
              style={[styles.code, mono]}
            />
            <View style={styles.row}>
              <Chip
                label={tr('Из буфера', 'From clipboard')}
                onPress={async () => {
                  const t = await Clipboard.getStringAsync().catch(() => '');
                  if (t) {
                    setPasteText(t);
                    doParse(t);
                  }
                }}
              />
              <Chip
                label={tr('Разобрать', 'Parse')}
                tone="accent"
                disabled={!pasteText.trim()}
                onPress={() => doParse(pasteText)}
              />
            </View>
          </View>
        </ListSection>
      )}

      {(tpl?.note || notes.length > 0) && (
        <View style={[styles.note, { backgroundColor: theme.backgroundElement }]}>
          {tpl?.note && <ThemedText type="small">{tpl.note}</ThemedText>}
          {notes.map((n) => (
            <ThemedText key={n} type="small" themeColor="textSecondary">
              • {n}
            </ThemedText>
          ))}
        </View>
      )}

      <ListSection header={tr('Образ и имя', 'Image and name')}>
        <View style={styles.pad}>
          <Input
            value={spec.image}
            onChangeText={(image) => set({ image })}
            placeholder={tr('Образ, например nginx:alpine', 'Image, e.g. nginx:alpine')}
          />
          {!current && (
            <View style={styles.row}>
              <Chip
                label={tr('Найти на Docker Hub', 'Find on Docker Hub')}
                onPress={() =>
                  router.push({
                    pathname: '/server/[id]/docker-hub',
                    params: { id, q: spec.image.split(':')[0] },
                  })
                }
              />
              <Chip
                label={
                  filling
                    ? tr('Читаю образ…', 'Reading the image…')
                    : tr('Порты и тома из образа', 'Ports and volumes from the image')
                }
                disabled={!spec.image.trim() || filling}
                onPress={fromImage}
              />
            </View>
          )}
          {filling && (
            <JobLog title={tr('Скачиваю образ…', 'Pulling the image…')} job={fillJob} running />
          )}
          <Input
            value={spec.name}
            onChangeText={(name) => set({ name })}
            placeholder={tr('Имя контейнера (необязательно)', 'Container name (optional)')}
          />
        </View>
      </ListSection>

      <ListSection
        header={tr('Порты', 'Ports')}
        footer={
          spec.network === 'host'
            ? tr(
                'Сеть host: контейнер слушает порты сервера напрямую, проброс не нужен.',
                'Host network: the container listens on the server’s ports directly, no mapping needed.',
              )
            : tr(
                'Сервер : контейнер. «Только сервер» — порт доступен лишь с самого сервера (для баз, панелей за прокси).',
                'Server : container. “Server only” — reachable only from the server itself (databases, panels behind a proxy).',
              )
        }>
        <View style={styles.pad}>
          {spec.ports.map((p, i) => {
            const c = conflicts.find((x) => x.port === p);
            const upd = (patch: Partial<typeof p>) =>
              set({ ports: spec.ports.map((q, j) => (j === i ? { ...q, ...patch } : q)) });
            return (
              <View key={i} style={styles.item}>
                <View style={styles.row}>
                  <Input
                    value={p.host}
                    onChangeText={(host) => upd({ host: host.replace(/[^\d-]/g, '') })}
                    placeholder={tr('авто', 'auto')}
                    keyboardType="numbers-and-punctuation"
                    style={styles.port}
                  />
                  <ThemedText>:</ThemedText>
                  <Input
                    value={p.container}
                    onChangeText={(container) =>
                      upd({ container: container.replace(/[^\d-]/g, '') })
                    }
                    placeholder="80"
                    keyboardType="numbers-and-punctuation"
                    style={styles.port}
                  />
                  <Chip
                    label={p.proto.toUpperCase()}
                    onPress={() => upd({ proto: p.proto === 'tcp' ? 'udp' : 'tcp' })}
                  />
                  <Chip
                    label="✕"
                    tone="danger"
                    onPress={() => set({ ports: spec.ports.filter((_, j) => j !== i) })}
                  />
                </View>
                <View style={styles.row}>
                  <Chip
                    label={tr('Для всех', 'Everyone')}
                    active={!isLocalBind(p.ip)}
                    onPress={() => upd({ ip: '' })}
                  />
                  <Chip
                    label={tr('Только сервер', 'Server only')}
                    active={isLocalBind(p.ip)}
                    onPress={() => upd({ ip: '127.0.0.1' })}
                  />
                </View>
                {c && (
                  <View style={styles.row}>
                    <ThemedText type="small" style={{ color: theme.danger, flexShrink: 1 }}>
                      {tr('Занят', 'In use')}:{' '}
                      {c.by
                        .map((b) => b.process || '?')
                        .filter((v, k, a) => a.indexOf(v) === k)
                        .join(', ')}
                    </ThemedText>
                    {c.suggest && (
                      <Chip
                        label={tr(`Взять ${c.suggest}`, `Use ${c.suggest}`)}
                        tone="accent"
                        onPress={() => upd({ host: String(c.suggest) })}
                      />
                    )}
                  </View>
                )}
              </View>
            );
          })}
          <Chip
            label={tr('+ Порт', '+ Port')}
            onPress={() =>
              set({ ports: [...spec.ports, { host: '', container: '', proto: 'tcp', ip: '' }] })
            }
          />
          {ufwOn && publicPorts.length > 0 && (
            <ThemedText type="small" style={{ color: theme.warning }}>
              {tr(
                'Docker открывает опубликованные порты в обход ufw: порт «Для всех» будет доступен из интернета, даже если ufw его не разрешает. Чтобы скрыть — выберите «Только сервер».',
                'Docker opens published ports bypassing ufw: an “Everyone” port is reachable from the internet even if ufw doesn’t allow it. To hide it, choose “Server only”.',
              )}
            </ThemedText>
          )}
        </View>
      </ListSection>

      <ListSection
        header={tr('Переменные окружения', 'Environment variables')}
        footer={tr(
          'Значения с паролями и токенами скрыты в превью.',
          'Values with passwords and tokens are hidden in the preview.',
        )}>
        <View style={styles.pad}>
          {spec.env.map((e, i) => {
            const upd = (patch: Partial<typeof e>) =>
              set({ env: spec.env.map((q, j) => (j === i ? { ...q, ...patch } : q)) });
            const secret = SECRET_ENV.test(e.key);
            return (
              <View key={i} style={styles.row}>
                <Input
                  value={e.key}
                  onChangeText={(key) => upd({ key: key.trim() })}
                  placeholder="KEY"
                  style={styles.half}
                />
                <Input
                  value={e.value}
                  onChangeText={(value) => upd({ value })}
                  placeholder={tr('значение', 'value')}
                  secureTextEntry={secret && !reveal}
                  style={styles.half}
                />
                <Chip
                  label="✕"
                  tone="danger"
                  onPress={() => set({ env: spec.env.filter((_, j) => j !== i) })}
                />
              </View>
            );
          })}
          <Chip
            label={tr('+ Переменная', '+ Variable')}
            onPress={() => set({ env: [...spec.env, { key: '', value: '' }] })}
          />
        </View>
      </ListSection>

      <ListSection
        header={tr('Тома и папки', 'Volumes and folders')}
        footer={tr(
          'Слева — имя тома (pgdata) или полный путь на сервере (/srv/data), справа — путь в контейнере. Данные там переживут пересоздание.',
          'Left — a volume name (pgdata) or a full path on the server (/srv/data), right — the path in the container. Data there survives re-creating.',
        )}>
        <View style={styles.pad}>
          {spec.volumes.map((v, i) => {
            const upd = (patch: Partial<typeof v>) =>
              set({ volumes: spec.volumes.map((q, j) => (j === i ? { ...q, ...patch } : q)) });
            return (
              <View key={i} style={styles.item}>
                <View style={styles.row}>
                  <Input
                    value={v.source}
                    onChangeText={(source) => upd({ source: source.trim() })}
                    placeholder="pgdata"
                    style={styles.half}
                  />
                  <Input
                    value={v.target}
                    onChangeText={(target) => upd({ target: target.trim() })}
                    placeholder="/data"
                    style={styles.half}
                  />
                </View>
                <View style={styles.row}>
                  <Chip
                    label={tr('Только чтение', 'Read-only')}
                    active={v.ro}
                    onPress={() => upd({ ro: !v.ro })}
                  />
                  <Chip
                    label="✕"
                    tone="danger"
                    onPress={() => set({ volumes: spec.volumes.filter((_, j) => j !== i) })}
                  />
                </View>
              </View>
            );
          })}
          <Chip
            label={tr('+ Том', '+ Volume')}
            onPress={() =>
              set({ volumes: [...spec.volumes, { source: '', target: '', ro: false }] })
            }
          />
        </View>
      </ListSection>

      <ListSection header={tr('Перезапуск', 'Restart')}>
        <View style={[styles.pad, styles.wrap]}>
          {(Object.keys(RESTART_LABEL) as RestartPolicy[]).map((r) => (
            <Chip
              key={r}
              label={RESTART_LABEL[r]}
              active={spec.restart === r}
              onPress={() => set({ restart: r })}
            />
          ))}
        </View>
      </ListSection>

      <ListSection header={tr('Дополнительно', 'Advanced')}>
        <View style={styles.pad}>
          <View style={styles.row}>
            <Input
              value={spec.cpus}
              onChangeText={(cpus) => set({ cpus: cpus.replace(',', '.').trim() })}
              placeholder={tr('CPU, напр. 1.5', 'CPU, e.g. 1.5')}
              keyboardType="decimal-pad"
              style={styles.half}
            />
            <Input
              value={spec.memory}
              onChangeText={(memory) => set({ memory: memory.trim() })}
              placeholder={tr('Память, напр. 512m', 'Memory, e.g. 512m')}
              style={styles.half}
            />
          </View>
          <Input
            value={spec.network}
            onChangeText={(network) => set({ network: network.trim() })}
            placeholder={tr(
              'Сеть Docker (пусто — по умолчанию)',
              'Docker network (empty — default)',
            )}
          />
          {!!nets.data?.length && (
            <View style={[styles.row, styles.wrap]}>
              {nets.data.map((n) => (
                <Chip
                  key={n}
                  label={n}
                  active={spec.network === n || (!spec.network && DEFAULT_NETS.has(n))}
                  onPress={() => set({ network: DEFAULT_NETS.has(n) ? '' : n })}
                />
              ))}
            </View>
          )}
          {!!spec.network && spec.network !== 'host' && (
            <ThemedText style={[styles.hint, { color: theme.textSecondary }]}>
              {tr(
                `Другие контейнеры сети ${spec.network} смогут обращаться к этому по имени «${spec.name || 'имя контейнера'}».`,
                `Other containers on ${spec.network} can reach this one as “${spec.name || 'container name'}”.`,
              )}
            </ThemedText>
          )}
          <Input
            value={spec.command}
            onChangeText={(command) => set({ command })}
            placeholder={tr('Команда (пусто — из образа)', 'Command (empty — from the image)')}
          />
          <Input
            value={spec.extra}
            onChangeText={(extra) => set({ extra })}
            placeholder={tr(
              'Другие флаги, напр. --cap-add NET_ADMIN',
              'Other flags, e.g. --cap-add NET_ADMIN',
            )}
          />
        </View>
      </ListSection>

      <ListSection header={tr('Команда', 'Command')}>
        <View style={styles.pad}>
          <ThemedText type="code" style={styles.preview} selectable>
            {preview || '—'}
          </ThemedText>
          <View style={styles.row}>
            {spec.env.some((e) => SECRET_ENV.test(e.key) && e.value) && (
              <Chip
                label={
                  reveal
                    ? tr('Скрыть секреты', 'Hide secrets')
                    : tr('Показать секреты', 'Show secrets')
                }
                onPress={() => setReveal(!reveal)}
              />
            )}
            <Chip
              label={tr('Копировать', 'Copy')}
              onPress={() => Clipboard.setStringAsync(runPreview(spec, true))}
            />
          </View>
        </View>
      </ListSection>

      {errors.length > 0 && spec.image.trim() !== '' && (
        <ThemedText type="small" style={{ color: theme.danger }}>
          {errors.join('\n')}
        </ThemedText>
      )}

      {running && (
        <JobLog
          title={current ? tr('Пересоздаю…', 'Re-creating…') : tr('Запускаю…', 'Starting…')}
          job={job}
          running
        />
      )}
      <ErrorText error={error} />
      {result && (
        <View style={[styles.note, { backgroundColor: theme.backgroundElement }]}>
          <ThemedText style={{ color: result.ok ? theme.success : theme.danger }}>
            {result.ok
              ? tr('Контейнер работает', 'The container is running')
              : result.state
                ? tr(
                    `Контейнер остановился (${result.state})`,
                    `The container stopped (${result.state})`,
                  )
                : tr('Не запустился', 'Did not start')}
          </ThemedText>
          {!!result.log && (
            <ThemedText type="code" style={styles.preview} selectable numberOfLines={30}>
              {result.log}
            </ThemedText>
          )}
          <View style={styles.row}>
            {result.id && (
              <Chip
                label={tr('Открыть контейнер', 'Open container')}
                tone="accent"
                onPress={() =>
                  router.replace({
                    pathname: '/server/[id]/container',
                    params: { id, cid: result.id! },
                  })
                }
              />
            )}
            {openUrl && (
              <Chip
                label={tr('Открыть в браузере', 'Open in browser')}
                onPress={() => Linking.openURL(openUrl).catch(() => {})}
              />
            )}
          </View>
        </View>
      )}

      <Button
        title={current ? tr('Пересоздать', 'Re-create') : tr('Запустить', 'Start')}
        loading={running}
        disabled={running || errors.length > 0}
        onPress={() => void start()}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  loader: { marginTop: Spacing.four },
  pad: { padding: Spacing.three, gap: Spacing.two },
  row: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  wrap: { flexDirection: 'row', flexWrap: 'wrap' },
  hint: { fontSize: 12, lineHeight: 16 },
  item: { gap: 6, paddingBottom: Spacing.one },
  port: { flex: 1, minWidth: 64 },
  half: { flex: 1 },
  note: { borderRadius: 12, padding: Spacing.three, gap: 6 },
  code: {
    minHeight: 110,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    padding: 10,
    fontFamily: 'Menlo',
    fontSize: 13,
    textAlignVertical: 'top',
  },
  preview: { fontSize: 12, lineHeight: 17 },
});
