import { SymbolView } from 'expo-symbols';
import { router } from 'expo-router';
import { Pressable, StyleSheet, View } from 'react-native';
import Svg, { Circle } from 'react-native-svg';

import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import {
  SEVERITY_LABEL,
  SEVERITY_ORDER,
  useLevelColor,
  useSeverityColor,
  WARN_PERCENT,
  type Severity,
} from '@/lib/levels';
import { formatCores } from '@/lib/format';
import { formatBytes, percent } from '@/lib/metrics';
import { serverHealth, type MonitorState } from '@/lib/monitor';
import type { Server } from '@/lib/servers';
import { showSheet } from '@/lib/action-sheet';
import { tr } from '@/lib/i18n';

type Issue = { server: Server; text: string; severity: 'offline' | 'critical' | 'warn' };
type Counts = Record<Severity, number>;

/** What exactly is wrong with a server, worst first. */
function issueText(s: MonitorState): string | null {
  if (s.status === 'offline') return s.error ?? tr('Нет связи', 'Offline');
  const m = s.metrics;
  if (!m || s.status !== 'online') return null;
  const parts: [string, number][] = [
    ['CPU', m.cpu.usage],
    ['RAM', percent(m.memory.used, m.memory.total)],
    [tr('Диск', 'Disk'), m.disk ? percent(m.disk.used, m.disk.total) : 0],
  ];
  const hot = parts.filter(([, v]) => v >= WARN_PERCENT).sort((a, b) => b[1] - a[1]);
  return hot.length ? hot.map(([k, v]) => `${k} ${Math.round(v)}%`).join(' · ') : null;
}

/**
 * Fleet overview: status ring, combined CPU/RAM/disk across online servers,
 * and a tappable list of what needs attention. Built from each server's last
 * known state (the list only polls servers on screen).
 */
