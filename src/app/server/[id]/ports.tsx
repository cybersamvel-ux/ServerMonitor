import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useEffect } from 'react';
import { StyleSheet, View } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Badge, ErrorText } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { showSheet } from '@/lib/action-sheet';
import { useAgentQuery } from '@/lib/agent';
import { KNOWN_PORTS, SENSITIVE, type Exposure, type Firewall } from '@/lib/firewall';
import { tr } from '@/lib/i18n';
import {
  domainsByPort,
  parsePortMap,
  PORT_MAP_COMMAND,
  portExposure,
  portOwner,
  type MappedPort,
} from '@/lib/port-map';
import { onServerChanged } from '@/lib/site-events';
import { useShellQuery } from '@/lib/shell-query';
import { parseWeb, WEB_COMMAND } from '@/lib/webserver';

const parse = (r: { stdout: string }) => parsePortMap(r.stdout);
const parseW = (r: { stdout: string }) => parseWeb(r.stdout);

const EXPOSURE: Record<
  Exposure,
  { label: string; tone: 'success' | 'warning' | 'danger' | 'muted' }
> = {
  open: { label: tr('открыт всем', 'open to all'), tone: 'warning' },
  docker: { label: tr('Docker, мимо файрвола', 'Docker, past the firewall'), tone: 'warning' },
  filtered: { label: tr('по правилам сервера', 'server’s own rules'), tone: 'muted' },
  allowed: { label: tr('разрешён всем', 'allowed for all'), tone: 'warning' },
  restricted: { label: tr('только с IP', 'specific IPs'), tone: 'success' },
  blocked: { label: tr('закрыт файрволом', 'closed by firewall'), tone: 'success' },
  local: { label: tr('только сервер', 'server only'), tone: 'muted' },
};

const ICON = { ios: 'point.3.connected.trianglepath.dotted', android: 'hub', web: 'hub' } as const;

