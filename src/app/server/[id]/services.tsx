import * as Haptics from 'expo-haptics';
import { router, useIsFocused, useLocalSearchParams, type Href } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet, TextInput, View } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { SegmentedControl } from '@/components/segmented-control';
import { ThemedText } from '@/components/themed-text';
import { ServiceSheet, type ServiceAct } from '@/components/service-sheet';
import { confirmAction, ErrorText, notify } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { useTheme } from '@/hooks/use-theme';
import { useAgentAction } from '@/hooks/use-agent-action';
import { insuredNote, serviceRisk, withAccess } from '@/lib/access-guard';
import { logged } from '@/lib/action-log';
import { runShell, useAgentQuery } from '@/lib/agent';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { pl, tr } from '@/lib/i18n';
import { formatBytes } from '@/lib/metrics';
import { useServerPlatform } from '@/lib/platform';
import { usePrivacy } from '@/lib/privacy';
import {
  AUTOSTART_COMMAND,
  SERVICE_STATE as KIND_LABEL,
  autostartCommand,
  parseInstalled,
  serviceAction,
  isSystemService,
  serviceKind as kindOf,
  shortService as short,
  type Service,
  type ServiceKind as Kind,
} from '@/lib/services';
import { useBusyState } from '@/lib/refresh-tracker';

type Filter = 'all' | 'running' | 'stopped' | 'failed';

const DOCKER_NOTE = tr(
  'Остановятся все контейнеры на сервере.',
  'All containers on the server will stop.',
);

