import * as Clipboard from 'expo-clipboard';
import { router, Stack, useLocalSearchParams } from 'expo-router';
import type { SymbolViewProps } from 'expo-symbols';
import { useState, type ReactNode } from 'react';
import { ActivityIndicator, Alert, Pressable, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ContainerCard, isUp, type Container } from '@/components/container-card';
import { FoldIcon, InfoRow, ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { askText } from '@/components/text-prompt';
import { confirmAction, ErrorText, Input, notify } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { useAgentAction } from '@/hooks/use-agent-action';
import { useTheme } from '@/hooks/use-theme';
import { describeContainer } from '@/lib/docker-format';
import { useDockerStats } from '@/lib/docker-stats';
import { useServerMonitor } from '@/lib/monitor';
import { execInContainer, inspectCommand, parseInspect } from '@/lib/docker-tools';
import { showSheet } from '@/lib/action-sheet';
import { runShell, useAgentQuery } from '@/lib/agent';
import { CONTAINER_SITES_COMMAND, parseContainerSites, removeApp } from '@/lib/docker-extras';
import { tr } from '@/lib/i18n';
import { isWindows, useServerPlatform } from '@/lib/platform';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { useBusyState } from '@/lib/refresh-tracker';

const parse = (r: { stdout: string }) => parseInspect(r.stdout);

const RESTART: Record<string, string> = {
  no: tr('не перезапускать', 'never'),
  always: tr('всегда', 'always'),
  'unless-stopped': tr('всегда, кроме ручной остановки', 'always, unless stopped manually'),
  'on-failure': tr('при сбое', 'on failure'),
};

const QUICK = ['env', 'df -h', 'ps aux', 'cat /etc/os-release', 'ls -la'];

/** One container: environment (secrets hidden), volumes, ports, networks, a command inside. */
export default function ContainerScreen() {
  const { id, cid } = useLocalSearchParams<{ id: string; cid: string }>();
  const theme = useTheme();
  const platform = useServerPlatform(id);
  const q = useShellQuery(id, cid ? inspectCommand(cid, platform) : '', parse, { root: true });
  const [shown, setShown] = useState<Set<string>>(new Set());
  const [cmd, setCmd] = useState('');
  const [busy, setBusy] = useBusyState(false, 'busy');
  const [out, setOut] = useState<{ cmd: string; rc: number; text: string } | null>(null);
  const d = q.data;

  const run = async (command = cmd) => {
    const s = getServer(id);
    if (!s || !d || !command.trim()) return;
    setBusy(true);
    try {
      const r = await execInContainer(s, d.id, command.trim());
      setOut({ cmd: command.trim(), rc: r.rc, text: r.out.trim() });
    } catch (e) {
      Alert.alert(tr('Не выполнено', 'Command failed'), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const [removing, setRemoving] = useBusyState(false, 'removing');
  const removeAll = async () => {
    const s = getServer(id);
    if (!s || !d) return;
    const volumes = d.mounts.filter((m) => m.type === 'volume' && m.name).map((m) => m.name!);
    const hostPorts = new Set(d.ports.map((p) => Number(p.host.split(':').pop())).filter(Boolean));
    let sites: ReturnType<typeof parseContainerSites> = [];
    if (hostPorts.size)
      try {
        sites = parseContainerSites(
          (await runShell(s, CONTAINER_SITES_COMMAND, { root: true })).stdout,
        ).filter((x) => hostPorts.has(x.port));
      } catch {
        sites = [];
      }
    const go = async (withVolumes: boolean, withImage: boolean) => {
      const parts = [
        tr(`Контейнер ${d.name}`, `Container ${d.name}`),
        sites.length
          ? tr(
              `сайт ${sites.map((x) => x.domain).join(', ')}`,
              `site ${sites.map((x) => x.domain).join(', ')}`,
            )
          : '',
        withVolumes && volumes.length
          ? tr(
              `тома ${volumes.join(', ')} — данные пропадут`,
              `volumes ${volumes.join(', ')}: the data is lost`,
            )
          : '',
        withImage ? tr(`образ ${d.image}`, `image ${d.image}`) : '',
      ].filter(Boolean);
      const remove = async () => {
        setRemoving(true);
        try {
          const note = await removeApp(s, {
            name: d.name,
            image: d.image,
            volumes,
            sites,
            withVolumes,
            withImage,
          });
          if (note) Alert.alert(tr('Удалено', 'Removed'), note);
          router.back();
        } catch (e) {
          Alert.alert(
            tr('Не получилось', "Didn't work"),
            e instanceof Error ? e.message : String(e),
          );
        } finally {
          setRemoving(false);
        }
      };
      const what = parts.join('; ') + '.';
      // The data goes too: one slip of the finger must not be enough.
      if (withVolumes && volumes.length) {
        const typed = await askText({
          title: tr('Удалить вместе с данными?', 'Delete with the data?'),
          message: tr(
            `${what} Вернуть будет нельзя. Чтобы подтвердить, введите имя контейнера: ${d.name}`,
            `${what} This can’t be undone. To confirm, type the container’s name: ${d.name}`,
          ),
        });
        if (typed == null) return;
        if (typed !== d.name)
          return notify(
            tr('Ничего не удалено', 'Nothing was deleted'),
            tr('Имя не совпало.', 'The name didn’t match.'),
          );
      } else if (
        !(await confirmAction(
          tr('Удалить?', 'Delete?'),
          what +
            (volumes.length ? tr(' Данные в томах останутся.', ' Data in volumes stays.') : ''),
          tr('Удалить', 'Delete'),
        ))
      )
        return;
      await remove();
    };
    showSheet(
      tr(`Удалить ${d.name}?`, `Remove ${d.name}?`),
      [
        d.project
          ? tr(
              `Контейнер из Compose-проекта ${d.project}: после «docker compose up» он появится снова — удаляйте весь проект на экране Compose.`,
              `This container belongs to Compose project ${d.project}: "docker compose up" brings it back. Remove the whole project on the Compose screen.`,
            )
          : '',
        sites.length
          ? tr(
              `Сайт-прокси ${sites.map((x) => x.domain).join(', ')} удалится вместе с ним.`,
              `Proxy site ${sites.map((x) => x.domain).join(', ')} is removed too.`,
            )
          : '',
      ]
        .filter(Boolean)
        .join(' ') || undefined,
      [
        {
          text: tr('Удалить только контейнер', 'Remove only the container'),
          destructive: true,
          run: () => void go(false, false),
        },
        {
          text: volumes.length
            ? tr('Контейнер и образ, данные оставить', 'Container and image, keep the data')
            : tr('Контейнер и образ', 'Container and image'),
          destructive: true,
          run: () => void go(false, true),
        },
        ...(volumes.length
          ? [
              {
                text: tr('Всё вместе с данными (тома)…', 'Everything with the data (volumes)…'),
                destructive: true,
                run: () => void go(true, true),
              },
            ]
          : []),
      ],
    );
  };

  // Live state and load: the same as in the list of containers.
  const ps = useAgentQuery<Container[]>(id, ['docker', 'ps'], { root: true, pollMs: 10_000 });
  const row = d && ps.data?.find((c) => c.id.slice(0, 12) === d.id || c.name === d.name);
  const state = row ? describeContainer(row.state, row.status, row.crashed) : null;
  const up = !!state && isUp(state.kind);
  const ready = !!ps.data || !!ps.error;
  const { stats, error: statsError } = useDockerStats(id, up);
  const stat = row ? (stats.get(row.id) ?? stats.get(row.name)) : undefined;
  const monitor = useServerMonitor(id, 10_000);
  const { run: act, busy: acting } = useAgentAction(id);

  const [open, setOpen] = useState<string[]>([]);
  /** A row that unfolds more rows under it. */
  const fold = (
    key: string,
    icon: SymbolViewProps['name'],
    color: string,
    title: string,
    value: string | undefined,
    rows: ReactNode[],
  ) => {
    const isOpen = open.includes(key);
    return [
      <ListRow
        key={key}
        icon={icon}
        iconColor={color}
        title={title}
        value={value}
        right={<FoldIcon open={isOpen} />}
        onPress={() => setOpen((x) => (isOpen ? x.filter((k) => k !== key) : [...x, key]))}
      />,
      ...(isOpen ? rows : []),
    ];
  };
  const note = (key: string, text: string) => (
    <ThemedText key={key} type="small" themeColor="textSecondary" style={styles.note} selectable>
      {text}
    </ThemedText>
  );

  const reveal = (key: string) =>
    setShown((s) => {
      const n = new Set(s);
      if (n.has(key)) n.delete(key);
      else n.add(key);
      return n;
    });

  return (
    <Screen
      refreshing={q.loading && !!d}
      onRefresh={() => {
        q.refresh();
        ps.refresh();
      }}>
      <Stack.Screen options={{ title: d?.name ?? tr('Контейнер', 'Container') }} />
      <ErrorText error={q.error} />
      {((q.loading && !d) || (d && !ready)) && <ScreenSkeleton card={200} sections={[3, 5]} />}
      {d && ready && (
        <>
          {row && state ? (
            <ContainerCard
              open
              c={row}
              kind={state.kind}
              label={state.label}
              detail={state.detail}
              stats={up ? stat : undefined}
              statsPending={up && !stat && !statsError}
              cores={monitor.metrics?.cpu.cores ?? 1}
              hostMem={monitor.metrics?.memory.total ?? 0}
              working={!!acting}
              disabled={!!acting}
              alertsOn={null}
              onAction={(action, confirm) =>
                act(['docker', 'action', action, row.id], {
                  confirm,
                  onDone: () => {
                    ps.refresh();
                    q.refresh();
                  },
                })
              }
              onLogs={() =>
                router.push({
                  pathname: '/server/[id]/logs',
                  params: { id, container: row.name, name: row.name },
                })
              }
              onTerminal={
                up
                  ? () =>
                      router.push({
                        pathname: '/server/[id]/terminal',
                        params: { id, kind: 'docker', cid: d.id, cname: d.name },
                      })
                  : undefined
              }
            />
          ) : null}

          <ListSection header={tr('Управление', 'Manage')}>
            {!isWindows(platform) && (
              <ListRow
                icon={{ ios: 'slider.horizontal.3', android: 'tune', web: 'tune' }}
                iconColor="#5E5CE6"
                title={tr('Изменить и пересоздать', 'Edit and re-create')}
                subtitle={
                  d.project
                    ? tr(
                        'Контейнер из Compose — меняется в docker-compose.yml',
                        'Compose container — edit docker-compose.yml',
                      )
                    : tr(
                        'Порты, переменные, тома — данные сохранятся',
                        'Ports, variables, volumes — data is kept',
                      )
                }
                onPress={() =>
                  router.push({ pathname: '/server/[id]/docker-run', params: { id, cid: d.name } })
                }
                chevron
              />
            )}
            {!isWindows(platform) && d.ports.some((p) => p.host) && (
              <ListRow
                icon={{ ios: 'globe', android: 'language', web: 'language' }}
                iconColor="#34C759"
                title={tr('Сайт для контейнера', 'Website for the container')}
                subtitle={tr(
                  'Домен → прокси → HTTPS-сертификат',
                  'Domain → proxy → HTTPS certificate',
                )}
                onPress={() =>
                  router.push({
                    pathname: '/server/[id]/site-edit',
                    params: {
                      id,
                      port: d.ports
                        .find((p) => p.host)!
                        .host.split(':')
                        .pop()!,
                      name: d.name,
                    },
                  })
                }
                chevron
              />
            )}
            {!isWindows(platform) && d.mounts.some((m) => m.type === 'volume') && (
              <ListRow
                icon={{ ios: 'archivebox.fill', android: 'archive', web: 'archive' }}
                iconColor="#FF9F0A"
                title={tr('Бэкап томов', 'Back up volumes')}
                subtitle={d.mounts
                  .filter((m) => m.type === 'volume')
                  .map((m) => m.name ?? m.target)
                  .join(', ')}
                onPress={() =>
                  router.push({ pathname: '/server/[id]/docker-volumes', params: { id } })
                }
                chevron
              />
            )}
            <ListRow
              icon={{ ios: 'bell.fill', android: 'notifications', web: 'notifications' }}
              iconColor="#FF3B30"
              title={tr('Алерты', 'Alerts')}
              subtitle={tr(
                'Падение, проверка, процессор, память',
                'Crash, health check, CPU, memory',
              )}
              onPress={() =>
                router.push({ pathname: '/server/[id]/alerts', params: { id, container: d.name } })
              }
              chevron
            />
          </ListSection>

          <ListSection header={tr('Подробнее', 'Details')}>
            {up &&
              fold(
                'run',
                { ios: 'terminal', android: 'terminal', web: 'terminal' },
                '#48484A',
                tr('Выполнить команду', 'Run a command'),
                undefined,
                [
                  <View key="run-form" style={styles.pad}>
                    <Input
                      value={cmd}
                      onChangeText={setCmd}
                      placeholder={tr('Например: ls /app', 'For example: ls /app')}
                      autoCapitalize="none"
                      autoCorrect={false}
                      onSubmitEditing={() => run()}
                      returnKeyType="go"
                    />
                    <View style={styles.quick}>
                      {QUICK.map((c) => (
                        <Pressable
                          key={c}
                          onPress={() => {
                            setCmd(c);
                            run(c);
                          }}
                          disabled={busy}
                          style={[styles.chip, { backgroundColor: theme.backgroundSelected }]}>
                          <ThemedText type="code" style={styles.chipText}>
                            {c}
                          </ThemedText>
                        </Pressable>
                      ))}
                    </View>
                    <Button
                      title={tr('Выполнить', 'Run')}
                      loading={busy}
                      disabled={busy || !cmd.trim()}
                      onPress={() => run()}
                    />
                    {out && (
                      <Pressable onLongPress={() => Clipboard.setStringAsync(out.text)}>
                        <ThemedText
                          style={[
                            styles.small,
                            { color: out.rc ? theme.danger : theme.textSecondary },
                          ]}>
                          {`$ ${out.cmd}${out.rc ? ` — ${tr('код', 'code')} ${out.rc}` : ''}`}
                        </ThemedText>
                        <ThemedText type="code" style={styles.mono} selectable>
                          {out.text || tr('(пусто)', '(empty)')}
                        </ThemedText>
                      </Pressable>
                    )}
                  </View>,
                ],
              )}
            {d.env.length > 0 &&
              fold(
                'env',
                { ios: 'key.fill', android: 'key', web: 'key' },
                '#FF9500',
                tr('Переменные окружения', 'Environment variables'),
                String(d.env.length),
                [
                  ...d.env.map((e) => (
                    <Pressable
                      key={`env/${e.key}`}
                      onPress={e.secret ? () => reveal(e.key) : undefined}
                      onLongPress={() => Clipboard.setStringAsync(`${e.key}=${e.value}`)}
                      style={styles.envRow}>
                      <ThemedText type="code" style={styles.envKey}>
                        {e.key}
                      </ThemedText>
                      <ThemedText
                        type="code"
                        style={[styles.envVal, { color: theme.textSecondary }]}
                        numberOfLines={shown.has(e.key) ? undefined : 2}>
                        {e.secret && !shown.has(e.key)
                          ? tr('•••••••• (нажмите)', '•••••••• (tap)')
                          : e.value || '—'}
                      </ThemedText>
                    </Pressable>
                  )),
                  note(
                    'env-note',
                    tr(
                      'Пароли и ключи скрыты: нажмите, чтобы показать. Долгое нажатие копирует.',
                      'Passwords and keys are hidden: tap to show. Long-press copies.',
                    ),
                  ),
                ],
              )}
            {d.mounts.length > 0 &&
              fold(
                'mounts',
                { ios: 'externaldrive.fill', android: 'storage', web: 'storage' },
                '#5856D6',
                tr('Тома и папки', 'Volumes and folders'),
                String(d.mounts.length),
                d.mounts.map((m) => (
                  <ListRow
                    key={`mount/${m.target}`}
                    icon={
                      m.type === 'volume'
                        ? { ios: 'externaldrive.fill', android: 'storage', web: 'storage' }
                        : { ios: 'folder.fill', android: 'folder', web: 'folder' }
                    }
                    iconColor={m.type === 'volume' ? '#5856D6' : '#FF9500'}
                    title={m.target}
                    subtitle={`${m.type === 'volume' ? `${tr('том', 'volume')} ${m.name ?? ''}` : m.type === 'bind' ? tr('папка', 'folder') : m.type} · ${m.source}${m.rw ? '' : tr(' · только чтение', ' · read-only')}`}
                    onPress={
                      m.source.startsWith('/')
                        ? () =>
                            router.push({
                              pathname: '/server/[id]/files',
                              params: { id, path: m.source, root: '1' },
                            })
                        : undefined
                    }
                  />
                )),
              )}
            {d.ports.length > 0 &&
              fold(
                'ports',
                { ios: 'arrow.left.arrow.right', android: 'swap_horiz', web: 'swap_horiz' },
                d.ports.some((p) => p.host && !p.host.startsWith('127.')) ? '#FF9500' : '#34C759',
                tr('Порты', 'Ports'),
                String(d.ports.length),
                d.ports.map((p) => (
                  <ListRow
                    key={`port/${p.container}/${p.host}`}
                    icon={{
                      ios: 'arrow.left.arrow.right',
                      android: 'swap_horiz',
                      web: 'swap_horiz',
                    }}
                    iconColor={
                      !p.host ? '#8E8E93' : p.host.startsWith('127.') ? '#34C759' : '#FF9500'
                    }
                    title={p.host ? `${p.host} → ${p.container}` : p.container}
                    subtitle={
                      !p.host
                        ? tr('только внутри сети Docker', 'only inside the Docker network')
                        : p.host.startsWith('127.')
                          ? tr('только для самого сервера', 'only for the server itself')
                          : tr('открыт наружу — в обход ufw', 'open to the internet, bypassing ufw')
                    }
                  />
                )),
              )}
            {d.networks.length > 0 &&
              fold(
                'networks',
                { ios: 'point.3.connected.trianglepath.dotted', android: 'hub', web: 'hub' },
                '#30B0C7',
                tr('Сети', 'Networks'),
                String(d.networks.length),
                d.networks.map((n) => (
                  <ListRow
                    key={`net/${n.name}`}
                    icon={{
                      ios: 'point.3.connected.trianglepath.dotted',
                      android: 'hub',
                      web: 'hub',
                    }}
                    iconColor="#30B0C7"
                    title={n.name}
                    subtitle={n.ip || tr('без адреса', 'no address')}
                  />
                )),
              )}
            {fold(
              'about',
              { ios: 'info.circle.fill', android: 'info', web: 'info' },
              '#8E8E93',
              tr('О контейнере', 'About the container'),
              undefined,
              [
                <InfoRow key="image" label={tr('Образ', 'Image')} value={d.image} />,
                <InfoRow key="id" label="ID" value={d.id} mono />,
                d.project && (
                  <InfoRow key="compose" label="Compose" value={`${d.project} / ${d.service}`} />
                ),
                <InfoRow
                  key="restart"
                  label={tr('Перезапуск', 'Restart')}
                  value={RESTART[d.restart] ?? d.restart}
                />,
                !!d.cmd && note('cmd', tr(`Команда запуска: ${d.cmd}`, `Start command: ${d.cmd}`)),
              ],
            )}
          </ListSection>

          {!isWindows(platform) && (
            <ListSection
              footer={tr(
                'Контейнер, а по выбору — его тома, образ и сайт-прокси с сертификатом.',
                'The container and, if you choose, its volumes, image and proxy site with its certificate.',
              )}>
              <ListRow
                icon={{ ios: 'trash', android: 'delete', web: 'delete' }}
                iconColor="#FF3B30"
                title={tr('Удалить приложение', 'Remove the app')}
                titleColor="#FF3B30"
                onPress={removing ? undefined : removeAll}
                right={removing ? <ActivityIndicator /> : undefined}
              />
            </ListSection>
          )}
        </>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  pad: { padding: 12, gap: 10 },
  note: { fontSize: 13, lineHeight: 18, paddingHorizontal: 16, paddingVertical: 10 },
  quick: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  chip: { borderRadius: 8, paddingHorizontal: 8, paddingVertical: 4 },
  chipText: { fontSize: 12 },
  small: { fontSize: 12, lineHeight: 16 },
  mono: { fontSize: 11, lineHeight: 15, marginTop: 4 },
  envRow: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    gap: 2,
  },
  envKey: { fontSize: 13, fontWeight: '600' },
  envVal: { fontSize: 12, lineHeight: 16 },
});
