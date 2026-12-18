import { router, useLocalSearchParams } from 'expo-router';
import { StyleSheet } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ScreenSkeleton } from '@/components/skeleton';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { tr } from '@/lib/i18n';
import { isWindows, useServerPlatform } from '@/lib/platform';
import {
  RUNTIMES,
  RUNTIMES_COMMAND,
  RUNTIMES_TESTED,
  parseRuntimes,
  type Runtime,
} from '@/lib/runtimes';
import { useShellQuery } from '@/lib/shell-query';

const parse = (r: { stdout: string }) => parseRuntimes(r.stdout);

function detailText(r: Runtime) {
  if (r.id === 'pm2') return r.detail === '0' ? tr('демон не запущен', 'daemon not running') : '';
  if (r.id === 'laravel' || r.id === 'django')
    return tr(`проектов: ${r.detail}`, `projects: ${r.detail}`);
  if (r.id === 'podman')
    return /shim=1/.test(r.detail) ? tr('совместим с Docker', 'Docker-compatible') : '';
  return r.detail;
}

/** Process managers, system containers, hypervisors, frameworks and PaaS found on the server. */
export default function RuntimesScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const platform = useServerPlatform(id);
  const q = useShellQuery(id, isWindows(platform) ? null : RUNTIMES_COMMAND, parse, { root: true });

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      {q.loading && !q.data && !q.error && <ScreenSkeleton sections={[3, 2]} />}
      <ErrorText error={q.error} />
      {q.data && !q.data.length && (
        <ListSection
          footer={tr(
            'Ищутся PM2, Supervisor, Podman, LXD/Incus/LXC, Proxmox VE, проекты Laravel и Django (в /var/www, /srv, /opt, /home), Dokku, Coolify и CapRover. Контейнеры Docker — в разделе «Docker».',
            'Looks for PM2, Supervisor, Podman, LXD/Incus/LXC, Proxmox VE, Laravel and Django projects (in /var/www, /srv, /opt, /home), Dokku, Coolify and CapRover. Docker containers are in the Docker section.',
          )}>
          <ThemedText style={[styles.empty, { color: theme.textSecondary }]}>
            {tr(
              'Ничего из этого на сервере не найдено.',
              'None of these were found on the server.',
            )}
          </ThemedText>
        </ListSection>
      )}
      {q.data?.map((r) => {
        const a = RUNTIMES[r.id];
        const d = detailText(r);
        return (
          <ListSection
            key={r.id}
            header={a.name}
            footer={[
              a.about,
              d,
              !RUNTIMES_TESTED[r.id] &&
                tr(
                  'Команды написаны по документации и не проверялись на живой установке: если что-то не сработает, приложение покажет ответ самой программы.',
                  'Commands follow the documentation and weren’t tried on a live install: if something fails, the app shows the program’s own answer.',
                ),
            ]
              .filter(Boolean)
              .join('\n')}>
            {a.sections.map((s) => (
              <ListRow
                key={s.key}
                icon={s.icon as never}
                iconColor={s.color}
                title={s.title}
                chevron
                onPress={() =>
                  router.push({
                    pathname: '/server/[id]/runtime-list',
                    params: { id, runtime: r.id, section: s.key },
                  })
                }
              />
            ))}
            {a.ui && (
              <ListRow
                icon={{ ios: 'safari.fill', android: 'open_in_browser', web: 'open_in_browser' }}
                iconColor={theme.accent}
                title={tr('Открыть веб-интерфейс', 'Open the web UI')}
                subtitle={tr(
                  'Через SSH-туннель, порт наружу не нужен',
                  'Through an SSH tunnel, no open port needed',
                )}
                chevron
                onPress={() =>
                  router.push({
                    pathname: '/server/[id]/tunnel',
                    params: {
                      id,
                      port: String(a.ui!.port),
                      title: a.name,
                      https: a.ui!.https ? '1' : '0',
                      path: a.ui!.path ?? '/',
                    },
                  })
                }
              />
            )}
          </ListSection>
        );
      })}
      {q.data && (
        <ListSection>
          <ListRow
            icon={{ ios: 'chevron.left.forwardslash.chevron.right', android: 'code', web: 'code' }}
            iconColor="#FF2D55"
            title={tr('Языки и версии', 'Languages')}
            subtitle={tr(
              'Node, Python, Go, Rust, Java, .NET, PHP',
              'Node, Python, Go, Rust, Java, .NET, PHP',
            )}
            chevron
            onPress={() => router.push({ pathname: '/server/[id]/langs', params: { id } })}
          />
          <ListRow
            icon={{ ios: 'shippingbox.fill', android: 'deployed_code', web: 'deployed_code' }}
            iconColor="#AF52DE"
            title={tr('Проекты', 'Projects')}
            subtitle={tr('Свои приложения как службы на портах', 'Your apps as services on ports')}
            chevron
            onPress={() => router.push({ pathname: '/server/[id]/apps', params: { id } })}
          />
        </ListSection>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  empty: { padding: 14, fontSize: 14 },
});
