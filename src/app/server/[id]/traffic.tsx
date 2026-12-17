import { useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet, View } from 'react-native';

import { ListSection } from '@/components/grouped-list';
import { LineChart } from '@/components/line-chart';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { TrafficQuota } from '@/components/traffic-quota';
import { ErrorText } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { KNOWN_PORTS } from '@/lib/firewall';
import { plural } from '@/lib/format';
import { formatBytes } from '@/lib/metrics';
import { usePrivacy } from '@/lib/privacy';
import { useShellQuery } from '@/lib/shell-query';
import {
  TRAFFIC_COMMAND,
  formatMbit,
  formatRate,
  isMainIface,
  isPrivateIp,
  isVirtual,
  parseTraffic,
  type TrafficSample,
} from '@/lib/traffic';

const POLL_MS = 3000;
const HISTORY = 40;
const MONO = Platform.select({ ios: 'Menlo', default: 'monospace' });

type Rates = Record<string, { rx: number; tx: number }>;
type Hist = {
  at: number | null;
  prev: TrafficSample | null;
  rates: Rates;
  rxHist: number[];
  txHist: number[];
};

export default function TrafficScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const privacy = usePrivacy();
  const q = useShellQuery(id, TRAFFIC_COMMAND, parseTraffic, { pollMs: POLL_MS });
  const [showVirtual, setShowVirtual] = useState(false);
  const [showAllPeers, setShowAllPeers] = useState(false);

  // Speeds come from the difference between two samples.
  const [h, setH] = useState<Hist>({ at: null, prev: null, rates: {}, rxHist: [], txHist: [] });
  if (q.data && q.updatedAt !== h.at) {
    const cur = q.data;
    const rates: Rates = {};
    let rx = 0;
    let tx = 0;
    if (h.prev) {
      const dt = Math.max(0.5, (cur.at - h.prev.at) / 1000);
      for (const i of cur.ifaces) {
        const p = h.prev.ifaces.find((x) => x.name === i.name);
        if (!p) continue;
        const r = { rx: Math.max(0, (i.rx - p.rx) / dt), tx: Math.max(0, (i.tx - p.tx) / dt) };
        rates[i.name] = r;
        if (isMainIface(i.name) && !isVirtual(i.name)) {
          rx += r.rx;
          tx += r.tx;
        }
      }
    }
    setH({
      at: q.updatedAt,
      prev: cur,
      rates,
      rxHist: h.prev ? [...h.rxHist, rx].slice(-HISTORY) : h.rxHist,
      txHist: h.prev ? [...h.txHist, tx].slice(-HISTORY) : h.txHist,
    });
  }

  const s = q.data;
  const ifaces = (s?.ifaces ?? []).filter((i) => isMainIface(i.name));
  const physical = ifaces.filter((i) => !isVirtual(i.name));
  const virtual = ifaces.filter((i) => isVirtual(i.name));
  const rxNow = h.rxHist[h.rxHist.length - 1] ?? 0;
  const txNow = h.txHist[h.txHist.length - 1] ?? 0;
  const peak = Math.max(1, ...h.rxHist, ...h.txHist);
  const norm = (v: number[]) => v.map((x) => (x / peak) * 100);

  // Connections: who talks to the server and to which service.
  const conns = (s?.conns ?? []).filter((c) => c.peerIp !== '127.0.0.1' && c.peerIp !== '::1');
  const byPeer = new Map<string, { count: number; ports: Set<number> }>();
  const byPort = new Map<number, number>();
  for (const c of conns) {
    const p = byPeer.get(c.peerIp) ?? { count: 0, ports: new Set<number>() };
    p.count++;
    p.ports.add(c.localPort);
    byPeer.set(c.peerIp, p);
    // Outgoing connections use high local ports; count only server-side ports.
    if (c.localPort < 32768) byPort.set(c.localPort, (byPort.get(c.localPort) ?? 0) + 1);
  }
  const peers = [...byPeer.entries()].sort((a, b) => b[1].count - a[1].count);
  const ports = [...byPort.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <ErrorText error={q.error} />
      {!s && !q.error && <ActivityIndicator style={styles.loader} />}

      {s && (
        <>
          {/* Now */}
          <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
            <View style={styles.speeds}>
              <Speed
                label="Входящий"
                icon={{ ios: 'arrow.down', android: 'arrow_downward', web: 'arrow_downward' }}
                color={theme.success}
                value={h.prev && h.rxHist.length ? rxNow : null}
              />
              <View style={[styles.vsep, { backgroundColor: theme.border }]} />
              <Speed
                label="Исходящий"
                icon={{ ios: 'arrow.up', android: 'arrow_upward', web: 'arrow_upward' }}
                color={theme.accent}
                value={h.prev && h.txHist.length ? txNow : null}
              />
            </View>
            <View>
              <LineChart
                values={norm(h.rxHist)}
                slots={HISTORY}
                height={48}
                color={theme.success}
                fullScale
              />
              <View style={styles.overlay}>
                <LineChart
                  values={norm(h.txHist)}
                  slots={HISTORY}
                  height={48}
                  color={theme.accent}
                  fullScale
                />
              </View>
            </View>
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              Последние 2 минуты, обновляется каждые 3 секунды · пик {formatRate(peak)}
            </ThemedText>
          </View>

          {/* Monthly traffic */}
          <View style={styles.section}>
            <ThemedText style={[styles.sectionHeader, { color: theme.textSecondary }]}>
              ТРАФИК ЗА ПЕРИОД
            </ThemedText>
            <TrafficQuota serverId={id} />
          </View>

          {/* Interfaces */}
          <ListSection
            header="Сетевые интерфейсы"
            footer="Всего — с последней перезагрузки сервера."
            plain>
            {physical.map((i) => (
              <IfaceRow key={i.name} iface={i} rate={h.rates[i.name]} />
            ))}
            {virtual.length > 0 && (
              <Pressable
                onPress={() => setShowVirtual((v) => !v)}
                style={({ pressed }) => [styles.row, pressed && { opacity: 0.6 }]}>
                <ThemedText style={[styles.sub, styles.flex, { color: theme.textSecondary }]}>
                  Docker и виртуальные: {virtual.length}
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
              </Pressable>
            )}
            {showVirtual &&
              virtual.map((i) => <IfaceRow key={i.name} iface={i} rate={h.rates[i.name]} />)}
          </ListSection>

          {/* Connections */}
          {s.conns == null ? (
            <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
              Список соединений недоступен: на сервере нет утилиты ss.
            </ThemedText>
          ) : (
            <>
              <ListSection
                header={`Соединения · ${conns.length}`}
                footer="Активные TCP-соединения сейчас: к каким сервисам сервера подключаются."
                plain>
                {ports.length === 0 ? (
                  <View style={styles.row}>
                    <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                      Входящих соединений нет
                    </ThemedText>
                  </View>
                ) : (
                  ports.map(([port, count]) => (
                    <View key={port} style={styles.row}>
                      <ThemedText style={[styles.port, { fontFamily: MONO }]}>{port}</ThemedText>
                      <ThemedText style={[styles.title, styles.flex]}>
                        {KNOWN_PORTS[port] ?? 'порт'}
                      </ThemedText>
                      <Count n={count} max={ports[0][1]} color={theme.accent} />
                    </View>
                  ))
                )}
              </ListSection>

              {peers.length > 0 && (
                <ListSection
                  header="Кто подключён"
                  footer="Если с одного адреса очень много соединений — возможно, это бот или атака. Его можно закрыть в файрволе."
                  plain>
                  {[
                    ...peers.slice(0, showAllPeers ? 50 : 6).map(([ip, p]) => (
                      <View key={ip} style={styles.row}>
                        <View style={styles.flex}>
                          <ThemedText style={[styles.ip, { fontFamily: MONO }]} numberOfLines={1}>
                            {privacy.host(ip)}
                          </ThemedText>
                          <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                            {isPrivateIp(ip) ? 'внутренняя сеть · ' : ''}
                            {[...p.ports]
                              .filter((x) => x < 32768)
                              .map((x) => KNOWN_PORTS[x] ?? x)
                              .join(', ') || 'исходящее'}
                          </ThemedText>
                        </View>
                        <Count
                          n={p.count}
                          max={peers[0][1].count}
                          color={p.count >= 50 ? theme.danger : theme.textSecondary}
                        />
                      </View>
                    )),
                    peers.length > 6 && (
                      <Pressable
                        key="more"
                        onPress={() => setShowAllPeers((v) => !v)}
                        style={({ pressed }) => [styles.row, pressed && { opacity: 0.6 }]}>
                        <ThemedText style={[styles.sub, { color: theme.accent }]}>
                          {showAllPeers
                            ? 'Свернуть'
                            : `Показать все (${Math.min(peers.length, 50)})`}
                        </ThemedText>
                      </Pressable>
                    ),
                  ]}
                </ListSection>
              )}
            </>
          )}
        </>
      )}
    </Screen>
  );
}

