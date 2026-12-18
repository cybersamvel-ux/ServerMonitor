import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Alert, Linking, Pressable, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { InstallWebServer } from '@/components/install-web';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { PanelNotice } from '@/components/panel-notice';
import { ScreenSkeleton, SkeletonLines } from '@/components/skeleton';
import { useTheme } from '@/hooks/use-theme';
import { showSheet } from '@/lib/action-sheet';
import { getServer } from '@/lib/servers';
import {
  parseWebDetect,
  removeSmProxy,
  SM_CADDY,
  SM_TRAEFIK,
  WEB_DETECT,
} from '@/lib/docker-extras';
import { useShellQuery } from '@/lib/shell-query';
import { MANAGED_SITES_COMMAND, parseManagedSites, type ManagedSite } from '@/lib/site-apply';
import { onServerChanged } from '@/lib/site-events';
import {
  configGroup,
  errorLogCommand,
  MAIN_CONFIGS_COMMAND,
  parseMainConfigs,
  uninstallWebServer,
  parseWeb,
  reloadWeb,
  restartWeb,
  setSiteEnabled,
  siteSummary,
  siteTitle,
  testConfig,
  WEB_COMMAND,
  WEB_NAMES,
  type WebKind,
  type WebSite,
} from '@/lib/webserver';
import { tr } from '@/lib/i18n';
import { useBusyState } from '@/lib/refresh-tracker';

const parse = (r: { stdout: string }) => parseWeb(r.stdout);
const text = (r: { stdout: string }) => r.stdout;
const detect = (r: { stdout: string }) => parseWebDetect(r.stdout);
const confs = (r: { stdout: string }) => parseMainConfigs(r.stdout);

const baseName = (f: string) => f.split('/').pop() ?? f;
const dirName = (f: string) => f.slice(0, f.lastIndexOf('/')) || '/';

const DOCKER_NAMES = { caddy: 'Caddy', traefik: 'Traefik', npm: 'Nginx Proxy Manager' } as const;

