import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';

import { ListRow, ListSection, InfoRow } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Chip, ErrorText, confirmAction, notify } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import {
  appAction,
  appLogsCommand,
  APPS_COMMAND,
  parseApps,
  removeApp,
  type AppAction,
} from '@/lib/apps';
import { tr } from '@/lib/i18n';
import { useNow } from '@/lib/maintenance';
import { formatBytes, formatUptime } from '@/lib/metrics';
import { useBusyState } from '@/lib/refresh-tracker';
import { getServer } from '@/lib/servers';
import { MANAGED_SITES_COMMAND, parseManagedSites, sitesForPort } from '@/lib/site-apply';
import { onServerChanged, serverChanged } from '@/lib/site-events';
import { useShellQuery } from '@/lib/shell-query';

const parse = (r: { stdout: string }) => parseApps(r.stdout);
const parseSites = (r: { stdout: string }) => parseManagedSites(r.stdout);
const logText = (r: { stdout: string }) =>
  r.stdout
    .replace(/\r/g, '')
    .replace(/\n?__LOGS_OK__\s*$/, '')
    .split('\n')
    // "2026-12-18T11:10:13+0000 host sm-app-x[123]: text" → "11:10:13 text"
    .map((l) => l.replace(/^\d{4}-\d\d-\d\dT(\d\d:\d\d:\d\d)\S*\s+\S+\s+[^:]+:\s?/, '$1 '))
    .join('\n');