export function FleetSummary({
  servers,
  states,
  connections,
  onAlerts,
  onCompare,
  onFleet,
  onImport,
  onShowIssues,
}: {
  servers: Server[];
  states: MonitorState[];
  connections: number;
  /** Shows the "alerts and bots" row. */
  onAlerts?: () => void;
  /** Shows the "compare over the week" row at the bottom of the card. */
  onCompare?: () => void;
  /** Shows the "bulk operations" row. */
  onFleet?: () => void;
  /** Shows the "add many servers" row. */
  onImport?: () => void;
  /** "All issues" (more than 3): shows only the problem servers in the list below. */
  onShowIssues?: () => void;
}) {
  const theme = useTheme();
  const levelColor = useLevelColor();
  const severityColor = useSeverityColor();

  const health = states.map(serverHealth);
  const counts = Object.fromEntries(
    SEVERITY_ORDER.map((sev) => [sev, health.filter((h) => h === sev).length]),
  ) as Counts;
  const online = counts.ok + counts.warn + counts.critical;

  // Combined resources of online servers: CPU weighted by cores, RAM/disk by bytes.
  const live = states.filter((s) => s.status === 'online' && s.metrics).map((s) => s.metrics!);
  const cores = live.reduce((a, m) => a + m.cpu.cores, 0);
  const cpu = cores ? live.reduce((a, m) => a + m.cpu.usage * m.cpu.cores, 0) / cores : null;
  const memUsed = live.reduce((a, m) => a + m.memory.used, 0);
  const memTotal = live.reduce((a, m) => a + m.memory.total, 0);
  const disks = live.filter((m) => m.disk).map((m) => m.disk!);
  const diskUsed = disks.reduce((a, d) => a + d.used, 0);
  const diskTotal = disks.reduce((a, d) => a + d.total, 0);

  const issues: Issue[] = servers
    .map((server, i) => {
      const text = issueText(states[i]);
      const h = health[i];
      return text && (h === 'offline' || h === 'critical' || h === 'warn')
        ? { server, text, severity: h }
        : null;
    })
    .filter((x) => x != null)
    .sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity));

  const headline =
    counts.offline > 0
      ? {
          text: tr('Есть недоступные серверы', 'Some servers are unreachable'),
          color: severityColor('offline'),
        }
      : counts.critical > 0
        ? { text: tr('Критическая нагрузка', 'Critical load'), color: severityColor('critical') }
        : counts.warn > 0
          ? { text: tr('Повышенная нагрузка', 'High load'), color: severityColor('warn') }
          : online === 0
            ? { text: tr('Подключение…', 'Connecting…'), color: severityColor('unknown') }
            : { text: tr('Всё в порядке', 'All good'), color: severityColor('ok') };

  return (
    <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
      <View style={styles.top}>
        <StatusRing counts={counts} total={states.length} />
        <View style={styles.topText}>
          <ThemedText style={[styles.headline, { color: headline.color }]}>
            {headline.text}
          </ThemedText>
          <Legend
            items={SEVERITY_ORDER.filter((sev) => counts[sev] > 0).map(
              (sev) => [severityColor(sev), `${counts[sev]} ${SEVERITY_LABEL[sev]}`] as const,
            )}
          />
          <ThemedText type="small" themeColor="textSecondary" style={styles.meta}>
            {cores ? `${formatCores(cores)} · ` : ''}
            {tr('SSH-соединений', 'SSH connections')}: {connections}
          </ThemedText>
        </View>
      </View>

      <View style={[styles.divider, { backgroundColor: theme.border }]} />

      <View style={styles.bars}>
        <ResourceBar
          label="CPU"
          value={cpu}
          detail={cpu == null ? '—' : `${Math.round(cpu)}%`}
          color={levelColor(cpu ?? 0)}
        />
        <ResourceBar
          label="RAM"
          value={memTotal ? percent(memUsed, memTotal) : null}
          detail={
            memTotal ? `${formatBytes(memUsed)} ${tr('из', 'of')} ${formatBytes(memTotal)}` : '—'
          }
          color={levelColor(memTotal ? percent(memUsed, memTotal) : 0)}
        />
        <ResourceBar
          label={tr('Диск', 'Disk')}
          value={diskTotal ? percent(diskUsed, diskTotal) : null}
          detail={
            diskTotal ? `${formatBytes(diskUsed)} ${tr('из', 'of')} ${formatBytes(diskTotal)}` : '—'
          }
          color={levelColor(diskTotal ? percent(diskUsed, diskTotal) : 0)}
        />
      </View>

      {issues.length > 0 && (
        <>
          <View style={[styles.divider, { backgroundColor: theme.border }]} />
          <View style={styles.issues}>
            {issues.slice(0, 3).map((it) => (
              <Pressable
                key={it.server.id}
                onPress={() =>
                  router.push({
                    pathname: '/server/[id]',
                    params: { id: it.server.id },
                  })
                }
                style={({ pressed }) => [styles.issue, pressed && { opacity: 0.6 }]}>
                <SymbolView
                  name={
                    it.severity === 'offline'
                      ? {
                          ios: 'xmark.octagon.fill',
                          android: 'error',
                          web: 'error',
                        }
                      : {
                          ios: 'exclamationmark.triangle.fill',
                          android: 'warning',
                          web: 'warning',
                        }
                  }
                  size={18}
                  tintColor={severityColor(it.severity)}
                />
                <ThemedText style={styles.issueName} numberOfLines={1}>
                  {it.server.name}
                </ThemedText>
                <ThemedText
                  type="small"
                  themeColor="textSecondary"
                  style={styles.issueText}
                  numberOfLines={1}>
                  {it.text}
                </ThemedText>
                <SymbolView
                  name={{
                    ios: 'chevron.right',
                    android: 'chevron_right',
                    web: 'chevron_right',
                  }}
                  size={13}
                  tintColor={theme.textSecondary}
                />
              </Pressable>
            ))}
            {issues.length > 3 && (
              <Pressable
                onPress={() =>
                  onShowIssues
                    ? onShowIssues()
                    : showSheet(
                        tr(`Проблемы: ${issues.length}`, `Issues: ${issues.length}`),
                        undefined,
                        issues.map((it) => ({
                          text: `${it.server.name} — ${it.text}`,
                          run: () =>
                            router.push({ pathname: '/server/[id]', params: { id: it.server.id } }),
                        })),
                      )
                }
                accessibilityRole="button"
                style={({ pressed }) => [styles.issue, pressed && { opacity: 0.6 }]}>
                <ThemedText style={[styles.issueName, { color: theme.accent }]} numberOfLines={1}>
                  {tr(`Все проблемные · ${issues.length}`, `All issues · ${issues.length}`)}
                </ThemedText>
                <View style={styles.issueText} />
                <SymbolView
                  name={{ ios: 'chevron.right', android: 'chevron_right', web: 'chevron_right' }}
                  size={13}
                  tintColor={theme.accent}
                />
              </Pressable>
            )}
          </View>
        </>
      )}

      {onAlerts && (
        <>
          <View style={[styles.divider, { backgroundColor: theme.border }]} />
          <Pressable
            onPress={onAlerts}
            accessibilityRole="button"
            style={({ pressed }) => [styles.compare, pressed && { opacity: 0.6 }]}>
            <View style={[styles.compareIcon, { backgroundColor: '#1A62F2' }]}>
              <SymbolView
                name={{ ios: 'bell.fill', android: 'notifications', web: 'notifications' }}
                size={15}
                weight="semibold"
                tintColor="#fff"
              />
            </View>
            <View style={styles.compareText}>
              <ThemedText style={styles.compareTitle}>
                {tr('Алерты и боты', 'Alerts and bots')}
              </ThemedText>
              <ThemedText type="small" themeColor="textSecondary" style={styles.compareSub}>
                {tr('A-chat, Telegram, правила и тишина', 'A-chat, Telegram, rules and mute')}
              </ThemedText>
            </View>
            <SymbolView
              name={{ ios: 'chevron.right', android: 'chevron_right', web: 'chevron_right' }}
              size={13}
              tintColor={theme.textSecondary}
            />
          </Pressable>
        </>
      )}
      {onCompare && (
        <>
          <View style={[styles.divider, { backgroundColor: theme.border }]} />
          <Pressable
            onPress={onCompare}
            accessibilityRole="button"
            style={({ pressed }) => [styles.compare, pressed && { opacity: 0.6 }]}>
            <View style={[styles.compareIcon, { backgroundColor: theme.accent }]}>
              <SymbolView
                name={{ ios: 'chart.xyaxis.line', android: 'monitoring', web: 'monitoring' }}
                size={15}
                weight="semibold"
                tintColor="#fff"
              />
            </View>
            <View style={styles.compareText}>
              <ThemedText style={styles.compareTitle}>
                {tr('Сравнить серверы', 'Compare servers')}
              </ThemedText>
              <ThemedText type="small" themeColor="textSecondary" style={styles.compareSub}>
                {tr('Нагрузка за неделю на одном графике', 'Load over the week on one chart')}
              </ThemedText>
            </View>
            <SymbolView
              name={{ ios: 'chevron.right', android: 'chevron_right', web: 'chevron_right' }}
              size={13}
              tintColor={theme.textSecondary}
            />
          </Pressable>
        </>
      )}
      {onFleet && (
        <>
          <View style={[styles.divider, { backgroundColor: theme.border }]} />
          <Pressable
            onPress={onFleet}
            accessibilityRole="button"
            style={({ pressed }) => [styles.compare, pressed && { opacity: 0.6 }]}>
            <View style={[styles.compareIcon, { backgroundColor: '#5856D6' }]}>
              <SymbolView
                name={{ ios: 'square.stack.3d.up.fill', android: 'layers', web: 'layers' }}
                size={15}
                weight="semibold"
                tintColor="#fff"
              />
            </View>
            <View style={styles.compareText}>
              <ThemedText style={styles.compareTitle}>
                {tr('Массовые операции', 'Bulk operations')}
              </ThemedText>
              <ThemedText type="small" themeColor="textSecondary" style={styles.compareSub}>
                {tr(
                  'IP-адреса, домены и службы на всех серверах',
                  'IPs, domains and services on every server',
                )}
              </ThemedText>
            </View>
            <SymbolView
              name={{ ios: 'chevron.right', android: 'chevron_right', web: 'chevron_right' }}
              size={13}
              tintColor={theme.textSecondary}
            />
          </Pressable>
        </>
      )}
      {onImport && (
        <>
          <View style={[styles.divider, { backgroundColor: theme.border }]} />
          <Pressable
            onPress={onImport}
            accessibilityRole="button"
            style={({ pressed }) => [styles.compare, pressed && { opacity: 0.6 }]}>
            <View style={[styles.compareIcon, { backgroundColor: '#34C759' }]}>
              <SymbolView
                name={{
                  ios: 'plus.rectangle.on.rectangle',
                  android: 'library_add',
                  web: 'library_add',
                }}
                size={15}
                weight="semibold"
                tintColor="#fff"
              />
            </View>
            <View style={styles.compareText}>
              <ThemedText style={styles.compareTitle}>
                {tr('Добавить много серверов', 'Add many servers')}
              </ThemedText>
              <ThemedText type="small" themeColor="textSecondary" style={styles.compareSub}>
                {tr(
                  'IP-адреса, домены и службы на всех серверах',
                  'IPs, domains and services on every server',
                )}
              </ThemedText>
            </View>
            <SymbolView
              name={{ ios: 'chevron.right', android: 'chevron_right', web: 'chevron_right' }}
              size={13}
              tintColor={theme.textSecondary}
            />
          </Pressable>
        </>
      )}
    </View>
  );
}