function Speed({
  label,
  icon,
  color,
  value,
}: {
  label: string;
  icon: React.ComponentProps<typeof SymbolView>['name'];
  color: string;
  value: number | null;
}) {
  const theme = useTheme();
  return (
    <View style={styles.speed}>
      <View style={styles.speedHead}>
        <SymbolView name={icon} size={12} weight="bold" tintColor={color} />
        <ThemedText style={[styles.small, { color: theme.textSecondary }]}>{label}</ThemedText>
      </View>
      <ThemedText style={[styles.speedValue, { color }]}>
        {value == null ? '…' : formatRate(value)}
      </ThemedText>
      <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
        {value == null ? 'измеряю' : formatMbit(value)}
      </ThemedText>
    </View>
  );
}

function IfaceRow({
  iface,
  rate,
}: {
  iface: { name: string; rx: number; tx: number };
  rate?: { rx: number; tx: number };
}) {
  const theme = useTheme();
  return (
    <View style={styles.row}>
      <View style={styles.flex}>
        <ThemedText style={[styles.title, { fontFamily: MONO }]}>{iface.name}</ThemedText>
        <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
          всего ↓ {formatBytes(iface.rx)} · ↑ {formatBytes(iface.tx)}
        </ThemedText>
      </View>
      <View style={styles.rates}>
        <ThemedText style={[styles.rate, { color: theme.success }]}>
          ↓ {rate ? formatRate(rate.rx) : '…'}
        </ThemedText>
        <ThemedText style={[styles.rate, { color: theme.accent }]}>
          ↑ {rate ? formatRate(rate.tx) : '…'}
        </ThemedText>
      </View>
    </View>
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
            { width: `${Math.max(8, (n / max) * 100)}%`, backgroundColor: color },
          ]}
        />
      </View>
      <ThemedText style={[styles.countText, { color: theme.textSecondary }]}>
        {n} {plural(n, 'соед.', 'соед.', 'соед.')}
      </ThemedText>
    </View>
  );
}