/** One project: state, start/stop, logs, its domains. */
export default function AppScreen() {
  const { id, name } = useLocalSearchParams<{ id: string; name: string }>();
  const theme = useTheme();
  const now = useNow(30_000);
  const q = useShellQuery(id, APPS_COMMAND, parse, { root: true, pollMs: 10_000 });
  const sites = useShellQuery(id, MANAGED_SITES_COMMAND, parseSites, { root: true });
  const [lines, setLines] = useState(60);
  const logs = useShellQuery(id, name ? appLogsCommand(name, lines) : '', logText, { root: true });
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');
  useEffect(() => {
    const a = onServerChanged('apps', (sid) => {
      if (sid !== id) return;
      q.refresh();
      logs.refresh();
    });
    const b = onServerChanged('sites', (sid) => sid === id && sites.refresh());
    return () => {
      a();
      b();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const app = q.data?.apps.find((a) => a.spec.name === name);
  const domains = app?.spec.port ? sitesForPort(sites.data ?? [], app.spec.port) : [];
  const running = app?.active === 'active' || app?.active === 'activating';

  const act = async (a: AppAction) => {
    const s = getServer(id);
    if (!s || !name || busy) return;
    setBusy(a);
    try {
      await appAction(s, name, a);
    } catch (e) {
      notify(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
      q.refresh();
      logs.refresh();
    }
  };

  const remove = async () => {
    const s = getServer(id);
    if (!s || !name || busy) return;
    const ok = await confirmAction(
      tr(`Удалить проект ${name}?`, `Remove project ${name}?`),
      tr(
        `Служба остановится и удалится вместе с переменными окружения. Папка ${app?.spec.dir ?? ''} с кодом останется.${domains.length ? ` Сайты ${domains.map((d) => d.domain).join(', ')} останутся — удалите их в «Веб-сервер», если не нужны.` : ''}`,
        `The service stops and is removed with its environment variables. The folder ${app?.spec.dir ?? ''} with the code stays.${domains.length ? ` Sites ${domains.map((d) => d.domain).join(', ')} stay — remove them in Web server if not needed.` : ''}`,
      ),
      tr('Удалить', 'Remove'),
    );
    if (!ok) return;
    setBusy('rm');
    try {
      await removeApp(s, name);
      serverChanged('apps', id);
      router.back();
    } catch (e) {
      notify(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
      setBusy(null);
    }
  };

  const st =
    app?.active === 'active'
      ? { label: tr('работает', 'running'), color: theme.success }
      : app?.active === 'failed' || app?.sub === 'auto-restart'
        ? { label: tr('падает', 'failing'), color: theme.danger }
        : app?.active === 'activating'
          ? { label: tr('запускается', 'starting'), color: theme.warning }
          : { label: tr('остановлен', 'stopped'), color: theme.textSecondary };

  return (
    <Screen
      refreshing={q.loading && !!q.data}
      onRefresh={() => {
        q.refresh();
        logs.refresh();
        sites.refresh();
      }}>
      <Stack.Screen options={{ title: name ?? '' }} />
      <ErrorText error={q.error} />
      {q.data && !app && (
        <ThemedText themeColor="textSecondary" style={styles.pad}>
          {tr('Проекта больше нет.', 'The project is gone.')}
        </ThemedText>
      )}
      {app && (
        <>
          <ListSection>
            <ListRow
              icon={{ ios: 'circle.fill', android: 'circle', web: 'circle' }}
              iconColor={st.color}
              title={st.label}
              subtitle={app.unit}
            />
            {app.active === 'active' && app.since > 0 && (
              <InfoRow
                label={tr('Работает', 'Up for')}
                value={formatUptime((now - app.since) / 1000)}
              />
            )}
            {app.restarts > 0 && (
              <InfoRow label={tr('Перезапусков', 'Restarts')} value={String(app.restarts)} />
            )}
            {app.memBytes > 0 && (
              <InfoRow
                label={tr('Память', 'Memory')}
                value={`${formatBytes(app.memBytes)}${app.spec.memMb ? ` / ${app.spec.memMb} MB` : ''}`}
              />
            )}
            <InfoRow label={tr('Папка', 'Folder')} value={app.spec.dir} mono />
            <InfoRow label={tr('Команда', 'Command')} value={app.spec.cmd} mono />
            <InfoRow
              label={tr('Порт', 'Port')}
              value={app.spec.port ? String(app.spec.port) : tr('нет', 'none')}
            />
            <InfoRow label={tr('Пользователь', 'User')} value={app.spec.user} />
          </ListSection>

          <View style={styles.actions}>
            {running ? (
              <>
                <Chip
                  label={busy === 'restart' ? '…' : tr('Перезапустить', 'Restart')}
                  tone="accent"
                  disabled={!!busy}
                  onPress={() => act('restart')}
                />
                <Chip
                  label={busy === 'stop' ? '…' : tr('Остановить', 'Stop')}
                  disabled={!!busy}
                  onPress={() => act('stop')}
                />
              </>
            ) : (
              <Chip
                label={busy === 'start' ? '…' : tr('Запустить', 'Start')}
                tone="accent"
                disabled={!!busy}
                onPress={() => act('start')}
              />
            )}
            <Chip
              label={tr('Изменить', 'Edit')}
              disabled={!!busy}
              onPress={() =>
                router.push({
                  pathname: '/server/[id]/app-edit',
                  params: { id, name: app.spec.name },
                })
              }
            />
            {busy && <ActivityIndicator />}
          </View>

          {app.spec.port > 0 && (
            <ListSection
              header={tr('Домены', 'Domains')}
              footer={
                domains.length
                  ? undefined
                  : tr(
                      `Пока открывается только на сервере, порт ${app.spec.port}. Домен с HTTPS сделает его сайтом.`,
                      `For now it opens only on the server, port ${app.spec.port}. A domain with HTTPS makes it a website.`,
                    )
              }>
              {domains.map((d) => (
                <ListRow
                  key={d.domain}
                  icon={{ ios: 'globe', android: 'language', web: 'language' }}
                  iconColor="#34C759"
                  title={d.domain}
                  subtitle={d.spec.routes
                    .filter((r) => r.port === app.spec.port)
                    .map((r) => (r.path === '/' ? tr('весь сайт', 'whole site') : r.path))
                    .join(', ')}
                  chevron
                  onPress={() =>
                    router.push({
                      pathname: '/server/[id]/site-edit',
                      params: { id, domain: d.domain },
                    })
                  }
                />
              ))}
              <ListRow
                icon={{ ios: 'plus.circle.fill', android: 'add_circle', web: 'add_circle' }}
                iconColor="#34C759"
                title={tr('Добавить домен', 'Add a domain')}
                chevron
                onPress={() =>
                  router.push({
                    pathname: '/server/[id]/site-edit',
                    params: { id, port: String(app.spec.port), name: app.spec.name },
                  })
                }
              />
              <ListRow
                icon={{
                  ios: 'arrow.left.arrow.right.circle.fill',
                  android: 'swap_horiz',
                  web: 'swap_horiz',
                }}
                iconColor="#5856D6"
                title={tr('Открыть через туннель', 'Open through a tunnel')}
                chevron
                onPress={() =>
                  router.push({
                    pathname: '/server/[id]/tunnel',
                    params: { id, port: String(app.spec.port), title: app.spec.name },
                  })
                }
              />
            </ListSection>
          )}

          <ListSection header={tr('Журнал', 'Log')}>
            <View style={styles.log}>
              {logs.loading && !logs.data ? (
                <ActivityIndicator />
              ) : (
                <ThemedText type="code" selectable style={styles.logText}>
                  {logs.data?.trim() || tr('Пока пусто', 'Empty so far')}
                </ThemedText>
              )}
            </View>
          </ListSection>
          <View style={styles.actions}>
            <Chip label={tr('Обновить журнал', 'Reload log')} onPress={() => logs.refresh()} />
            {lines < 1000 && (
              <Chip label={tr('Больше строк', 'More lines')} onPress={() => setLines(lines * 4)} />
            )}
          </View>

          <ListSection>
            <ListRow
              icon={{ ios: 'trash.fill', android: 'delete', web: 'delete' }}
              iconColor="#FF3B30"
              title={tr('Удалить проект', 'Remove project')}
              titleColor="#FF3B30"
              right={busy === 'rm' ? <ActivityIndicator /> : undefined}
              onPress={remove}
            />
          </ListSection>
        </>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  pad: { paddingHorizontal: Spacing.three },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.two,
    paddingHorizontal: Spacing.three,
    alignItems: 'center',
  },
  log: { padding: Spacing.three },
  logText: { fontSize: 11, lineHeight: 15 },
});
