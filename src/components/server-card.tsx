import * as Haptics from 'expo-haptics';
import { SymbolView } from 'expo-symbols';
import { router } from 'expo-router';
import { Alert, Platform, Pressable, StyleSheet, View } from 'react-native';

import { useLevelColor } from '@/components/metric-bar';
import { useMuteLabel } from '@/components/maintenance';
import { Ring } from '@/components/ring';
import { LineChart } from '@/components/line-chart';
import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { useRebooting } from '@/lib/reboot-state';
import {
  ActivityLine,
  OutcomeLine,
  jobOutcome,
  useServerActivity,
} from '@/components/activity-line';
import { agentOutdated, useLatestAgentVersion } from '@/lib/agent-update';
import { formatCores, formatNumber } from '@/lib/format';
import { formatUptime, percent } from '@/lib/metrics';
import { useServerMonitor, type ConnectionStatus } from '@/lib/monitor';
import { deleteSecret } from '@/lib/secrets';
import { removeServer, updateServer, type Server } from '@/lib/servers';
import { useSettings } from '@/lib/settings';
import { usePrivacy } from '@/lib/privacy';
import { tr } from '@/lib/i18n';
import { selectServer, useSelectedServer, useWideLayout } from '@/lib/wide-layout';

export function ServerCard({
  server,
  selecting,
  selected,
  onToggleSelect,
  onStartSelect,
}: {
  server: Server;
  /** Bulk selection mode: tapping selects instead of opening. */
  selecting?: boolean;
  selected?: boolean;
  onToggleSelect?: () => void;
  /** "Выбрать" in the long-press menu. */
  onStartSelect?: () => void;
}) {
  const theme = useTheme();
  const wide = useWideLayout();
  const current = useSelectedServer() === server.id;
  const levelColor = useLevelColor();
  const { refreshSeconds } = useSettings();
  const privacy = usePrivacy();
  const latestAgent = useLatestAgentVersion();
  const {
    status,
    metrics: m,
    error,
    latency,
    cpuHistory,
  } = useServerMonitor(server.id, refreshSeconds * 1000);
  const rebooting = useRebooting(server.id);
  const muteLabel = useMuteLabel(server);
  const activity = useServerActivity(server.id, status === 'online' ? m?.job : undefined);
  const outcome = status === 'online' && !activity ? jobOutcome(m) : null;

  const cpu = m && status === 'online' ? m.cpu.usage : null;
  const ram = m && status === 'online' ? percent(m.memory.used, m.memory.total) : null;
  const disk = m?.disk && status === 'online' ? percent(m.disk.used, m.disk.total) : null;
  const worst = Math.max(cpu ?? 0, ram ?? 0, disk ?? 0);
  const accent = rebooting
    ? theme.warning
    : status === 'offline'
      ? theme.danger
      : status === 'connecting'
        ? theme.textSecondary
        : levelColor(worst);

  const open = () =>
    wide
      ? selectServer(server.id)
      : router.push({ pathname: '/server/[id]', params: { id: server.id } });

  const menu = () => {
    if (Platform.OS === 'web') return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    Alert.alert(server.name, privacy.address(server), [
      { text: tr('Открыть', 'Open'), onPress: open },
      ...(onStartSelect
        ? [{ text: tr('Выбрать несколько', 'Select multiple'), onPress: onStartSelect }]
        : []),
      {
        text: tr('Изменить', 'Edit'),
        onPress: () => router.push({ pathname: '/add-server', params: { id: server.id } }),
      },
      {
        text: server.pinned ? tr('Открепить', 'Unpin') : tr('Закрепить сверху', 'Pin to top'),
        onPress: () => updateServer(server.id, { pinned: server.pinned ? undefined : true }),
      },
      {
        text: tr('Заметки и группы', 'Notes & groups'),
        onPress: () => router.push({ pathname: '/server/[id]/notes', params: { id: server.id } }),
      },
      { text: tr('Изменить порядок', 'Reorder'), onPress: () => router.push('/reorder') },
      {
        text: tr('Удалить', 'Delete'),
        style: 'destructive',
        onPress: () => {
          removeServer(server.id);
          deleteSecret(server.id).catch(() => {});
        },
      },
      { text: tr('Отмена', 'Cancel'), style: 'cancel' },
    ]);
  };

  return (
    <Pressable
      onPress={
        selecting
          ? () => {
              if (Platform.OS !== 'web') Haptics.selectionAsync();
              onToggleSelect?.();
            }
          : open
      }
      onLongPress={selecting ? undefined : menu}
      style={({ pressed }) => [styles.pressable, pressed && styles.pressed]}>
      <View
        style={[
          styles.card,
          { backgroundColor: theme.backgroundElement },
          (selecting || wide) && {
            borderWidth: 2,
            borderColor: (selecting ? selected : current) ? theme.accent : 'transparent',
          },
        ]}>
        <View style={[styles.accent, { backgroundColor: accent }]} />

        <View style={styles.header}>
          {selecting && (
            <SymbolView
              name={
                selected
                  ? { ios: 'checkmark.circle.fill', android: 'check_circle', web: 'check_circle' }
                  : {
                      ios: 'circle',
                      android: 'radio_button_unchecked',
                      web: 'radio_button_unchecked',
                    }
              }
              size={24}
              tintColor={selected ? theme.accent : theme.border}
            />
          )}
          <View style={styles.titleBlock}>
            <View style={styles.nameRow}>
              <ThemedText style={[styles.name, styles.shrink]} numberOfLines={1}>
                {server.name}
              </ThemedText>
              {server.pinned && (
                <SymbolView
                  name={{ ios: 'pin.fill', android: 'push_pin', web: 'push_pin' }}
                  size={12}
                  tintColor={theme.textSecondary}
                />
              )}
              {agentOutdated(m?.agentVersion, latestAgent) && (
                <SymbolView
                  name={{
                    ios: 'arrow.down.circle.fill',
                    android: 'system_update',
                    web: 'system_update',
                  }}
                  size={14}
                  tintColor={theme.accent}
                />
              )}
              {m?.rebootRequired && (
                <SymbolView
                  name={{
                    ios: 'arrow.clockwise.circle.fill',
                    android: 'restart_alt',
                    web: 'restart_alt',
                  }}
                  size={14}
                  tintColor={theme.warning}
                />
              )}
              {muteLabel && (
                <SymbolView
                  name={{
                    ios: 'bell.slash.fill',
                    android: 'notifications_off',
                    web: 'notifications_off',
                  }}
                  size={13}
                  tintColor={server.alertsMuted ? theme.textSecondary : theme.warning}
                />
              )}
              {!!server.mutedUntil && !server.alertsMuted && muteLabel && (
                <ThemedText type="small" style={{ color: theme.warning }} numberOfLines={1}>
                  {muteLabel.replace(tr('тишина ', 'muted '), '')}
                </ThemedText>
              )}
            </View>
            <ThemedText type="code" themeColor="textSecondary" numberOfLines={1}>
              {privacy.address(server)}
              {m && status === 'online' ? `  ·  ${formatUptime(m.uptime)}` : ''}
            </ThemedText>
          </View>
          <StatusPill status={status} latency={latency} rebooting={!!rebooting} />
        </View>

        {!rebooting && activity && (
          <ActivityLine
            text={activity}
            onPress={m?.job ? () => router.push(`/server/${server.id}/updates`) : undefined}
          />
        )}
        {!rebooting && outcome && (
          <OutcomeLine
            outcome={outcome}
            onPress={
              outcome.kind === 'failed'
                ? () => router.push(`/server/${server.id}/updates`)
                : outcome.kind === 'reboot'
                  ? () => router.push(`/server/${server.id}`)
                  : undefined
            }
          />
        )}

        {rebooting ? (
          <View style={[styles.errorBox, { backgroundColor: theme.backgroundSelected }]}>
            <ThemedText type="small" style={{ color: theme.warning }} numberOfLines={2}>
              {rebooting}
            </ThemedText>
            <ThemedText type="small" themeColor="textSecondary">
              {tr(
                'Данные обновятся сами, когда сервер вернётся',
                'Data will refresh once the server is back',
              )}
            </ThemedText>
          </View>
        ) : server.poweredOffAt && status === 'offline' ? (
          <View style={[styles.errorBox, { backgroundColor: theme.backgroundSelected }]}>
            <ThemedText type="smallBold" themeColor="textSecondary">
              {tr('Выключен с телефона', 'Powered off from the phone')}
            </ThemedText>
            <ThemedText type="small" themeColor="textSecondary">
              {tr(
                'Включите его в панели хостинга — данные появятся сами',
                'Turn it on in your hosting panel — data will appear on its own',
              )}
            </ThemedText>
          </View>
        ) : server.hostKeyMismatch ? (
          <Pressable
            onPress={() => router.push(`/server/${server.id}/host-key`)}
            style={({ pressed }) => [
              styles.errorBox,
              { backgroundColor: theme.backgroundSelected },
              pressed && { opacity: 0.7 },
            ]}>
            <ThemedText type="smallBold" style={{ color: theme.danger }}>
              {tr('Ключ сервера изменился', 'Server key changed')}
            </ThemedText>
            <ThemedText type="small" themeColor="textSecondary">
              {tr(
                'Приложение не подключается, пока вы не проверите. Нажмите, чтобы разобраться',
                "The app won't connect until you check it. Tap to review",
              )}
            </ThemedText>
          </Pressable>
        ) : status === 'offline' ? (
          <View style={[styles.errorBox, { backgroundColor: theme.backgroundSelected }]}>
            <ThemedText type="small" style={{ color: theme.danger }} numberOfLines={2}>
              {error ? privacy.text(error) : tr('Нет связи', 'Offline')}
            </ThemedText>
            <ThemedText type="small" themeColor="textSecondary">
              {tr('Повторное подключение идёт автоматически', 'Reconnecting automatically')}
            </ThemedText>
          </View>
        ) : (
          <>
            <View style={styles.rings}>
              <Ring label="CPU" value={cpu} color={levelColor(cpu ?? 0)} />
              <Ring label="RAM" value={ram} color={levelColor(ram ?? 0)} />
              <Ring label={tr('Диск', 'Disk')} value={disk} color={levelColor(disk ?? 0)} />
              <View style={styles.loadBox}>
                <ThemedText type="small" themeColor="textSecondary" style={styles.caption}>
                  {tr('Нагрузка', 'Load')}
                </ThemedText>
                <ThemedText type="smallBold" style={styles.tabular}>
                  {m && status === 'online' ? formatNumber(m.load[0], 2) : '—'}
                </ThemedText>
                <ThemedText type="small" themeColor="textSecondary" style={styles.caption}>
                  {m ? formatCores(m.cpu.cores) : ' '}
                </ThemedText>
              </View>
            </View>
            <LineChart values={cpuHistory} slots={30} height={36} color={levelColor(cpu ?? 0)} />
          </>
        )}
      </View>
    </Pressable>
  );
}

