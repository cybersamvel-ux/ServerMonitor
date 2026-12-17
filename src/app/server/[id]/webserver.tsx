import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, Alert, Linking, Pressable, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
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
      Alert.alert('Не получилось', e instanceof Error ? e.message : String(e));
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
      Alert.alert('Не получилось', e instanceof Error ? e.message : String(e));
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
        text: 'Открыть конфиг',
        run: () =>
          router.push({
            pathname: '/server/[id]/edit-file',
            params: { id, path: site.file, root: '1' },
          }),
      },
      ...(name
        ? [
            {
              text: 'Открыть сайт',
              run: () => Linking.openURL(`${site.ssl ? 'https' : 'http'}://${name}`),
            },
          ]
        : []),
      ...(name && !site.ssl && site.kind !== 'caddy'
        ? [
            {
              text: 'Выпустить сертификат',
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
              text: site.enabled ? 'Выключить сайт' : 'Включить сайт',
              destructive: site.enabled,
              run: () => {
                const go = () => run(site.file, () => setSiteEnabled(s, site, !site.enabled));
                if (!site.enabled) go();
                else
                  Alert.alert(
                    `Выключить ${siteTitle(site)}?`,
                    'Сайт перестанет открываться. Конфиг останется — включить можно в любой момент.',
                    [
                      { text: 'Отмена', style: 'cancel' },
                      { text: 'Выключить', style: 'destructive', onPress: go },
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
        <ListSection footer="Не нашёл nginx, Apache или Caddy. Если сайты работают в Docker (Traefik, Nginx Proxy Manager), смотрите экран «Docker».">
          <ListRow
            icon={{ ios: 'globe', android: 'public', web: 'public' }}
            iconColor="#8E8E93"
            title="Веб-сервер не установлен"
          />
        </ListSection>
      )}

      {info?.servers.map((w) => (
        <ListSection key={w.kind} header={WEB_NAMES[w.kind]}>
          <ListRow
            icon={{ ios: 'server.rack', android: 'dns', web: 'dns' }}
            iconColor={w.active ? '#34C759' : '#FF3B30'}
            title={`${WEB_NAMES[w.kind]}${w.version ? ` ${w.version}` : ''}`}
            subtitle={w.active ? 'работает' : 'остановлен'}
            right={busy === `restart-${w.kind}` ? <ActivityIndicator /> : undefined}
            onPress={() =>
              showSheet(WEB_NAMES[w.kind], undefined, [
                {
                  text: w.active ? 'Перезапустить' : 'Запустить',
                  destructive: w.active,
                  run: () => {
                    const s = getServer(id);
                    if (s) run(`restart-${w.kind}`, () => restartWeb(s, w.kind), 'Готово');
                  },
                },
                {
                  text: 'Журнал сервиса',
                  run: () =>
                    router.push({ pathname: '/server/[id]/syslog', params: { id, unit: w.kind } }),
                },
              ])
            }
          />
          <View style={styles.buttons}>
            <View style={styles.flex}>
              <Button
                title="Проверить конфиг"
                variant="secondary"
                loading={busy === 'test'}
                disabled={!!busy}
                onPress={() => doTest(w.kind)}
              />
            </View>
            <View style={styles.flex}>
              <Button
                title="Перезагрузить"
                variant="secondary"
                loading={busy === `reload-${w.kind}`}
                disabled={!!busy || !w.active}
                onPress={() => {
                  const s = getServer(id);
                  if (s) run(`reload-${w.kind}`, () => reloadWeb(s, w.kind), 'Конфиг применён');
                }}
              />
            </View>
          </View>
          {test?.kind === w.kind && (
            <Pressable onPress={() => setTest(null)} style={styles.testBox}>
              <ThemedText
                style={[styles.testTitle, { color: test.ok ? theme.success : theme.danger }]}>
                {test.ok ? 'Конфиг в порядке' : 'В конфиге ошибка'}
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
          header={`Сайты: ${on.length}`}
          footer="Нажмите на сайт: открыть конфиг (с проверкой и откатом при ошибке), включить или выключить, выпустить сертификат. Выключение для nginx и Apache — убрать из sites-enabled, для conf.d — переименовать в .off.">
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
        <ListSection header={`Выключены: ${off.length}`}>
          {off.map((s) => (
            <SiteRow key={s.file} site={s} busy={busy === s.file} onPress={() => siteMenu(s)} />
          ))}
        </ListSection>
      )}

      {kind && (
        <ListSection header="Журнал ошибок">
          <View style={styles.log}>
            {log.loading && !log.data ? (
              <ActivityIndicator />
            ) : (
              <ThemedText
                type="code"
                style={[styles.mono, { color: theme.textSecondary }]}
                selectable>
                {log.data?.trim() || 'Пусто — ошибок нет'}
              </ThemedText>
            )}
          </View>
          {logLines < 400 && !!log.data?.trim() && (
            <ListRow
              icon={{ ios: 'arrow.down.circle', android: 'expand_more', web: 'expand_more' }}
              iconColor="#007AFF"
              title="Показать больше"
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
            title="SSL-сертификаты"
            chevron
            onPress={() => router.push(`/server/${id}/ssl`)}
          />
          <ListRow
            icon={{ ios: 'network', android: 'language', web: 'language' }}
            iconColor="#5856D6"
            title="Домены"
            subtitle="Куда смотрит DNS, когда кончается регистрация"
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
