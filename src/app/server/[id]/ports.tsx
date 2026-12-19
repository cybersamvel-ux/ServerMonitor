import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useEffect } from 'react';
import { ActivityIndicator } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ScreenSkeleton } from '@/components/skeleton';
import { Badge, ErrorText } from '@/components/ui';
import { showSheet } from '@/lib/action-sheet';
import { useAgentQuery } from '@/lib/agent';
import { OTHER_FW_COMMAND, parseOtherFirewall, type Exposure, type Firewall } from '@/lib/firewall';
import { tr } from '@/lib/i18n';
import {
  domainsByPort,
  innerHost,
  isSensitive,
  maybeWeb,
  parsePortMap,
  PORT_MAP_COMMAND,
  portExposure,
  portOwner,
  portService,
  sitesOn,
  ufwBypassed,
  type MappedPort,
} from '@/lib/port-map';
import { usePrivacy } from '@/lib/privacy';
import { onServerChanged } from '@/lib/site-events';
import { useShellQuery } from '@/lib/shell-query';
import { parseWeb, WEB_COMMAND } from '@/lib/webserver';

const parse = (r: { stdout: string }) => parsePortMap(r.stdout);
const parseO = (r: { stdout: string }) => parseOtherFirewall(r.stdout);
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
  private: { label: tr('внутренняя сеть', 'inner network'), tone: 'muted' },
};

/** "a.com, b.com и ещё 5". */
const some = (names: string[]) =>
  names.length > 3
    ? tr(
        `${names.slice(0, 2).join(', ')} и ещё ${names.length - 2}`,
        `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`,
      )
    : names.join(', ');

const ICON = { ios: 'point.3.connected.trianglepath.dotted', android: 'hub', web: 'hub' } as const;

