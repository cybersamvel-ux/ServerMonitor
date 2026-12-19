import { SymbolView, type SymbolViewProps } from 'expo-symbols';
import { ActivityIndicator, Pressable, StyleSheet, View } from 'react-native';

import { FoldIcon } from '@/components/grouped-list';
import { LineChart } from '@/components/line-chart';
import { Skeleton } from '@/components/skeleton';
import { ThemedText } from '@/components/themed-text';
import { useTheme } from '@/hooks/use-theme';
import { parsePorts, type ContainerKind } from '@/lib/docker-format';
import type { ContainerStats } from '@/lib/docker-stats';
import { formatNumber } from '@/lib/format';
import { tr } from '@/lib/i18n';
import { useLevelColor } from '@/lib/levels';
import { formatBytes, percent } from '@/lib/metrics';
import { usePrivacy } from '@/lib/privacy';

/** A row of `docker ps` as the agent gives it. */
export type Container = {
  /** From agent 0.4.1: stopped because of an error, not by hand or done. */
  crashed?: boolean;
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  ports: string;
};

export const isUp = (k: ContainerKind) => k === 'running' || k === 'unhealthy' || k === 'paused';

/** Status, load and buttons of one container. Without `onToggle` it stays open (the container's own screen). */
export function ContainerCard({
  c,
  kind,
  label,
  detail,
  stats,
  statsPending,
  cores,
  hostMem,
  working,
  disabled,
  onAction,
  alertsOn,
  onLogs,
  onDetails,
  open,
  onToggle,
  onTerminal,
}: {
  open: boolean;
  onToggle?: () => void;
  onDetails?: () => void;
  onTerminal?: () => void;
  alertsOn: boolean | null;
  c: Container;
  kind: ContainerKind;
  label: string;
  detail: string;
  stats?: ContainerStats;
  /** Running, but its first usage sample hasn't arrived yet. */
  statsPending?: boolean;
  cores: number;
  hostMem: number;
  working: boolean;
  disabled: boolean;
  onAction: (action: string, confirm?: [string, string]) => void;
  onLogs: () => void;
}) {
  const theme = useTheme();
  const privacy = usePrivacy();
  const color =
    kind === 'running'
      ? theme.success
      : kind === 'unhealthy' || kind === 'paused' || kind === 'restarting'
        ? theme.warning
        : kind === 'failed'
          ? theme.danger
          : theme.textSecondary;
  const ports = parsePorts(c.ports);
  const [image, tag] = splitImage(c.image);
  const levelColor = useLevelColor();
  // docker counts 100% per core; the share of the whole server is shown everywhere.
  const cpu = stats ? stats.cpu / Math.max(1, cores) : 0;

  return (
    <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
      <View style={[styles.accent, { backgroundColor: color }]} />
      <Pressable
        accessibilityRole={onToggle ? 'button' : undefined}
        accessibilityState={onToggle ? { expanded: open } : undefined}
        disabled={!onToggle}
        onPress={onToggle}
        style={({ pressed }) => [styles.head, pressed && styles.dim]}>
        <View style={styles.flex}>
          <View style={styles.nameRow}>
            <ThemedText style={[styles.name, styles.shrink]} numberOfLines={1}>
              {onToggle ? c.name : label.charAt(0).toUpperCase() + label.slice(1)}
            </ThemedText>
            {alertsOn === false && (
              <SymbolView
                name={{ ios: 'bell.slash', android: 'notifications_off', web: 'notifications_off' }}
                size={13}
                tintColor={theme.textSecondary}
                accessibilityLabel={tr('Алерты выключены', 'Alerts off')}
              />
            )}
          </View>
          {detail ? (
            <ThemedText
              type="small"
              themeColor="textSecondary"
              style={styles.detail}
              numberOfLines={open ? undefined : 1}>
              {detail}
            </ThemedText>
          ) : null}
        </View>
        {working ? (
          <ActivityIndicator />
        ) : !onToggle ? null : kind !== 'running' || open ? (
          <View style={[styles.pill, { backgroundColor: theme.backgroundSelected }]}>
            <View style={[styles.dot, { backgroundColor: color }]} />
            <ThemedText style={[styles.pillText, { color }]}>{label}</ThemedText>
          </View>
        ) : stats ? (
          <View style={styles.load}>
            <ThemedText style={[styles.loadText, { color: levelColor(cpu) }]}>
              CPU {formatNumber(cpu, cpu < 10 ? 1 : 0)}%
            </ThemedText>
            <ThemedText style={[styles.usageNote, { color: theme.textSecondary }]}>
              {formatBytes(stats.memUsed)}
            </ThemedText>
          </View>
        ) : statsPending ? (
          <Skeleton width={44} height={14} />
        ) : null}
        {onToggle && <FoldIcon open={open} />}
      </Pressable>

      {open && (
        <>
          <ThemedText
            type="small"
            themeColor="textSecondary"
            style={styles.image}
            numberOfLines={2}>
            {image}
            {tag ? (
              <ThemedText
                type="small"
                style={[styles.image, { color: theme.text }]}>{`:${tag}`}</ThemedText>
            ) : null}
          </ThemedText>

          {ports.length > 0 && (
            <View style={styles.ports}>
              {ports.map((p, i) => (
                <View key={i} style={[styles.port, { backgroundColor: theme.backgroundSelected }]}>
                  <SymbolView
                    name={
                      p.public
                        ? { ios: 'globe', android: 'public', web: 'public' }
                        : p.hostPort
                          ? { ios: 'lock.fill', android: 'lock', web: 'lock' }
                          : {
                              ios: 'circle.dashed',
                              android: 'radio_button_unchecked',
                              web: 'radio_button_unchecked',
                            }
                    }
                    size={11}
                    tintColor={p.public ? theme.warning : theme.textSecondary}
                  />
                  <ThemedText style={styles.portText}>
                    {p.hostPort
                      ? `${p.host ? `${privacy.host(p.host)}:` : ''}${p.hostPort} → ${p.port}`
                      : `${p.port} ${tr('внутри', 'internal')}`}
                    <ThemedText
                      style={[
                        styles.portText,
                        { color: theme.textSecondary },
                      ]}>{` ${p.proto}`}</ThemedText>
                  </ThemedText>
                </View>
              ))}
            </View>
          )}

          {stats ? (
            <Usage stats={stats} cores={cores} hostMem={hostMem} />
          ) : statsPending ? (
            <UsageSkeleton />
          ) : null}

          <View style={[styles.divider, { backgroundColor: theme.border }]} />
          <View style={styles.actions}>
            {kind === 'paused' ? (
              <Action
                icon={{ ios: 'play.fill', android: 'play_arrow', web: 'play_arrow' }}
                label={tr('Продолжить', 'Resume')}
                tint={theme.accent}
                disabled={disabled}
                onPress={() => onAction('unpause')}
              />
            ) : isUp(kind) || kind === 'restarting' ? (
              <>
                <Action
                  icon={{ ios: 'arrow.clockwise', android: 'refresh', web: 'refresh' }}
                  label={tr('Рестарт', 'Restart')}
                  disabled={disabled}
                  onPress={() =>
                    onAction('restart', [
                      tr('Перезапустить контейнер?', 'Restart container?'),
                      tr(
                        `${c.name} будет недоступен несколько секунд.`,
                        `${c.name} will be unavailable for a few seconds.`,
                      ),
                    ])
                  }
                />
                <Action
                  icon={{ ios: 'stop.fill', android: 'stop', web: 'stop' }}
                  label={tr('Стоп', 'Stop')}
                  disabled={disabled}
                  onPress={() =>
                    onAction('stop', [
                      tr('Остановить контейнер?', 'Stop container?'),
                      tr(
                        `${c.name} перестанет работать, пока его не запустят.`,
                        `${c.name} will stay down until it is started again.`,
                      ),
                    ])
                  }
                />
                {kind !== 'restarting' && (
                  <Action
                    icon={{ ios: 'pause.fill', android: 'pause', web: 'pause' }}
                    label={tr('Пауза', 'Pause')}
                    disabled={disabled}
                    onPress={() => onAction('pause')}
                  />
                )}
              </>
            ) : (
              <>
                <Action
                  icon={{ ios: 'play.fill', android: 'play_arrow', web: 'play_arrow' }}
                  label={tr('Запустить', 'Start')}
                  tint={theme.accent}
                  disabled={disabled}
                  onPress={() => onAction('start')}
                />
                {onToggle && (
                  <Action
                    icon={{ ios: 'trash', android: 'delete', web: 'delete' }}
                    label={tr('Удалить', 'Delete')}
                    tint={theme.danger}
                    disabled={disabled}
                    onPress={() =>
                      onAction('rm', [
                        tr('Удалить контейнер?', 'Delete container?'),
                        tr(
                          `${c.name} будет удалён безвозвратно. Образ и тома останутся.`,
                          `${c.name} will be permanently deleted. Its image and volumes stay.`,
                        ),
                      ])
                    }
                  />
                )}
              </>
            )}
            <Action
              icon={{ ios: 'text.alignleft', android: 'subject', web: 'subject' }}
              label={tr('Логи', 'Logs')}
              onPress={onLogs}
            />
            {onTerminal && (
              <Action
                icon={{ ios: 'terminal', android: 'terminal', web: 'terminal' }}
                label={tr('Терминал', 'Terminal')}
                onPress={onTerminal}
              />
            )}
            {onDetails && (
              <Action
                icon={{ ios: 'ellipsis.circle', android: 'more_horiz', web: 'more_horiz' }}
                label=""
                compact
                accessibilityLabel={tr(
                  'Подробнее: переменные, тома, команда',
                  'Details: variables, volumes, command',
                )}
                onPress={onDetails}
              />
            )}
          </View>
        </>
      )}
    </View>
  );
}

