import { router, useLocalSearchParams } from 'expo-router';
import { ActivityIndicator, StyleSheet } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ErrorText } from '@/components/ui';
import { NETWORKS_COMMAND, parseNetworks, parseState, STATE_COMMAND } from '@/lib/docker-tools';
import { useShellQuery } from '@/lib/shell-query';

const parse = (r: { stdout: string }) => parseNetworks(r.stdout);
const parseSt = (r: { stdout: string }) => parseState(r.stdout);

/** Docker networks and the ports containers publish, tied to the firewall screen. */
export default function DockerNetworkScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const q = useShellQuery(id, NETWORKS_COMMAND, parse, { root: true });
  const st = useShellQuery(id, STATE_COMMAND, parseSt, { root: true });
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
            header={`Открыты наружу · ${pub.length}`}
            footer={
              ufw
                ? '⚠️ Docker открывает эти порты сам, в обход ufw: правило «deny» в файрволе их не закроет. Если порт нужен только самому серверу или nginx перед ним, привяжите его к 127.0.0.1 в compose-файле: "127.0.0.1:8080:80".'
                : 'Эти порты доступны из интернета. Если порт нужен только самому серверу или nginx перед ним, привяжите его к 127.0.0.1 в compose-файле: "127.0.0.1:8080:80".'
            }>
            {pub.length ? (
              pub.map((p) => (
                <ListRow
                  key={`${p.container}-${p.port}-${p.proto}`}
                  icon={{ ios: 'globe', android: 'public', web: 'public' }}
                  iconColor="#FF9500"
                  title={`${p.port}/${p.proto} → ${p.container}:${p.target}`}
                  subtitle={`${p.host === '0.0.0.0' || p.host === '::' ? 'все адреса' : p.host}${ufw ? ' · ufw не защищает' : ''}`}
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
                title="Контейнеры не открывают портов наружу"
              />
            )}
          </ListSection>

          {local.length > 0 && (
            <ListSection header="Только для сервера">
              {local.map((p) => (
                <ListRow
                  key={`${p.container}-${p.port}-${p.proto}`}
                  icon={{ ios: 'lock.fill', android: 'lock', web: 'lock' }}
                  iconColor="#34C759"
                  title={`${p.host}:${p.port} → ${p.container}:${p.target}`}
                  subtitle="Открыть на телефоне — через «Туннель»"
                  onPress={() => router.push(`/server/${id}/tunnel`)}
                />
              ))}
            </ListSection>
          )}

          <ListSection>
            <ListRow
              icon={{ ios: 'network.badge.shield.half.filled', android: 'shield', web: 'shield' }}
              iconColor="#34C759"
              title="Порты и файрвол"
              subtitle="Все открытые порты сервера и правила ufw"
              chevron
              onPress={() => router.push(`/server/${id}/network`)}
            />
          </ListSection>

          <ListSection
            header="Сети Docker"
            footer="Контейнеры одной сети видят друг друга по имени сервиса. Сети bridge, host и none создаются Docker сам.">
            {q.data.networks.map((n) => (
              <ListRow
                key={n.name}
                icon={{ ios: 'point.3.connected.trianglepath.dotted', android: 'hub', web: 'hub' }}
                iconColor={n.containers.length ? '#30B0C7' : '#8E8E93'}
                title={n.name}
                subtitle={`${n.driver}${n.subnets.length ? ` · ${n.subnets.join(', ')}` : ''} · ${
                  n.containers.length ? n.containers.join(', ') : 'нет контейнеров'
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