/** Every listening port: who is behind it, which domains lead to it, who can reach it. */
export default function PortsScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const q = useShellQuery(id, PORT_MAP_COMMAND, parse, { root: true });
  const fw = useAgentQuery<Firewall>(id, ['firewall', 'status'], { root: true });
  const web = useShellQuery(id, WEB_COMMAND, parseW, { root: true });
  const privacy = usePrivacy();
  const fwData = fw.data ?? null;
  const ufw = fwData?.backend === 'ufw' && fwData.active;
  // No ufw (or no agent to ask): firewalld or hand-written rules may be there.
  const other = useShellQuery(id, (fwData && !ufw) || fw.error ? OTHER_FW_COMMAND : null, parseO, {
    root: true,
  });
  /** Until the firewall is known nothing is called open. */
  const known = ufw || other.updatedAt != null || !!other.error;
  const refresh = () => {
    q.refresh();
    fw.refresh();
    other.refresh();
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
  const rows = ports.map((p) => {
    let kind = portExposure(p, fwData, other.data ?? null, q.data?.rules);
    if (kind === 'docker' && q.data?.dockerFiltered) kind = 'filtered';
    const names = domains.get(p.port) ?? [];
    return {
      p,
      kind,
      bypass: ufwBypassed(p, kind, fwData),
      names: names.length ? names : sitesOn(p, web.data ?? null),
    };
  });
  const inner = (r: (typeof rows)[number]) => r.kind === 'local' || r.kind === 'private';
  const risky = ({ p, kind }: { p: MappedPort; kind: Exposure }) =>
    known && isSensitive(p) && (kind === 'open' || kind === 'docker' || kind === 'allowed');
  // What needs attention first.
  const outside = rows
    .filter((r) => !inner(r) && r.p.proto === 'tcp')
    .sort((a, b) => Number(risky(b)) - Number(risky(a)) || Number(b.bypass) - Number(a.bypass));
  const inside = rows.filter((r) => inner(r) && r.p.proto === 'tcp');
  const udp = rows
    .filter((r) => r.p.proto === 'udp')
    .sort((a, b) => Number(inner(a)) - Number(inner(b)) || Number(risky(b)) - Number(risky(a)));

  const menu = ({ p, kind, names, bypass }: (typeof rows)[number]) => {
    const owner = portOwner(p);
    const opts: { text: string; destructive?: boolean; run: () => void }[] = [];
    if (maybeWeb(p))
      opts.push({
        text: tr('Открыть в приложении (туннель)', 'Open in the app (tunnel)'),
        run: () =>
          router.push({
            pathname: '/server/[id]/tunnel',
            params: { id, host: innerHost(p), port: String(p.port), title: owner },
          }),
      });
    if (maybeWeb(p) && innerHost(p) === '127.0.0.1' && p.port !== 80 && p.port !== 443)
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
    if (p.unit?.endsWith('.service') && !p.app && !p.container)
      opts.push({
        text: tr(`Служба ${owner}`, `Service ${owner}`),
        run: () =>
          router.push({ pathname: '/server/[id]/services', params: { id, find: p.unit! } }),
      });
    // Not for SSH: the app itself comes through it.
    if (
      known &&
      (kind === 'open' || kind === 'docker' || kind === 'allowed') &&
      !/^sshd?$/.test(p.process)
    )
      opts.push({
        text: tr('Закрыть снаружи (правило iptables)', 'Close from outside (iptables rule)'),
        run: () =>
          router.push({
            pathname: '/server/[id]/iptables',
            params: { id, port: String(p.port), proto: p.proto },
          }),
      });
    if (kind !== 'local' && kind !== 'private')
      opts.push({
        text: tr('Файрвол', 'Firewall'),
        run: () => router.push({ pathname: '/server/[id]/network', params: { id } }),
      });
    showSheet(
      `${p.proto.toUpperCase()} ${p.port} · ${owner}`,
      [
        `${tr('Адрес', 'Address')}: ${p.addresses.map(privacy.host).join(', ')}`,
        risky({ p, kind })
          ? tr(
              `${portService(p) ?? owner} доступен всем из интернета. Обычно такое держат закрытым.`,
              `${portService(p) ?? owner} is open to the whole internet. It is usually kept closed.`,
            )
          : known
            ? tr(`Доступ: ${EXPOSURE[kind].label}`, `Access: ${EXPOSURE[kind].label}`)
            : '',
        bypass
          ? tr(
              'В ufw доступ к порту ограничен, но Docker публикует его в обход ufw, и правило не действует. Закрыть может правило iptables.',
              'ufw limits this port, but Docker publishes it past ufw, so the rule has no effect. An iptables rule can close it.',
            )
          : '',
        p.inner && p.inner !== p.port
          ? tr(`Порт внутри контейнера: ${p.inner}`, `Port inside the container: ${p.inner}`)
          : '',
        p.pid ? `PID ${p.pid}${p.unit ? ` · ${p.unit}` : ''}` : '',
        names.length ? `${tr('Домены', 'Domains')}: ${names.join(', ')}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
      opts,
    );
  };

  const row = (r: (typeof rows)[number]) => {
    const { p, kind, names, bypass } = r;
    const e = EXPOSURE[kind];
    const danger = risky(r);
    const service = portService(p);
    return (
      <ListRow
        key={`${p.proto}${p.port}${p.container ?? p.process}`}
        icon={ICON}
        iconColor={
          p.app ? '#AF52DE' : p.container ? '#0A84FF' : names.length ? '#34C759' : '#8E8E93'
        }
        title={`${p.port} · ${portOwner(p)}`}
        subtitle={
          names.length
            ? `← ${some(names)}`
            : [
                service !== portOwner(p) ? service : '',
                p.unit && p.process !== portOwner(p) ? p.process : '',
              ]
                .filter(Boolean)
                .join(' · ') || undefined
        }
        right={
          !known && !inner(r) ? (
            <ActivityIndicator />
          ) : (
            <Badge
              label={
                danger
                  ? tr('опасно открыт', 'risky: open')
                  : bypass
                    ? tr('ufw не действует', 'ufw has no effect')
                    : e.label
              }
              tone={danger || bypass ? 'danger' : e.tone}
            />
          )
        }
        onPress={() => menu(r)}
      />
    );
  };

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={refresh}>
      <Stack.Screen options={{ title: tr('Карта портов', 'Port map') }} />
      <ErrorText error={q.error} />
      {q.loading && !q.data && <ScreenSkeleton sections={[4, 5]} />}
      {outside.length > 0 && (
        <ListSection
          header={tr(
            `Слушают снаружи · ${outside.length}`,
            `Listening outside · ${outside.length}`,
          )}
          footer={
            !known || ufw
              ? undefined
              : other.data
                ? tr(
                    `Доступ ограничивает ${other.data.kind}, приложение его не меняет.`,
                    `Access is limited by ${other.data.kind}; the app does not change it.`,
                  )
                : tr(
                    'Файрвол на сервере не включён: эти порты доступны из интернета, если их не закрывает провайдер.',
                    'The firewall is off: these ports are reachable from the internet unless the provider closes them.',
                  )
          }>
          {outside.map(row)}
        </ListSection>
      )}
      {inside.length > 0 && (
        <ListSection
          header={tr(`Только на сервере · ${inside.length}`, `Server only · ${inside.length}`)}
          footer={tr(
            'Из интернета не видны. Открыть можно через туннель или домен.',
            'Not visible from the internet. Open them through a tunnel or a domain.',
          )}>
          {inside.map(row)}
        </ListSection>
      )}
      {udp.length > 0 && <ListSection header={`UDP · ${udp.length}`}>{udp.map(row)}</ListSection>}
      {q.data && !ports.length && (
        <ListSection>
          <ListRow
            icon={ICON}
            iconColor="#8E8E93"
            title={tr('Ничего не слушает порты', 'Nothing listens on ports')}
          />
        </ListSection>
      )}
    </Screen>
  );
}
