import { useEffect, useRef } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  View,
} from 'react-native';

import { Button } from '@/components/button';
import { InfoRow, ListSection } from '@/components/grouped-list';
import { RowActions, type RowAction } from '@/components/row-actions';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { ALL_ORIENTATIONS, MaxContentWidth, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { tr } from '@/lib/i18n';
import { formatBytes } from '@/lib/metrics';
import { usePrivacy } from '@/lib/privacy';
import { ageText } from '@/lib/processes';
import {
  failureText,
  isSshService,
  parseServiceDetail,
  SERVICE_STATE,
  serviceDetailCommand,
  serviceKind,
  shortService,
  type Autostart,
  type Service,
  type ServiceAction,
  type ServiceInfo,
} from '@/lib/services';
import { useShellQuery } from '@/lib/shell-query';

export type ServiceAct = ServiceAction | 'boot-on' | 'boot-off';

/** One service: what it does, why it is down, its last messages and everything to do with it. */
export function ServiceSheet({
  serverId,
  service,
  info,
  autostart,
  detailed,
  busy,
  onAct,
  onGo,
  onClose,
}: {
  serverId: string;
  service: Service;
  info?: ServiceInfo;
  autostart?: Autostart;
  /** systemd: can tell ports, the reason of a failure and the log. */
  detailed: boolean;
  busy: boolean;
  onAct: (a: ServiceAct) => void;
  /** Opens another screen of this server (the sheet closes first). */
  onGo: (screen: string, params: Record<string, string>) => void;
  onClose: () => void;
}) {
  const theme = useTheme();
  const privacy = usePrivacy();
  const name = shortService(service.name);
  const q = useShellQuery(
    serverId,
    detailed ? serviceDetailCommand(service.name) : null,
    parseServiceDetail,
    { root: true },
  );
  // The state has changed (started, fell…): the details are about the previous one.
  const state = `${service.active}/${service.sub}/${busy}`;
  const seen = useRef(state);
  const refresh = q.refresh;
  useEffect(() => {
    if (seen.current === state) return;
    seen.current = state;
    if (!busy) refresh();
  }, [state, busy, refresh]);

  const d = q.data;
  // Not in the list of running ones: the details know better (sshd is another name of ssh).
  const s =
    service.active === 'inactive' && d?.state
      ? { ...service, active: d.state, sub: d.sub ?? '' }
      : service;
  const k = serviceKind(s);
  const on = k === 'running' || k === 'starting' || k === 'done';
  const ssh = isSshService(s.name);
  const masked = d?.unitFile === 'masked';
  const why = k === 'failed' && d ? failureText(d) : null;
  const color =
    k === 'running'
      ? theme.success
      : k === 'failed'
        ? theme.danger
        : k === 'starting'
          ? theme.warning
          : theme.textSecondary;
  const via = info?.via ?? [];
  const timer = via.find((x) => x.endsWith('.timer'));

  const more: RowAction[] = [];
  if (on && d?.canReload)
    more.push({
      icon: { ios: 'arrow.triangle.2.circlepath', android: 'sync', web: 'sync' },
      label: tr('Применить настройки', 'Reload settings'),
      onPress: () => onAct('reload'),
    });
  more.push({
    icon: { ios: 'doc.text', android: 'article', web: 'article' },
    label: tr('Весь журнал', 'Full log'),
    onPress: () => onGo('syslog', { unit: s.name }),
  });
  more.push({
    icon: { ios: 'bell', android: 'notifications', web: 'notifications' },
    label: tr('Уведомлять, если упадёт', 'Notify if it fails'),
    onPress: () => onGo('alerts', { service: s.name }),
  });
  if (detailed && s.active === 'failed')
    more.push({
      icon: { ios: 'checkmark.circle', android: 'check_circle', web: 'check_circle' },
      label: tr('Убрать из ошибок', 'Clear the failure'),
      onPress: () => onAct('reset-failed'),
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
            <ThemedText style={styles.title}>{name}</ThemedText>
            {!!s.description && s.description !== s.name && (
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                {s.description}
              </ThemedText>
            )}
          </View>
          <Pressable onPress={onClose} hitSlop={12} accessibilityRole="button">
            <ThemedText style={[styles.close, { color: theme.accent }]}>
              {tr('Готово', 'Done')}
            </ThemedText>
          </Pressable>
        </View>

        <View style={[styles.state, { backgroundColor: theme.backgroundElement }]}>
          <View style={[styles.dot, { backgroundColor: color }]} />
          <View style={styles.flex}>
            <ThemedText style={[styles.stateText, { color }]}>
              {SERVICE_STATE[k]}
              {k === 'running' && info?.age != null ? ` ${ageText(info.age)}` : ''}
            </ThemedText>
            {(why || k === 'done' || masked) && (
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                {masked
                  ? tr('Запуск запрещён (masked).', 'Starting it is forbidden (masked).')
                  : (why ??
                    tr(
                      'Сделал своё дело при запуске, постоянно работать не должен.',
                      'It did its job at start and isn’t meant to keep running.',
                    ))}
              </ThemedText>
            )}
          </View>
          {busy && <ActivityIndicator />}
        </View>

        {!masked && (
          <View style={styles.buttons}>
            {on ? (
              <>
                <View style={styles.flex}>
                  <Button
                    title={tr('Перезапустить', 'Restart')}
                    disabled={busy}
                    onPress={() => onAct('restart')}
                  />
                </View>
                {!ssh && (
                  <View style={styles.flex}>
                    <Button
                      title={tr('Остановить', 'Stop')}
                      variant="danger"
                      disabled={busy}
                      onPress={() => onAct('stop')}
                    />
                  </View>
                )}
              </>
            ) : (
              <View style={styles.flex}>
                <Button
                  title={tr('Запустить', 'Start')}
                  disabled={busy}
                  onPress={() => onAct('start')}
                />
              </View>
            )}
          </View>
        )}
        {ssh && (
          <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
            {tr(
              'Через SSH приложение подключается к серверу, поэтому остановить его и выключить автозапуск здесь нельзя.',
              'The app connects over SSH, so it can’t be stopped or kept from starting at boot here.',
            )}
          </ThemedText>
        )}
        <RowActions actions={more} disabled={busy} />

        <ListSection plain>
          {(autostart === 'on' || autostart === 'off') && (
            <View key="boot" style={styles.boot}>
              <View style={styles.flex}>
                <ThemedText style={styles.label}>
                  {tr('Запускать вместе с сервером', 'Start with the server')}
                </ThemedText>
                {autostart === 'off' && k === 'running' && (
                  <ThemedText style={[styles.small, { color: theme.warning }]}>
                    {tr(
                      'После перезагрузки сам не запустится',
                      'It won’t start by itself after a reboot',
                    )}
                  </ThemedText>
                )}
              </View>
              <Switch
                style={styles.switch}
                value={autostart === 'on'}
                disabled={busy || ssh}
                onValueChange={(v) => onAct(v ? 'boot-on' : 'boot-off')}
              />
            </View>
          )}
          {autostart === 'fixed' && (
            <InfoRow
              key="via"
              label={tr('Запускается', 'Started')}
              value={
                timer
                  ? tr('по расписанию', 'on a schedule')
                  : via.length
                    ? tr('сам, при обращении', 'by itself, on demand')
                    : tr('системой', 'by the system')
              }
            />
          )}
          {!!info?.memory && (
            <InfoRow key="mem" label={tr('Память', 'Memory')} value={formatBytes(info.memory)} />
          )}
          {d && d.ports.length > 0 && (
            <InfoRow
              key="ports"
              label={tr('Порты', 'Ports')}
              value={d.ports.slice(0, 6).join(', ') + (d.ports.length > 6 ? '…' : '')}
            />
          )}
          {!!d?.restarts && (
            <InfoRow
              key="nr"
              label={tr('Перезапусков после падений', 'Restarts after failures')}
              value={String(d.restarts)}
            />
          )}
          {on && d?.pid && <InfoRow key="pid" label="PID" value={String(d.pid)} />}
          {d?.file && <InfoRow key="file" label={tr('Файл', 'File')} value={d.file} />}
        </ListSection>

        {detailed && q.loading && !d && <ActivityIndicator />}
        {detailed && <ErrorText error={q.error && privacy.text(q.error.message)} />}
        {d && (
          <ListSection plain header={tr('Последние сообщения', 'Last messages')}>
            <ThemedText
              type="code"
              selectable
              style={[styles.log, !d.log.length && { color: theme.textSecondary }]}>
              {d.log.length
                ? privacy.text(d.log.join('\n'))
                : tr('В журнале пусто', 'Nothing in the log')}
            </ThemedText>
          </ListSection>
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
  state: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    borderRadius: 16,
    padding: 16,
  },
  stateText: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  dot: { width: 10, height: 10, borderRadius: 5 },
  buttons: { flexDirection: 'row', gap: 10 },
  boot: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 8,
    minHeight: 48,
  },
  label: { fontSize: 17, lineHeight: 22 },
  switch: { alignSelf: 'center' },
  log: { fontSize: 12, lineHeight: 17, padding: 14 },
});