/** Services whose stop takes a lot down with it. */
const CRITICAL: Record<string, string> = {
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
  // `find`: opened from an alert about this service.
  const { id, find } = useLocalSearchParams<{ id: string; find?: string }>();
  const theme = useTheme();
  const privacy = usePrivacy();
  const focused = useIsFocused();
  const q = useAgentQuery<Service[]>(id, ['services'], { pollMs: focused ? 15_000 : 0 });
  const platform = useServerPlatform(id);
  const systemd = !platform || platform.init === 'systemd';
  const { run, busy } = useAgentAction(id);
  const windows = platform?.family === 'windows';
  // Start at boot, and the installed-but-stopped services the running list leaves out.
  // With systemd also the memory each one takes and since when it runs.
  const installed = useShellQuery(
    id,
    windows ? null : AUTOSTART_COMMAND,
    (r) => parseInstalled(r.stdout),
    { pollMs: focused && systemd ? 30_000 : 0 },
  );
  const auto = installed.data?.auto;
  const [autoBusy, setAutoBusy] = useBusyState<string | null>(null, 'autoBusy');
  const autoOf = (name: string) =>
    auto?.get(name) ?? auto?.get(`${name}.service`) ?? auto?.get(short(name));
  const infoOf = (name: string) => installed.data?.info.get(name);
  const [query, setQuery] = useState(find ?? '');
  const [filter, setFilter] = useState<Filter>('all');
  const [showSystem, setShowSystem] = useState(false);
  const [opened, setOpened] = useState<string | null>(find ? short(find) : null);
  const [acting, setActing] = useBusyState<string | null>(null, 'acting');

  const color = (k: Kind) =>
    k === 'running'
      ? theme.success
      : k === 'failed'
        ? theme.danger
        : k === 'starting'
          ? theme.warning
          : theme.textSecondary;

  const listed = q.data ?? [];
  const known = new Set(listed.map((s) => short(s.name)));
  const extra: Service[] = q.data
    ? [...(auto?.entries() ?? [])]
        .filter(([n, a]) => a !== 'fixed' && !known.has(short(n)))
        .map(([n]) => ({ name: n, active: 'inactive', sub: 'dead', description: '' }))
    : [];
  const all = [...listed, ...extra].map((s) => ({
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

  // A stopped service without a start-at-boot setting leaves the list: its sheet stays, so it
  // can be started again.
  const openService: Service | undefined = !opened
    ? undefined
    : (all.find((x) => short(x.s.name) === opened)?.s ??
      (q.data && auto?.has(`${opened}.service`)
        ? { name: `${opened}.service`, active: 'inactive', sub: 'dead', description: '' }
        : undefined));

  const act = async (s: Service, action: ServiceAct): Promise<void> => {
    const srv = getServer(id);
    if (!srv || acting) return;
    const name = short(s.name);
    const risk = serviceRisk(name, action);
    if (action === 'stop' || action === 'restart' || risk) {
      const stop = action === 'stop';
      const sure = await confirmAction(
        stop
          ? tr(`Остановить ${name}?`, `Stop ${name}?`)
          : action === 'start'
            ? tr(`Запустить ${name}?`, `Start ${name}?`)
            : tr(`Перезапустить ${name}?`, `Restart ${name}?`),
        risk
          ? [risk, insuredNote(srv)].filter(Boolean).join('\n\n')
          : stop
            ? [
                CRITICAL[name] ?? describe(s),
                autoOf(s.name) === 'on'
                  ? tr(
                      'После перезагрузки сервера он снова запустится сам. Чтобы этого не было, выключите автозапуск.',
                      'It will start again after a server reboot. Turn off start at boot to prevent that.',
                    )
                  : '',
              ]
                .filter(Boolean)
                .join('\n\n')
            : name === 'docker' || name === 'containerd'
              ? tr(
                  'Контейнеры перезапустятся вместе с ним. Без политики перезапуска они останутся остановленными.',
                  'Containers restart with it. Those without a restart policy stay stopped.',
                )
              : tr(
                  `${describe(s)}. Сервис будет недоступен несколько секунд.`,
                  `${describe(s)}. The service will be unavailable for a few seconds.`,
                ),
        stop
          ? tr('Остановить', 'Stop')
          : action === 'start'
            ? tr('Запустить', 'Start')
            : tr('Перезапустить', 'Restart'),
        stop || !!risk,
      );
      if (!sure) return;
    }
    // Other inits go through the agent, which knows their commands.
    if (
      !installed.data?.info.size &&
      (action === 'start' || action === 'stop' || action === 'restart')
    ) {
      const go = () => run(['service', 'action', action, s.name], { onDone: q.refresh });
      if (!risk) return void (await go());
      setActing(s.name);
      try {
        await withAccess(srv, go);
      } catch (e) {
        notify(
          tr('Не получилось', 'Failed'),
          privacy.text(e instanceof Error ? e.message : String(e)),
        );
      } finally {
        setActing(null);
        q.refresh();
      }
      return;
    }
    setActing(s.name);
    try {
      const sockets = (infoOf(s.name)?.via ?? []).filter((x) => x.endsWith('.socket'));
      await serviceAction(
        srv,
        s.name,
        action as Exclude<ServiceAct, 'boot-on' | 'boot-off'>,
        sockets,
      );
      if (Platform.OS !== 'web')
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    } catch (e) {
      notify(
        tr('Не получилось', 'Failed'),
        privacy.text(e instanceof Error ? e.message : String(e)),
      );
    } finally {
      setActing(null);
      q.refresh();
      installed.refresh();
    }
  };

  const setAutostart = async (s: Service, on: boolean) => {
    const srv = getServer(id);
    if (!srv) return;
    const name = short(s.name);
    const risk = serviceRisk(name, on ? 'boot-on' : 'boot-off');
    if (
      on &&
      risk &&
      !(await confirmAction(
        tr(`Запускать ${name} вместе с сервером?`, `Start ${name} with the server?`),
        `${risk}\n\n${tr('Это проявится только после перезагрузки. Сначала запустите службу и убедитесь, что доступ остался.', 'This shows only after a reboot. Start the service first and make sure you still have access.')}`,
        tr('Включить', 'Turn on'),
      ))
    )
      return;
    if (
      !on &&
      !(await confirmAction(
        tr(`Выключить автозапуск ${name}?`, `Stop ${name} starting at boot?`),
        (risk
          ? `${risk}\n\n${tr('После перезагрузки приложение уже не сможет это исправить.', 'After a reboot the app won’t be able to fix it.')}\n\n`
          : '') +
          tr(
            'Сейчас сервис продолжит работать, но после перезагрузки сервера сам не запустится.',
            'The service keeps running now, but won’t start by itself after a server reboot.',
          ),
        tr('Выключить', 'Turn off'),
      ))
    )
      return;
    setAutoBusy(s.name);
    try {
      await logged(
        srv,
        on
          ? tr(`Автозапуск ${name} включён`, `Start at boot on: ${name}`)
          : tr(`Автозапуск ${name} выключен`, `Start at boot off: ${name}`),
        async () => {
          const r = await runShell(srv, autostartCommand(s.name, on), { root: true });
          if (!r.stdout.includes('__OK__'))
            throw new Error(
              (r.stdout + '\n' + r.stderr).trim().split('\n').slice(-3).join('\n') ||
                tr('Не получилось', 'Failed'),
            );
        },
      );
    } catch (e) {
      notify(
        tr('Не получилось', 'Failed'),
        privacy.text(e instanceof Error ? e.message : String(e)),
      );
    } finally {
      setAutoBusy(null);
      installed.refresh();
      q.refresh();
    }
  };

  const go = (screen: string, params: Record<string, string>) => {
    setOpened(null);
    router.push({
      pathname: `/server/[id]/${screen}`,
      params: { id, ...params },
    } as unknown as Href);
  };
  const working = (name: string) =>
    acting === name || autoBusy === name || !!busy?.split(' ').includes(name);

  return (
    <Screen
      refreshing={q.loading && !!q.data}
      onRefresh={() => {
        q.refresh();
        installed.refresh();
      }}>
      <ErrorText error={q.error && privacy.text(q.error.message)} />
      {q.loading && !q.data && <ScreenSkeleton sections={[6]} />}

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
              'Нажмите на сервис, чтобы управлять им, посмотреть журнал и автозапуск.',
              'Tap a service to control it, see its log and start at boot.',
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
                const info = infoOf(s.name);
                const boot = windows ? undefined : autoOf(s.name);
                return (
                  <Pressable
                    key={s.name}
                    accessibilityRole="button"
                    onPress={() => setOpened(short(s.name))}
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
                        {[
                          s.description,
                          boot === 'off' && (k === 'running' || k === 'starting')
                            ? tr('без автозапуска', 'not started at boot')
                            : '',
                        ]
                          .filter(Boolean)
                          .join(' · ') || ' '}
                      </ThemedText>
                    </View>
                    {working(s.name) ? (
                      <ActivityIndicator />
                    ) : (
                      <View style={styles.right}>
                        <ThemedText style={[styles.state, { color: c }]}>
                          {KIND_LABEL[k]}
                        </ThemedText>
                        {k === 'running' && !!info?.memory && (
                          <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                            {formatBytes(info.memory)}
                          </ThemedText>
                        )}
                      </View>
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

      {openService && (
        <ServiceSheet
          key={openService.name}
          serverId={id}
          service={openService}
          info={infoOf(openService.name)}
          autostart={windows ? undefined : autoOf(openService.name)}
          detailed={systemd && !windows}
          busy={working(openService.name)}
          onAct={(a) =>
            a === 'boot-on' || a === 'boot-off'
              ? void setAutostart(openService, a === 'boot-on')
              : void act(openService, a)
          }
          onGo={go}
          onClose={() => setOpened(null)}
        />
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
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
  right: { alignItems: 'flex-end' },
  state: { fontSize: 13, lineHeight: 18, fontWeight: '600' },
  toggle: { alignItems: 'center', paddingVertical: 8 },
});
