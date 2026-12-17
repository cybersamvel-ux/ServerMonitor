import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, Alert, Linking, Pressable, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { InstallWebServer } from '@/components/install-web';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { showSheet } from '@/lib/action-sheet';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import {
  errorLogCommand,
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

const parse = (r: { stdout: string }) => parseWeb(r.stdout);
const text = (r: { stdout: string }) => r.stdout;

export default function WebServerScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const q = useShellQuery(id, WEB_COMMAND, parse, { root: true });
  const [busy, setBusy] = useState<string | null>(null);
  const [test, setTest] = useState<{ kind: WebKind; ok: boolean; output: string } | null>(null);
  const [logLines, setLogLines] = useState(40);
  const info = q.data;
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
    showSheet(siteTitle(site), site.file, [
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
      }}>
      <ErrorText error={q.error} />
      {q.loading && !info && <ActivityIndicator style={styles.loader} />}
      {info && !info.servers.length && (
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
            onDone={() => q.refresh()}
          />
        </>
      )}

      {info?.servers.map((w) => (
        <ListSection key={w.kind} header={WEB_NAMES[w.kind]}>
          <ListRow
            icon={{ ios: 'server.rack', android: 'dns', web: 'dns' }}
            iconColor={w.active ? '#34C759' : '#FF3B30'}
            title={`${WEB_NAMES[w.kind]}${w.version ? ` ${w.version}` : ''}`}
            subtitle={w.active ? tr('работает', 'running') : tr('остановлен', 'stopped')}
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
                title={tr('Перезагрузить', 'Reload')}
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
        </ListSection>
      ))}

      {sites.length > 0 && (
        <ListSection
          header={tr(`Сайты: ${on.length}`, `Sites: ${on.length}`)}
          footer={tr(
            'Нажмите на сайт: открыть конфиг (с проверкой и откатом при ошибке), включить или выключить, выпустить сертификат. Выключение для nginx и Apache — убрать из sites-enabled, для conf.d — переименовать в .off.',
            'Tap a site to open its config (tested, rolled back on error), enable or disable it, or issue a certificate. Disabling removes it from sites-enabled for nginx and Apache, or renames it to .off for conf.d.',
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
        <ListSection header={tr(`Выключены: ${off.length}`, `Disabled: ${off.length}`)}>
          {off.map((s) => (
            <SiteRow key={s.file} site={s} busy={busy === s.file} onPress={() => siteMenu(s)} />
          ))}
        </ListSection>
      )}

      {kind && (
        <ListSection header={tr('Журнал ошибок', 'Error log')}>
          <View style={styles.log}>
            {log.loading && !log.data ? (
              <ActivityIndicator />
            ) : (
              <ThemedText
                type="code"
                style={[styles.mono, { color: theme.textSecondary }]}
                selectable>
                {log.data?.trim() || tr('Пусто — ошибок нет', 'Empty — no errors')}
              </ThemedText>
            )}
          </View>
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
      subtitle={siteSummary(site) || site.file}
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
});
