import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { router, useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useEffect, useState } from 'react';
import {
  ActionSheetIOS,
  Alert,
  AppState,
  Platform,
  Pressable,
  StyleSheet,
  View,
} from 'react-native';
import Animated, { ZoomIn } from 'react-native-reanimated';

import { LineChart } from '@/components/line-chart';
import { Screen } from '@/components/screen';
import { SegmentedControl } from '@/components/segmented-control';
import { ThemedText } from '@/components/themed-text';
import { TrafficQuota, useTrafficStatus } from '@/components/traffic-quota';
import { ErrorText } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { useTheme } from '@/hooks/use-theme';
import { runShell } from '@/lib/agent';
import { KNOWN_PORTS } from '@/lib/firewall';
import { pl, tr } from '@/lib/i18n';
import { platformOf } from '@/lib/platform';
import { useLevelColor } from '@/lib/levels';
import { formatBytes } from '@/lib/metrics';
import { usePrivacy } from '@/lib/privacy';
import { getServer } from '@/lib/servers';
import {
  trafficCommand,
  formatMbit,
  formatRate,
  isMainIface,
  isPrivateIp,
  isVirtual,
  parseTraffic,
  type TrafficSample,
} from '@/lib/traffic';

const PAUSE_MS = 2000; // between samples; each one also takes ~1 s on the server
const HISTORY = 40; // ≈ 2 minutes
const MONO = Platform.select({ ios: 'Menlo', default: 'monospace' });

type Live = {
  sample: TrafficSample | null;
  rx: number[];
  tx: number[];
  error: Error | null;
};