function StatusPill({
  status,
  latency,
  rebooting,
}: {
  status: ConnectionStatus;
  latency: number | null;
  rebooting: boolean;
}) {
  const theme = useTheme();
  const color = rebooting
    ? theme.warning
    : status === 'online'
      ? theme.success
      : status === 'offline'
        ? theme.danger
        : theme.textSecondary;
  const text = rebooting
    ? tr('перезагрузка', 'rebooting')
    : status === 'online'
      ? latency != null
        ? tr(`${latency} мс`, `${latency} ms`)
        : tr('онлайн', 'online')
      : status === 'offline'
        ? tr('офлайн', 'offline')
        : tr('подключение', 'connecting');
  return (
    <View style={[styles.pill, { backgroundColor: theme.backgroundSelected }]}>
      <View style={[styles.dot, { backgroundColor: color }]} />
      <ThemedText type="small" style={[styles.pillText, { color }]}>
        {text}
      </ThemedText>
    </View>
  );
}

const styles = StyleSheet.create({
  pressable: { borderRadius: 20 },
  pressed: { opacity: 0.85, transform: [{ scale: 0.985 }] },
  card: {
    borderRadius: 20,
    padding: Spacing.three,
    paddingLeft: Spacing.three + 4,
    gap: Spacing.three,
    overflow: 'hidden',
  },
  accent: { position: 'absolute', left: 0, top: 0, bottom: 0, width: 4 },
  header: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  titleBlock: { flex: 1, gap: 2 },
  name: { fontSize: 17, lineHeight: 22, fontWeight: '700' },
  nameRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  shrink: { flexShrink: 1 },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
  },
  dot: { width: 7, height: 7, borderRadius: 4 },
  pillText: { fontSize: 12, lineHeight: 16, fontWeight: '600', fontVariant: ['tabular-nums'] },
  rings: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  loadBox: { alignItems: 'center', minWidth: 56, gap: 2 },
  caption: { fontSize: 12, lineHeight: 16 },
  tabular: { fontVariant: ['tabular-nums'], fontSize: 18, lineHeight: 24 },
  errorBox: { borderRadius: 12, padding: Spacing.two + 4, gap: 2 },
});
