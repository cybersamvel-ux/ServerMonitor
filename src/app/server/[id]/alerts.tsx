import { router, useLocalSearchParams } from 'expo-router';
import { SymbolView, type SymbolViewProps } from 'expo-symbols';
import { useEffect, useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
  Platform,
  Pressable,
  StyleSheet,
  Switch,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Button } from '@/components/button';
import { HostWatch } from '@/components/host-watch';
import { Screen } from '@/components/screen';
import { HeaderActions } from '@/components/header-actions';
import { ThemedText } from '@/components/themed-text';
import { ErrorText, notify } from '@/components/ui';
import { MaxContentWidth } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { useAgentAction } from '@/hooks/use-agent-action';
import {
  agentAtLeast,
  base64Encode,
  runAgent,
  useAgentQuery,
  type AgentVersion,
} from '@/lib/agent';
import { syncNotifyPrefs } from '@/lib/notify-extras';
import { SITES_MIN_AGENT } from '@/lib/sites';
import { useShellQuery } from '@/lib/shell-query';
import { useDeviceKey } from '@/lib/device-key';
import { SegmentedControl } from '@/components/segmented-control';
import { ScreenSkeleton, SkeletonSection } from '@/components/skeleton';
import {
  ANY_CONTAINER,
  CONTAINER_METRICS,
  K8S_MIN_AGENT,
  KUBE_METRICS,
  kubeRule,
  setKubeRule,
  type KubeMetric,
  NET_METRICS,
  SSL_METRICS,
  setSiteRule,
  siteRule,
  LOGINS_MIN_AGENT,
  loginRule,
  setLoginRule,
  secUpdatesRule,
  singleRule,
  setSingleRule,
  backupRules,
  setSecUpdatesRule,
  SERVER_METRICS,
  SHORT_LABELS,
  anyRule,
  containerAlert,
  describeRule,
  metricUnit,
  newRuleId,
  ownRule,
  serverRule,
  setContainerAlert,
  setServerRule,
  type AlertEvent,
  type AlertRule,
  type ContainerMetric,
  type ServerMetric,
  eventMessage,
  firingNow,
  ruleLabel,
} from '@/lib/alerts';
import { openMute } from '@/components/maintenance';
import { readMaintenance, setMaintenance, untilText, useNow } from '@/lib/maintenance';
import { getPushToken } from '@/lib/notifications';
import { alertAbout, alertHref } from '@/lib/alert-links';
import { allServers, getServer, updateServer, useServer } from '@/lib/servers';
import {
  SERVICE_STATE,
  SYSTEM_SERVICE,
  serviceKind,
  shortService,
  type Service,
} from '@/lib/services';
import { locale, pl, tr } from '@/lib/i18n';

type Icon = SymbolViewProps['name'];

const PERCENT_PRESETS = [70, 80, 90, 95];
const LOAD_PRESETS = [1, 2, 4, 8];
const DURATION_PRESETS: [number, string][] = [
  [0, tr('сразу', 'now')],
  [60, tr('1 мин', '1 min')],
  [300, tr('5 мин', '5 min')],
  [900, tr('15 мин', '15 min')],
];

const MBIT_PRESETS = [100, 300, 500, 900];
const SSL_PRESETS = [7, 14, 21, 30];

const NET_NOTE: Partial<Record<ServerMetric, string>> = {
  net_usage: tr(
    'нужна скорость порта на экране «Трафик»',
    'set the port speed on the Traffic screen',
  ),
  traffic_quota: tr(
    'нужен лимит тарифа на экране «Трафик»',
    'set the plan quota on the Traffic screen',
  ),
};

const SERVER_META: Record<ServerMetric, { title: string; icon: Icon; color: string }> = {
  ssl_days: {
    title: tr('Истекает SSL-сертификат', 'SSL certificate expiring'),
    icon: { ios: 'lock.fill', android: 'lock', web: 'lock' },
    color: '#30B0C7',
  },
  net_in: {
    title: tr('Входящий трафик', 'Inbound traffic'),
    icon: { ios: 'arrow.down.circle', android: 'download', web: 'download' },
    color: '#34C759',
  },
  net_out: {
    title: tr('Исходящий трафик', 'Outbound traffic'),
    icon: { ios: 'arrow.up.circle', android: 'upload', web: 'upload' },
    color: '#007AFF',
  },
  net_usage: {
    title: tr('Канал забит', 'Link saturated'),
    icon: { ios: 'gauge.with.dots.needle.100percent', android: 'speed', web: 'speed' },
    color: '#FF3B30',
  },
  traffic_quota: {
    title: tr('Заканчивается трафик', 'Traffic running out'),
    icon: { ios: 'chart.pie.fill', android: 'data_usage', web: 'data_usage' },
    color: '#FF9500',
  },
  cpu: {
    title: tr('Процессор', 'CPU'),
    icon: { ios: 'cpu', android: 'memory', web: 'memory' },
    color: '#007AFF',
  },
  memory: {
    title: tr('Память', 'Memory'),
    icon: { ios: 'memorychip', android: 'memory', web: 'memory' },
    color: '#34C759',
  },
  disk: {
    title: tr('Диск', 'Disk'),
    icon: { ios: 'internaldrive', android: 'storage', web: 'storage' },
    color: '#FF9500',
  },
  swap: {
    title: 'Swap',
    icon: { ios: 'arrow.left.arrow.right', android: 'swap_horiz', web: 'swap_horiz' },
    color: '#AF52DE',
  },
  load1: {
    title: tr('Средняя нагрузка', 'Load average'),
    icon: { ios: 'gauge.with.dots.needle.67percent', android: 'speed', web: 'speed' },
    color: '#5856D6',
  },
};

const ICON_BOX: Icon = { ios: 'shippingbox.fill', android: 'inventory_2', web: 'inventory_2' };
const ICON_GEAR: Icon = { ios: 'gearshape.2.fill', android: 'settings', web: 'settings' };

/** Agent versions before 0.2.0 know nothing about Docker rules. */
function supportsDocker(v: string | undefined) {
  if (!v || v === 'dev') return true;
  const [maj, min] = v.split('.').map(Number);
  return maj > 0 || min >= 2;
}

function durationText(sec: number) {
  if (!sec) return tr('сразу', 'now');
  return sec < 60
    ? tr(`${sec} с`, `${sec} s`)
    : tr(`${Math.round(sec / 60)} мин`, `${Math.round(sec / 60)} min`);
}