/** Samples the server in a loop while the screen is open and the app is in front. */
function useTrafficLive(serverId: string | undefined) {
  const [live, setLive] = useState<Live>({ sample: null, rx: [], tx: [], error: null });
  useEffect(() => {
    if (!serverId) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const loop = async () => {
      if (stopped) return;
      const server = getServer(serverId);
      if (!server) return;
      if (server.host === 'demo') {
        setLive((l) => ({
          ...l,
          error: new Error(tr('В демо-режиме недоступно', 'Not available in demo mode')),
        }));
        return;
      }
      if (AppState.currentState === 'active') {
        try {
          const sample = parseTraffic(await runShell(server, trafficCommand(platformOf(server))));
          let rx = 0;
          let tx = 0;
          for (const [name, r] of Object.entries(sample.rates)) {
            if (isMainIface(name) && !isVirtual(name) && !sample.nested.includes(name)) {
              rx += r.rx;
              tx += r.tx;
            }
          }
          if (!stopped)
            setLive((l) => ({
              sample,
              rx: [...l.rx, rx].slice(-HISTORY),
              tx: [...l.tx, tx].slice(-HISTORY),
              error: null,
            }));
        } catch (e) {
          if (!stopped)
            setLive((l) => ({ ...l, error: e instanceof Error ? e : new Error(String(e)) }));
        }
      }
      if (!stopped) timer = setTimeout(loop, PAUSE_MS);
    };
    loop();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [serverId]);
  return live;
}

export default function TrafficScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const privacy = usePrivacy();
  const levelColor = useLevelColor();
  const live = useTrafficLive(id);
  const status = useTrafficStatus(id);
  const [view, setView] = useState<'services' | 'peers'>('services');
  const [showAllPeers, setShowAllPeers] = useState(false);
  const [showVirtual, setShowVirtual] = useState(false);

  const s = live.sample;
  const rxNow = live.rx[live.rx.length - 1] ?? 0;
  const txNow = live.tx[live.tx.length - 1] ?? 0;
  const peakRx = Math.max(0, ...live.rx);
  const peakTx = Math.max(0, ...live.tx);
  const scale = Math.max(1, peakRx, peakTx);
  const norm = (v: number[]) => v.map((x) => (x / scale) * 100);
  const capacity = status.q.data?.config.capacityMbit ?? 0;
  const load = capacity > 0 ? ((Math.max(rxNow, txNow) * 8) / 1e6 / capacity) * 100 : null;

  const ifaces = (s?.ifaces ?? []).filter((i) => isMainIface(i.name));
  const physical = ifaces.filter((i) => !isVirtual(i.name));
  const virtual = ifaces.filter((i) => isVirtual(i.name));

  // Who talks to the server and to which service.
  const conns = (s?.conns ?? []).filter((c) => c.peerIp !== '127.0.0.1' && c.peerIp !== '::1');
  const byPeer = new Map<string, { count: number; ports: Set<number> }>();
  const byPort = new Map<number, number>();
  let outgoing = 0;
  for (const c of conns) {
    const p = byPeer.get(c.peerIp) ?? { count: 0, ports: new Set<number>() };
    p.count++;
    p.ports.add(c.localPort);
    byPeer.set(c.peerIp, p);
    // Outgoing connections use high local ports; count server-side ports only.
    if (c.localPort < 32768) byPort.set(c.localPort, (byPort.get(c.localPort) ?? 0) + 1);
    else outgoing++;
  }
  const peers = [...byPeer.entries()].sort((a, b) => b[1].count - a[1].count);
  const ports = [...byPort.entries()].sort((a, b) => b[1] - a[1]);
  const busiest = peers[0]?.[1].count ?? 0;

  const peerActions = (ip: string) => {
    const copy = async () => {
      await Clipboard.setStringAsync(ip);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    };
    const toFirewall = () => router.push(`/server/${id}/network`);
    if (Platform.OS === 'ios') {
      ActionSheetIOS.showActionSheetWithOptions(
        {
          title: privacy.host(ip),
          options: [
            tr('Скопировать адрес', 'Copy address'),
            tr('Открыть файрвол', 'Open firewall'),
            tr('Отмена', 'Cancel'),
          ],
          cancelButtonIndex: 2,
        },
        (i) => (i === 0 ? copy() : i === 1 ? toFirewall() : undefined),
      );
    } else {
      Alert.alert(privacy.host(ip), undefined, [
        { text: tr('Скопировать адрес', 'Copy address'), onPress: copy },
        { text: tr('Открыть файрвол', 'Open firewall'), onPress: toFirewall },
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
      ]);
    }
  };

  return (
    <Screen>
      <ErrorText error={!s ? live.error : null} />
      {!s && !live.error && <ScreenSkeleton card={180} sections={[3]} />}

      {s && (
        <>
          {/* Now */}
          <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
            <View style={styles.cardHead}>
              <Animated.View
                key={s.at}
                entering={ZoomIn.duration(300)}
                style={[
                  styles.liveDot,
                  { backgroundColor: live.error ? theme.warning : theme.success },
                ]}
              />
              <ThemedText style={[styles.cardTitle, styles.flex]}>
                {live.error
                  ? tr('Нет связи, повторяю…', 'No connection, retrying…')
                  : tr('Сейчас', 'Now')}
              </ThemedText>
              {load != null && (
                <View style={[styles.pill, { backgroundColor: `${levelColor(load)}22` }]}>
                  <ThemedText style={[styles.pillText, { color: levelColor(load) }]}>
                    {tr('канал', 'link')} {Math.round(load)}%
                  </ThemedText>
                </View>
              )}
            </View>

            <View style={styles.speeds}>
              <Speed
                label={tr('Входящий', 'Incoming')}
                arrow="↓"
                color={theme.success}
                value={rxNow}
              />
              <View style={[styles.vsep, { backgroundColor: theme.border }]} />
              <Speed
                label={tr('Исходящий', 'Outgoing')}
                arrow="↑"
                color={theme.accent}
                value={txNow}
              />
            </View>

            <View style={styles.chart}>
              <LineChart
                values={norm(live.rx)}
                slots={HISTORY}
                height={64}
                color={theme.success}
                fullScale
              />
              <View style={styles.overlay}>
                <LineChart
                  values={norm(live.tx)}
                  slots={HISTORY}
                  height={64}
                  color={theme.accent}
                  fullScale
                />
              </View>
            </View>
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              {`${tr('Пик за 2 мин', '2-min peak')}: ↓ ${formatMbit(peakRx)} · ↑ ${formatMbit(peakTx)}`}
              {capacity > 0
                ? ` · ${tr('порт', 'port')} ${capacity >= 1000 ? `${capacity / 1000} ${tr('Гбит/с', 'Gbit/s')}` : `${capacity} ${tr('Мбит/с', 'Mbit/s')}`}`
                : ''}
            </ThemedText>
          </View>

          {/* Billing period */}
          <Section title={tr('ЗА ПЕРИОД', 'THIS PERIOD')}>
            <TrafficQuota serverId={id} status={status} />
          </Section>

          {/* Connections */}
          <Section
            title={`${tr('СОЕДИНЕНИЯ', 'CONNECTIONS')} · ${conns.length}`}
            footer={
              s.conns == null
                ? undefined
                : view === 'services'
                  ? tr(
                      `Входящие TCP-соединения по сервисам сервера${outgoing ? `; ещё ${outgoing} исходящих` : ''}.`,
                      `Incoming TCP connections by server service${outgoing ? `; plus ${outgoing} outgoing` : ''}.`,
                    )
                  : tr(
                      'Нажмите на адрес, чтобы скопировать его или открыть файрвол. Сотни соединений с одного адреса — похоже на бота или атаку.',
                      'Tap an address to copy it or open the firewall. Hundreds of connections from one address look like a bot or an attack.',
                    )
            }>
            {s.conns == null ? (
              <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
                <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                  {tr(
                    'На сервере нет утилиты ss, список соединений недоступен.',
                    'The server has no ss tool, so the connection list is unavailable.',
                  )}
                </ThemedText>
              </View>
            ) : (
              <View style={[styles.list, { backgroundColor: theme.backgroundElement }]}>
                <View style={styles.segment}>
                  <SegmentedControl
                    value={view}
                    onChange={setView}
                    options={[
                      {
                        value: 'services',
                        label: `${tr('Сервисы', 'Services')} · ${ports.length}`,
                      },
                      { value: 'peers', label: `${tr('Адреса', 'Addresses')} · ${peers.length}` },
                    ]}
                  />
                </View>
                {view === 'services' ? (
                  ports.length === 0 ? (
                    <Empty text={tr('Входящих соединений нет', 'No incoming connections')} />
                  ) : (
                    ports.slice(0, 10).map(([port, count]) => (
                      <Row key={port}>
                        <View
                          style={[styles.portBadge, { backgroundColor: theme.backgroundSelected }]}>
                          <ThemedText style={[styles.portText, { fontFamily: MONO }]}>
                            {port}
                          </ThemedText>
                        </View>
                        <ThemedText style={[styles.title, styles.flex]} numberOfLines={1}>
                          {KNOWN_PORTS[port] ?? tr('Порт', 'Port')}
                        </ThemedText>
                        <Count n={count} max={ports[0][1]} color={theme.accent} />
                      </Row>
                    ))
                  )
                ) : peers.length === 0 ? (
                  <Empty text={tr('Никто не подключён', 'No one is connected')} />
                ) : (
                  <>
                    {peers.slice(0, showAllPeers ? 50 : 8).map(([ip, p]) => {
                      const hot = p.count >= 50;
                      const services = [...p.ports]
                        .filter((x) => x < 32768)
                        .map((x) => KNOWN_PORTS[x] ?? String(x));
                      return (
                        <Pressable
                          key={ip}
                          onPress={() => peerActions(ip)}
                          style={({ pressed }) =>
                            pressed && { backgroundColor: theme.backgroundSelected }
                          }>
                          <Row>
                            <View style={styles.flex}>
                              <ThemedText
                                style={[styles.ip, { fontFamily: MONO }]}
                                numberOfLines={1}>
                                {privacy.host(ip)}
                              </ThemedText>
                              <ThemedText
                                style={[styles.small, { color: theme.textSecondary }]}
                                numberOfLines={1}>
                                {[
                                  isPrivateIp(ip) ? tr('внутренняя сеть', 'private network') : null,
                                  services.length
                                    ? services.join(', ')
                                    : tr('исходящее', 'outgoing'),
                                ]
                                  .filter(Boolean)
                                  .join(' · ')}
                              </ThemedText>
                            </View>
                            <Count
                              n={p.count}
                              max={busiest}
                              color={hot ? theme.danger : theme.textSecondary}
                            />
                          </Row>
                        </Pressable>
                      );
                    })}
                    {peers.length > 8 && (
                      <Pressable onPress={() => setShowAllPeers((v) => !v)}>
                        <Row>
                          <ThemedText style={[styles.sub, { color: theme.accent }]}>
                            {showAllPeers
                              ? tr('Свернуть', 'Show less')
                              : tr(
                                  `Показать все (${Math.min(peers.length, 50)})`,
                                  `Show all (${Math.min(peers.length, 50)})`,
                                )}
                          </ThemedText>
                        </Row>
                      </Pressable>
                    )}
                  </>
                )}
              </View>
            )}
          </Section>

          {/* Interfaces */}
          <Section
            title={tr('ИНТЕРФЕЙСЫ', 'INTERFACES')}
            footer={tr(
              'Всего — с последней перезагрузки сервера.',
              'Totals since the last server reboot.',
            )}>
            <View style={[styles.list, { backgroundColor: theme.backgroundElement }]}>
              {physical.map((i, n) => (
                <IfaceRow key={i.name} iface={i} rate={s.rates[i.name]} first={n === 0} />
              ))}
              {virtual.length > 0 && (
                <Pressable onPress={() => setShowVirtual((v) => !v)}>
                  <Row>
                    <ThemedText style={[styles.sub, styles.flex, { color: theme.textSecondary }]}>
                      {tr('Docker и виртуальные', 'Docker and virtual')} · {virtual.length}
                    </ThemedText>
                    <SymbolView
                      name={
                        showVirtual
                          ? { ios: 'chevron.up', android: 'expand_less', web: 'expand_less' }
                          : { ios: 'chevron.down', android: 'expand_more', web: 'expand_more' }
                      }
                      size={12}
                      tintColor={theme.textSecondary}
                    />
                  </Row>
                </Pressable>
              )}
              {showVirtual &&
                virtual.map((i) => <IfaceRow key={i.name} iface={i} rate={s.rates[i.name]} />)}
            </View>
          </Section>
        </>
      )}
    </Screen>
  );
}