function StatusRing({ counts, total }: { counts: Counts; total: number }) {
  const theme = useTheme();
  const severityColor = useSeverityColor();
  const size = 76;
  const stroke = 9;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const gap = total > 1 ? 4 : 0;
  // Clockwise from the top: OK, then load, then trouble, then not checked.
  const segments = (['ok', 'warn', 'critical', 'offline', 'unknown'] as const).map(
    (sev) => [counts[sev], sev === 'unknown' ? theme.border : severityColor(sev)] as const,
  );
  let offset = 0;
  const online = counts.ok + counts.warn + counts.critical;

  return (
    <View style={{ width: size, height: size }}>
      <Svg width={size} height={size} style={StyleSheet.absoluteFill}>
        <Circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          stroke={theme.backgroundSelected}
          strokeWidth={stroke}
          fill="none"
        />
        {total > 0 &&
          segments.map(([count, color], i) => {
            if (!count) return null;
            const len = (count / total) * c;
            const el = (
              <Circle
                key={i}
                cx={size / 2}
                cy={size / 2}
                r={r}
                stroke={color}
                strokeWidth={stroke}
                fill="none"
                strokeDasharray={`${Math.max(0, len - gap)} ${c}`}
                strokeDashoffset={-offset}
                transform={`rotate(-90 ${size / 2} ${size / 2})`}
              />
            );
            offset += len;
            return el;
          })}
      </Svg>
      <View style={[StyleSheet.absoluteFill, styles.ringCenter]}>
        <ThemedText style={styles.ringValue}>{online}</ThemedText>
        <ThemedText type="small" themeColor="textSecondary" style={styles.ringLabel}>
          {tr(`из ${total}`, `of ${total}`)}
        </ThemedText>
      </View>
    </View>
  );
}

