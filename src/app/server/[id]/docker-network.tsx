import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet, Switch, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { ErrorText, Input } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { useTheme } from '@/hooks/use-theme';
import { showSheet } from '@/lib/action-sheet';
import {
  NET_NAME,
  checkReach,
  connectContainer,
  createNetwork,
  disconnectContainer,
  netOverviewCommand,
  parseNetOverview,
  removeNetwork,
  type NetInfo,
} from '@/lib/docker-networks';
import { networksCommand, parseNetworks, parseState, stateCommand } from '@/lib/docker-tools';
import { tr } from '@/lib/i18n';
import { useServerPlatform } from '@/lib/platform';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { useBusyState } from '@/lib/refresh-tracker';

const parse = (r: { stdout: string }) => parseNetworks(r.stdout);
const parseSt = (r: { stdout: string }) => parseState(r.stdout);
const parseOv = (r: { stdout: string }) => parseNetOverview(r.stdout);

const fail = (e: unknown) =>
  Alert.alert(tr('Не получилось', 'That didn’t work'), e instanceof Error ? e.message : String(e));

/** Docker networks and the ports containers publish, tied to the firewall screen. */
export default function DockerNetworkScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const platform = useServerPlatform(id);
  const q = useShellQuery(id, networksCommand(platform), parse, { root: true });
  const st = useShellQuery(id, stateCommand(platform), parseSt, { root: true });
  const pub = q.data?.published.filter((p) => p.public) ?? [];
  const local = q.data?.published.filter((p) => !p.public) ?? [];
  const ufw = !!st.data?.ufw;
  const theme = useTheme();
  const ov = useShellQuery(id, netOverviewCommand(platform), parseOv, { root: true });
  const winCt = !!ov.data?.windowsContainers;
  const [newName, setNewName] = useState('');
  const [internal, setInternal] = useState(false);
  const [working, setWorking] = useBusyState<string | null>(null, 'working');

  const act = async (key: string, fn: () => Promise<unknown>) => {
    setWorking(key);
    try {
      await fn();
      ov.refresh();
      q.refresh();
    } catch (e) {
      fail(e);
    } finally {
      setWorking(null);
    }
  };
  const srv = () => getServer(id);

  const create = () => {
    const name = newName.trim();
    const s = srv();
    if (!s || !NET_NAME.test(name)) return;
    void act('create', async () => {
      await createNetwork(s, name, { internal, windowsContainers: winCt });
      setNewName('');
      setInternal(false);
    });
  };

  /** How the containers on it find each other, in words. */
  const howToReach = (n: NetInfo) =>
    n.driver === 'host'
      ? tr(
          'Контейнеры работают прямо на сетевых портах сервера.',
          'Containers use the server’s network ports directly.',
        )
      : n.driver === 'null'
        ? tr('Сеть без связи: контейнер изолирован.', 'No networking: the container is isolated.')
        : n.dns
          ? tr(
              'Контейнеры этой сети находят друг друга по имени (и по именам ниже).',
              'Containers on this network find each other by name (and the names below).',
            )
          : tr(
              'Стандартная сеть: по имени контейнеры друг друга не находят, только по IP. Чтобы обращаться по имени, создайте свою сеть и подключите к ней оба контейнера.',
              'The default network: containers can’t find each other by name here, only by IP. To use names, create a network of your own and connect both containers.',
            );

  const testReach = (n: NetInfo) => {
    const s = srv();
    if (!s) return;
    showSheet(
      tr('Проверить связь: до кого?', 'Check connection: to which container?'),
      winCt
        ? tr(
            'Имя проверяется из другого контейнера этой сети, порт — с самого сервера.',
            'The name is checked from another container of this network, the port from the server itself.',
          )
        : tr(
            'Проверка идёт из временного контейнера в этой же сети — так её видит любой контейнер сети.',
            'Checked from a throwaway container on the same network — the way any container there sees it.',
          ),
      n.members.map((m) => ({
        text: m.name,
        run: () => {
          const exposed =
            ov.data?.containers
              .find((c) => c.name === m.name)
              ?.exposed.filter((x) => /\/tcp$/.test(x)) ?? [];
          const go = (port: number | null) =>
            void act(`reach ${m.name}`, async () => {
              const target = n.dns ? m.name : m.ip;
              const from = n.members.find((x) => x.name !== m.name)?.name;
              const r = await checkReach(s, n.name, target, port, {
                windowsContainers: winCt,
                from,
                ip: m.ip,
              });
              const portText = port ? `:${port}` : '';
              const note = r.nameUnchecked
                ? tr(
                    from
                      ? `\n\nПо имени проверить не удалось: в контейнере ${from} нет nslookup. Проверен адрес ${m.ip}.`
                      : `\n\nПо имени проверить не из чего: в сети нет другого работающего контейнера. Проверен адрес ${m.ip}.`,
                    from
                      ? `\n\nCouldn’t check the name: ${from} has no nslookup. Checked address ${m.ip}.`
                      : `\n\nNo other running container on the network to check the name from. Checked address ${m.ip}.`,
                  )
                : '';
              Alert.alert(
                `${target}${portText}`,
                (r.noProbe
                  ? tr(
                      'Не удалось скачать образ busybox для проверки — у сервера нет доступа к Docker Hub?',
                      'Couldn’t pull the busybox image for the check — no access to Docker Hub from the server?',
                    )
                  : !r.resolved
                    ? tr(
                        `Имя «${target}» в сети ${n.name} не находится.`,
                        `The name “${target}” doesn’t resolve on ${n.name}.`,
                      )
                    : port == null
                      ? tr(
                          `«${target}» → ${r.resolved}: адрес находится.`,
                          `“${target}” → ${r.resolved}: resolves.`,
                        )
                      : r.open
                        ? tr(
                            `Связь есть: ${target} (${r.resolved}) принимает подключения на порту ${port}.`,
                            `Connected: ${target} (${r.resolved}) accepts connections on port ${port}.`,
                          )
                        : tr(
                            `${target} (${r.resolved}) находится, но порт ${port} не отвечает — сервис в контейнере не запущен или слушает другой порт / только localhost.`,
                            `${target} (${r.resolved}) resolves, but port ${port} doesn’t answer — the service isn’t running or listens on another port / localhost only.`,
                          )) + note,
              );
            });
          const ports = exposed.map((x) => Number(x.split('/')[0])).filter(Boolean);
          showSheet(tr('Какой порт?', 'Which port?'), undefined, [
            ...ports.map((p) => ({ text: String(p), run: () => go(p) })),
            ...[80, 443, 3306, 5432, 6379]
              .filter((p) => !ports.includes(p))
              .slice(0, Math.max(0, 4 - ports.length))
              .map((p) => ({ text: `${p}`, run: () => go(p) })),
            { text: tr('Только найти по имени', 'Just resolve the name'), run: () => go(null) },
          ]);
        },
      })),
    );
  };

  const openNet = (n: NetInfo) => {
    const s = srv();
    if (!s) return;
    const others = (ov.data?.containers ?? []).filter((c) => !c.networks.includes(n.name));
    const canJoin = n.driver !== 'host' && n.driver !== 'null';
    const members = n.members.length
      ? n.members
          .map(
            (m) =>
              `• ${m.name}${m.ip ? ` — ${m.ip}` : ''}${m.aliases.length ? ` (${tr('ещё имена', 'also')}: ${m.aliases.join(', ')})` : ''}`,
          )
          .join('\n')
      : tr('Работающих контейнеров нет', 'No running containers');
    showSheet(
      n.name,
      `${howToReach(n)}${n.internal ? tr('\nВыхода в интернет нет (internal).', '\nNo internet access (internal).') : ''}\n\n${members}`,
      [
        ...(canJoin && others.length
          ? [
              {
                text: tr('Подключить контейнер…', 'Connect a container…'),
                run: () =>
                  showSheet(
                    tr(`Подключить к ${n.name}`, `Connect to ${n.name}`),
                    tr(
                      'Контейнер останется и в своих прежних сетях. Работающий подключится сразу, без перезапуска.',
                      'The container stays on its other networks too. A running one joins at once, no restart.',
                    ),
                    others.map((c) => ({
                      text: `${c.name}${c.running ? '' : tr(' (остановлен)', ' (stopped)')}`,
                      run: () =>
                        void act(`conn ${c.name}`, () => connectContainer(s, n.name, c.name)),
                    })),
                  ),
              },
            ]
          : []),
        ...(n.members.length && canJoin
          ? [
              {
                text: tr('Проверить связь…', 'Check connection…'),
                run: () => testReach(n),
              },
              {
                text: tr('Отключить контейнер…', 'Disconnect a container…'),
                destructive: true,
                run: () =>
                  showSheet(
                    tr(`Отключить от ${n.name}`, `Disconnect from ${n.name}`),
                    tr(
                      'Другие контейнеры этой сети перестанут его видеть.',
                      'Other containers on this network will stop seeing it.',
                    ),
                    n.members.map((m) => ({
                      text: m.name,
                      destructive: true,
                      run: () =>
                        void act(`disc ${m.name}`, () => disconnectContainer(s, n.name, m.name)),
                    })),
                  ),
              },
            ]
          : []),
        ...(!n.builtin
          ? [
              {
                text: tr('Удалить сеть', 'Delete network'),
                destructive: true,
                run: () =>
                  n.members.length
                    ? Alert.alert(
                        tr('Сеть используется', 'Network in use'),
                        tr(
                          `Сначала отключите от неё контейнеры (${n.members.length}).`,
                          `Disconnect its containers first (${n.members.length}).`,
                        ),
                      )
                    : Alert.alert(
                        tr(`Удалить сеть ${n.name}?`, `Delete network ${n.name}?`),
                        undefined,
                        [
                          { text: tr('Отмена', 'Cancel'), style: 'cancel' },
                          {
                            text: tr('Удалить', 'Delete'),
                            style: 'destructive',
                            onPress: () => void act(`rm ${n.name}`, () => removeNetwork(s, n.name)),
                          },
                        ],
                      ),
              },
            ]
          : []),
      ],
    );
  };

  return (
    <Screen
      refreshing={q.loading && !!q.data}
      onRefresh={() => {
        q.refresh();
        ov.refresh();
      }}>
      <ErrorText error={q.error} />
      {q.loading && !q.data && <ScreenSkeleton sections={[4, 3]} />}
      {q.data && (
        <>
          <ListSection
            header={`${tr('Открыты наружу', 'Exposed to the internet')} · ${pub.length}`}
            footer={
              ufw
                ? tr(
                    '⚠️ Docker открывает эти порты сам, в обход ufw: правило «deny» в файрволе их не закроет. Если порт нужен только самому серверу или nginx перед ним, привяжите его к 127.0.0.1 в compose-файле: "127.0.0.1:8080:80".',
                    '⚠️ Docker opens these ports itself, bypassing ufw: a “deny” firewall rule won’t close them. If a port is only needed by the server itself or nginx in front of it, bind it to 127.0.0.1 in the compose file: "127.0.0.1:8080:80".',
                  )
                : tr(
                    'Эти порты доступны из интернета. Если порт нужен только самому серверу или nginx перед ним, привяжите его к 127.0.0.1 в compose-файле: "127.0.0.1:8080:80".',
                    'These ports are reachable from the internet. If a port is only needed by the server itself or nginx in front of it, bind it to 127.0.0.1 in the compose file: "127.0.0.1:8080:80".',
                  )
            }>
            {pub.length ? (
              pub.map((p) => (
                <ListRow
                  key={`${p.container}-${p.port}-${p.proto}`}
                  icon={{ ios: 'globe', android: 'public', web: 'public' }}
                  iconColor="#FF9500"
                  title={`${p.port}/${p.proto} → ${p.container}:${p.target}`}
                  subtitle={`${p.host === '0.0.0.0' || p.host === '::' ? tr('все адреса', 'all addresses') : p.host}${ufw ? tr(' · ufw не защищает', ' · not protected by ufw') : ''}`}
                  onPress={() =>
                    router.push({
                      pathname: '/server/[id]/container',
                      params: { id, cid: p.container },
                    })
                  }
                />
              ))
            ) : (
              <ListRow
                icon={{
                  ios: 'checkmark.shield.fill',
                  android: 'verified_user',
                  web: 'verified_user',
                }}
                iconColor="#34C759"
                title={tr(
                  'Контейнеры не открывают портов наружу',
                  'No container ports exposed to the internet',
                )}
              />
            )}
          </ListSection>

          {local.length > 0 && (
            <ListSection header={tr('Доступны только с сервера', 'Reachable from the server only')}>
              {local.map((p) => (
                <ListRow
                  key={`${p.container}-${p.port}-${p.proto}`}
                  icon={{ ios: 'lock.fill', android: 'lock', web: 'lock' }}
                  iconColor="#34C759"
                  title={`${p.host}:${p.port} → ${p.container}:${p.target}`}
                  subtitle={tr(
                    'Открыть на телефоне — через «Туннель»',
                    'Open on your phone via Tunnel',
                  )}
                  onPress={() =>
                    router.push({
                      pathname: '/server/[id]/tunnel',
                      params: {
                        id,
                        port: String(p.port),
                        title: p.container,
                        ...(p.host && p.host !== '127.0.0.1' && p.host !== '0.0.0.0'
                          ? { host: p.host }
                          : {}),
                      },
                    })
                  }
                />
              ))}
            </ListSection>
          )}

          <ListSection>
            <ListRow
              icon={{ ios: 'network.badge.shield.half.filled', android: 'shield', web: 'shield' }}
              iconColor="#34C759"
              title={tr('Порты и файрвол', 'Ports & firewall')}
              subtitle={tr(
                'Все открытые порты сервера и правила ufw',
                'All open server ports and ufw rules',
              )}
              chevron
              onPress={() => router.push(`/server/${id}/network`)}
            />
          </ListSection>

          {ov.data ? (
            <ListSection
              header={tr('Сети Docker', 'Docker networks')}
              footer={tr(
                'В своих сетях (созданных вами или docker compose) контейнеры находят друг друга по имени: например, приложение подключается к базе как «db:5432». В стандартной сети bridge имён нет — только IP. Нажмите на сеть, чтобы подключить контейнер, проверить связь или удалить её.',
                'On networks of your own (made by you or docker compose) containers find each other by name: e.g. the app connects to the database as “db:5432”. The default bridge network has no names — IPs only. Tap a network to connect a container, check a connection or delete it.',
              )}>
              {ov.data.networks.map((n) => (
                <ListRow
                  key={n.name}
                  icon={{
                    ios: 'point.3.connected.trianglepath.dotted',
                    android: 'hub',
                    web: 'hub',
                  }}
                  iconColor={n.members.length ? '#30B0C7' : '#8E8E93'}
                  title={`${n.name}${n.internal ? tr(' · без интернета', ' · no internet') : ''}`}
                  subtitle={[
                    n.project
                      ? `compose: ${n.project}`
                      : n.builtin
                        ? tr('встроенная', 'built-in')
                        : n.driver,
                    n.dns
                      ? tr('по именам', 'by name')
                      : n.driver === 'bridge'
                        ? tr('только по IP', 'IP only')
                        : '',
                    n.members.length
                      ? n.members.map((m) => m.name).join(', ')
                      : tr('нет работающих контейнеров', 'no running containers'),
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                  right={working && working.includes(n.name) ? <ActivityIndicator /> : undefined}
                  onPress={working ? undefined : () => openNet(n)}
                  chevron
                />
              ))}
            </ListSection>
          ) : (
            <ListSection header={tr('Сети Docker', 'Docker networks')}>
              {q.data.networks.map((n) => (
                <ListRow
                  key={n.name}
                  icon={{
                    ios: 'point.3.connected.trianglepath.dotted',
                    android: 'hub',
                    web: 'hub',
                  }}
                  iconColor={n.containers.length ? '#30B0C7' : '#8E8E93'}
                  title={n.name}
                  subtitle={`${n.driver}${n.subnets.length ? ` · ${n.subnets.join(', ')}` : ''} · ${
                    n.containers.length
                      ? n.containers.join(', ')
                      : tr('нет контейнеров', 'no containers')
                  }`}
                />
              ))}
            </ListSection>
          )}
          <ErrorText error={ov.error} />
          {working && !working.includes(' ') && <ActivityIndicator />}

          {ov.data && (
            <ListSection
              header={tr('Новая сеть', 'New network')}
              footer={
                tr(
                  'Подключите к ней контейнеры, которые должны общаться между собой: они будут видеть друг друга по имени, а наружу откроются только опубликованные порты.',
                  'Connect the containers that need to talk to each other: they’ll see each other by name, and only published ports face outside.',
                ) +
                (winCt
                  ? tr(
                      ' Для Windows-контейнеров создаётся сеть nat.',
                      ' For Windows containers a nat network is created.',
                    )
                  : tr(
                      ' «Без интернета» — для баз и внутренних сервисов, которым не нужен выход наружу.',
                      ' “No internet” suits databases and internal services that don’t need a way out.',
                    ))
              }>
              <View style={styles.form}>
                <Input
                  value={newName}
                  onChangeText={(v) => setNewName(v.trim())}
                  placeholder={tr('Имя, например app-net', 'Name, e.g. app-net')}
                  autoCapitalize="none"
                  autoCorrect={false}
                />
                {!winCt && (
                  <View style={styles.switchRow}>
                    <ThemedText style={styles.flex}>
                      {tr('Без интернета', 'No internet')}
                    </ThemedText>
                    <Switch value={internal} onValueChange={setInternal} />
                  </View>
                )}
                {!!newName && !NET_NAME.test(newName) && (
                  <ThemedText style={[styles.small, { color: theme.danger }]}>
                    {tr(
                      'Латиница, цифры, точка, дефис и подчёркивание',
                      'Latin letters, digits, dot, dash and underscore',
                    )}
                  </ThemedText>
                )}
                <Button
                  title={tr('Создать сеть', 'Create network')}
                  loading={working === 'create'}
                  disabled={!NET_NAME.test(newName) || !!working}
                  onPress={create}
                />
              </View>
            </ListSection>
          )}
        </>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  loader: { marginTop: 40 },
  form: { padding: 12, gap: 10 },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  flex: { flex: 1 },
  small: { fontSize: 12 },
});