/** Live CPU / memory of a running container plus totals since its start. */
function Usage({
  stats,
  cores,
  hostMem,
}: {
  stats: ContainerStats;
  cores: number;
  hostMem: number;
}) {
  const theme = useTheme();
  const levelColor = useLevelColor();
  // docker counts 100% per core; show the share of the whole server like everywhere else.
  const cpu = stats.cpu / Math.max(1, cores);
  const history = stats.cpuHistory.map((v) => v / Math.max(1, cores));
  // Without a memory limit docker reports the host's RAM as the limit.
  const limited = hostMem > 0 && stats.memLimit > 0 && stats.memLimit < hostMem * 0.95;
  const memBase = limited ? stats.memLimit : hostMem || stats.memLimit;
  const mem = percent(stats.memUsed, memBase);

  return (
    <View style={[styles.usage, { backgroundColor: theme.backgroundSelected }]}>
      <View style={styles.usageRow}>
        <View style={styles.usageCol}>
          <View style={styles.usageHead}>
            <ThemedText style={styles.usageLabel}>CPU</ThemedText>
            <ThemedText style={[styles.usageValue, { color: levelColor(cpu) }]}>
              {formatNumber(cpu, cpu < 10 ? 1 : 0)}%
            </ThemedText>
          </View>
          <LineChart values={history} slots={24} height={26} color={levelColor(cpu)} />
        </View>
        <View style={styles.usageCol}>
          <View style={styles.usageHead}>
            <ThemedText style={styles.usageLabel}>{tr('Память', 'Memory')}</ThemedText>
            <ThemedText style={[styles.usageValue, { color: levelColor(mem) }]}>
              {formatBytes(stats.memUsed)}
            </ThemedText>
          </View>
          <View style={[styles.track, { backgroundColor: theme.backgroundElement }]}>
            <View
              style={[
                styles.fill,
                { width: `${Math.max(2, Math.min(100, mem))}%`, backgroundColor: levelColor(mem) },
              ]}
            />
          </View>
          <ThemedText style={[styles.usageNote, { color: theme.textSecondary }]} numberOfLines={1}>
            {Math.round(mem)}%{' '}
            {limited
              ? tr(`лимита ${formatBytes(memBase)}`, `of ${formatBytes(memBase)} limit`)
              : tr('памяти сервера', 'of server memory')}
          </ThemedText>
        </View>
      </View>
      <View style={styles.usageRow}>
        <MiniStat
          label={tr('Сеть с запуска', 'Network since start')}
          lines={[`↓ ${formatBytes(stats.netRx)}`, `↑ ${formatBytes(stats.netTx)}`]}
        />
        <MiniStat
          label={tr('Диск с запуска', 'Disk since start')}
          lines={[
            `${tr('чтение', 'read')} ${formatBytes(stats.blockRead)}`,
            `${tr('запись', 'write')} ${formatBytes(stats.blockWrite)}`,
          ]}
        />
        <MiniStat label={tr('Процессы', 'Processes')} lines={[String(stats.pids)]} narrow />
      </View>
    </View>
  );
}

