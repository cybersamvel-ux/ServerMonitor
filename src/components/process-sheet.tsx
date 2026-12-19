import * as Clipboard from 'expo-clipboard';
import { useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { InfoRow, ListSection } from '@/components/grouped-list';
import { RowActions, type RowAction } from '@/components/row-actions';
import { ThemedText } from '@/components/themed-text';
import { ALL_ORIENTATIONS, MaxContentWidth, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { tr } from '@/lib/i18n';
import { formatBytes } from '@/lib/metrics';
import { isWindows, type ServerPlatform } from '@/lib/platform';
import { usePrivacy } from '@/lib/privacy';
import {
  ageText,
  detailCommand,
  parseDetail,
  procTitle,
  protectedReason,
  safeArgs,
  stateText,
  type Proc,
  type ProcList,
} from '@/lib/processes';
import { useShellQuery } from '@/lib/shell-query';

export type ProcActions = {
  end: (p: Proc, force: boolean) => void;
  restart: (p: Proc) => void;
  /** Opens another screen of this server; the sheet closes first. */
  go: (path: string, params: Record<string, string>) => void;
};

/** Everything about one process. Numbers stay live while the list behind it updates. */
export function ProcessSheet({
  serverId,
  first,
  data,
  platform,
  busy,
  actions,
  onShow,
  onClose,
}: {
  serverId: string;
  /** As it was when tapped: stays shown after the process has ended. */
  first: Proc;
  data: ProcList;
  platform?: ServerPlatform;
  busy: boolean;
  actions: ProcActions;
  onShow: (p: Proc) => void;
  onClose: () => void;
}) {
  const theme = useTheme();
  const privacy = usePrivacy();
  const [copied, setCopied] = useState(false);
  const win = isWindows(platform);
  const linux = !win && platform?.family !== 'freebsd';
  const detail = useShellQuery(serverId, linux ? detailCommand(first.pid) : null, parseDetail, {
    root: true,
  });

  const now = data.procs.find((x) => x.pid === first.pid && x.name === first.name);
  const p = now ?? first;
  const parent = data.procs.find((x) => x.pid === p.ppid);
  const children = data.procs.filter((x) => x.ppid === p.pid);
  const blocked = protectedReason(p, platform);
  const state = stateText(p.state);
  const d = detail.data;
  const args = d?.args || p.args;
  const share = p.cpu / data.cores;

  const links: RowAction[] = [];
  if (p.unit && !win) {
    links.push({
      icon: { ios: 'arrow.clockwise', android: 'refresh', web: 'refresh' },
      label: tr('Перезапустить сервис', 'Restart the service'),
      onPress: () => actions.restart(p),
    });
    if (/\.service$/.test(p.unit))
      links.push({
        icon: { ios: 'doc.text', android: 'article', web: 'article' },
        label: tr('Журнал сервиса', 'Service log'),
        onPress: () => actions.go('syslog', { unit: p.unit! }),
      });
  } else if (p.unit)
    links.push({
      icon: { ios: 'arrow.clockwise', android: 'refresh', web: 'refresh' },
      label: tr('Перезапустить сервис', 'Restart the service'),
      onPress: () => actions.restart(p),
    });
  if (p.cid)
    links.push({
      icon: { ios: 'shippingbox', android: 'inventory_2', web: 'inventory_2' },
      label: tr('Открыть контейнер', 'Open the container'),
      onPress: () => actions.go('container', { cid: p.cid! }),
    });

  return (
    <Modal
      visible
      animationType="slide"
      presentationStyle="pageSheet"
      supportedOrientations={ALL_ORIENTATIONS}
      onRequestClose={onClose}>
      <ScrollView
        style={{ backgroundColor: theme.background }}
        contentContainerStyle={styles.content}>
        <View style={styles.head}>
          <View style={styles.flex}>
            <ThemedText style={styles.title}>{procTitle(p)}</ThemedText>
            <ThemedText
              style={[
                styles.small,
                { color: !now ? theme.warning : state ? theme.warning : theme.textSecondary },
              ]}>
              {!now
                ? tr('Процесс уже завершился', 'The process has ended')
                : (state ?? tr(`Работает ${ageText(p.age)}`, `Running for ${ageText(p.age)}`))}
            </ThemedText>
          </View>
          <Pressable onPress={onClose} hitSlop={12} accessibilityRole="button">
            <ThemedText style={[styles.close, { color: theme.accent }]}>
              {tr('Готово', 'Done')}
            </ThemedText>
          </Pressable>
        </View>

        <View style={[styles.stats, { backgroundColor: theme.backgroundElement }]}>
          <View style={styles.stat}>
            <ThemedText style={styles.big}>{`${share.toFixed(share < 10 ? 1 : 0)}%`}</ThemedText>
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              {data.cores > 1
                ? tr(`CPU, ${Math.round(p.cpu)}% ядра`, `CPU, ${Math.round(p.cpu)}% of a core`)
                : 'CPU'}
            </ThemedText>
          </View>
          <View style={styles.stat}>
            <ThemedText style={styles.big}>{formatBytes(p.rss)}</ThemedText>
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              {tr(`память, ${p.memPct.toFixed(1)}%`, `memory, ${p.memPct.toFixed(1)}%`)}
            </ThemedText>
          </View>
        </View>

        {now && links.length > 0 && <RowActions actions={links} disabled={busy} />}

        <ListSection plain>
          {p.container && (
            <InfoRow key="c" label={tr('Контейнер', 'Container')} value={p.container} />
          )}
          {p.unit && <InfoRow key="u" label={tr('Сервис', 'Service')} value={p.unit} />}
          <InfoRow
            key="user"
            label={tr('Пользователь', 'User')}
            value={p.user || tr('неизвестен', 'unknown')}
          />
          <InfoRow key="pid" label="PID" value={String(p.pid)} />
          {d && d.ports.length > 0 && (
            <InfoRow key="ports" label={tr('Порты', 'Ports')} value={d.ports.join(', ')} />
          )}
          {d?.cwd && d.cwd !== '/' && (
            <InfoRow key="cwd" label={tr('Папка', 'Folder')} value={d.cwd} />
          )}
          {parent && parent.pid > 1 && (
            <Pressable
              key="parent"
              accessibilityRole="button"
              onPress={() => onShow(parent)}
              style={({ pressed }) => pressed && { backgroundColor: theme.backgroundSelected }}>
              <View pointerEvents="none">
                <InfoRow label={tr('Запущен из', 'Started by')} value={`${procTitle(parent)}  ›`} />
              </View>
            </Pressable>
          )}
        </ListSection>

        {children.length > 0 && (
          <ListSection
            plain
            header={tr(`Его процессы · ${children.length}`, `Its processes · ${children.length}`)}>
            {children.slice(0, 12).map((c) => (
              <Pressable
                key={c.pid}
                accessibilityRole="button"
                onPress={() => onShow(c)}
                style={({ pressed }) => pressed && { backgroundColor: theme.backgroundSelected }}>
                <View pointerEvents="none">
                  <InfoRow
                    label={procTitle(c)}
                    value={`${(c.cpu / data.cores).toFixed(1)}% · ${formatBytes(c.rss)}  ›`}
                  />
                </View>
              </Pressable>
            ))}
          </ListSection>
        )}

        <ListSection
          plain
          header={tr('Команда', 'Command')}
          headerRight={
            <Pressable
              hitSlop={10}
              accessibilityRole="button"
              onPress={() => {
                void Clipboard.setStringAsync(args).then(() => setCopied(true));
              }}>
              <ThemedText style={[styles.small, { color: theme.accent }]}>
                {copied ? tr('Скопировано', 'Copied') : tr('Скопировать', 'Copy')}
              </ThemedText>
            </Pressable>
          }>
          <ThemedText type="code" style={styles.code} selectable>
            {privacy.text(safeArgs(args))}
          </ThemedText>
        </ListSection>

        {busy ? (
          <ActivityIndicator style={styles.busy} />
        ) : !now ? null : blocked ? (
          <ThemedText style={[styles.small, { color: theme.textSecondary }]}>{blocked}</ThemedText>
        ) : (
          <View style={styles.buttons}>
            {!win && (
              <Button
                title={tr('Завершить', 'End')}
                variant="secondary"
                onPress={() => actions.end(p, false)}
              />
            )}
            <Button
              title={win ? tr('Завершить', 'End') : tr('Остановить принудительно', 'Force stop')}
              variant="danger"
              onPress={() => actions.end(p, true)}
            />
          </View>
        )}
      </ScrollView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: {
    padding: Spacing.three,
    paddingTop: 20,
    paddingBottom: 40,
    gap: 16,
    width: '100%',
    maxWidth: MaxContentWidth,
    alignSelf: 'center',
  },
  head: { flexDirection: 'row', alignItems: 'flex-start', gap: 12 },
  title: { fontSize: 22, lineHeight: 28, fontWeight: '700' },
  close: { fontSize: 17, lineHeight: 28, fontWeight: '600' },
  small: { fontSize: 13, lineHeight: 18 },
  stats: { flexDirection: 'row', borderRadius: 16, padding: 16 },
  stat: { flex: 1, alignItems: 'center', gap: 2 },
  big: { fontSize: 24, lineHeight: 30, fontWeight: '700', fontVariant: ['tabular-nums'] },
  code: { fontSize: 13, lineHeight: 19, padding: 16 },
  buttons: { gap: 10 },
  busy: { marginVertical: 12 },
});