export default function WebServerScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const q = useShellQuery(id, WEB_COMMAND, parse, { root: true });
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');
  const [test, setTest] = useState<{ kind: WebKind; ok: boolean; output: string } | null>(null);
  const [logLines, setLogLines] = useState(40);
  const info = q.data;
  const det = useShellQuery(id, WEB_DETECT, detect, { root: true });
  const proxies = det.data?.docker ?? [];
  const cf = useShellQuery(id, MAIN_CONFIGS_COMMAND, confs, { root: true });
  const managed = useShellQuery(id, MANAGED_SITES_COMMAND, (r) => parseManagedSites(r.stdout), {
    root: true,
  });
  useEffect(
    () =>
      onServerChanged('sites', (sid) => {
        if (sid !== id) return;
        q.refresh();
        managed.refresh();
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [id],
  );
  /** The app's own description of this site, when the app made it. */
  const managedOf = (site: WebSite): ManagedSite | undefined =>
    managed.data?.find(
      (m) =>
        site.names.includes(m.domain) &&
        (m.file === site.file || m.web.startsWith('caddy') || site.kind === 'caddy'),
    );
  const refreshAll = () => {
    managed.refresh();
    q.refresh();
    det.refresh();
    cf.refresh();
  };

  const openConfig = (path: string) =>
    router.push({ pathname: '/server/[id]/edit-file', params: { id, path, root: '1' } });

  /** Remove a web server: host package (keep or drop configs) or our Docker container. */
  const askRemove = (
    title: string,
    keepText: string,
    dropText: string,
    dropWarn: string,
    key: string,
    fn: (withData: boolean) => Promise<unknown>,
  ) =>
    showSheet(
      tr(`Удалить ${title}?`, `Remove ${title}?`),
      tr(
        'Сайты, которые он обслуживает, перестанут открываться. Файлы сайтов (/var/www и т. п.) не трогаю.',
        'The sites it serves will stop opening. Site files (/var/www etc.) are not touched.',
      ),
      [
        {
          text: keepText,
          destructive: true,
          run: () => run(key, () => fn(false), tr('Удалено', 'Removed')).then(refreshAll),
        },
        {
          text: dropText,
          destructive: true,
          run: () =>
            Alert.alert(tr('Точно удалить всё?', 'Remove everything?'), dropWarn, [
              { text: tr('Отмена', 'Cancel'), style: 'cancel' },
              {
                text: tr('Удалить', 'Remove'),
                style: 'destructive',
                onPress: () => run(key, () => fn(true), tr('Удалено', 'Removed')).then(refreshAll),
              },
            ]),
        },
      ],
    );
  const main = info?.servers.find((s) => s.active) ?? info?.servers[0];
  const kind = main?.kind;
  const log = useShellQuery(id, kind ? errorLogCommand(kind, logLines) : '', text, { root: true });

  const run = async (key: string, fn: () => Promise<unknown>, done?: string) => {
    setBusy(key);
    try {
      await fn();
      if (done) Alert.alert(done);
      q.refresh();
    } catch (e) {
      Alert.alert(
        tr('Не получилось', 'Something went wrong'),
        e instanceof Error ? e.message : String(e),
      );
    } finally {
      setBusy(null);
    }
  };

  const doTest = async (k: WebKind) => {
    const s = getServer(id);
    if (!s) return;
    setBusy('test');
    try {
      setTest({ kind: k, ...(await testConfig(s, k)) });
    } catch (e) {
      Alert.alert(
        tr('Не получилось', 'Something went wrong'),
        e instanceof Error ? e.message : String(e),
      );
    } finally {
      setBusy(null);
    }
  };

  const siteMenu = (site: WebSite) => {
    const s = getServer(id);
    if (!s) return;
    const name = site.names.find((n) => !n.startsWith('*') && n.includes('.'));
    const canToggle = site.mode !== 'fixed';
    const own = managedOf(site);
    showSheet(siteTitle(site), site.file, [
      ...(own
        ? [
            {
              text: tr(
                'Настроить (пути, порты, пароль, HTTPS)',
                'Set up (paths, ports, password, HTTPS)',
              ),
              run: () =>
                router.push({
                  pathname: '/server/[id]/site-edit',
                  params: { id, domain: own.domain },
                }),
            },
          ]
        : []),
      {
        text: tr('Открыть конфиг', 'Open config'),
        run: () =>
          router.push({
            pathname: '/server/[id]/edit-file',
            params: { id, path: site.file, root: '1' },
          }),
      },
      ...(name
        ? [
            {
              text: tr('Открыть сайт', 'Open site'),
              run: () => Linking.openURL(`${site.ssl ? 'https' : 'http'}://${name}`),
            },
          ]
        : []),
      ...(name && !site.ssl && site.kind !== 'caddy'
        ? [
            {
              text: tr('Выпустить сертификат', 'Issue certificate'),
              run: () =>
                router.push({
                  pathname: '/server/[id]/ssl-issue',
                  params: { id, domains: site.names.filter((n) => !n.startsWith('*')).join(',') },
                }),
            },
          ]
        : []),
      ...(canToggle
        ? [
            {
              text: site.enabled
                ? tr('Выключить сайт', 'Disable site')
                : tr('Включить сайт', 'Enable site'),
              destructive: site.enabled,
              run: () => {
                const go = () =>
                  run(site.file, () =>
                    setSiteEnabled(
                      s,
                      site,
                      !site.enabled,
                      info?.servers.find((w) => w.kind === site.kind)?.service,
                    ),
                  );
                if (!site.enabled) go();
                else
                  Alert.alert(
                    tr(`Выключить ${siteTitle(site)}?`, `Disable ${siteTitle(site)}?`),
                    tr(
                      'Сайт перестанет открываться. Конфиг останется — включить можно в любой момент.',
                      'The site will stop opening. The config stays, so you can enable it again any time.',
                    ),
                    [
                      { text: tr('Отмена', 'Cancel'), style: 'cancel' },
                      { text: tr('Выключить', 'Disable'), style: 'destructive', onPress: go },
                    ],
                  );
              },
            },
          ]
        : []),
    ]);
  };

  const sites = info?.sites ?? [];
  const on = sites.filter((s) => s.enabled);
  const off = sites.filter((s) => !s.enabled);

  return (
    <Screen
      refreshing={q.loading && !!info}
      onRefresh={() => {
        q.refresh();
        log.refresh();
        det.refresh();
        cf.refresh();
      }}>
      <PanelNotice serverId={id} area="webserver" />
      <ErrorText error={q.error} />
      {q.loading && !info && <ScreenSkeleton card={90} sections={[4]} />}
      {info && !info.servers.length && !proxies.length && (
        <>
          <ListSection
            footer={tr(
              'На сервере нет nginx, Apache или Caddy. Если сайты работают в Docker (Traefik, Nginx Proxy Manager), смотрите раздел «Docker».',
              'No nginx, Apache or Caddy on the server. If your sites run in Docker (Traefik, Nginx Proxy Manager), see the Docker section.',
            )}>
            <ListRow
              icon={{ ios: 'globe', android: 'public', web: 'public' }}
              iconColor="#8E8E93"
              title={tr('Веб-сервер не установлен', 'No web server installed')}
            />
          </ListSection>
          <InstallWebServer
            serverId={id}
            footer={tr(
              'Не знаете, что выбрать, — берите nginx: с ним работают все функции приложения.',
              'Not sure? Pick nginx: every feature of the app works with it.',
            )}
            onDone={refreshAll}
          />
        </>
      )}

      {info?.servers.map((w) => (
        <ListSection
          key={w.kind}
          header={info.servers.length > 1 ? WEB_NAMES[w.kind] : tr('Веб-сервер', 'Web server')}
          footer={tr(
            '«Проверить конфиг» ищет ошибки, ничего не меняя. «Применить» перечитывает конфиги без обрыва соединений — после правок. Нажмите на строку, чтобы перезапустить или открыть журнал.',
            '“Test config” looks for errors without changing anything. “Apply” rereads configs without dropping connections — after edits. Tap the row to restart or open the log.',
          )}>
          <ListRow
            icon={{ ios: 'server.rack', android: 'dns', web: 'dns' }}
            iconColor={w.active ? '#34C759' : '#FF3B30'}
            title={`${WEB_NAMES[w.kind]}${w.version ? ` ${w.version}` : ''}`}
            subtitle={[
              w.active ? tr('работает', 'running') : tr('остановлен', 'stopped'),
              (() => {
                const mine = sites.filter((x) => x.kind === w.kind && x.enabled);
                const https = mine.filter((x) => x.ssl).length;
                return mine.length
                  ? tr(
                      `сайтов: ${mine.length}, с HTTPS: ${https}`,
                      `sites: ${mine.length}, HTTPS: ${https}`,
                    )
                  : tr('сайтов нет', 'no sites');
              })(),
            ].join(' · ')}
            right={busy === `restart-${w.kind}` ? <ActivityIndicator /> : undefined}
            onPress={() =>
              showSheet(WEB_NAMES[w.kind], undefined, [
                {
                  text: w.active ? tr('Перезапустить', 'Restart') : tr('Запустить', 'Start'),
                  destructive: w.active,
                  run: () => {
                    const s = getServer(id);
                    if (s)
                      run(
                        `restart-${w.kind}`,
                        () => restartWeb(s, w.kind, w.service),
                        tr('Готово', 'Done'),
                      );
                  },
                },
                {
                  text: tr('Журнал сервиса', 'Service log'),
                  run: () =>
                    router.push({
                      pathname: '/server/[id]/syslog',
                      params: { id, unit: w.service },
                    }),
                },
              ])
            }
          />
          <View style={styles.buttons}>
            <View style={styles.flex}>
              <Button
                title={tr('Проверить конфиг', 'Test config')}
                variant="secondary"
                loading={busy === 'test'}
                disabled={!!busy}
                onPress={() => doTest(w.kind)}
              />
            </View>
            <View style={styles.flex}>
              <Button
                title={tr('Применить', 'Apply')}
                variant="secondary"
                loading={busy === `reload-${w.kind}`}
                disabled={!!busy || !w.active}
                onPress={() => {
                  const s = getServer(id);
                  if (s)
                    run(
                      `reload-${w.kind}`,
                      () => reloadWeb(s, w.kind, w.service),
                      tr('Конфиг применён', 'Config applied'),
                    );
                }}
              />
            </View>
          </View>
          {test?.kind === w.kind && (
            <Pressable onPress={() => setTest(null)} style={styles.testBox}>
              <ThemedText
                style={[styles.testTitle, { color: test.ok ? theme.success : theme.danger }]}>
                {test.ok
                  ? tr('Конфиг в порядке', 'Config is OK')
                  : tr('В конфиге ошибка', 'Config has errors')}
              </ThemedText>
              <ThemedText type="code" style={[styles.mono, { color: theme.textSecondary }]}>
                {test.output}
              </ThemedText>
            </Pressable>
          )}
          {(cf.data?.[configGroup(w.kind)] ?? []).map((f) => (
            <ListRow
              key={f}
              icon={{ ios: 'doc.text', android: 'description', web: 'description' }}
              iconColor="#007AFF"
              title={tr(`Конфиг: ${baseName(f)}`, `Config: ${baseName(f)}`)}
              subtitle={dirName(f)}
              chevron
              onPress={() => openConfig(f)}
            />
          ))}
          <ListRow
            icon={{ ios: 'trash', android: 'delete', web: 'delete' }}
            iconColor="#FF3B30"
            title={tr(`Удалить ${WEB_NAMES[w.kind]}`, `Remove ${WEB_NAMES[w.kind]}`)}
            titleColor="#FF3B30"
            right={busy === `rm-${w.kind}` ? <ActivityIndicator /> : undefined}
            onPress={() => {
              const s = getServer(id);
              if (!s || busy) return;
              askRemove(
                WEB_NAMES[w.kind],
                tr('Удалить, конфиги оставить', 'Remove, keep configs'),
                tr('Удалить вместе с конфигами и журналами', 'Remove with configs and logs'),
                tr(
                  'Все конфиги сайтов и журналы веб-сервера удалятся без возможности вернуть.',
                  'All site configs and web server logs are deleted for good.',
                ),
                `rm-${w.kind}`,
                (all) => uninstallWebServer(s, w.kind, all, w.service),
              );
            }}
          />
        </ListSection>
      ))}

      {proxies.length > 0 && (
        <ListSection
          header={tr('Прокси в Docker', 'Proxies in Docker')}
          footer={tr(
            'Эти контейнеры принимают сайты сами и сами получают HTTPS. Сайты в них добавляются через «Добавить сайт» ниже или в их собственной панели. Чужие контейнеры удаляются на экране контейнера.',
            'These containers serve sites and get HTTPS themselves. Add sites to them with “Add a site” below or in their own panel. Other containers are removed on the container screen.',
          )}>
          {proxies.map((c) => {
            const ours = c.name === SM_CADDY || c.name === SM_TRAEFIK;
            const files = ours ? (cf.data?.[c.name as 'sm-caddy' | 'sm-traefik'] ?? []) : [];
            return (
              <View key={c.name}>
                <ListRow
                  icon={{ ios: 'shippingbox.fill', android: 'inventory_2', web: 'inventory_2' }}
                  iconColor="#0db7ed"
                  title={DOCKER_NAMES[c.kind]}
                  subtitle={
                    ours
                      ? tr(
                          `контейнер ${c.name} · настроен приложением`,
                          `container ${c.name} · set up by the app`,
                        )
                      : tr(
                          `контейнер ${c.name} · настраивается в своей панели или compose-файле`,
                          `container ${c.name} · configured in its own panel or compose file`,
                        )
                  }
                  chevron
                  onPress={() =>
                    router.push({ pathname: '/server/[id]/container', params: { id, cid: c.name } })
                  }
                />
                {files.map((f) => (
                  <ListRow
                    key={f}
                    icon={{ ios: 'doc.text', android: 'description', web: 'description' }}
                    iconColor="#007AFF"
                    title={
                      f.includes('/dynamic/')
                        ? tr(
                            `Маршрут: ${baseName(f).replace(/^sm-|\.yml$/g, '')}`,
                            `Route: ${baseName(f).replace(/^sm-|\.yml$/g, '')}`,
                          )
                        : tr(`Конфиг: ${baseName(f)}`, `Config: ${baseName(f)}`)
                    }
                    subtitle={dirName(f)}
                    chevron
                    onPress={() => openConfig(f)}
                  />
                ))}
                {ours && (
                  <ListRow
                    icon={{ ios: 'trash', android: 'delete', web: 'delete' }}
                    iconColor="#FF3B30"
                    title={tr(`Удалить ${DOCKER_NAMES[c.kind]}`, `Remove ${DOCKER_NAMES[c.kind]}`)}
                    titleColor="#FF3B30"
                    right={busy === `rm-${c.name}` ? <ActivityIndicator /> : undefined}
                    onPress={() => {
                      const s = getServer(id);
                      if (!s || busy) return;
                      const which = c.name === SM_CADDY ? 'caddy' : 'traefik';
                      askRemove(
                        DOCKER_NAMES[c.kind],
                        tr(
                          'Удалить контейнер, настройки оставить',
                          'Remove the container, keep settings',
                        ),
                        tr(`Удалить вместе с /opt/${which}`, `Remove together with /opt/${which}`),
                        which === 'traefik'
                          ? tr(
                              'Удалятся все маршруты и выпущенные сертификаты (acme.json).',
                              'All routes and issued certificates (acme.json) are deleted.',
                            )
                          : tr(
                              'Удалится Caddyfile со всеми сайтами.',
                              'The Caddyfile with all sites is deleted.',
                            ),
                        `rm-${c.name}`,
                        (all) => removeSmProxy(s, which, all),
                      );
                    }}
                  />
                )}
              </View>
            );
          })}
        </ListSection>
      )}

      {info && (
        <ListSection>
          <ListRow
            icon={{ ios: 'plus.circle.fill', android: 'add_circle', web: 'add_circle' }}
            iconColor="#34C759"
            title={tr('Добавить сайт', 'Add a site')}
            subtitle={tr(
              'Прокси на порт, статика, PHP или редирект — сразу с HTTPS',
              'A proxy to a port, static files, PHP or a redirect — with HTTPS',
            )}
            chevron
            onPress={() => router.push({ pathname: '/server/[id]/site-edit', params: { id } })}
          />
          <ListRow
            icon={{ ios: 'shippingbox.fill', android: 'deployed_code', web: 'deployed_code' }}
            iconColor="#AF52DE"
            title={tr('Проекты', 'Projects')}
            subtitle={tr(
              'Приложения из папки на своих портах',
              'Apps from a folder on their own ports',
            )}
            chevron
            onPress={() => router.push({ pathname: '/server/[id]/apps', params: { id } })}
          />
          <ListRow
            icon={{ ios: 'point.3.connected.trianglepath.dotted', android: 'hub', web: 'hub' }}
            iconColor="#0A84FF"
            title={tr('Карта портов', 'Port map')}
            subtitle={tr(
              'Кто слушает какой порт и какие домены туда ведут',
              'Who listens on which port and which domains lead there',
            )}
            chevron
            onPress={() => router.push({ pathname: '/server/[id]/ports', params: { id } })}
          />
        </ListSection>
      )}

      {sites.length > 0 && (
        <ListSection
          header={tr(`Сайты · ${on.length}`, `Sites · ${on.length}`)}
          footer={tr(
            'Замок — сайт открывается по HTTPS. Нажмите на сайт, чтобы открыть его, поправить конфиг (с проверкой и откатом), выпустить сертификат или выключить.',
            'A lock means the site opens over HTTPS. Tap a site to open it, edit its config (tested, rolled back on error), issue a certificate or disable it.',
          )}>
          {on.map((s) => (
            <SiteRow
              key={s.file + siteTitle(s)}
              site={s}
              busy={busy === s.file}
              onPress={() => siteMenu(s)}
            />
          ))}
        </ListSection>
      )}
      {off.length > 0 && (
        <ListSection
          header={tr(`Выключены · ${off.length}`, `Disabled · ${off.length}`)}
          footer={tr(
            'Конфиг сохранён, но сайт не открывается. Включить — нажмите на сайт.',
            'The config is kept but the site doesn’t open. Tap a site to enable it.',
          )}>
          {off.map((s) => (
            <SiteRow key={s.file} site={s} busy={busy === s.file} onPress={() => siteMenu(s)} />
          ))}
        </ListSection>
      )}

      {kind && (
        <ListSection
          header={tr('Последние ошибки', 'Recent errors')}
          footer={tr(
            'Хвост журнала ошибок веб-сервера: сюда пишутся упавшие запросы, недоступные приложения за прокси, проблемы с правами.',
            'The tail of the web server’s error log: failed requests, unreachable apps behind the proxy, permission problems.',
          )}>
          {log.loading && !log.data ? (
            <View style={styles.log}>
              <SkeletonLines lines={6} />
            </View>
          ) : !log.data?.trim() ? (
            <ListRow
              icon={{ ios: 'checkmark.circle.fill', android: 'check_circle', web: 'check_circle' }}
              iconColor="#34C759"
              title={tr('Ошибок нет', 'No errors')}
            />
          ) : (
            <View style={styles.log}>
              <ThemedText
                type="code"
                style={[styles.mono, { color: theme.textSecondary }]}
                selectable>
                {log.data.trim()}
              </ThemedText>
            </View>
          )}
          {logLines < 400 && !!log.data?.trim() && (
            <ListRow
              icon={{ ios: 'arrow.down.circle', android: 'expand_more', web: 'expand_more' }}
              iconColor="#007AFF"
              title={tr('Показать больше', 'Show more')}
              onPress={() => setLogLines((n) => n * 4)}
            />
          )}
        </ListSection>
      )}

      {info && (
        <ListSection>
          <ListRow
            icon={{ ios: 'lock.fill', android: 'lock', web: 'lock' }}
            iconColor="#30B0C7"
            title={tr('SSL-сертификаты', 'SSL certificates')}
            subtitle={tr('Сроки, продление, выпуск новых', 'Expiry, renewal, issuing')}
            chevron
            onPress={() => router.push(`/server/${id}/ssl`)}
          />
          <ListRow
            icon={{ ios: 'network', android: 'language', web: 'language' }}
            iconColor="#5856D6"
            title={tr('Домены', 'Domains')}
            subtitle={tr(
              'Куда смотрит DNS, когда кончается регистрация',
              'Where DNS points and when registration expires',
            )}
            chevron
            onPress={() => router.push(`/server/${id}/domains`)}
          />
        </ListSection>
      )}
    </Screen>
  );
}

function SiteRow({ site, busy, onPress }: { site: WebSite; busy: boolean; onPress: () => void }) {
  return (
    <ListRow
      icon={
        site.ssl
          ? { ios: 'lock.fill', android: 'lock', web: 'lock' }
          : { ios: 'globe', android: 'public', web: 'public' }
      }
      iconColor={!site.enabled ? '#8E8E93' : site.ssl ? '#34C759' : '#007AFF'}
      title={siteTitle(site)}
      subtitle={siteSummary(site) || undefined}
      extra={
        <ThemedText type="code" numberOfLines={1} ellipsizeMode="head" style={styles.file}>
          {site.file}
        </ThemedText>
      }
      right={busy ? <ActivityIndicator /> : undefined}
      onPress={onPress}
    />
  );
}

const styles = StyleSheet.create({
  loader: { marginTop: 40 },
  flex: { flex: 1 },
  buttons: { flexDirection: 'row', gap: 10, padding: 12 },
  testBox: { paddingHorizontal: 14, paddingBottom: 12, gap: 4 },
  testTitle: { fontWeight: '600' },
  mono: { fontSize: 11, lineHeight: 15 },
  log: { padding: 12 },
  file: { fontSize: 11, lineHeight: 15, opacity: 0.55, marginTop: 2 },
});