/** Same box as Usage, while the first `docker stats` sample is on its way. */
function UsageSkeleton() {
  const theme = useTheme();
  return (
    <View style={[styles.usage, { backgroundColor: theme.backgroundSelected }]}>
      <View style={styles.usageRow}>
        <View style={styles.usageCol}>
          <View style={styles.usageHead}>
            <Skeleton width={32} height={12} style={styles.sk3} />
            <Skeleton width={40} height={14} style={styles.sk3} />
          </View>
          <Skeleton height={26} radius={4} />
        </View>
        <View style={styles.usageCol}>
          <View style={styles.usageHead}>
            <Skeleton width={52} height={12} style={styles.sk3} />
            <Skeleton width={56} height={14} style={styles.sk3} />
          </View>
          <Skeleton height={6} radius={3} style={styles.skTrack} />
          <Skeleton width="70%" height={10} style={styles.sk2} />
        </View>
      </View>
      <View style={styles.usageRow}>
        {[0, 1].map((i) => (
          <View key={i} style={styles.usageCol}>
            <Skeleton width="80%" height={10} style={styles.sk2} />
            <Skeleton width="55%" height={12} style={styles.sk2} />
            <Skeleton width="60%" height={12} style={styles.sk2} />
          </View>
        ))}
        <View style={styles.miniNarrow}>
          <Skeleton width="80%" height={10} style={styles.sk2} />
          <Skeleton width="40%" height={12} style={styles.sk2} />
        </View>
      </View>
    </View>
  );
}

