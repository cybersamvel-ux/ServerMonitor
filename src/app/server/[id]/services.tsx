import { router, useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import { ActivityIndicator, Alert, Pressable, StyleSheet, TextInput, View } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { SegmentedControl } from '@/components/segmented-control';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { useAgentAction } from '@/hooks/use-agent-action';
import { useAgentQuery } from '@/lib/agent';
import { pl, tr } from '@/lib/i18n';
import { useServerPlatform } from '@/lib/platform';
import {
  SERVICE_STATE as KIND_LABEL,
  isSystemService,
  serviceKind as kindOf,
  shortService as short,
  type Service,
  type ServiceKind as Kind,
} from '@/lib/services';

type Filter = 'all' | 'running' | 'stopped' | 'failed';

const SSH_NOTE = tr(
  'Через SSH приложение подключается к серверу. После остановки подключиться не получится, пока сервис не запустят с консоли хостинга.',
  'The app connects to the server over SSH. Once it is stopped, you cannot connect until the service is started from the hosting console.',
);
const DOCKER_NOTE = tr(
  'Остановятся все контейнеры на сервере.',
  'All containers on the server will stop.',
);

/** Services whose stop cuts the app off or takes a lot down with it. */
const CRITICAL: Record<string, string> = {
  ssh: SSH_NOTE,
  sshd: SSH_NOTE,
  smagent: tr(
    'Это агент приложения: перестанут работать алерты и управление сервером.',
    'This is the app agent: alerts and server management will stop working.',
  ),
  docker: DOCKER_NOTE,
  containerd: DOCKER_NOTE,
  'com.docker.service': DOCKER_NOTE,
};

/** OpenRC and FreeBSD give no description: the name stands in. */
const describe = (s: Service) => s.description || short(s.name);

export default function ServicesScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const q = useAgentQuery<Service[]>(id, ['services'], { pollMs: 15_000 });
  const platform = useServerPlatform(id);
  const systemd = !platform || platform.init === 'systemd';
  const { run, busy } = useAgentAction(id);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [showSystem, setShowSystem] = useState(false);

  const color = (k: Kind) =>
    k === 'running'
      ? theme.success
      : k === 'failed'
        ? theme.danger
        : k === 'starting'
          ? theme.warning
          : theme.textSecondary;

  const all = (q.data ?? []).map((s) => ({
    s,
    k: kindOf(s),
    system: isSystemService(s.name, platform),
  }));
  const failed = all.filter((x) => x.k === 'failed');
  const running = all.filter((x) => x.k === 'running');
  const needle = query.trim().toLowerCase();
  const matches = all.filter(
    (x) =>
      (!needle ||
        x.s.name.toLowerCase().includes(needle) ||
        x.s.description.toLowerCase().includes(needle)) &&
      (filter === 'all' ||
        (filter === 'running' && (x.k === 'running' || x.k === 'starting')) ||
        (filter === 'stopped' && (x.k === 'stopped' || x.k === 'done')) ||
        (filter === 'failed' && x.k === 'failed')),
  );
  // Failed system services still matter: never hide them.
  const shown = matches
    .filter((x) => showSystem || needle || !x.system || x.k === 'failed')
    .sort(
      (a, b) =>
        Number(b.k === 'failed') - Number(a.k === 'failed') || a.s.name.localeCompare(b.s.name),
    );
  const hidden = matches.length - shown.length;

  const act = async (s: Service, action: 'start' | 'stop' | 'restart') => {
    const name = short(s.name);
    const critical = CRITICAL[name];
    const confirm: [string, string] | undefined =
      action === 'start'
        ? undefined
        : [
            action === 'stop'
              ? tr(`Остановить ${name}?`, `Stop ${name}?`)
              : tr(`Перезапустить ${name}?`, `Restart ${name}?`),
            critical && action === 'stop'
              ? critical
              : action === 'stop'
                ? tr(
                    `${describe(s)}. Сервис не запустится сам до перезагрузки сервера.`,
                    `${describe(s)}. The service will not start by itself until the server reboots.`,
                  )
                : tr(
                    `${describe(s)}. Сервис будет недоступен несколько секунд.`,
                    `${describe(s)}. The service will be unavailable for a few seconds.`,
                  ),
          ];
    await run(['service', 'action', action, s.name], { confirm, onDone: q.refresh });
  };

  const open = (s: Service, k: Kind) => {
    const buttons: { text: string; style?: 'cancel' | 'destructive'; onPress?: () => void }[] = [];
    if (k === 'running' || k === 'starting' || k === 'done') {
      buttons.push({ text: tr('Перезапустить', 'Restart'), onPress: () => act(s, 'restart') });
      buttons.push({
        text: tr('Остановить', 'Stop'),
        style: 'destructive',
        onPress: () => act(s, 'stop'),
      });
    } else {
      buttons.push({ text: tr('Запустить', 'Start'), onPress: () => act(s, 'start') });
      if (k === 'failed')
        buttons.push({ text: tr('Перезапустить', 'Restart'), onPress: () => act(s, 'restart') });
    }
    // journalctl -u with systemd; the service's own log or the system log elsewhere; Windows event logs.
    buttons.push({
      text: tr('Журнал', 'Log'),
      onPress: () => router.push({ pathname: '/server/[id]/syslog', params: { id, unit: s.name } }),
    });
    buttons.push({
      text: tr('Уведомлять, если упадёт', 'Notify if it fails'),
      onPress: () =>
        router.push({ pathname: '/server/[id]/alerts', params: { id, service: s.name } }),
    });
    buttons.push({ text: tr('Отмена', 'Cancel'), style: 'cancel' });
    Alert.alert(
      short(s.name),
      `${describe(s)}\n${tr('Состояние', 'State')}: ${KIND_LABEL[k]} (${s.active}/${s.sub})`,
      buttons,
    );
  };

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <ErrorText error={q.error} />
      {q.loading && !q.data && <ActivityIndicator style={styles.loader} />}

      {q.data && (
        <>
          {/* Summary */}
          <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
            <View style={[styles.icon, { backgroundColor: '#8E8E93' }]}>
              <SymbolView
                name={{ ios: 'gearshape.2.fill', android: 'settings', web: 'settings' }}
                size={20}
                tintColor="#fff"
              />
            </View>
            <View style={styles.flex}>
              <ThemedText style={styles.title}>
                {all.length}{' '}
                {pl(all.length, 'сервис', 'сервиса', 'сервисов', 'service', 'services')}
              </ThemedText>
              <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                {running.length}{' '}
                {pl(running.length, 'работает', 'работают', 'работают', 'running', 'running')}
                {failed.length === 0 ? tr(' · ошибок нет', ' · no failures') : ''}
              </ThemedText>
            </View>
            {failed.length > 0 && (
              <Pressable
                onPress={() => setFilter('failed')}
                style={[styles.failPill, { backgroundColor: theme.danger }]}>
                <ThemedText style={styles.failText}>
                  {failed.length}{' '}
                  {pl(failed.length, 'ошибка', 'ошибки', 'ошибок', 'failed', 'failed')}
                </ThemedText>
              </Pressable>
            )}
          </View>

          {/* Search + filter */}
          <View style={[styles.search, { backgroundColor: theme.backgroundElement }]}>
            <SymbolView
              name={{ ios: 'magnifyingglass', android: 'search', web: 'search' }}
              size={15}
              tintColor={theme.textSecondary}
            />
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder={tr('Имя или описание', 'Name or description')}
              placeholderTextColor={theme.textSecondary}
              autoCapitalize="none"
              autoCorrect={false}
              clearButtonMode="while-editing"
              style={[styles.searchInput, { color: theme.text }]}
            />
          </View>
          <SegmentedControl
            value={filter}
            onChange={setFilter}
            options={[
              { value: 'all', label: tr('Все', 'All') },
              { value: 'running', label: tr('Работают', 'Running') },
              { value: 'stopped', label: tr('Стоят', 'Stopped') },
              {
                value: 'failed',
                label: `${tr('Ошибки', 'Failed')}${failed.length ? ` · ${failed.length}` : ''}`,
                color: failed.length ? theme.danger : undefined,
              },
            ]}
          />

          <ListSection
            plain
            footer={tr(
              'Нажмите на сервис, чтобы запустить, остановить или перезапустить его.',
              'Tap a service to start, stop or restart it.',
            )}>
            {shown.length === 0 ? (
              <View style={styles.row}>
                <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                  {filter === 'failed'
                    ? tr('Упавших сервисов нет', 'No failed services')
                    : tr('Ничего не найдено', 'Nothing found')}
                </ThemedText>
              </View>
            ) : (
              shown.map(({ s, k }) => {
                const c = color(k);
                const working = !!busy?.includes(s.name);
                return (
                  <Pressable
                    key={s.name}
                    disabled={!!busy}
                    onPress={() => open(s, k)}
                    style={({ pressed }) => [
                      styles.row,
                      pressed && { backgroundColor: theme.backgroundSelected },
                    ]}>
                    <View style={[styles.dot, { backgroundColor: c }]} />
                    <View style={styles.flex}>
                      <ThemedText style={styles.name} numberOfLines={1}>
                        {short(s.name)}
                      </ThemedText>
                      <ThemedText
                        style={[styles.sub, { color: theme.textSecondary }]}
                        numberOfLines={1}>
                        {s.description || ' '}
                      </ThemedText>
                    </View>
                    {working ? (
                      <ActivityIndicator />
                    ) : (
                      <ThemedText style={[styles.state, { color: c }]}>{KIND_LABEL[k]}</ThemedText>
                    )}
                  </Pressable>
                );
              })
            )}
          </ListSection>

          {(hidden > 0 || showSystem) && !needle && (
            <Pressable
              onPress={() => setShowSystem((v) => !v)}
              style={({ pressed }) => [styles.toggle, pressed && { opacity: 0.6 }]}>
              <ThemedText style={[styles.sub, { color: theme.accent }]}>
                {showSystem
                  ? tr('Скрыть системные сервисы', 'Hide system services')
                  : tr(
                      `Показать системные: ещё ${hidden} ${pl(hidden, 'сервис', 'сервиса', 'сервисов', '', '')}`,
                      `Show system services: ${hidden} more`,
                    )}
              </ThemedText>
            </Pressable>
          )}
          {platform?.family !== 'windows' && (
            <ListSection
              footer={
                systemd
                  ? tr(
                      'Сервисы, которые запускаются по расписанию, а не работают постоянно.',
                      'Services that start on a schedule instead of running all the time.',
                    )
                  : tr('Задачи, которые запускаются по расписанию.', 'Jobs that run on a schedule.')
              }>
              <ListRow
                icon={{ ios: 'timer', android: 'timer', web: 'timer' }}
                iconColor="#FF9500"
                title={
                  systemd
                    ? tr('Таймеры systemd', 'systemd timers')
                    : tr('Расписание (cron)', 'Schedule (cron)')
                }
                chevron
                onPress={() =>
                  router.push({
                    pathname: '/server/[id]/schedule',
                    params: systemd ? { id, tab: 'timers' } : { id },
                  })
                }
              />
            </ListSection>
          )}
        </>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  loader: { marginTop: 24 },
  card: { borderRadius: 16, padding: 14, flexDirection: 'row', alignItems: 'center', gap: 12 },
  icon: { width: 40, height: 40, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  title: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  sub: { fontSize: 13, lineHeight: 18 },
  failPill: { borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4 },
  failText: { color: '#fff', fontSize: 13, lineHeight: 18, fontWeight: '600' },
  search: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderRadius: 10,
    paddingHorizontal: 10,
    height: 36,
  },
  searchInput: { flex: 1, fontSize: 16, paddingVertical: 0 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 52,
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  dot: { width: 8, height: 8, borderRadius: 4 },
  name: { fontSize: 16, lineHeight: 21 },
  state: { fontSize: 13, lineHeight: 18, fontWeight: '600' },
  toggle: { alignItems: 'center', paddingVertical: 8 },
});
