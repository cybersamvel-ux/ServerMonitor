import { SymbolView, type SymbolViewProps } from 'expo-symbols';
import { ActivityIndicator, Pressable, StyleSheet, View } from 'react-native';

import { FoldIcon } from '@/components/grouped-list';
import { LineChart } from '@/components/line-chart';
import { ThemedText } from '@/components/themed-text';
import { useTheme } from '@/hooks/use-theme';
import { tr } from '@/lib/i18n';
import {
  durationText,
  failedShare,
  isStale,
  responseLine,
  typicalMs,
  uptime,
  uptimeText,
  type SiteResult,
  type SiteView,
} from '@/lib/sites';

export type SiteAction = {
  icon: SymbolViewProps['name'];
  label: string;
  danger?: boolean;
  onPress: () => void;
};

/** A watched site: its state in one look, a tap unfolds the numbers and the actions. */
export function SiteRow({
  site,
  latest: r,
  now,
  busy,
  first,
  open,
  onToggle,
  actions,
}: {
  site: SiteView;
  /** The newest check, by the agent or by hand. */
  latest?: SiteResult;
  now: number;
  busy: boolean;
  first: boolean;
  open: boolean;
  onToggle: () => void;
  actions: SiteAction[];
}) {
  const theme = useTheme();
  // Speed and uptime come from the agent's own record.
  const kept = site.result;
  const up = uptime(kept);
  const typical = typicalMs(kept);
  const stale = isStale(kept, now);
  const down = !!r && !r.ok;
  const color = !r ? theme.textSecondary : down ? theme.danger : theme.success;
  const line = responseLine(kept, 96);
  const grey = { color: theme.textSecondary };

  let text: string;
  if (!r) text = tr('ждём первую проверку', 'waiting for the first check');
  else if (down) {
    const why = r.error ?? tr('не отвечает', 'not responding');
    text =
      kept && !kept.ok
        ? tr(
            `${why}, уже ${durationText(now - kept.since)}`,
            `${why}, for ${durationText(now - kept.since)}`,
          )
        : why;
  } else text = tr(`работает, ответ ${r.ms} мс`, `up, answers in ${r.ms} ms`);

  const facts: [string, string][] = [];
  if (kept)
    facts.push([
      kept.ok ? tr('Работает без сбоев', 'Up without a break') : tr('Не работает', 'Down for'),
      durationText(now - kept.since),
    ]);
  if (r?.status) facts.push([tr('Код ответа', 'Response code'), String(r.status)]);
  if (typical != null)
    facts.push([
      tr('Обычно отвечает за', 'Usually answers in'),
      tr(`${typical} мс`, `${typical} ms`),
    ]);
  if (r)
    facts.push([
      tr('Проверен', 'Checked'),
      now - r.checkedAt < 60_000
        ? tr('только что', 'just now')
        : tr(`${durationText(now - r.checkedAt)} назад`, `${durationText(now - r.checkedAt)} ago`),
    ]);
  if (site.keyword)
    facts.push([
      tr('Ищем на странице', 'Looking for'),
      tr(`«${site.keyword}»`, `“${site.keyword}”`),
    ]);

  return (
    <View
      style={!first && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.border }}>
      <Pressable
        onPress={onToggle}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        style={({ pressed }) => [
          styles.head,
          pressed && { backgroundColor: theme.backgroundSelected },
        ]}>
        <View style={styles.row}>
          <View style={[styles.dot, { backgroundColor: color }]} />
          <View style={styles.flex}>
            <ThemedText style={styles.name} numberOfLines={open ? undefined : 1}>
              {site.name}
            </ThemedText>
            <ThemedText style={[styles.small, down ? { color: theme.danger } : grey]}>
              {text}
            </ThemedText>
            {stale && kept && (
              <ThemedText style={[styles.small, { color: theme.warning }]}>
                {tr(
                  `агент не проверял ${durationText(now - kept.checkedAt)}`,
                  `not checked by the agent for ${durationText(now - kept.checkedAt)}`,
                )}
              </ThemedText>
            )}
          </View>
          {busy ? (
            <ActivityIndicator />
          ) : (
            up != null && (
              <ThemedText
                style={[
                  styles.uptime,
                  { color: up === 100 ? theme.text : up >= 99 ? theme.warning : theme.danger },
                ]}>
                {uptimeText(up)}
              </ThemedText>
            )
          )}
          <FoldIcon open={open} />
        </View>
        {kept?.history && kept.history.length > 1 && <Bars result={kept} />}
      </Pressable>

      {open && (
        <View style={styles.details}>
          {line.length > 1 && (
            <View style={styles.chart}>
              <View style={styles.fact}>
                <ThemedText style={[styles.small, grey]}>
                  {tr('Время ответа', 'Response time')}
                </ThemedText>
                <ThemedText style={[styles.small, grey]}>
                  {tr(`до ${Math.max(...line)} мс`, `up to ${Math.max(...line)} ms`)}
                </ThemedText>
              </View>
              <LineChart values={line} slots={line.length} height={44} color={theme.accent} />
            </View>
          )}
          {facts.map(([a, b]) => (
            <View key={a} style={styles.fact}>
              <ThemedText style={[styles.factText, grey]}>{a}</ThemedText>
              <ThemedText style={[styles.factText, styles.value]}>{b}</ThemedText>
            </View>
          ))}
          <View style={styles.actions}>
            {actions.map((a) => (
              <Pressable
                key={a.label}
                onPress={a.onPress}
                disabled={busy}
                accessibilityRole="button"
                style={({ pressed }) => [
                  styles.action,
                  { backgroundColor: theme.backgroundSelected },
                  (pressed || busy) && { opacity: 0.5 },
                ]}>
                <SymbolView
                  name={a.icon}
                  size={14}
                  tintColor={a.danger ? theme.danger : theme.accent}
                />
                <ThemedText
                  style={[styles.actionText, { color: a.danger ? theme.danger : theme.accent }]}>
                  {a.label}
                </ThemedText>
              </Pressable>
            ))}
          </View>
        </View>
      )}
    </View>
  );
}