function MiniStat({ label, lines, narrow }: { label: string; lines: string[]; narrow?: boolean }) {
  const theme = useTheme();
  return (
    <View style={narrow ? styles.miniNarrow : styles.usageCol}>
      <ThemedText style={[styles.usageNote, { color: theme.textSecondary }]} numberOfLines={1}>
        {label}
      </ThemedText>
      {lines.map((line) => (
        <ThemedText key={line} style={styles.miniValue} numberOfLines={1}>
          {line}
        </ThemedText>
      ))}
    </View>
  );
}

function Action({
  icon,
  label,
  tint,
  disabled,
  onPress,
  compact,
  accessibilityLabel,
}: {
  icon: SymbolViewProps['name'];
  label: string;
  compact?: boolean;
  accessibilityLabel?: string;
  tint?: string;
  disabled?: boolean;
  onPress: () => void;
}) {
  const theme = useTheme();
  const color = tint ?? theme.text;
  return (
    <Pressable
      disabled={disabled}
      onPress={onPress}
      accessibilityLabel={accessibilityLabel ?? label}
      style={({ pressed }) => [
        styles.action,
        compact && styles.actionCompact,
        { backgroundColor: theme.backgroundSelected },
        (pressed || disabled) && styles.dim,
      ]}>
      <SymbolView name={icon} size={compact ? 20 : 17} weight="semibold" tintColor={color} />
      {!compact && (
        <ThemedText
          style={[styles.actionText, { color }]}
          numberOfLines={1}
          adjustsFontSizeToFit
          minimumFontScale={0.8}>
          {label}
        </ThemedText>
      )}
    </Pressable>
  );
}

/** "user/app:backend-latest" → ["user/app", "backend-latest"]; registry ports aren't tags. */
function splitImage(image: string): [string, string | null] {
  const at = image.split('@')[0];
  const i = at.lastIndexOf(':');
  return i > at.lastIndexOf('/') && i > 0 ? [at.slice(0, i), at.slice(i + 1)] : [at, null];
}

const styles = StyleSheet.create({
  load: { alignItems: 'flex-end' },
  loadText: { fontSize: 15, lineHeight: 20, fontWeight: '600', fontVariant: ['tabular-nums'] },
  flex: { flex: 1 },
  nameRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  shrink: { flexShrink: 1 },
  card: {
    borderRadius: 16,
    paddingVertical: 10,
    paddingRight: 14,
    paddingLeft: 18,
    gap: 8,
    overflow: 'hidden',
  },
  accent: { position: 'absolute', left: 0, top: 0, bottom: 0, width: 4 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 40 },
  name: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  image: { fontSize: 13, lineHeight: 18, fontFamily: 'Menlo' },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: 999,
  },
  dot: { width: 7, height: 7, borderRadius: 4 },
  pillText: { fontSize: 13, lineHeight: 18, fontWeight: '600' },
  detail: { fontSize: 13, lineHeight: 18 },
  ports: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  port: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  portText: { fontSize: 12, lineHeight: 16, fontFamily: 'Menlo' },
  usage: { borderRadius: 12, padding: 10, gap: 10 },
  skTrack: { marginTop: 4 },
  // Bars sized to the text lines they stand for (line height minus the bar).
  sk2: { marginVertical: 2 },
  sk3: { marginVertical: 3 },
  usageRow: { flexDirection: 'row', gap: 12 },
  usageCol: { flex: 1, gap: 4 },
  usageHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline' },
  usageLabel: { fontSize: 13, lineHeight: 18, fontWeight: '600' },
  usageValue: { fontSize: 15, lineHeight: 20, fontWeight: '700', fontVariant: ['tabular-nums'] },
  usageNote: { fontSize: 11, lineHeight: 14 },
  track: { height: 6, borderRadius: 3, overflow: 'hidden', marginTop: 4 },
  fill: { height: '100%', borderRadius: 3 },
  miniNarrow: { gap: 2, alignItems: 'flex-end' },
  miniValue: { fontSize: 12, lineHeight: 16, fontWeight: '600', fontVariant: ['tabular-nums'] },
  divider: { height: StyleSheet.hairlineWidth, marginTop: 2 },
  actions: { flexDirection: 'row', gap: 6 },
  // Icon over the label: five buttons share the row, side by side "Рестарт" didn't fit.
  action: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3,
    height: 50,
    borderRadius: 10,
    paddingHorizontal: 2,
  },
  actionText: { fontSize: 12, lineHeight: 15, fontWeight: '600' },
  actionCompact: { flex: 0, width: 44, paddingHorizontal: 0 },
  dim: { opacity: 0.5 },
});