function Section({
  title,
  footer,
  children,
}: {
  title: string;
  footer?: string;
  children: React.ReactNode;
}) {
  const theme = useTheme();
  return (
    <View style={styles.section}>
      <ThemedText style={[styles.sectionHeader, { color: theme.textSecondary }]}>
        {title}
      </ThemedText>
      {children}
      {footer && (
        <ThemedText style={[styles.sectionFooter, { color: theme.textSecondary }]}>
          {footer}
        </ThemedText>
      )}
    </View>
  );
}

function Row({ children, first }: { children: React.ReactNode; first?: boolean }) {
  const theme = useTheme();
  return (
    <View style={[styles.row, !first && styles.rowLine, { borderTopColor: theme.border }]}>
      {children}
    </View>
  );
}

function Empty({ text }: { text: string }) {
  const theme = useTheme();
  return (
    <Row>
      <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>{text}</ThemedText>
    </Row>
  );
}

function Speed({
  label,
  arrow,
  color,
  value,
}: {
  label: string;
  arrow: string;
  color: string;
  value: number;
}) {
  const theme = useTheme();
  return (
    <View style={styles.speed}>
      <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
        <ThemedText style={[styles.small, { color }]}>{arrow} </ThemedText>
        {label}
      </ThemedText>
      <ThemedText style={[styles.speedValue, { color }]}>{formatMbit(value)}</ThemedText>
      <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
        {formatRate(value)}
      </ThemedText>
    </View>
  );
}

