import { router, useLocalSearchParams } from 'expo-router';
import { ActivityIndicator, StyleSheet } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ErrorText } from '@/components/ui';
import { networksCommand, parseNetworks, parseState, stateCommand } from '@/lib/docker-tools';
import { tr } from '@/lib/i18n';
import { useServerPlatform } from '@/lib/platform';
import { useShellQuery } from '@/lib/shell-query';

const parse = (r: { stdout: string }) => parseNetworks(r.stdout);
const parseSt = (r: { stdout: string }) => parseState(r.stdout);

/** Docker networks and the ports containers publish, tied to the firewall screen. */
export default function DockerNetworkScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const platform = useServerPlatform(id);
  const q = useShellQuery(id, networksCommand(platform), parse, { root: true });
  const st = useShellQuery(id, stateCommand(platform), parseSt, { root: true });
  const pub = q.data?.published.filter((p) => p.public) ?? [];
  const local = q.data?.published.filter((p) => !p.public) ?? [];
  const ufw = !!st.data?.ufw;

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <ErrorText error={q.error} />
      {q.loading && !q.data && <ActivityIndicator style={styles.loader} />}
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

          <ListSection
            header={tr('Сети Docker', 'Docker networks')}
            footer={tr(
              'Контейнеры одной сети видят друг друга по имени сервиса. Сети bridge, host и none создаются Docker сам.',
              'Containers on the same network reach each other by service name. The bridge, host and none networks are created by Docker itself.',
            )}>
            {q.data.networks.map((n) => (
              <ListRow
                key={n.name}
                icon={{ ios: 'point.3.connected.trianglepath.dotted', android: 'hub', web: 'hub' }}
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
        </>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  loader: { marginTop: 40 },
});