const styles = StyleSheet.create({
  section: { gap: 6 },
  sectionHeader: { fontSize: 13, lineHeight: 18, marginLeft: 16 },
  flex: { flex: 1 },
  loader: { marginTop: 24 },
  card: { borderRadius: 16, padding: 16, gap: 12 },
  speeds: { flexDirection: 'row', alignItems: 'center' },
  speed: { flex: 1, alignItems: 'center', gap: 2 },
  speedHead: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  speedValue: { fontSize: 24, lineHeight: 30, fontWeight: '700', fontVariant: ['tabular-nums'] },
  vsep: { width: StyleSheet.hairlineWidth, height: 48 },
  overlay: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, opacity: 0.9 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 50,
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  title: { fontSize: 16, lineHeight: 21 },
  sub: { fontSize: 13, lineHeight: 18 },
  small: { fontSize: 12, lineHeight: 16 },
  rates: { alignItems: 'flex-end' },
  rate: { fontSize: 13, lineHeight: 18, fontWeight: '600', fontVariant: ['tabular-nums'] },
  port: { fontSize: 15, lineHeight: 20, fontWeight: '600', width: 56 },
  ip: { fontSize: 14, lineHeight: 19 },
  countBox: { width: 96, gap: 3, alignItems: 'flex-end' },
  countTrack: { width: '100%', height: 5, borderRadius: 3, overflow: 'hidden' },
  countFill: { height: '100%', borderRadius: 3 },
  countText: { fontSize: 11, lineHeight: 14, fontVariant: ['tabular-nums'] },
});
