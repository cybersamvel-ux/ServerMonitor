import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useEffect } from 'react';
import { StyleSheet, View } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Badge, ErrorText } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { APPS_COMMAND, parseApps, type AppState } from '@/lib/apps';
import { tr } from '@/lib/i18n';
import { useNow } from '@/lib/maintenance';
import { formatBytes, formatUptime } from '@/lib/metrics';
import { MANAGED_SITES_COMMAND, parseManagedSites, sitesForPort } from '@/lib/site-apply';
import { onServerChanged } from '@/lib/site-events';
import { useShellQuery } from '@/lib/shell-query';

const parse = (r: { stdout: string }) => parseApps(r.stdout);
const parseSites = (r: { stdout: string }) => parseManagedSites(r.stdout);

/** Status badge of a project (systemd state in words). */
function status(a: AppState): { label: string; tone: 'success' | 'warning' | 'danger' | 'muted' } {
  if (a.active === 'active') return { label: tr('работает', 'running'), tone: 'success' };
  if (a.active === 'activating')
    return a.sub === 'auto-restart'
      ? { label: tr('падает, перезапуск', 'crashing, restarting'), tone: 'danger' }
      : { label: tr('запускается', 'starting'), tone: 'warning' };
  if (a.active === 'failed') return { label: tr('упал', 'failed'), tone: 'danger' };
  return { label: tr('остановлен', 'stopped'), tone: 'muted' };
}

/** Projects: apps from a folder run as systemd services, each on its own port. */
export default function AppsScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const now = useNow(30_000);
  const q = useShellQuery(id, APPS_COMMAND, parse, { root: true, pollMs: 15_000 });
  const sites = useShellQuery(id, MANAGED_SITES_COMMAND, parseSites, { root: true });
  useEffect(() => {
    const a = onServerChanged('apps', (sid) => sid === id && q.refresh());
    const b = onServerChanged('sites', (sid) => sid === id && sites.refresh());
    return () => {
      a();
      b();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  const apps = q.data?.apps ?? [];
  const add = () => router.push({ pathname: '/server/[id]/app-edit', params: { id } });

  return (
    <Screen
      refreshing={q.loading && !!q.data}
      onRefresh={() => {
        q.refresh();
        sites.refresh();
      }}>
      <Stack.Screen options={{ title: tr('Проекты', 'Projects') }} />
      <ThemedText type="small" themeColor="textSecondary" style={styles.lead}>
        {tr(
          'Приложения из папки на сервере (Node, Python, Go, бинарник…): каждое на своём порту, запускается само после перезагрузки и падения. Домен с HTTPS к нему — в одно нажатие.',
          'Apps from a folder on the server (Node, Python, Go, a binary…): each on its own port, started again after a reboot or crash. A domain with HTTPS for it in one tap.',
        )}
      </ThemedText>
      <ErrorText error={q.error} />
      {q.data && !q.data.systemd && (
        <ListSection>
          <ListRow
            icon={{ ios: 'exclamationmark.triangle.fill', android: 'warning', web: 'warning' }}
            iconColor="#FF9500"
            title={tr('Нет systemd', 'No systemd')}
            subtitle={tr(
              'Проекты запускаются как службы systemd, а на этом сервере его нет. Используйте Docker или PM2 (Среды запуска).',
              'Projects run as systemd services, and this server has none. Use Docker or PM2 (Runtimes).',
            )}
          />
        </ListSection>
      )}
      {q.data?.systemd && (
        <ListSection
          header={
            apps.length ? tr(`Проекты · ${apps.length}`, `Projects · ${apps.length}`) : undefined
          }>
          {apps.map((a) => {
            const st = status(a);
            const domains = a.spec.port ? sitesForPort(sites.data ?? [], a.spec.port) : [];
            const bits = [
              a.spec.port ? `:${a.spec.port}` : '',
              domains.length ? domains.map((d) => d.domain).join(', ') : '',
              a.active === 'active' && a.since ? formatUptime((now - a.since) / 1000) : '',
              a.memBytes ? formatBytes(a.memBytes) : '',
            ].filter(Boolean);
            return (
              <ListRow
                key={a.spec.name}
                icon={{ ios: 'shippingbox.fill', android: 'deployed_code', web: 'deployed_code' }}
                iconColor="#AF52DE"
                title={a.spec.name}
                subtitle={bits.join(' · ') || a.spec.dir}
                right={<Badge label={st.label} tone={st.tone} />}
                chevron
                onPress={() =>
                  router.push({ pathname: '/server/[id]/app', params: { id, name: a.spec.name } })
                }
              />
            );
          })}
          <ListRow
            icon={{ ios: 'plus.circle.fill', android: 'add_circle', web: 'add_circle' }}
            iconColor="#34C759"
            title={tr('Новый проект', 'New project')}
            subtitle={
              apps.length
                ? undefined
                : tr(
                    'Папка с кодом, команда запуска, порт — остальное сделаю я',
                    'A folder with code, a start command, a port — the rest is on me',
                  )
            }
            chevron
            onPress={add}
          />
        </ListSection>
      )}
      {q.data?.systemd && (
        <View style={styles.lead}>
          <ThemedText type="small" themeColor="textSecondary">
            {tr(
              'Код на сервер удобно класть через GitHub / GitLab (клон и деплой) или «Файлы».',
              'Put the code on the server with GitHub / GitLab (clone and deploy) or Files.',
            )}
          </ThemedText>
        </View>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  lead: { paddingHorizontal: Spacing.three },
});