/** Last 24 hours by the hour: green = every check fine, orange = some failed, red = mostly down. */
function Bars({ result }: { result: SiteResult }) {
  const theme = useTheme();
  return (
    <View
      style={styles.bars}
      accessible
      accessibilityLabel={tr('Последние 24 часа', 'The last 24 hours')}>
      {failedShare(result).map((f, i) => (
        <View
          key={i}
          style={[
            styles.bar,
            {
              backgroundColor:
                f == null
                  ? theme.backgroundSelected
                  : f === 0
                    ? theme.success
                    : f < 0.5
                      ? theme.warning
                      : theme.danger,
            },
          ]}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  head: { paddingHorizontal: 16, paddingVertical: 12, gap: 10 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  dot: { width: 10, height: 10, borderRadius: 5 },
  name: { fontSize: 17, lineHeight: 22, fontWeight: '500' },
  small: { fontSize: 13, lineHeight: 18 },
  uptime: { fontSize: 15, lineHeight: 20, fontWeight: '600', fontVariant: ['tabular-nums'] },
  bars: { flexDirection: 'row', gap: 2, height: 12, marginLeft: 22 },
  bar: { flex: 1, borderRadius: 2 },
  details: { paddingHorizontal: 16, paddingBottom: 14, paddingLeft: 38, gap: 6 },
  chart: { gap: 4, marginBottom: 4 },
  fact: { flexDirection: 'row', justifyContent: 'space-between', gap: 12 },
  factText: { fontSize: 15, lineHeight: 20 },
  value: { flexShrink: 1, textAlign: 'right', fontVariant: ['tabular-nums'] },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 8 },
  action: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 36,
    paddingHorizontal: 12,
    borderRadius: 10,
  },
  actionText: { fontSize: 14, lineHeight: 18, fontWeight: '600' },
});