function Legend({ items }: { items: (readonly [string, string])[] }) {
  return (
    <View style={styles.legend}>
      {items.map(([color, text]) => (
        <View key={text} style={styles.legendItem}>
          <View style={[styles.legendDot, { backgroundColor: color }]} />
          <ThemedText type="small" themeColor="textSecondary" style={styles.legendText}>
            {text}
          </ThemedText>
        </View>
      ))}
    </View>
  );
}

function ResourceBar({
  label,
  value,
  detail,
  color,
}: {
  label: string;
  value: number | null;
  detail: string;
  color: string;
}) {
  const theme = useTheme();
  return (
    <View style={styles.bar}>
      <View style={styles.barHead}>
        <ThemedText type="smallBold" style={styles.barLabel}>
          {label}
        </ThemedText>
        <ThemedText type="small" themeColor="textSecondary" style={styles.barDetail}>
          {detail}
        </ThemedText>
      </View>
      <View style={[styles.track, { backgroundColor: theme.backgroundSelected }]}>
        {value != null && (
          <View
            style={[
              styles.fill,
              {
                width: `${Math.max(2, Math.min(100, value))}%`,
                backgroundColor: color,
              },
            ]}
          />
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderRadius: 16, padding: 16, gap: 14 },
  top: { flexDirection: 'row', alignItems: 'center', gap: 16 },
  topText: { flex: 1, gap: 6 },
  headline: { fontSize: 19, lineHeight: 24, fontWeight: '700' },
  meta: { fontSize: 12, lineHeight: 16 },
  legend: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 10, rowGap: 2 },
  legendItem: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  legendDot: { width: 7, height: 7, borderRadius: 4 },
  legendText: { fontSize: 12, lineHeight: 16 },
  ringCenter: { alignItems: 'center', justifyContent: 'center' },
  ringValue: {
    fontSize: 22,
    lineHeight: 26,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
  },
  ringLabel: { fontSize: 11, lineHeight: 13 },
  divider: { height: StyleSheet.hairlineWidth },
  bars: { gap: 10 },
  bar: { gap: 5 },
  barHead: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'baseline',
  },
  barLabel: { fontSize: 13, lineHeight: 18 },
  barDetail: { fontSize: 12, lineHeight: 16, fontVariant: ['tabular-nums'] },
  track: { height: 6, borderRadius: 3, overflow: 'hidden' },
  fill: { height: '100%', borderRadius: 3 },
  issues: { gap: 2 },
  issue: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
    paddingVertical: 6,
  },
  issueName: {
    fontSize: 15,
    lineHeight: 20,
    fontWeight: '600',
    flexShrink: 1,
    maxWidth: '45%',
  },
  issueText: { flex: 1, fontSize: 13, lineHeight: 18 },
  more: { fontSize: 12, lineHeight: 16, paddingTop: 2 },
  compare: { flexDirection: 'row', alignItems: 'center', gap: 12, marginVertical: -2 },
  compareIcon: {
    width: 30,
    height: 30,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  compareText: { flex: 1, gap: 1 },
  compareTitle: { fontSize: 15, lineHeight: 20, fontWeight: '600' },
  compareSub: { fontSize: 12, lineHeight: 16 },
});