function IfaceRow({
  iface,
  rate,
  first,
}: {
  iface: { name: string; rx: number; tx: number };
  rate?: { rx: number; tx: number };
  first?: boolean;
}) {
  const theme = useTheme();
  return (
    <Row first={first}>
      <View style={styles.flex}>
        <ThemedText style={[styles.title, { fontFamily: MONO }]}>{iface.name}</ThemedText>
        <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
          {tr('всего', 'total')} ↓ {formatBytes(iface.rx)} · ↑ {formatBytes(iface.tx)}
        </ThemedText>
      </View>
      <View style={styles.rates}>
        <ThemedText style={[styles.rate, { color: theme.success }]}>
          ↓ {rate ? formatRate(rate.rx) : '—'}
        </ThemedText>
        <ThemedText style={[styles.rate, { color: theme.accent }]}>
          ↑ {rate ? formatRate(rate.tx) : '—'}
        </ThemedText>
      </View>
    </Row>
  );
}

function Count({ n, max, color }: { n: number; max: number; color: string }) {
  const theme = useTheme();
  return (
    <View style={styles.countBox}>
      <View style={[styles.countTrack, { backgroundColor: theme.backgroundSelected }]}>
        <View
          style={[
            styles.countFill,
            { width: `${Math.max(8, (n / Math.max(1, max)) * 100)}%`, backgroundColor: color },
          ]}
        />
      </View>
      <ThemedText style={[styles.countText, { color: theme.textSecondary }]}>
        {n} {pl(n, 'соединение', 'соединения', 'соединений', 'connection', 'connections')}
      </ThemedText>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  loader: { marginTop: 24 },
  section: { gap: 6 },
  sectionHeader: { fontSize: 13, lineHeight: 18, marginLeft: 16 },
  sectionFooter: { fontSize: 12.5, lineHeight: 17, marginHorizontal: 16 },
  card: { borderRadius: 16, padding: 16, gap: 12 },
  cardHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  cardTitle: { fontSize: 15, lineHeight: 20, fontWeight: '600' },
  liveDot: { width: 8, height: 8, borderRadius: 4 },
  pill: { paddingHorizontal: 8, height: 22, borderRadius: 11, justifyContent: 'center' },
  pillText: { fontSize: 12, lineHeight: 16, fontWeight: '600' },
  speeds: { flexDirection: 'row', alignItems: 'center' },
  speed: { flex: 1, alignItems: 'center', gap: 2 },
  speedValue: { fontSize: 26, lineHeight: 32, fontWeight: '700', fontVariant: ['tabular-nums'] },
  vsep: { width: StyleSheet.hairlineWidth, height: 56 },
  chart: { marginHorizontal: -4 },
  overlay: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
  list: { borderRadius: 16, overflow: 'hidden' },
  segment: { padding: 12 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 50,
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  rowLine: { borderTopWidth: StyleSheet.hairlineWidth },
  title: { fontSize: 16, lineHeight: 21 },
  sub: { fontSize: 13, lineHeight: 18 },
  small: { fontSize: 12, lineHeight: 16 },
  rates: { alignItems: 'flex-end' },
  rate: { fontSize: 13, lineHeight: 18, fontWeight: '600', fontVariant: ['tabular-nums'] },
  portBadge: {
    minWidth: 52,
    height: 28,
    borderRadius: 7,
    paddingHorizontal: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  portText: { fontSize: 14, lineHeight: 18, fontWeight: '600' },
  ip: { fontSize: 14.5, lineHeight: 19 },
  countBox: { width: 104, gap: 3, alignItems: 'flex-end' },
  countTrack: { width: '100%', height: 5, borderRadius: 3, overflow: 'hidden' },
  countFill: { height: '100%', borderRadius: 3 },
  countText: { fontSize: 11, lineHeight: 14, fontVariant: ['tabular-nums'] },
});
