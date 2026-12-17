import { router, Stack, useLocalSearchParams } from 'expo-router';
import { ActivityIndicator, Linking, StyleSheet } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { confirmAction, ErrorText, notify } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { showSheet, type SheetOption } from '@/lib/action-sheet';
import { tr } from '@/lib/i18n';
import {
  deleteResource,
  kubeSelection,
  netCommand,
  parseNet,
  type KubeIngress,
  type KubeService,
} from '@/lib/k8s';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';

const TYPE_COLOR: Record<string, string> = {
  ClusterIP: '#8E8E93',
  NodePort: '#5856D6',
  LoadBalancer: '#34C759',
  ExternalName: '#FF9500',
};

/** Services (with a tunnel to the phone) and Ingress hosts. */
export default function KubeNetScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { context, ns } = kubeSelection(id);
  const q = useShellQuery(id, netCommand(context, ns), (r) => parseNet(r.stdout), { root: true });

  const remove = async (kind: 'service' | 'ingress', item: { ns: string; name: string }) => {
    const s = getServer(id);
    if (!s) return;
    if (
      !(await confirmAction(
        tr(`Удалить ${kind}?`, `Delete the ${kind}?`),
        `${item.ns}/${item.name}`,
        tr('Удалить', 'Delete'),
      ))
    )
      return;
    try {
      await deleteResource(s, context, kind, item.ns, item.name);
      q.refresh();
    } catch (e) {
      notify(tr('Не удалось', 'Failed'), e instanceof Error ? e.message : String(e));
    }
  };

  const openService = (svc: KubeService) => {
    const opts: SheetOption[] = [];
    const ipOk = svc.clusterIP && svc.clusterIP !== 'None';
    if (ipOk)
      for (const p of svc.ports.filter((x) => x.proto === 'TCP'))
        opts.push({
          text: tr(`Открыть на телефоне :${p.port}`, `Open on the phone :${p.port}`),
          run: () =>
            router.push({
              pathname: '/server/[id]/tunnel',
              params: { id, host: svc.clusterIP, port: String(p.port), title: svc.name },
            }),
        });
    for (const ip of svc.external)
      for (const p of svc.ports.slice(0, 2))
        opts.push({
          text: `http://${ip}:${p.port}`,
          run: () => void Linking.openURL(`http://${ip.includes(':') ? `[${ip}]` : ip}:${p.port}/`),
        });
    opts.push({
      text: tr('Удалить сервис', 'Delete the service'),
      destructive: true,
      run: () => void remove('service', svc),
    });
    showSheet(
      svc.name,
      ipOk
        ? tr(
            'Туннель идёт через SSH на ClusterIP — сервер должен быть нодой кластера.',
            'The tunnel goes over SSH to the ClusterIP; this server must be a cluster node.',
          )
        : undefined,
      opts,
    );
  };

  const openIngress = (ing: KubeIngress) =>
    showSheet(ing.name, ing.paths.join('\n') || undefined, [
      ...ing.hosts.map((h) => ({
        text: `${ing.tls.includes(h) ? 'https' : 'http'}://${h}`,
        run: () => void Linking.openURL(`${ing.tls.includes(h) ? 'https' : 'http'}://${h}/`),
      })),
      {
        text: tr('Удалить Ingress', 'Delete the Ingress'),
        destructive: true,
        run: () => void remove('ingress', ing),
      },
    ]);

  const portText = (s: KubeService) =>
    s.ports
      .map(
        (p) =>
          `${p.port}${String(p.target) !== String(p.port) ? `→${p.target}` : ''}${p.nodePort ? `:${p.nodePort}` : ''}${p.proto !== 'TCP' ? `/${p.proto}` : ''}`,
      )
      .join(', ');

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <Stack.Screen options={{ title: tr('Сервисы и Ingress', 'Services & Ingress') }} />
      {q.loading && !q.data && <ActivityIndicator style={{ marginTop: Spacing.four }} />}
      <ErrorText error={q.error} />
      {q.data && (
        <>
          <ListSection
            header={tr(
              `Сервисы · ${q.data.services.length}`,
              `Services · ${q.data.services.length}`,
            )}
            footer={tr(
              'Нажмите на сервис, чтобы открыть его порт на телефоне через SSH-туннель.',
              'Tap a service to open its port on the phone through an SSH tunnel.',
            )}>
            {q.data.services.map((s) => (
              <ListRow
                key={`${s.ns}/${s.name}`}
                icon={{ ios: 'point.3.connected.trianglepath.dotted', android: 'hub', web: 'hub' }}
                iconColor={TYPE_COLOR[s.type] ?? '#8E8E93'}
                title={s.name}
                subtitle={[
                  ns ? '' : s.ns,
                  s.type,
                  s.clusterIP !== 'None' ? s.clusterIP : 'headless',
                  portText(s),
                  s.external.join(' '),
                ]
                  .filter(Boolean)
                  .join(' · ')}
                onPress={() => openService(s)}
              />
            ))}
          </ListSection>
          <ListSection
            header={tr(
              `Ingress · ${q.data.ingresses.length}`,
              `Ingress · ${q.data.ingresses.length}`,
            )}>
            {q.data.ingresses.map((i) => (
              <ListRow
                key={`${i.ns}/${i.name}`}
                icon={{
                  ios: i.tls.length ? 'lock.fill' : 'globe',
                  android: i.tls.length ? 'lock' : 'public',
                  web: i.tls.length ? 'lock' : 'public',
                }}
                iconColor={i.tls.length ? '#34C759' : '#0A84FF'}
                title={i.hosts.join(', ') || i.name}
                subtitle={[ns ? '' : i.ns, i.name, i.paths.join(' '), i.address]
                  .filter(Boolean)
                  .join(' · ')}
                onPress={() => openIngress(i)}
              />
            ))}
          </ListSection>
          {q.data.ingresses.length === 0 && (
            <ThemedText type="small" themeColor="textSecondary" style={styles.note}>
              {tr('Ingress нет', 'No Ingress')}
            </ThemedText>
          )}
        </>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  note: { textAlign: 'center' },
});
