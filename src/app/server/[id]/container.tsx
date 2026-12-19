import * as Clipboard from 'expo-clipboard';
import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, Alert, Pressable, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { ErrorText, Input } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { useTheme } from '@/hooks/use-theme';
import { execInContainer, inspectCommand, parseInspect } from '@/lib/docker-tools';
import { showSheet } from '@/lib/action-sheet';
import { runShell } from '@/lib/agent';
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
    const go = (withVolumes: boolean, withImage: boolean) => {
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
      Alert.alert(tr('Удалить безвозвратно?', 'Delete for good?'), parts.join('; ') + '.', [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        {
          text: tr('Удалить', 'Delete'),
          style: 'destructive',
          onPress: async () => {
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
          },
        },
      ]);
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
        ...(volumes.length
          ? [
              {
                text: tr(
                  'Удалить вместе с данными (тома) и образом',
                  'Remove with its data (volumes) and image',
                ),
                destructive: true,
                run: () => go(true, true),
              },
            ]
          : []),
        {
          text: volumes.length
            ? tr('Удалить, данные (тома) оставить', 'Remove, keep the data (volumes)')
            : tr('Удалить контейнер и образ', 'Remove the container and image'),
          destructive: !volumes.length,
          run: () => go(false, true),
        },
        {
          text: tr('Удалить только контейнер', 'Remove only the container'),
          run: () => go(false, false),
        },
      ],
    );
  };

  const reveal = (key: string) =>
    setShown((s) => {
      const n = new Set(s);
      if (n.has(key)) n.delete(key);
      else n.add(key);
      return n;
    });

  return (
    <Screen refreshing={q.loading && !!d} onRefresh={q.refresh}>
      <Stack.Screen options={{ title: d?.name ?? tr('Контейнер', 'Container') }} />
      <ErrorText error={q.error} />
      {q.loading && !d && <ScreenSkeleton card={120} sections={[4, 3]} />}
      {d && (
        <>
          <ListSection>
            <ListRow
              icon={{ ios: 'shippingbox.fill', android: 'inventory_2', web: 'inventory_2' }}
              iconColor="#0A84FF"
              title={d.image}
              subtitle={`id ${d.id}${d.project ? ` · Compose: ${d.project}/${d.service}` : ''}${d.health ? ` · ${tr('здоровье', 'health')}: ${d.health}` : ''}`}
            />
            <ListRow
              icon={{ ios: 'arrow.clockwise', android: 'refresh', web: 'refresh' }}
              iconColor="#8E8E93"
              title={tr('Перезапуск при падении', 'Restart policy')}
              subtitle={RESTART[d.restart] ?? d.restart}
            />
            {!!d.cmd && (
              <ListRow
                icon={{ ios: 'terminal', android: 'terminal', web: 'terminal' }}
                iconColor="#8E8E93"
                title={tr('Команда запуска', 'Start command')}
                subtitle={d.cmd}
              />
            )}
          </ListSection>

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
          </ListSection>

          <ListSection
            header={tr('Выполнить внутри', 'Run inside')}
            footer={tr(
              'Терминал — интерактивная оболочка в контейнере (bash или sh): vim, top, всё как обычно. Ниже — одна команда через sh -c, до 60 секунд.',
              'The terminal is an interactive shell in the container (bash or sh): vim, top, everything as usual. Below: one command via sh -c, up to 60 seconds.',
            )}>
            <View style={styles.pad}>
              <Button
                title={tr('Открыть терминал', 'Open terminal')}
                variant="secondary"
                onPress={() =>
                  router.push({
                    pathname: '/server/[id]/terminal',
                    params: { id, kind: 'docker', cid: d.id, cname: d.name },
                  })
                }
              />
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
                    style={[styles.small, { color: out.rc ? theme.danger : theme.textSecondary }]}>
                    {`$ ${out.cmd}${out.rc ? ` — ${tr('код', 'code')} ${out.rc}` : ''}`}
                  </ThemedText>
                  <ThemedText type="code" style={styles.mono} selectable>
                    {out.text || tr('(пусто)', '(empty)')}
                  </ThemedText>
                </Pressable>
              )}
            </View>
          </ListSection>

          <ListSection
            header={`${tr('Переменные окружения', 'Environment variables')} · ${d.env.length}`}
            footer={tr(
              'Пароли, токены и ключи скрыты — нажмите, чтобы показать. Долгое нажатие — скопировать.',
              'Passwords, tokens and keys are hidden. Tap to show, long-press to copy.',
            )}>
            {d.env.map((e) => (
              <Pressable
                key={e.key}
                onPress={e.secret ? () => reveal(e.key) : undefined}
                onLongPress={() => Clipboard.setStringAsync(`${e.key}=${e.value}`)}
                style={[styles.envRow, { borderTopColor: theme.border }]}>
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
            ))}
          </ListSection>

          {d.mounts.length > 0 && (
            <ListSection
              header={tr('Тома и папки', 'Volumes and folders')}
              footer={tr(
                'Нажмите, чтобы открыть папку на сервере в «Файлах».',
                'Tap to open the folder on the server in Files.',
              )}>
              {d.mounts.map((m) => (
                <ListRow
                  key={m.target}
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
              ))}
            </ListSection>
          )}

          {d.ports.length > 0 && (
            <ListSection header={tr('Порты', 'Ports')}>
              {d.ports.map((p) => (
                <ListRow
                  key={p.container + p.host}
                  icon={{ ios: 'arrow.left.arrow.right', android: 'swap_horiz', web: 'swap_horiz' }}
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
              ))}
            </ListSection>
          )}

          {d.networks.length > 0 && (
            <ListSection header={tr('Сети', 'Networks')}>
              {d.networks.map((n) => (
                <ListRow
                  key={n.name}
                  icon={{
                    ios: 'point.3.connected.trianglepath.dotted',
                    android: 'hub',
                    web: 'hub',
                  }}
                  iconColor="#30B0C7"
                  title={n.name}
                  subtitle={n.ip || tr('без адреса', 'no address')}
                />
              ))}
            </ListSection>
          )}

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
  loader: { marginTop: 40 },
  pad: { padding: 12, gap: 10 },
  quick: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  chip: { borderRadius: 8, paddingHorizontal: 8, paddingVertical: 4 },
  chipText: { fontSize: 12 },
  small: { fontSize: 12, lineHeight: 16 },
  mono: { fontSize: 11, lineHeight: 15, marginTop: 4 },
  envRow: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    gap: 2,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  envKey: { fontSize: 13, fontWeight: '600' },
  envVal: { fontSize: 12, lineHeight: 16 },
});