/** Every listening port: who is behind it, which domains lead to it, who can reach it. */
export default function PortsScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const q = useShellQuery(id, PORT_MAP_COMMAND, parse, { root: true });
  const fw = useAgentQuery<Firewall>(id, ['firewall', 'status'], { root: true });
  const web = useShellQuery(id, WEB_COMMAND, parseW, { root: true });
  const refresh = () => {
    q.refresh();
    fw.refresh();
    web.refresh();
  };
  useEffect(
    () =>
      onServerChanged('sites', (sid) => {
        if (sid === id) web.refresh();
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [id],
  );

  const ports = q.data?.ports ?? [];
  const domains = domainsByPort(web.data ?? null, q.data?.traefik ?? []);
  const fwData = fw.data ?? null;
  const rows = ports.map((p) => {
    const kind = portExposure(p, fwData);
    return { p, kind, names: domains.get(p.port) ?? [] };
  });
  const outside = rows.filter((r) => r.kind !== 'local' && r.p.proto === 'tcp');
  const inside = rows.filter((r) => r.kind === 'local' && r.p.proto === 'tcp');
  const udp = rows.filter((r) => r.p.proto === 'udp');

  const menu = (p: MappedPort, names: string[]) => {
    const owner = portOwner(p);
    const opts: { text: string; destructive?: boolean; run: () => void }[] = [];
    if (p.proto === 'tcp')
      opts.push({
        text: tr('Открыть в приложении (туннель)', 'Open in the app (tunnel)'),
        run: () =>
          router.push({
            pathname: '/server/[id]/tunnel',
            params: { id, port: String(p.port), title: owner },
          }),
      });
    if (p.proto === 'tcp' && p.port !== 80 && p.port !== 443)
      opts.push({
        text: names.length
          ? tr('Ещё домен на этот порт', 'Another domain for this port')
          : tr('Домен на этот порт (сайт)', 'A domain for this port (site)'),
        run: () =>
          router.push({
            pathname: '/server/[id]/site-edit',
            params: { id, port: String(p.port), name: owner },
          }),
      });
    if (p.app)
      opts.push({
        text: tr(`Проект ${p.app}`, `Project ${p.app}`),
        run: () => router.push({ pathname: '/server/[id]/app', params: { id, name: p.app! } }),
      });
    if (p.container)
      opts.push({
        text: tr(`Контейнер ${p.container}`, `Container ${p.container}`),
        run: () =>
          router.push({ pathname: '/server/[id]/container', params: { id, cid: p.container! } }),
      });
    if (!p.local)
      opts.push({
        text: tr('Файрвол', 'Firewall'),
        run: () => router.push({ pathname: '/server/[id]/network', params: { id } }),
      });
    showSheet(
      `${p.proto.toUpperCase()} ${p.port} · ${owner}`,
      [
        `${tr('Адрес', 'Address')}: ${p.addresses.join(', ')}`,
        p.pid ? `PID ${p.pid}${p.unit ? ` · ${p.unit}` : ''}` : '',
        names.length ? `${tr('Домены', 'Domains')}: ${names.join(', ')}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
      opts,
    );
  };

  const row = ({ p, kind, names }: (typeof rows)[number]) => {
    const e = EXPOSURE[kind];
    const danger =
      SENSITIVE.has(p.port) && (kind === 'open' || kind === 'docker' || kind === 'allowed');
    const known = KNOWN_PORTS[p.port];
    return (
      <ListRow
        key={`${p.proto}${p.port}${p.local}`}
        icon={ICON}
        iconColor={
          p.app ? '#AF52DE' : p.container ? '#0A84FF' : names.length ? '#34C759' : '#8E8E93'
        }
        title={`${p.port} · ${portOwner(p)}`}
        subtitle={
          names.length
            ? `← ${names.join(', ')}`
            : [known, p.unit && !p.app ? p.process : ''].filter(Boolean).join(' · ') || undefined
        }
        right={
          <Badge
            label={danger ? tr('опасно открыт', 'risky: open') : e.label}
            tone={danger ? 'danger' : e.tone}
          />
        }
        onPress={() => menu(p, names)}
      />
    );
  };

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={refresh}>
      <Stack.Screen options={{ title: tr('Карта портов', 'Port map') }} />
      <ThemedText type="small" themeColor="textSecondary" style={styles.lead}>
        {tr(
          'Что слушает каждый порт, какие домены на него ведут и можно ли достучаться снаружи. Нажмите на порт — туннель, домен, проект или файрвол.',
          'What listens on each port, which domains lead to it, and whether it can be reached from outside. Tap a port for a tunnel, a domain, the project or the firewall.',
        )}
      </ThemedText>
      <ErrorText error={q.error} />
      {outside.length > 0 && (
        <ListSection
          header={tr(
            `Слушают снаружи · ${outside.length}`,
            `Listening outside · ${outside.length}`,
          )}
          footer={
            fwData?.active
              ? undefined
              : tr(
                  'Файрвол не включён: всё, что слушает не только 127.0.0.1, доступно из интернета.',
                  'The firewall is off: whatever listens beyond 127.0.0.1 is reachable from the internet.',
                )
          }>
          {outside.map(row)}
        </ListSection>
      )}
      {inside.length > 0 && (
        <ListSection
          header={tr(`Только на сервере · ${inside.length}`, `Server only · ${inside.length}`)}
          footer={tr(
            'Слушают 127.0.0.1: снаружи их не видно. Открыть можно через туннель или домен.',
            'Listen on 127.0.0.1: invisible from outside. Open them through a tunnel or a domain.',
          )}>
          {inside.map(row)}
        </ListSection>
      )}
      {udp.length > 0 && <ListSection header={`UDP · ${udp.length}`}>{udp.map(row)}</ListSection>}
      {q.data && !ports.length && (
        <View style={styles.lead}>
          <ThemedText themeColor="textSecondary">
            {tr('Ничего не слушает порты.', 'Nothing listens on ports.')}
          </ThemedText>
        </View>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  lead: { paddingHorizontal: Spacing.three },
});