function ago(ts: number) {
  const min = Math.round((Date.now() - ts) / 60_000);
  if (min < 1) return tr('только что', 'just now');
  if (min < 60) return tr(`${min} мин назад`, `${min} min ago`);
  const h = Math.round(min / 60);
  if (h < 24) return tr(`${h} ${pl(h, 'час', 'часа', 'часов', '', '')} назад`, `${h} h ago`);
  return new Date(ts).toLocaleString(locale, {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** "nginx" → "nginx.service"; other unit types kept as is. */
function normalizeUnit(name: string) {
  return /\.[a-z]+$/.test(name) ? name : `${name}.service`;
}

export default function AlertsScreen() {
  const {
    id,
    container,
    service: serviceParam,
  } = useLocalSearchParams<{ id: string; container?: string; service?: string }>();
  const server = useServer(id);
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { width: winWidth } = useWindowDimensions();
  const q = useAgentQuery<{ rules: AlertRule[]; default?: boolean }>(id, ['alerts', 'get'], {
    root: true,
  });
  const events = useAgentQuery<AlertEvent[]>(id, ['alerts', 'events'], { pollMs: 30_000 });
  const info = useAgentQuery<{ daemonRunning: boolean }>(id, ['info']);
  const version = useAgentQuery<AgentVersion>(id, ['version']);
  const docker = useAgentQuery<{ name: string; state: string }[]>(id, ['docker', 'ps']);
  const systemd = useAgentQuery<Service[]>(id, ['services']);
  const { run, busy } = useAgentAction(id);

  // Local edits; null = show what the server has.
  const [draft, setDraft] = useState<AlertRule[] | null>(null);
  const rules = draft ?? q.data?.rules ?? [];
  const dirty = draft != null;
  const [open, setOpen] = useState<string | null>(container ? `c:${container}` : null);
  // Sections of rules are folded: what is watched is written on each of them.
  const [sections, setSections] = useState<string[]>([
    ...(container ? ['docker'] : []),
    ...(serviceParam ? ['services'] : []),
  ]);
  const section = (key: string) => ({
    isOpen: sections.includes(key),
    onOpen: () => setSections((x) => (x.includes(key) ? x.filter((k) => k !== key) : [...x, key])),
  });
  const toggleOpen = (key: string) => setOpen((o) => (o === key ? null : key));
  const [picking, setPicking] = useState(!!serviceParam);
  const [search, setSearch] = useState(serviceParam ? shortService(serviceParam) : '');

  const dockerOk = supportsDocker(version.data?.version);
  const netOk = agentAtLeast(version.data?.version, '0.2.4');
  const sslOk = agentAtLeast(version.data?.version, '0.2.5');
  const sitesOk = agentAtLeast(version.data?.version, SITES_MIN_AGENT);
  const loginsOk = agentAtLeast(version.data?.version, LOGINS_MIN_AGENT);
  const k8sAgentOk = agentAtLeast(version.data?.version, K8S_MIN_AGENT);
  const hasKube = useShellQuery(
    id,
    server?.platform?.family === 'windows' ? null : KUBE_PRESENT,
    (r) => r.stdout.includes('yes'),
  ).data;
  const phoneKey = useDeviceKey().key;
  const containerNames = [...new Set((docker.data ?? []).map((c) => c.name))].sort();
  // Silence until a time is kept by the server and also covers bots; `off` is this phone alone.
  const now = useNow();
  const off = !!server?.alertsMuted;
  const quiet = (server?.mutedUntil ?? 0) > now;
  const muted = off || quiet;
  const [switching, setSwitching] = useState(false);
  useEffect(() => {
    const s = getServer(id);
    if (s) void readMaintenance(s);
  }, [id]);

  const save = () =>
    run(['alerts', 'set', base64Encode(JSON.stringify({ rules }))], {
      onDone: () => {
        setDraft(null);
        q.refresh();
      },
    });

  const turnOff = async () => {
    updateServer(id, { alertsMuted: true });
    // Push goes straight from the agent: drop this phone's token there.
    const token = await getPushToken().catch(() => null);
    if (token) await run(['push', 'remove', token]);
  };
  /** Ends the silence as well as this phone's own switch. */
  const turnOn = async () => {
    const s = getServer(id);
    if (!s || switching) return;
    setSwitching(true);
    try {
      await setMaintenance(s, null);
      void syncNotifyPrefs(getServer(id) ?? s);
    } catch (e) {
      notify(
        tr('Уведомления не включились', 'Notifications are still off'),
        e instanceof Error ? e.message : String(e),
      );
    } finally {
      setSwitching(false);
    }
  };

  const enablePush = async () => {
    const token = await getPushToken();
    if (!token) {
      notify(
        tr('Push пока недоступен', 'Push not available yet'),
        tr(
          'Для push нужна сборка приложения, связанная с EAS-проектом. Пока работает фоновая проверка.',
          'Push requires an app build linked to an EAS project. Background checks work in the meantime.',
        ),
      );
      return;
    }
    const s = getServer(id);
    if (!s) return;
    // Agent pushes carry the server hostname; remember it to open the right server on tap.
    const i = await runAgent<{ hostname: string }>(s, ['info']).catch(() => null);
    if (i?.hostname) updateServer(s.id, { agentHostname: i.hostname });
    if (await run(['push', 'add', token])) {
      syncNotifyPrefs(s);
      await run(['push', 'test']);
    }
  };

  // ---------- services ----------

  const watched = rules.filter((r) => r.metric === 'service_down');
  const watchedNames = new Set(watched.map((r) => normalizeUnit(r.target ?? '')));
  const svcByName = new Map((systemd.data ?? []).map((s) => [s.name, s]));
  const needle = search.trim().toLowerCase();
  const candidates = (systemd.data ?? [])
    .filter((s) => !watchedNames.has(s.name))
    .filter((s) =>
      needle
        ? s.name.toLowerCase().includes(needle) || s.description.toLowerCase().includes(needle)
        : !SYSTEM_SERVICE.test(s.name),
    )
    .sort(
      (a, b) =>
        Number(serviceKind(b) === 'running') - Number(serviceKind(a) === 'running') ||
        a.name.localeCompare(b.name),
    )
    .slice(0, 30);
  const typedUnit = normalizeUnit(search.trim());
  const canAddTyped =
    /^[\w@.:-]+$/.test(search.trim()) && !watchedNames.has(typedUnit) && !svcByName.has(typedUnit);

  const watchService = (name: string) => {
    const r: AlertRule = {
      id: newRuleId(),
      name: '',
      enabled: true,
      metric: 'service_down',
      op: '>',
      threshold: 0,
      forSeconds: 60,
      target: name,
    };
    r.name = describeRule(r);
    setDraft([...rules, r]);
    setSearch('');
    setPicking(false);
  };

  // Rules the toggles above don't cover (duplicates, gone containers, custom "*" thresholds).
  const shown = new Set<AlertRule>();
  for (const m of [...SERVER_METRICS, ...NET_METRICS, ...SSL_METRICS]) {
    const r = serverRule(rules, m);
    if (r) shown.add(r);
  }
  for (const m of ['container_down', 'container_unhealthy'] as const) {
    const r = anyRule(rules, m);
    if (r) shown.add(r);
  }
  for (const n of containerNames) {
    for (const m of CONTAINER_METRICS) {
      const r = ownRule(rules, m, n);
      if (r) shown.add(r);
    }
  }
  watched.forEach((r) => shown.add(r));
  const sr = siteRule(rules);
  if (sr && sitesOk) shown.add(sr);
  const lr = loginRule(rules);
  if (lr && loginsOk) shown.add(lr);
  const ur = secUpdatesRule(rules);
  if (ur && loginsOk) shown.add(ur);
  const phoneExcluded = !!phoneKey && !!lr?.exclude?.includes(phoneKey.fingerprint);
  const toggleLogin = (on: boolean) => {
    // The app's own logins (with this phone's key) never alert.
    const exclude = [
      ...new Set([...(lr?.exclude ?? []), ...(on && phoneKey ? [phoneKey.fingerprint] : [])]),
    ];
    setDraft(setLoginRule(rules, { enabled: on, ...(exclude.length ? { exclude } : {}) }));
  };
  const ir = singleRule(rules, 'inodes');
  const dr = singleRule(rules, 'disk_days');
  const hr = singleRule(rules, 'disk_health');
  const backups = backupRules(rules);
  if (loginsOk) [ir, dr, hr, ...backups].forEach((r) => r && shown.add(r));
  const kubeOn = k8sAgentOk && (hasKube || KUBE_METRICS.some((m) => kubeRule(rules, m)));
  if (kubeOn) KUBE_METRICS.forEach((m) => kubeRule(rules, m) && shown.add(kubeRule(rules, m)!));
  const other = rules.filter((r) => !shown.has(r));

  const metricNames = (list: readonly ServerMetric[]) =>
    list
      .filter((m) => serverRule(rules, m)?.enabled)
      .map((m) => SERVER_META[m].title)
      .join(', ');
  const ownContainers = containerNames.filter((n) =>
    CONTAINER_METRICS.some((m) => ownRule(rules, m, n)?.enabled),
  ).length;

  // ---------- status ----------

  const enabledCount = rules.filter((r) => r.enabled).length;
  const clearedAt = server?.eventsClearedAt ?? 0;
  const evs = (events.data ?? []).filter((e) => e.ts > clearedAt).sort((a, b) => b.ts - a.ts);
  // A rule turned off or deleted while firing never resolves (agents before 0.3.6): not firing.
  const savedOn = q.data ? new Set(q.data.rules.filter((r) => r.enabled).map((r) => r.id)) : null;
  const firing = firingNow(events.data ?? [], savedOn, clearedAt);
  const daemonDown = !!info.data && !info.data.daemonRunning;
  const statusColor =
    daemonDown || firing.length ? theme.danger : muted ? theme.textSecondary : theme.success;

  return (
    <View style={styles.flex}>
      <Screen
        refreshing={q.loading && !!q.data}
        onRefresh={() => {
          q.refresh();
          events.refresh();
          docker.refresh();
          systemd.refresh();
        }}>
        <HeaderActions
          actions={[
            {
              icon: { ios: 'clock.arrow.circlepath', android: 'history' },
              label: tr('История срабатываний', 'Alert history'),
              badge: firing.length,
              onPress: () => router.push({ pathname: '/server/[id]/history', params: { id } }),
            },
          ]}
        />
        {/* Status */}
        <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
          <View style={styles.cardRow}>
            <View style={[styles.bigIcon, { backgroundColor: statusColor }]}>
              <SymbolView
                name={
                  muted
                    ? {
                        ios: 'bell.slash.fill',
                        android: 'notifications_off',
                        web: 'notifications_off',
                      }
                    : { ios: 'bell.fill', android: 'notifications', web: 'notifications' }
                }
                size={20}
                tintColor="#fff"
              />
            </View>
            <View style={styles.flex}>
              <ThemedText style={styles.cardTitle}>
                {daemonDown
                  ? tr('Агент не следит', 'Agent is not watching')
                  : firing.length
                    ? `${firing.length} ${pl(firing.length, 'проблема', 'проблемы', 'проблем', 'problem', 'problems')}`
                    : quiet
                      ? tr('Тишина', 'Muted')
                      : off
                        ? tr('Уведомления выключены', 'Notifications off')
                        : tr('Всё спокойно', 'All quiet')}
              </ThemedText>
              <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                {evs[0] && !firing.length
                  ? tr(`последнее событие ${ago(evs[0].ts)} · `, `last event ${ago(evs[0].ts)} · `)
                  : ''}
                {q.data
                  ? `${enabledCount} ${pl(enabledCount, 'правило включено', 'правила включено', 'правил включено', 'rule on', 'rules on')}${q.data.default && !dirty ? tr(' · стандартные', ' · default') : ''}`
                  : tr('загрузка правил…', 'loading rules…')}
              </ThemedText>
            </View>
          </View>
          {firing.map((e) => (
            <Pressable
              key={e.id}
              accessibilityRole="button"
              onPress={() => {
                const s = getServer(id);
                if (s) router.push(alertHref(s, alertAbout(e), allServers()));
              }}
              style={({ pressed }) => [
                styles.firing,
                { backgroundColor: `${theme.danger}14`, opacity: pressed ? 0.6 : 1 },
              ]}>
              <View style={[styles.dot, { backgroundColor: theme.danger }]} />
              <View style={styles.flex}>
                <ThemedText style={styles.sub}>{eventMessage(e)}</ThemedText>
                <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                  {ago(e.ts)}
                </ThemedText>
              </View>
              <SymbolView
                name={{ ios: 'chevron.right', android: 'chevron_right', web: 'chevron_right' }}
                size={13}
                weight="semibold"
                tintColor={theme.textSecondary}
              />
            </Pressable>
          ))}
          <View style={[styles.divider, { backgroundColor: theme.border }]} />
          <View style={styles.cardRow}>
            <View style={styles.flex}>
              <ThemedText style={styles.title}>
                {tr('Уведомления с этого сервера', 'Notifications from this server')}
              </ThemedText>
              <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                {quiet
                  ? tr(
                      `тишина ${untilText(server!.mutedUntil!, now)}, и в ботах тоже`,
                      `muted ${untilText(server!.mutedUntil!, now)}, in bots too`,
                    )
                  : off
                    ? tr('не приходят на этот телефон', 'not delivered to this phone')
                    : tr('приходят на этот телефон', 'delivered to this phone')}
              </ThemedText>
            </View>
            {switching ? (
              <ActivityIndicator />
            ) : (
              <Switch
                style={styles.switch}
                value={!muted}
                onValueChange={(on) => void (on ? turnOn() : turnOff())}
              />
            )}
          </View>
          {!quiet && (
            <View style={styles.cardRow}>
              <View style={styles.flex}>
                <ThemedText style={styles.title}>{tr('Тишина', 'Mute')}</ThemedText>
                <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                  {tr('на время, вместе с ботами', 'for a while, bots included')}
                </ThemedText>
              </View>
              <SmallButton label={tr('Выбрать', 'Choose')} onPress={() => openMute([id])} />
            </View>
          )}
        </View>

        {daemonDown && (
          <Notice
            title={tr('Демон агента не запущен', 'Agent daemon not running')}
            tone={theme.danger}>
            {tr(
              'Правила никто не проверяет. Запустите сервис smagent в разделе «Сервисы» или переустановите агент на экране сервера.',
              'Nothing is checking the rules. Start the smagent service under Services or reinstall the agent on the server screen.',
            )}
          </Notice>
        )}
        {version.data && !dockerOk && (
          <Notice title={tr('Обновите агент', 'Update the agent')} tone={theme.warning}>
            {tr(
              'Алерты по контейнерам и правила по умолчанию есть в агенте 0.2.0 и новее.',
              'Container alerts and default rules require agent 0.2.0 or later.',
            )}
          </Notice>
        )}
        {/* Phone */}
        <Group header={tr('Куда приходят алерты', 'Where alerts go')}>
          <View style={styles.row}>
            <IconBox icon={{ ios: 'bolt.fill', android: 'bolt', web: 'bolt' }} color="#FF9500" />
            <View style={styles.flex}>
              <ThemedText style={styles.title}>
                {tr('Push от сервера', 'Push from server')}
              </ThemedText>
              <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                {tr(
                  'мгновенно, даже когда приложение закрыто',
                  'instant, even when the app is closed',
                )}
              </ThemedText>
            </View>
            <SmallButton
              label={tr('Подключить', 'Connect')}
              disabled={!!busy || off}
              onPress={enablePush}
            />
          </View>
          <Pressable
            onPress={() => router.push({ pathname: '/server/[id]/channels', params: { id } })}
            style={({ pressed }) => [styles.row, pressed && { opacity: 0.6 }]}>
            <IconBox icon={{ ios: 'message.fill', android: 'chat', web: 'chat' }} color="#1A62F2" />
            <View style={styles.flex}>
              <ThemedText style={styles.title}>
                {tr('Боты и каналы: A-chat, Telegram…', 'Bots and channels: A-chat, Telegram…')}
              </ThemedText>
              <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                {tr('общие и свои только для этого сервера', "shared ones and this server's own")}
              </ThemedText>
            </View>
            <SymbolView
              name={{ ios: 'chevron.right', android: 'chevron_right', web: 'chevron_right' }}
              size={13}
              tintColor={theme.textSecondary}
            />
          </Pressable>
        </Group>

        <ErrorText error={q.error} />
        {q.loading && !q.data && <ScreenSkeleton sections={[3, 4]} />}

        {q.data && (
          <>
            <View style={styles.sections}>
              <ThemedText style={[styles.groupHeader, { color: theme.textSecondary }]}>
                {tr('ЗА ЧЕМ СЛЕДИТЬ', 'WHAT TO WATCH')}
              </ThemedText>
              {/* Server metrics */}
              <RuleSection
                {...section('server')}
                icon={{ ios: 'cpu', android: 'memory', web: 'memory' }}
                color="#007AFF"
                title={tr('Сервер', 'Server')}
                summary={metricNames(SERVER_METRICS)}
                footer={tr(
                  'Нажмите на включённое правило, чтобы изменить порог.',
                  'Tap an enabled rule to change its threshold.',
                )}>
                {SERVER_METRICS.map((m) => {
                  const r = serverRule(rules, m);
                  const on = !!r?.enabled;
                  const key = `s:${m}`;
                  const unit = m === 'load1' ? '' : '%';
                  const meta = SERVER_META[m];
                  return (
                    <ToggleRow
                      key={m}
                      icon={meta.icon}
                      iconColor={meta.color}
                      title={meta.title}
                      subtitle={
                        on && r
                          ? tr(
                              `выше ${r.threshold}${unit}${r.forSeconds ? ` дольше ${durationText(r.forSeconds)}` : ''}`,
                              `above ${r.threshold}${unit}${r.forSeconds ? ` for over ${durationText(r.forSeconds)}` : ''}`,
                            )
                          : tr('не следим', 'off')
                      }
                      on={on}
                      onToggle={(v) => setDraft(setServerRule(rules, m, { enabled: v }))}
                      expanded={open === key && on}
                      onPress={on ? () => toggleOpen(key) : undefined}>
                      {r && (
                        <ThresholdEditor
                          presets={m === 'load1' ? LOAD_PRESETS : PERCENT_PRESETS}
                          unit={unit}
                          threshold={r.threshold}
                          forSeconds={r.forSeconds}
                          onChange={(patch) => setDraft(setServerRule(rules, m, patch))}
                        />
                      )}
                    </ToggleRow>
                  );
                })}
              </RuleSection>

              {/* Network */}
              {netOk ? (
                <RuleSection
                  {...section('net')}
                  icon={{ ios: 'network', android: 'lan', web: 'lan' }}
                  color="#34C759"
                  title={tr('Сеть и трафик', 'Network & traffic')}
                  summary={metricNames(NET_METRICS)}
                  footer={tr(
                    'Считается средняя скорость за 15 секунд. Скорость порта и лимит тарифа указываются на экране «Трафик».',
                    'Speed is a 15-second average. Set the port speed and plan quota on the Traffic screen.',
                  )}>
                  {NET_METRICS.map((m) => {
                    const r = serverRule(rules, m);
                    const on = !!r?.enabled;
                    const key = `n:${m}`;
                    const unit = metricUnit(m);
                    const meta = SERVER_META[m];
                    const word =
                      m === 'traffic_quota'
                        ? tr('израсходовано больше', 'used over')
                        : tr('выше', 'above');
                    return (
                      <ToggleRow
                        key={m}
                        icon={meta.icon}
                        iconColor={meta.color}
                        title={meta.title}
                        subtitle={
                          on && r
                            ? `${word} ${r.threshold}${unit}${r.forSeconds ? tr(` дольше ${durationText(r.forSeconds)}`, ` for over ${durationText(r.forSeconds)}`) : ''}`
                            : (NET_NOTE[m] ?? tr('не следим', 'off'))
                        }
                        on={on}
                        onToggle={(v) => setDraft(setServerRule(rules, m, { enabled: v }))}
                        expanded={open === key && on}
                        onPress={on ? () => toggleOpen(key) : undefined}>
                        {r && (
                          <ThresholdEditor
                            presets={
                              m === 'net_in' || m === 'net_out' ? MBIT_PRESETS : PERCENT_PRESETS
                            }
                            unit={unit}
                            threshold={r.threshold}
                            forSeconds={r.forSeconds}
                            hideDuration={m === 'traffic_quota'}
                            onChange={(patch) => setDraft(setServerRule(rules, m, patch))}
                          />
                        )}
                      </ToggleRow>
                    );
                  })}
                </RuleSection>
              ) : (
                version.data && (
                  <Notice title={tr('Алерты по трафику', 'Traffic alerts')}>
                    {tr(
                      'Чтобы следить за скоростью сети и лимитом трафика, обновите агент до 0.2.4 или новее.',
                      'To watch network speed and traffic quota, update the agent to 0.2.4 or later.',
                    )}
                  </Notice>
                )
              )}

              {/* Certificates */}
              {sslOk ? (
                <RuleSection
                  {...section('sites')}
                  icon={{ ios: 'globe', android: 'public', web: 'public' }}
                  color="#30B0C7"
                  title={tr('Сайты и сертификаты', 'Sites & certificates')}
                  summary={[
                    metricNames(SSL_METRICS),
                    sitesOk && sr?.enabled && tr('Сайт не отвечает', 'Site down'),
                  ]}
                  footer={
                    sitesOk
                      ? tr(
                          'Сайты проверяются раз в минуту, сертификаты раз в час. Список сайтов на экране «Сайты».',
                          'Sites are checked every minute, certificates hourly. The list is on the Sites screen.',
                        )
                      : tr(
                          'Сертификаты проверяются раз в час, самоподписанные не учитываются.',
                          'Certificates are checked hourly; self-signed ones are ignored.',
                        )
                  }>
                  {SSL_METRICS.map((m) => {
                    const r = serverRule(rules, m);
                    const on = !!r?.enabled;
                    const key = `s:${m}`;
                    const meta = SERVER_META[m];
                    return (
                      <ToggleRow
                        key={m}
                        icon={meta.icon}
                        iconColor={meta.color}
                        title={meta.title}
                        subtitle={
                          on && r
                            ? tr(
                                `меньше чем за ${r.threshold} дн. до конца`,
                                `under ${r.threshold} d before expiry`,
                              )
                            : tr('не следим', 'off')
                        }
                        on={on}
                        onToggle={(v) => setDraft(setServerRule(rules, m, { enabled: v }))}
                        expanded={open === key && on}
                        onPress={on ? () => toggleOpen(key) : undefined}>
                        {r && (
                          <ThresholdEditor
                            presets={SSL_PRESETS}
                            unit={tr(' дн.', ' d')}
                            label={tr(
                              'Уведомить, когда до конца осталось меньше, дн.',
                              'Notify when fewer days are left, d',
                            )}
                            threshold={r.threshold}
                            forSeconds={r.forSeconds}
                            hideDuration
                            onChange={(patch) => setDraft(setServerRule(rules, m, patch))}
                          />
                        )}
                      </ToggleRow>
                    );
                  })}
                  {sitesOk && (
                    <ToggleRow
                      icon={{ ios: 'globe', android: 'public', web: 'public' }}
                      iconColor="#34C759"
                      title={tr('Сайт не отвечает', 'Site down')}
                      subtitle={
                        sr?.enabled
                          ? tr(
                              `любой сайт из списка${sr.forSeconds ? `, дольше ${Math.round(sr.forSeconds / 60)} мин` : ''}`,
                              `any site in the list${sr.forSeconds ? `, for over ${Math.round(sr.forSeconds / 60)} min` : ''}`,
                            )
                          : tr('не следим', 'off')
                      }
                      on={!!sr?.enabled}
                      onToggle={(v) => setDraft(setSiteRule(rules, { enabled: v }))}
                      onPress={() =>
                        router.push({ pathname: '/server/[id]/sites', params: { id } })
                      }
                    />
                  )}
                </RuleSection>
              ) : (
                version.data && (
                  <Notice title={tr('Алерт по SSL-сертификатам', 'SSL certificate alert')}>
                    {tr(
                      'Чтобы получать уведомление до истечения сертификата, обновите агент до 0.2.5 или новее.',
                      'To get notified before a certificate expires, update the agent to 0.2.5 or later.',
                    )}
                  </Notice>
                )
              )}

              {/* Disk */}
              {loginsOk && (
                <RuleSection
                  {...section('disk')}
                  icon={{ ios: 'internaldrive', android: 'storage', web: 'storage' }}
                  color="#FF9500"
                  title={tr('Диск и бэкапы', 'Disk & backups')}
                  summary={[
                    dr?.enabled && tr('Диск скоро заполнится', 'Disk filling up soon'),
                    ir?.enabled && 'inode',
                    hr?.enabled && 'SMART, RAID, ZFS',
                    backups.some((b) => b.enabled) && tr('Бэкапы', 'Backups'),
                  ]}
                  footer={tr(
                    'Прогноз строится по истории за последние дни, сами диски проверяются раз в 30 минут.',
                    'The forecast uses recent history; the disks themselves are checked every 30 minutes.',
                  )}>
                  <ToggleRow
                    icon={{
                      ios: 'chart.line.uptrend.xyaxis',
                      android: 'trending_up',
                      web: 'trending_up',
                    }}
                    iconColor="#FF9500"
                    title={tr('Диск скоро заполнится', 'Disk filling up soon')}
                    subtitle={
                      dr?.enabled
                        ? tr(`быстрее чем за ${dr.threshold} дн.`, `in under ${dr.threshold} d`)
                        : tr('не следим', 'off')
                    }
                    on={!!dr?.enabled}
                    onToggle={(on) => setDraft(setSingleRule(rules, 'disk_days', { enabled: on }))}
                    expanded={open === 'diskdays' && !!dr?.enabled}
                    onPress={dr?.enabled ? () => toggleOpen('diskdays') : undefined}>
                    {dr && (
                      <View style={styles.loginEditor}>
                        <SegmentedControl<number>
                          value={dr.threshold}
                          options={[3, 7, 14, 30].map((d) => ({
                            value: d,
                            label: tr(`${d} дн.`, `${d} d`),
                          }))}
                          onChange={(v) =>
                            setDraft(setSingleRule(rules, 'disk_days', { threshold: v }))
                          }
                        />
                      </View>
                    )}
                  </ToggleRow>
                  <ToggleRow
                    icon={{ ios: 'doc.on.doc', android: 'file_copy', web: 'file_copy' }}
                    iconColor="#8E8E93"
                    title={tr('Заканчиваются inode', 'Running out of inodes')}
                    subtitle={
                      ir?.enabled
                        ? tr(`больше ${ir.threshold}%`, `over ${ir.threshold}%`)
                        : tr('не следим', 'off')
                    }
                    on={!!ir?.enabled}
                    onToggle={(on) => setDraft(setSingleRule(rules, 'inodes', { enabled: on }))}
                    expanded={open === 'inodes' && !!ir?.enabled}
                    onPress={ir?.enabled ? () => toggleOpen('inodes') : undefined}>
                    {ir && (
                      <View style={styles.loginEditor}>
                        <SegmentedControl<number>
                          value={ir.threshold}
                          options={[80, 90, 95].map((d) => ({ value: d, label: `${d}%` }))}
                          onChange={(v) =>
                            setDraft(setSingleRule(rules, 'inodes', { threshold: v }))
                          }
                        />
                        <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                          {tr(
                            'Когда inode кончаются, новые файлы не создаются даже при свободном месте.',
                            'When inodes run out, new files cannot be created even with free space.',
                          )}
                        </ThemedText>
                      </View>
                    )}
                  </ToggleRow>
                  <ToggleRow
                    icon={{ ios: 'internaldrive', android: 'storage', web: 'storage' }}
                    iconColor="#FF3B30"
                    title={tr('Проблема с дисками', 'Disk problem')}
                    subtitle={hr?.enabled ? 'SMART, RAID, ZFS' : tr('не следим', 'off')}
                    on={!!hr?.enabled}
                    onToggle={(on) =>
                      setDraft(setSingleRule(rules, 'disk_health', { enabled: on }))
                    }
                  />
                  <ToggleRow
                    icon={{
                      ios: 'externaldrive.badge.timemachine',
                      android: 'backup',
                      web: 'backup',
                    }}
                    iconColor="#5856D6"
                    title={tr('Бэкапы', 'Backups')}
                    subtitle={
                      backups.length
                        ? tr(
                            `${backups.filter((b) => b.enabled).length} из ${backups.length} под присмотром`,
                            `${backups.filter((b) => b.enabled).length} of ${backups.length} watched`,
                          )
                        : tr('настроить на экране «Бэкапы»', 'set up on the Backups screen')
                    }
                    onPress={() => router.push(`/server/${id}/backups`)}
                  />
                </RuleSection>
              )}

              {/* Logins */}
              {loginsOk ? (
                <RuleSection
                  {...section('security')}
                  icon={{ ios: 'shield.lefthalf.filled', android: 'security', web: 'security' }}
                  color="#FF3B30"
                  title={tr('Безопасность', 'Security')}
                  summary={[
                    ur?.enabled && tr('Обновления безопасности', 'Security updates'),
                    lr?.enabled && tr('Вход с нового адреса', 'Login from a new address'),
                  ]}
                  footer={
                    tr(
                      'Агент сам ничего не обновляет, только напоминает. Первые 30 дней он молча запоминает, с каких адресов входят.',
                      'The agent installs nothing, it only reminds. For the first 30 days it silently learns which addresses sign in.',
                    ) +
                    (phoneExcluded
                      ? tr(
                          ' Входы самого приложения (ключом этого телефона) не считаются.',
                          " The app's own logins (with this phone's key) don't count.",
                        )
                      : server?.authType === 'password'
                        ? tr(
                            ' Приложение входит по паролю — его входы с новых адресов мобильной сети тоже будут приходить; перейдите на вход по ключу, чтобы этого не было.',
                            ' The app signs in with a password, so its logins from new mobile network addresses will alert too; switch to key login to avoid this.',
                          )
                        : '')
                  }>
                  <ToggleRow
                    icon={{
                      ios: 'shield.lefthalf.filled',
                      android: 'security_update_good',
                      web: 'security_update_good',
                    }}
                    iconColor="#FF3B30"
                    title={tr('Обновления безопасности висят', 'Security updates pending')}
                    subtitle={
                      ur?.enabled
                        ? tr(`дольше ${ur.threshold} дн.`, `for over ${ur.threshold} d`)
                        : tr('не следим', 'off')
                    }
                    on={!!ur?.enabled}
                    onToggle={(on) => setDraft(setSecUpdatesRule(rules, { enabled: on }))}
                    expanded={open === 'secupd' && !!ur?.enabled}
                    onPress={ur?.enabled ? () => toggleOpen('secupd') : undefined}>
                    {ur && (
                      <View style={styles.loginEditor}>
                        <SegmentedControl<number>
                          value={ur.threshold}
                          options={[3, 7, 14, 30].map((d) => ({
                            value: d,
                            label: tr(`${d} дн.`, `${d} d`),
                          }))}
                          onChange={(v) => setDraft(setSecUpdatesRule(rules, { threshold: v }))}
                        />
                      </View>
                    )}
                  </ToggleRow>
                  <ToggleRow
                    icon={{ ios: 'person.badge.key.fill', android: 'key', web: 'key' }}
                    iconColor="#AF52DE"
                    title={tr('Вход с нового адреса', 'Login from a new address')}
                    subtitle={
                      lr?.enabled
                        ? lr.threshold >= 1
                          ? tr('новая подсеть (/24)', 'new subnet (/24)')
                          : tr('каждый новый IP', 'every new IP')
                        : tr('не следим', 'off')
                    }
                    on={!!lr?.enabled}
                    onToggle={toggleLogin}
                    expanded={open === 'login' && !!lr?.enabled}
                    onPress={lr?.enabled ? () => toggleOpen('login') : undefined}>
                    {lr && (
                      <View style={styles.loginEditor}>
                        <SegmentedControl<number>
                          value={lr.threshold >= 1 ? 1 : 0}
                          options={[
                            { value: 1, label: tr('Новая подсеть', 'New subnet') },
                            { value: 0, label: tr('Каждый новый IP', 'Every new IP') },
                          ]}
                          onChange={(v) => setDraft(setLoginRule(rules, { threshold: v }))}
                        />
                        <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                          {tr(
                            '«Подсеть» не тревожит, когда у домашнего или рабочего интернета меняется последняя цифра IP.',
                            '"Subnet" stays quiet when the last number of your home or office IP changes.',
                          )}
                        </ThemedText>
                      </View>
                    )}
                  </ToggleRow>
                </RuleSection>
              ) : (
                version.data &&
                sitesOk && (
                  <Notice title={tr('Вход с нового адреса', 'Login from a new address')}>
                    {tr(
                      `Чтобы получать уведомление о входе по SSH с незнакомого адреса, обновите агент до ${LOGINS_MIN_AGENT}.`,
                      `To get notified about SSH logins from unknown addresses, update the agent to ${LOGINS_MIN_AGENT}.`,
                    )}
                  </Notice>
                )
              )}

              {/* Containers */}
              {dockerOk && (docker.data?.length ?? 0) > 0 && (
                <>
                  <RuleSection
                    {...section('docker')}
                    icon={ICON_BOX}
                    color="#2496ED"
                    title={tr('Контейнеры Docker', 'Docker containers')}
                    summary={[
                      anyRule(rules, 'container_down')?.enabled &&
                        tr('Контейнер упал', 'Container down'),
                      anyRule(rules, 'container_unhealthy')?.enabled &&
                        tr('Контейнер нездоров', 'Container unhealthy'),
                      ownContainers > 0 &&
                        tr(`свои правила: ${ownContainers}`, `own rules: ${ownContainers}`),
                    ]}
                    footer={tr(
                      'Ручная остановка и успешно завершённые задачи тревогой не считаются. Чтобы задача точно молчала, добавьте ей метку monitor.oneshot=true.',
                      'Manual stops and tasks that finished successfully are not alerts. To keep a task quiet for sure, add the label monitor.oneshot=true.',
                    )}>
                    {(['container_down', 'container_unhealthy'] as const).map((m) => {
                      const r = anyRule(rules, m);
                      const ex = r?.exclude?.length ?? 0;
                      return (
                        <ToggleRow
                          key={m}
                          icon={ICON_BOX}
                          iconColor={m === 'container_down' ? '#FF3B30' : '#FF9500'}
                          title={
                            m === 'container_down'
                              ? tr('Контейнер упал', 'Container down')
                              : tr('Контейнер нездоров', 'Container unhealthy')
                          }
                          subtitle={
                            r?.enabled
                              ? ex
                                ? tr(
                                    `для всех, кроме ${ex} ${pl(ex, 'контейнера', 'контейнеров', 'контейнеров', '', '')}`,
                                    `all except ${ex} ${pl(ex, '', '', '', 'container', 'containers')}`,
                                  )
                                : tr('для всех контейнеров', 'all containers')
                              : tr('не следим', 'off')
                          }
                          on={!!r?.enabled}
                          onToggle={(v) => setDraft(setAnyRule(rules, m, v))}
                        />
                      );
                    })}
                    <ThemedText
                      key="own"
                      style={[styles.small, styles.ownNote, { color: theme.textSecondary }]}>
                      {tr(
                        'Отдельно по контейнерам: падение, проверка здоровья, процессор, память',
                        'By container: crash, health check, CPU, memory',
                      )}
                    </ThemedText>
                    {containerNames.map((n) => {
                      const key = `c:${n}`;
                      const states = CONTAINER_METRICS.map((m) => ({
                        m,
                        ...containerAlert(rules, m, n),
                      }));
                      const active = states.filter((s) => s.on);
                      return (
                        <ToggleRow
                          key={n}
                          title={n}
                          mono
                          subtitle={
                            active.length
                              ? active
                                  .map((s) =>
                                    s.m === 'container_cpu' || s.m === 'container_memory'
                                      ? `${SHORT_LABELS[s.m]} > ${s.rule?.threshold}%`
                                      : SHORT_LABELS[s.m].toLowerCase(),
                                  )
                                  .join(' · ')
                              : tr('без алертов', 'no alerts')
                          }
                          expanded={open === key}
                          onPress={() => toggleOpen(key)}>
                          {states.map((s) => (
                            <ContainerToggle
                              key={s.m}
                              metric={s.m}
                              on={s.on}
                              viaAny={s.viaAny}
                              rule={s.rule}
                              onChange={(on, threshold) =>
                                setDraft(setContainerAlert(rules, s.m, n, on, threshold))
                              }
                            />
                          ))}
                        </ToggleRow>
                      );
                    })}
                  </RuleSection>
                </>
              )}

              {/* Kubernetes */}
              {kubeOn && (
                <RuleSection
                  {...section('kube')}
                  icon={{ ios: 'square.stack.3d.up', android: 'layers', web: 'layers' }}
                  color="#326CE5"
                  title="Kubernetes"
                  summary={KUBE_METRICS.map((m) => kubeRule(rules, m)?.enabled && KUBE_TITLES[m])}
                  footer={tr(
                    'Проверяется раз в минуту через kubectl на этом сервере.',
                    'Checked once a minute with kubectl on this server.',
                  )}>
                  {KUBE_METRICS.map((m) => {
                    const r = kubeRule(rules, m);
                    return (
                      <ToggleRow
                        key={m}
                        icon={KUBE_ICONS[m]}
                        iconColor="#326CE5"
                        title={KUBE_TITLES[m]}
                        subtitle={
                          r?.enabled
                            ? tr(
                                `дольше ${Math.round(r.forSeconds / 60)} мин${r.exclude?.length ? `, исключений: ${r.exclude.length}` : ''}`,
                                `for over ${Math.round(r.forSeconds / 60)} min${r.exclude?.length ? `, exclusions: ${r.exclude.length}` : ''}`,
                              )
                            : tr('не следим', 'off')
                        }
                        on={!!r?.enabled}
                        onToggle={(v) => setDraft(setKubeRule(rules, m, { enabled: v }))}
                      />
                    );
                  })}
                </RuleSection>
              )}

              {/* Services */}
              <RuleSection
                {...section('services')}
                icon={ICON_GEAR}
                color="#8E8E93"
                title={tr('Сервисы', 'Services')}
                summary={watched.map(
                  (r) => r.enabled && shortService(normalizeUnit(r.target ?? '')),
                )}
                footer={tr(
                  'Программы, которые должны работать всегда: nginx, база данных, бот. Сообщим, когда сервис остановится и когда снова заработает.',
                  'Programs that must always run: nginx, a database, a bot. You hear when one stops and when it is back.',
                )}>
                {watched.map((r) => {
                  const unit = normalizeUnit(r.target ?? '');
                  const svc = svcByName.get(unit);
                  const kind = svc ? serviceKind(svc) : null;
                  const stateColor =
                    kind === 'running' || kind === 'done'
                      ? theme.success
                      : kind === 'failed' || kind === 'stopped'
                        ? theme.danger
                        : theme.textSecondary;
                  return (
                    <ToggleRow
                      key={r.id}
                      icon={ICON_GEAR}
                      iconColor="#8E8E93"
                      title={shortService(unit)}
                      subtitle={
                        svc
                          ? svc.description
                          : systemd.data
                            ? tr(
                                'такого сервиса сейчас нет на сервере',
                                'no such service on the server now',
                              )
                            : undefined
                      }
                      badge={
                        kind
                          ? {
                              text: tr(
                                `сейчас ${SERVICE_STATE[kind]}`,
                                `now ${SERVICE_STATE[kind]}`,
                              ),
                              color: stateColor,
                            }
                          : undefined
                      }
                      on={r.enabled}
                      onToggle={(v) =>
                        setDraft(rules.map((x) => (x.id === r.id ? { ...x, enabled: v } : x)))
                      }
                      onDelete={() => setDraft(rules.filter((x) => x.id !== r.id))}
                    />
                  );
                })}
                {!picking ? (
                  <Pressable
                    onPress={() => setPicking(true)}
                    style={({ pressed }) => [
                      styles.row,
                      pressed && { backgroundColor: theme.backgroundSelected },
                    ]}>
                    <SymbolView
                      name={{ ios: 'plus.circle.fill', android: 'add_circle', web: 'add_circle' }}
                      size={24}
                      tintColor={theme.accent}
                    />
                    <ThemedText style={[styles.title, { color: theme.accent }]}>
                      {watched.length
                        ? tr('Следить за ещё одним сервисом', 'Watch another service')
                        : tr('Выбрать сервис', 'Choose a service')}
                    </ThemedText>
                  </Pressable>
                ) : (
                  <View style={styles.picker}>
                    <View style={styles.pickerHead}>
                      <View style={[styles.search, { backgroundColor: theme.backgroundSelected }]}>
                        <SymbolView
                          name={{ ios: 'magnifyingglass', android: 'search', web: 'search' }}
                          size={14}
                          tintColor={theme.textSecondary}
                        />
                        <TextInput
                          value={search}
                          onChangeText={setSearch}
                          placeholder={tr('Найти: nginx, postgres…', 'Search: nginx, postgres…')}
                          placeholderTextColor={theme.textSecondary}
                          autoCapitalize="none"
                          autoCorrect={false}
                          style={[styles.searchInput, { color: theme.text }]}
                        />
                      </View>
                      <Pressable
                        onPress={() => {
                          setPicking(false);
                          setSearch('');
                        }}
                        hitSlop={8}>
                        <ThemedText style={[styles.sub, styles.bold, { color: theme.accent }]}>
                          {tr('Готово', 'Done')}
                        </ThemedText>
                      </Pressable>
                    </View>
                    <ThemedText
                      style={[styles.small, styles.pickNote, { color: theme.textSecondary }]}>
                      {tr('Нажмите на сервис, чтобы следить за ним', 'Tap a service to watch it')}
                    </ThemedText>
                    {systemd.loading && !systemd.data && (
                      <SkeletonSection rows={4} header={false} />
                    )}
                    <ErrorText error={systemd.error} />
                    {candidates.map((s) => {
                      const k = serviceKind(s);
                      return (
                        <Pressable
                          key={s.name}
                          onPress={() => watchService(s.name)}
                          style={({ pressed }) => [
                            styles.pickRow,
                            pressed && { backgroundColor: theme.backgroundSelected },
                          ]}>
                          <View
                            style={[
                              styles.dot,
                              {
                                backgroundColor:
                                  k === 'running'
                                    ? theme.success
                                    : k === 'failed'
                                      ? theme.danger
                                      : theme.textSecondary,
                              },
                            ]}
                          />
                          <View style={styles.flex}>
                            <ThemedText style={styles.title} numberOfLines={1}>
                              {shortService(s.name)}
                            </ThemedText>
                            <ThemedText
                              style={[styles.sub, { color: theme.textSecondary }]}
                              numberOfLines={1}>
                              {s.description}
                            </ThemedText>
                          </View>
                          <SymbolView
                            name={{ ios: 'plus', android: 'add', web: 'add' }}
                            size={16}
                            tintColor={theme.accent}
                          />
                        </Pressable>
                      );
                    })}
                    {canAddTyped && (
                      <Pressable
                        onPress={() => watchService(typedUnit)}
                        style={({ pressed }) => [styles.pickRow, pressed && { opacity: 0.6 }]}>
                        <ThemedText style={[styles.sub, { color: theme.accent }]}>
                          {tr(
                            `Следить за «${shortService(typedUnit)}», даже если его пока нет`,
                            `Watch "${shortService(typedUnit)}" even if it doesn't exist yet`,
                          )}
                        </ThemedText>
                      </Pressable>
                    )}
                    {systemd.data && candidates.length === 0 && !canAddTyped && (
                      <ThemedText
                        style={[styles.sub, styles.pickNote, { color: theme.textSecondary }]}>
                        {tr('Ничего не найдено', 'Nothing found')}
                      </ThemedText>
                    )}
                    {!needle && systemd.data && (
                      <ThemedText
                        style={[styles.small, styles.pickNote, { color: theme.textSecondary }]}>
                        {tr(
                          'Системные сервисы скрыты — найдите их поиском.',
                          'System services are hidden — use search to find them.',
                        )}
                      </ThemedText>
                    )}
                  </View>
                )}
              </RuleSection>

              {other.length > 0 && (
                <RuleSection
                  {...section('other')}
                  icon={{ ios: 'ellipsis', android: 'more_horiz', web: 'more_horiz' }}
                  color="#5856D6"
                  title={tr('Другие правила', 'Other rules')}
                  summary={other.map((r) => r.enabled && (ruleLabel(r) || describeRule(r)))}
                  footer={tr(
                    'Созданы вручную или для контейнеров, которых больше нет.',
                    'Created manually or for containers that no longer exist.',
                  )}>
                  {other.map((r) => (
                    <ToggleRow
                      key={r.id}
                      title={ruleLabel(r) || describeRule(r)}
                      subtitle={describeRule(r)}
                      on={r.enabled}
                      onToggle={(v) =>
                        setDraft(rules.map((x) => (x.id === r.id ? { ...x, enabled: v } : x)))
                      }
                      onDelete={() => setDraft(rules.filter((x) => x.id !== r.id))}
                    />
                  ))}
                </RuleSection>
              )}
            </View>

            {!q.data.default && (
              <Pressable
                style={({ pressed }) => [styles.linkBtn, pressed && { opacity: 0.6 }]}
                onPress={async () => {
                  const s = getServer(id);
                  if (!s) return;
                  try {
                    const d = await runAgent<{ rules: AlertRule[] }>(s, ['alerts', 'defaults']);
                    const have = new Set(rules.map((r) => r.id));
                    const missing = d.rules.filter((r) => !have.has(r.id));
                    if (missing.length === 0)
                      notify(
                        tr('Уже есть', 'Already there'),
                        tr(
                          'Все правила по умолчанию уже в списке.',
                          'All default rules are already in the list.',
                        ),
                      );
                    else setDraft([...rules, ...missing]);
                  } catch {
                    notify(
                      tr('Обновите агент', 'Update the agent'),
                      tr(
                        'Правила по умолчанию есть в агенте 0.2.0 и новее.',
                        'Default rules require agent 0.2.0 or later.',
                      ),
                    );
                  }
                }}>
                <ThemedText style={[styles.sub, { color: theme.accent }]}>
                  {tr('Вернуть правила по умолчанию', 'Restore default rules')}
                </ThemedText>
              </Pressable>
            )}
          </>
        )}

        {server && server.host !== 'demo' && <HostWatch server={server} />}

        {dirty && <View style={styles.saveSpacer} />}
      </Screen>

      {/* Floating save bar */}
      {dirty && (
        <View
          style={[
            styles.saveBar,
            {
              backgroundColor: theme.backgroundElement,
              bottom: insets.bottom + 10,
              // Clear the notch in landscape; on iPad/Mac as wide as the content, not the window.
              left: Math.max(16, insets.left, (winWidth - MaxContentWidth) / 2 + 16),
              right: Math.max(16, insets.right, (winWidth - MaxContentWidth) / 2 + 16),
            },
          ]}>
          <View style={styles.flex}>
            <ThemedText style={[styles.title, styles.bold]}>
              {tr('Есть изменения', 'Unsaved changes')}
            </ThemedText>
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              {tr('заработают после сохранения', 'take effect after saving')}
            </ThemedText>
          </View>
          <SmallButton
            label={tr('Отменить', 'Discard')}
            onPress={() => setDraft(null)}
            disabled={!!busy}
          />
          <Button
            title={tr('Сохранить', 'Save')}
            onPress={save}
            loading={busy?.startsWith('alerts set')}
          />
        </View>
      )}
    </View>
  );
}

/** Turns the shared "*" rule for a container metric on or off (creating it if needed). */
function setAnyRule(rules: AlertRule[], metric: ContainerMetric, on: boolean): AlertRule[] {
  const r = anyRule(rules, metric);
  if (r) return rules.map((x) => (x === r ? { ...x, enabled: on } : x));
  if (!on) return rules;
  const rule: AlertRule = {
    id: newRuleId(),
    name: '',
    enabled: true,
    metric,
    op: '>',
    threshold: 0,
    forSeconds: metric === 'container_unhealthy' ? 60 : 0,
    target: ANY_CONTAINER,
  };
  rule.name = describeRule(rule);
  return [...rules, rule];
}

function Group({
  header,
  footer,
  children,
}: {
  header?: string;
  footer?: string;
  children: ReactNode;
}) {
  const theme = useTheme();
  const items = (Array.isArray(children) ? children.flat() : [children]).filter(Boolean);
  return (
    <View style={styles.group}>
      {header && (
        <ThemedText style={[styles.groupHeader, { color: theme.textSecondary }]}>
          {header.toUpperCase()}
        </ThemedText>
      )}
      <View style={[styles.groupBody, { backgroundColor: theme.backgroundElement }]}>
        {items.map((child, i) => (
          <View key={i}>
            {i > 0 && <View style={[styles.separator, { backgroundColor: theme.border }]} />}
            {child}
          </View>
        ))}
      </View>
      {footer && (
        <ThemedText style={[styles.groupFooter, { color: theme.textSecondary }]}>
          {footer}
        </ThemedText>
      )}
    </View>
  );
}

/** A folded set of rules: closed, it says what is watched. */
function RuleSection({
  icon,
  color,
  title,
  summary,
  footer,
  isOpen,
  onOpen,
  children,
}: {
  icon: Icon;
  color: string;
  title: string;
  /** Names of what is on. */
  summary: string | (string | false | undefined)[];
  footer?: string;
  isOpen: boolean;
  onOpen: () => void;
  children: ReactNode;
}) {
  const theme = useTheme();
  const on = (Array.isArray(summary) ? summary : [summary]).filter(Boolean).join(', ');
  const items = (Array.isArray(children) ? children.flat() : [children]).filter(Boolean);
  return (
    <View style={[styles.groupBody, { backgroundColor: theme.backgroundElement }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: isOpen }}
        onPress={onOpen}
        style={({ pressed }) => [
          styles.row,
          pressed && { backgroundColor: theme.backgroundSelected },
        ]}>
        <IconBox icon={icon} color={on ? color : '#8E8E93'} />
        <View style={styles.flex}>
          <ThemedText style={[styles.title, styles.bold]}>{title}</ThemedText>
          {!isOpen && (
            <ThemedText style={[styles.sub, { color: theme.textSecondary }]} numberOfLines={2}>
              {on || tr('не следим', 'off')}
            </ThemedText>
          )}
        </View>
        <SymbolView
          name={
            isOpen
              ? { ios: 'chevron.up', android: 'expand_less', web: 'expand_less' }
              : { ios: 'chevron.down', android: 'expand_more', web: 'expand_more' }
          }
          size={13}
          weight="semibold"
          tintColor={theme.textSecondary}
        />
      </Pressable>
      {isOpen &&
        items.map((child, i) => (
          <View key={i}>
            <View style={[styles.separator, { backgroundColor: theme.border }]} />
            {child}
          </View>
        ))}
      {isOpen && footer && (
        <>
          <View style={[styles.separator, { backgroundColor: theme.border }]} />
          <ThemedText style={[styles.sectionFooter, { color: theme.textSecondary }]}>
            {footer}
          </ThemedText>
        </>
      )}
    </View>
  );
}

function Notice({ title, tone, children }: { title: string; tone?: string; children: ReactNode }) {
  const theme = useTheme();
  return (
    <View style={[styles.notice, { backgroundColor: theme.backgroundElement }]}>
      <ThemedText style={[styles.title, styles.bold, tone ? { color: tone } : null]}>
        {title}
      </ThemedText>
      <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>{children}</ThemedText>
    </View>
  );
}

function IconBox({ icon, color }: { icon: Icon; color: string }) {
  return (
    <View style={[styles.iconBox, { backgroundColor: color }]}>
      <SymbolView name={icon} size={15} tintColor="#fff" />
    </View>
  );
}

function SmallButton({
  label,
  onPress,
  disabled,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      style={({ pressed }) => [
        styles.smallBtn,
        { backgroundColor: theme.backgroundSelected, opacity: disabled ? 0.4 : pressed ? 0.6 : 1 },
      ]}>
      <ThemedText style={[styles.smallBtnText, { color: theme.accent }]}>{label}</ThemedText>
    </Pressable>
  );
}

function ToggleRow({
  icon,
  iconColor,
  title,
  subtitle,
  badge,
  on,
  onToggle,
  onPress,
  onDelete,
  expanded,
  mono,
  children,
}: {
  icon?: Icon;
  iconColor?: string;
  title: string;
  subtitle?: string;
  badge?: { text: string; color: string };
  on?: boolean;
  onToggle?: (v: boolean) => void;
  onPress?: () => void;
  onDelete?: () => void;
  expanded?: boolean;
  mono?: boolean;
  children?: ReactNode;
}) {
  const theme = useTheme();
  return (
    <View>
      <Pressable
        onPress={onPress}
        disabled={!onPress}
        style={({ pressed }) => [
          styles.row,
          pressed && { backgroundColor: theme.backgroundSelected },
        ]}>
        {icon && <IconBox icon={icon} color={iconColor ?? theme.textSecondary} />}
        <View style={styles.flex}>
          <ThemedText style={[styles.title, mono && styles.mono]} numberOfLines={1}>
            {title}
          </ThemedText>
          {subtitle ? (
            <ThemedText
              style={[
                styles.sub,
                { color: onToggle && onPress && on ? theme.accent : theme.textSecondary },
              ]}
              numberOfLines={2}>
              {subtitle}
            </ThemedText>
          ) : null}
          {badge && (
            <View style={styles.badge}>
              <View style={[styles.dot, { backgroundColor: badge.color }]} />
              <ThemedText style={[styles.small, { color: badge.color }]}>{badge.text}</ThemedText>
            </View>
          )}
        </View>
        {onDelete && (
          <Pressable onPress={onDelete} hitSlop={8} style={styles.trash}>
            <SymbolView
              name={{ ios: 'trash', android: 'delete', web: 'delete' }}
              size={17}
              tintColor={theme.danger}
            />
          </Pressable>
        )}
        {onToggle && <Switch style={styles.switch} value={!!on} onValueChange={onToggle} />}
        {!onToggle && onPress && (
          <SymbolView
            name={
              expanded
                ? { ios: 'chevron.up', android: 'expand_less', web: 'expand_less' }
                : { ios: 'chevron.down', android: 'expand_more', web: 'expand_more' }
            }
            size={13}
            tintColor={theme.textSecondary}
          />
        )}
      </Pressable>
      {expanded && children ? <View style={styles.expanded}>{children}</View> : null}
    </View>
  );
}

function Choice({
  label,
  active,
  onPress,
}: {
  label: string;
  active: boolean;
  onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      style={[
        styles.choice,
        { backgroundColor: active ? theme.accent : theme.backgroundSelected },
      ]}>
      <ThemedText style={[styles.choiceText, { color: active ? '#fff' : theme.text }]}>
        {label}
      </ThemedText>
    </Pressable>
  );
}

function ThresholdEditor({
  presets,
  unit,
  threshold,
  forSeconds,
  onChange,
  hideDuration,
  label,
}: {
  presets: number[];
  unit: string;
  threshold: number;
  forSeconds: number;
  onChange: (patch: { threshold?: number; forSeconds?: number }) => void;
  hideDuration?: boolean;
  label?: string;
}) {
  const theme = useTheme();
  return (
    <View style={styles.editor}>
      <ThemedText style={[styles.editorLabel, { color: theme.textSecondary }]}>
        {label ??
          tr(
            `Уведомить, если выше${unit.startsWith(' ') ? `, ${unit.trim()}` : ''}`,
            `Notify if above${unit.startsWith(' ') ? `, ${unit.trim()}` : ''}`,
          )}
      </ThemedText>
      <View style={styles.choices}>
        {presets.map((p) => (
          <Choice
            key={p}
            label={unit.startsWith(' ') ? String(p) : `${p}${unit}`}
            active={threshold === p}
            onPress={() => onChange({ threshold: p })}
          />
        ))}
      </View>
      {!hideDuration && (
        <>
          <ThemedText style={[styles.editorLabel, { color: theme.textSecondary }]}>
            {tr('И держится не меньше', 'And lasts at least')}
          </ThemedText>
          <View style={styles.choices}>
            {DURATION_PRESETS.map(([sec, label]) => (
              <Choice
                key={sec}
                label={label}
                active={forSeconds === sec}
                onPress={() => onChange({ forSeconds: sec })}
              />
            ))}
          </View>
        </>
      )}
    </View>
  );
}

function ContainerToggle({
  metric,
  on,
  viaAny,
  rule,
  onChange,
}: {
  metric: ContainerMetric;
  on: boolean;
  viaAny: boolean;
  rule?: AlertRule;
  onChange: (on: boolean, threshold?: number) => void;
}) {
  const theme = useTheme();
  const withThreshold = metric === 'container_cpu' || metric === 'container_memory';
  const title =
    metric === 'container_down'
      ? tr('Упал или перезапускается', 'Down or restarting')
      : metric === 'container_unhealthy'
        ? tr('Не проходит проверку здоровья', 'Failing health check')
        : metric === 'container_cpu'
          ? tr('Нагружает процессор', 'High CPU')
          : tr('Занимает много памяти', 'High memory');
  return (
    <View style={[styles.subRow, { borderTopColor: theme.border }]}>
      <View style={styles.subRowHead}>
        <View style={styles.flex}>
          <ThemedText style={styles.sub2}>{title}</ThemedText>
          {on && viaAny ? (
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              {tr('по общему правилу для всех контейнеров', 'via the rule for all containers')}
            </ThemedText>
          ) : on && withThreshold && rule ? (
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              {tr(
                `выше ${rule.threshold}% дольше ${durationText(rule.forSeconds)}`,
                `above ${rule.threshold}% for over ${durationText(rule.forSeconds)}`,
              )}
            </ThemedText>
          ) : null}
        </View>
        <Switch style={styles.switch} value={on} onValueChange={(v) => onChange(v)} />
      </View>
      {on && withThreshold && rule && (
        <ThresholdEditor
          presets={PERCENT_PRESETS}
          unit="%"
          threshold={rule.threshold}
          forSeconds={rule.forSeconds}
          hideDuration
          onChange={(p) => p.threshold != null && onChange(true, p.threshold)}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  loginEditor: { gap: 8, paddingTop: 4 },
  flex: { flex: 1 },
  bold: { fontWeight: '600' },
  loader: { marginTop: 16 },
  card: { borderRadius: 16, padding: 16, gap: 12 },
  switch: { alignSelf: 'center' },
  cardRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  cardTitle: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  bigIcon: {
    width: 40,
    height: 40,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  divider: { height: StyleSheet.hairlineWidth },
  firing: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  group: { gap: 6 },
  sections: { gap: 8 },
  sectionFooter: { fontSize: 13, lineHeight: 18, paddingHorizontal: 16, paddingVertical: 10 },
  ownNote: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 6 },
  groupHeader: { fontSize: 13, lineHeight: 18, marginLeft: 16 },
  groupFooter: { fontSize: 13, lineHeight: 18, marginHorizontal: 16 },
  groupBody: { borderRadius: 12, overflow: 'hidden' },
  separator: { height: StyleSheet.hairlineWidth, marginLeft: 16 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 52,
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  iconBox: {
    width: 29,
    height: 29,
    borderRadius: 7,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: { fontSize: 16, lineHeight: 21 },
  mono: { fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }), fontSize: 15 },
  sub: { fontSize: 13, lineHeight: 18 },
  sub2: { fontSize: 15, lineHeight: 20 },
  small: { fontSize: 12, lineHeight: 16 },
  badge: { flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 2 },
  dot: { width: 7, height: 7, borderRadius: 3.5 },
  trash: { padding: 4 },
  expanded: { paddingHorizontal: 16, paddingBottom: 12, gap: 4 },
  editor: { gap: 8, paddingTop: 4 },
  editorLabel: { fontSize: 12, lineHeight: 16, fontWeight: '600' },
  choices: { flexDirection: 'row', gap: 6 },
  choice: {
    flex: 1,
    height: 34,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  choiceText: { fontSize: 14, lineHeight: 18, fontWeight: '600' },
  subRow: { borderTopWidth: StyleSheet.hairlineWidth, paddingVertical: 10, gap: 8 },
  subRowHead: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  notice: { borderRadius: 12, padding: 14, gap: 4 },
  picker: { paddingVertical: 10 },
  pickerHead: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16 },
  search: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderRadius: 10,
    paddingHorizontal: 10,
    height: 36,
  },
  searchInput: { flex: 1, fontSize: 16, paddingVertical: 0 },
  pickRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 9,
  },
  pickNote: { paddingHorizontal: 16, paddingTop: 8, paddingBottom: 4 },
  linkBtn: { alignItems: 'center', paddingVertical: 4 },
  smallBtn: { borderRadius: 15, paddingHorizontal: 12, height: 30, justifyContent: 'center' },
  smallBtnText: { fontSize: 14, lineHeight: 18, fontWeight: '600' },
  saveSpacer: { height: 70 },
  saveBar: {
    position: 'absolute',
    left: 16,
    right: 16,
    borderRadius: 16,
    padding: 10,
    paddingLeft: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    shadowColor: '#000',
    shadowOpacity: 0.15,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 4 },
    elevation: 6,
  },
});

const KUBE_PRESENT =
  'if command -v kubectl >/dev/null 2>&1 || command -v k3s >/dev/null 2>&1 || command -v microk8s >/dev/null 2>&1 || [ -x /var/lib/rancher/rke2/bin/kubectl ]; then echo yes; else echo no; fi';
const KUBE_TITLES: Record<KubeMetric, string> = {
  k8s_pod: tr('Под в аварии', 'Pod failing'),
  k8s_node: tr('Нода не готова', 'Node not ready'),
  k8s_workload: tr('Не хватает реплик', 'Replicas missing'),
};
const KUBE_ICONS: Record<KubeMetric, Icon> = {
  k8s_pod: { ios: 'shippingbox', android: 'inventory_2', web: 'inventory_2' },
  k8s_node: { ios: 'server.rack', android: 'dns', web: 'dns' },
  k8s_workload: { ios: 'square.stack.3d.up', android: 'layers', web: 'layers' },
};
