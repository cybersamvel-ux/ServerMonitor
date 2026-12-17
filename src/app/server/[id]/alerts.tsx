import { Stack, router, useLocalSearchParams } from 'expo-router';
import { SymbolView, type SymbolViewProps } from 'expo-symbols';
import { useEffect, useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
  Platform,
  Pressable,
  StyleSheet,
  Switch,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Button } from '@/components/button';
import { HostWatch } from '@/components/host-watch';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { ErrorText, notify } from '@/components/ui';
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
import { useDeviceKey } from '@/lib/device-key';
import { SegmentedControl } from '@/components/segmented-control';
import {
  ANY_CONTAINER,
  CONTAINER_METRICS,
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
} from '@/lib/alerts';
import {
  backgroundAvailable,
  checkAlertsNow,
  loadAlertSettings,
  setBackgroundChecks,
  triggerBackgroundForTesting,
} from '@/lib/background';
import { plural } from '@/lib/format';
import {
  getPushToken,
  requestNotificationPermission,
  showLocalNotification,
} from '@/lib/notifications';
import { getServer, updateServer, useServer } from '@/lib/servers';
import {
  SERVICE_STATE,
  SYSTEM_SERVICE,
  serviceKind,
  shortService,
  type Service,
} from '@/lib/services';

type Icon = SymbolViewProps['name'];

const PERCENT_PRESETS = [70, 80, 90, 95];
const LOAD_PRESETS = [1, 2, 4, 8];
const DURATION_PRESETS: [number, string][] = [
  [0, 'сразу'],
  [60, '1 мин'],
  [300, '5 мин'],
  [900, '15 мин'],
];

const MBIT_PRESETS = [100, 300, 500, 900];
const SSL_PRESETS = [7, 14, 21, 30];

const NET_NOTE: Partial<Record<ServerMetric, string>> = {
  net_usage: 'нужна скорость порта на экране «Трафик»',
  traffic_quota: 'нужен лимит тарифа на экране «Трафик»',
};

const SERVER_META: Record<ServerMetric, { title: string; icon: Icon; color: string }> = {
  ssl_days: {
    title: 'Истекает SSL-сертификат',
    icon: { ios: 'lock.fill', android: 'lock', web: 'lock' },
    color: '#30B0C7',
  },
  net_in: {
    title: 'Входящий трафик',
    icon: { ios: 'arrow.down.circle', android: 'download', web: 'download' },
    color: '#34C759',
  },
  net_out: {
    title: 'Исходящий трафик',
    icon: { ios: 'arrow.up.circle', android: 'upload', web: 'upload' },
    color: '#007AFF',
  },
  net_usage: {
    title: 'Канал забит',
    icon: { ios: 'gauge.with.dots.needle.100percent', android: 'speed', web: 'speed' },
    color: '#FF3B30',
  },
  traffic_quota: {
    title: 'Заканчивается трафик',
    icon: { ios: 'chart.pie.fill', android: 'data_usage', web: 'data_usage' },
    color: '#FF9500',
  },
  cpu: {
    title: 'Процессор',
    icon: { ios: 'cpu', android: 'memory', web: 'memory' },
    color: '#007AFF',
  },
  memory: {
    title: 'Память',
    icon: { ios: 'memorychip', android: 'memory', web: 'memory' },
    color: '#34C759',
  },
  disk: {
    title: 'Диск',
    icon: { ios: 'internaldrive', android: 'storage', web: 'storage' },
    color: '#FF9500',
  },
  swap: {
    title: 'Swap',
    icon: { ios: 'arrow.left.arrow.right', android: 'swap_horiz', web: 'swap_horiz' },
    color: '#AF52DE',
  },
  load1: {
    title: 'Средняя нагрузка',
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
  if (!sec) return 'сразу';
  return sec < 60 ? `${sec} с` : `${Math.round(sec / 60)} мин`;
}

function ago(ts: number) {
  const min = Math.round((Date.now() - ts) / 60_000);
  if (min < 1) return 'только что';
  if (min < 60) return `${min} мин назад`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} ${plural(h, 'час', 'часа', 'часов')} назад`;
  return new Date(ts).toLocaleString('ru-RU', {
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
  const toggleOpen = (key: string) => setOpen((o) => (o === key ? null : key));
  const [picking, setPicking] = useState(!!serviceParam);
  const [search, setSearch] = useState(serviceParam ? shortService(serviceParam) : '');

  const [bg, setBg] = useState<{ enabled: boolean; available: boolean } | null>(null);
  useEffect(() => {
    Promise.all([loadAlertSettings(), backgroundAvailable()]).then(([s, available]) =>
      setBg({ enabled: s.background, available }),
    );
  }, []);

  const dockerOk = supportsDocker(version.data?.version);
  const netOk = agentAtLeast(version.data?.version, '0.2.4');
  const sslOk = agentAtLeast(version.data?.version, '0.2.5');
  const sitesOk = agentAtLeast(version.data?.version, SITES_MIN_AGENT);
  const loginsOk = agentAtLeast(version.data?.version, LOGINS_MIN_AGENT);
  const phoneKey = useDeviceKey().key;
  const containerNames = [...new Set((docker.data ?? []).map((c) => c.name))].sort();
  const muted = !!server?.alertsMuted;

  const save = () =>
    run(['alerts', 'set', base64Encode(JSON.stringify({ rules }))], {
      onDone: () => {
        setDraft(null);
        q.refresh();
      },
    });

  const toggleMute = async (isMuted: boolean) => {
    updateServer(id, { alertsMuted: isMuted });
    // Push goes straight from the agent: drop or re-add this phone's token there.
    const token = await getPushToken().catch(() => null);
    if (token && (await run(['push', isMuted ? 'remove' : 'add', token])) && !isMuted) {
      const s = getServer(id);
      if (s) syncNotifyPrefs(s);
    }
  };

  const enablePush = async () => {
    const token = await getPushToken();
    if (!token) {
      notify(
        'Push пока недоступен',
        'Для push нужна сборка приложения, связанная с EAS-проектом. Пока работает фоновая проверка.',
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

  const testLocal = async () => {
    if (!(await requestNotificationPermission())) {
      notify('Нет разрешения', 'Разрешите уведомления для приложения в настройках телефона.');
      return;
    }
    await showLocalNotification(
      '🔔 Проверка уведомлений',
      'Если вы это видите, уведомления работают.',
      { serverId: id },
    );
  };

  const toggleBackground = async (enabled: boolean) => {
    if (enabled && !(await requestNotificationPermission())) {
      notify('Нет разрешения', 'Разрешите уведомления в настройках телефона.');
      return;
    }
    await setBackgroundChecks(enabled);
    setBg((s) => (s ? { ...s, enabled } : s));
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
  const other = rules.filter((r) => !shown.has(r));

  // ---------- status ----------

  const enabledCount = rules.filter((r) => r.enabled).length;
  const clearedAt = server?.eventsClearedAt ?? 0;
  const evs = (events.data ?? []).filter((e) => e.ts > clearedAt).sort((a, b) => b.ts - a.ts);
  const lastByKey = new Map<string, AlertEvent>();
  for (const e of evs) {
    const k = `${e.ruleId}|${e.subject ?? ''}`;
    if (!lastByKey.has(k)) lastByKey.set(k, e);
  }
  const firing = [...lastByKey.values()].filter((e) => e.state === 'firing');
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
        <Stack.Screen
          options={{
            headerRight: () => (
              <Pressable
                hitSlop={8}
                accessibilityLabel="История срабатываний"
                onPress={() => router.push({ pathname: '/server/[id]/history', params: { id } })}
                style={styles.headerButton}>
                <SymbolView
                  name={{
                    ios: 'clock.arrow.circlepath',
                    android: 'history',
                    web: 'history',
                  }}
                  size={19}
                  weight="medium"
                  tintColor={theme.text}
                />
                {firing.length > 0 && (
                  <View style={[styles.headerBadge, { backgroundColor: theme.danger }]} />
                )}
              </Pressable>
            ),
          }}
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
                  ? 'Агент не следит'
                  : firing.length
                    ? `Срабатывает: ${firing.length}`
                    : muted
                      ? 'Уведомления выключены'
                      : 'Всё спокойно'}
              </ThemedText>
              <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                {evs[0] && !firing.length ? `последнее событие ${ago(evs[0].ts)} · ` : ''}
                {q.data
                  ? `${enabledCount} ${plural(enabledCount, 'правило включено', 'правила включено', 'правил включено')}${q.data.default && !dirty ? ' · по умолчанию' : ''}`
                  : 'загрузка правил…'}
              </ThemedText>
            </View>
          </View>
          {firing.map((e) => (
            <View key={e.id} style={[styles.firing, { backgroundColor: `${theme.danger}14` }]}>
              <View style={[styles.dot, { backgroundColor: theme.danger }]} />
              <ThemedText style={[styles.flex, styles.sub]} numberOfLines={2}>
                {e.message}
              </ThemedText>
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                {ago(e.ts)}
              </ThemedText>
            </View>
          ))}
          <View style={[styles.divider, { backgroundColor: theme.border }]} />
          <View style={styles.cardRow}>
            <View style={styles.flex}>
              <ThemedText style={styles.title}>Уведомления с этого сервера</ThemedText>
              <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                {muted ? 'не приходят, события только записываются' : 'приходят на этот телефон'}
              </ThemedText>
            </View>
            <Switch value={!muted} onValueChange={(on) => toggleMute(!on)} />
          </View>
        </View>

        {daemonDown && (
          <Notice title="Демон агента не запущен" tone={theme.danger}>
            Правила никто не проверяет. Запустите сервис smagent в разделе «Сервисы» или
            переустановите агент на экране сервера.
          </Notice>
        )}
        {version.data && !dockerOk && (
          <Notice title="Обновите агент" tone={theme.warning}>
            Алерты по контейнерам и правила по умолчанию есть в агенте 0.2.0 и новее.
          </Notice>
        )}
        {q.data?.default && !dirty && (
          <Notice title="Работают правила по умолчанию">
            Агент следит за процессором, памятью, диском и падениями контейнеров. Измените
            что-нибудь ниже и сохраните, чтобы настроить под себя.
          </Notice>
        )}
        <ErrorText error={q.error} />
        {q.loading && !q.data && <ActivityIndicator style={styles.loader} />}

        {q.data && (
          <>
            {/* Server metrics */}
            <Group
              header="Сервер"
              footer="Нажмите на включённое правило, чтобы выбрать порог и сколько он должен держаться.">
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
                        ? `выше ${r.threshold}${unit}${r.forSeconds ? ` дольше ${durationText(r.forSeconds)}` : ''}`
                        : 'не следим'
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
            </Group>

            {/* Network */}
            {netOk ? (
              <Group
                header="Сеть и трафик"
                footer="Скорость — среднее за 15 секунд на основном интерфейсе. «Канал забит» и «Заканчивается трафик» работают, когда на экране «Трафик» указаны скорость порта и лимит тарифа.">
                {NET_METRICS.map((m) => {
                  const r = serverRule(rules, m);
                  const on = !!r?.enabled;
                  const key = `n:${m}`;
                  const unit = metricUnit(m);
                  const meta = SERVER_META[m];
                  const word = m === 'traffic_quota' ? 'израсходовано больше' : 'выше';
                  return (
                    <ToggleRow
                      key={m}
                      icon={meta.icon}
                      iconColor={meta.color}
                      title={meta.title}
                      subtitle={
                        on && r
                          ? `${word} ${r.threshold}${unit}${r.forSeconds ? ` дольше ${durationText(r.forSeconds)}` : ''}`
                          : (NET_NOTE[m] ?? 'не следим')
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
              </Group>
            ) : (
              version.data && (
                <Notice title="Алерты по трафику">
                  Чтобы следить за скоростью сети и лимитом трафика, обновите агент до 0.2.4 или
                  новее.
                </Notice>
              )
            )}

            {/* Certificates */}
            {sslOk ? (
              <Group
                header="Сайты"
                footer={
                  sitesOk
                    ? 'Сертификаты агент проверяет раз в час, самоподписанные не учитываются. Сайты — раз в минуту; список сайтов — на экране «Сайты».'
                    : 'Агент раз в час проверяет сертификаты Let’s Encrypt, nginx, Apache и Caddy и следит за тем, что истекает раньше всех. Самоподписанные не учитываются.'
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
                      subtitle={on && r ? `меньше чем за ${r.threshold} дн. до конца` : 'не следим'}
                      on={on}
                      onToggle={(v) => setDraft(setServerRule(rules, m, { enabled: v }))}
                      expanded={open === key && on}
                      onPress={on ? () => toggleOpen(key) : undefined}>
                      {r && (
                        <ThresholdEditor
                          presets={SSL_PRESETS}
                          unit=" дн."
                          label="Уведомить, когда до конца осталось меньше, дн."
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
                    title="Сайт не отвечает"
                    subtitle={
                      sr?.enabled
                        ? `любой сайт из списка${sr.forSeconds ? `, дольше ${Math.round(sr.forSeconds / 60)} мин` : ''}`
                        : 'не следим'
                    }
                    on={!!sr?.enabled}
                    onToggle={(v) => setDraft(setSiteRule(rules, { enabled: v }))}
                    onPress={() => router.push({ pathname: '/server/[id]/sites', params: { id } })}
                  />
                )}
              </Group>
            ) : (
              version.data && (
                <Notice title="Алерт по SSL-сертификатам">
                  Чтобы получать уведомление до истечения сертификата, обновите агент до 0.2.5 или
                  новее.
                </Notice>
              )
            )}

            {/* Disk */}
            {loginsOk && (
              <Group
                header="Диск и бэкапы"
                footer="Прогноз — по истории, которую агент записывает раз в час. Диски — SMART, RAID (mdadm) и ZFS раз в 30 минут.">
                <ToggleRow
                  icon={{
                    ios: 'chart.line.uptrend.xyaxis',
                    android: 'trending_up',
                    web: 'trending_up',
                  }}
                  iconColor="#FF9500"
                  title="Диск скоро заполнится"
                  subtitle={dr?.enabled ? `быстрее чем за ${dr.threshold} дн.` : 'не следим'}
                  on={!!dr?.enabled}
                  onToggle={(on) => setDraft(setSingleRule(rules, 'disk_days', { enabled: on }))}
                  expanded={open === 'diskdays' && !!dr?.enabled}
                  onPress={dr?.enabled ? () => toggleOpen('diskdays') : undefined}>
                  {dr && (
                    <View style={styles.loginEditor}>
                      <SegmentedControl<number>
                        value={dr.threshold}
                        options={[3, 7, 14, 30].map((d) => ({ value: d, label: `${d} дн.` }))}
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
                  title="Заканчиваются inode"
                  subtitle={ir?.enabled ? `больше ${ir.threshold}%` : 'не следим'}
                  on={!!ir?.enabled}
                  onToggle={(on) => setDraft(setSingleRule(rules, 'inodes', { enabled: on }))}
                  expanded={open === 'inodes' && !!ir?.enabled}
                  onPress={ir?.enabled ? () => toggleOpen('inodes') : undefined}>
                  {ir && (
                    <View style={styles.loginEditor}>
                      <SegmentedControl<number>
                        value={ir.threshold}
                        options={[80, 90, 95].map((d) => ({ value: d, label: `${d}%` }))}
                        onChange={(v) => setDraft(setSingleRule(rules, 'inodes', { threshold: v }))}
                      />
                      <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                        Когда inode кончаются, новые файлы не создаются даже при свободном месте.
                      </ThemedText>
                    </View>
                  )}
                </ToggleRow>
                <ToggleRow
                  icon={{ ios: 'internaldrive', android: 'storage', web: 'storage' }}
                  iconColor="#FF3B30"
                  title="Проблема с дисками"
                  subtitle={hr?.enabled ? 'SMART, RAID, ZFS' : 'не следим'}
                  on={!!hr?.enabled}
                  onToggle={(on) => setDraft(setSingleRule(rules, 'disk_health', { enabled: on }))}
                />
                <ToggleRow
                  icon={{
                    ios: 'externaldrive.badge.timemachine',
                    android: 'backup',
                    web: 'backup',
                  }}
                  iconColor="#5856D6"
                  title="Бэкапы"
                  subtitle={
                    backups.length
                      ? `${backups.filter((b) => b.enabled).length} из ${backups.length} под присмотром`
                      : 'настроить на экране «Бэкапы»'
                  }
                  onPress={() => router.push(`/server/${id}/backups`)}
                />
              </Group>
            )}

            {/* Logins */}
            {loginsOk ? (
              <Group
                header="Безопасность"
                footer={`Обновления: агент раз в 6 часов смотрит список ожидающих обновлений безопасности (сам ничего не ставит) и напомнит, если они висят дольше выбранного срока. Вход: агент следит за успешными входами по SSH и сообщит о входе с адреса, которого раньше не было. Первые 30 дней истории он запоминает молча.${phoneExcluded ? ' Входы самого приложения (ключом этого телефона) не считаются.' : server?.authType === 'password' ? ' Приложение входит по паролю — его входы с новых адресов мобильной сети тоже будут приходить; перейдите на вход по ключу, чтобы этого не было.' : ''}`}>
                <ToggleRow
                  icon={{
                    ios: 'shield.lefthalf.filled',
                    android: 'security_update_good',
                    web: 'security_update_good',
                  }}
                  iconColor="#FF3B30"
                  title="Обновления безопасности висят"
                  subtitle={ur?.enabled ? `дольше ${ur.threshold} дн.` : 'не следим'}
                  on={!!ur?.enabled}
                  onToggle={(on) => setDraft(setSecUpdatesRule(rules, { enabled: on }))}
                  expanded={open === 'secupd' && !!ur?.enabled}
                  onPress={ur?.enabled ? () => toggleOpen('secupd') : undefined}>
                  {ur && (
                    <View style={styles.loginEditor}>
                      <SegmentedControl<number>
                        value={ur.threshold}
                        options={[3, 7, 14, 30].map((d) => ({ value: d, label: `${d} дн.` }))}
                        onChange={(v) => setDraft(setSecUpdatesRule(rules, { threshold: v }))}
                      />
                    </View>
                  )}
                </ToggleRow>
                <ToggleRow
                  icon={{ ios: 'person.badge.key.fill', android: 'key', web: 'key' }}
                  iconColor="#AF52DE"
                  title="Вход с нового адреса"
                  subtitle={
                    lr?.enabled
                      ? lr.threshold >= 1
                        ? 'новая подсеть (/24)'
                        : 'каждый новый IP'
                      : 'не следим'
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
                          { value: 1, label: 'Новая подсеть' },
                          { value: 0, label: 'Каждый новый IP' },
                        ]}
                        onChange={(v) => setDraft(setLoginRule(rules, { threshold: v }))}
                      />
                      <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                        «Подсеть» не тревожит, когда у домашнего или рабочего интернета меняется
                        последняя цифра IP.
                      </ThemedText>
                    </View>
                  )}
                </ToggleRow>
              </Group>
            ) : (
              version.data &&
              sitesOk && (
                <Notice title="Вход с нового адреса">
                  Чтобы получать уведомление о входе по SSH с незнакомого адреса, обновите агент до{' '}
                  {LOGINS_MIN_AGENT}.
                </Notice>
              )
            )}

            {/* Containers */}
            {dockerOk && (docker.data?.length ?? 0) > 0 && (
              <>
                <Group
                  header="Все контейнеры Docker"
                  footer="Действует на каждый контейнер, в том числе новые. «Упал» — ошибка, нехватка памяти или перезапуски по кругу. Остановку вручную и разовые задачи, завершившиеся успешно, агент тревогой не считает. Чтобы задача точно не тревожила, добавьте ей метку monitor.oneshot=true в docker-compose.">
                  {(['container_down', 'container_unhealthy'] as const).map((m) => {
                    const r = anyRule(rules, m);
                    const ex = r?.exclude?.length ?? 0;
                    return (
                      <ToggleRow
                        key={m}
                        icon={ICON_BOX}
                        iconColor={m === 'container_down' ? '#FF3B30' : '#FF9500'}
                        title={m === 'container_down' ? 'Контейнер упал' : 'Контейнер нездоров'}
                        subtitle={
                          r?.enabled
                            ? ex
                              ? `для всех, кроме ${ex} ${plural(ex, 'контейнера', 'контейнеров', 'контейнеров')}`
                              : 'для всех контейнеров'
                            : 'не следим'
                        }
                        on={!!r?.enabled}
                        onToggle={(v) => setDraft(setAnyRule(rules, m, v))}
                      />
                    );
                  })}
                </Group>

                <Group
                  header="Отдельные контейнеры"
                  footer="Нажмите на контейнер, чтобы выбрать, о чём уведомлять: падение, проверка здоровья, процессор, память.">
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
                            : 'без алертов'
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
                </Group>
              </>
            )}

            {/* Services */}
            <Group
              header="Сервисы"
              footer="Сервисы — программы, которые постоянно работают на сервере: веб-сервер (nginx), база данных, бот, сам Docker. Выберите важные: агент раз в минуту проверяет их, и если сервис остановился или упал, придёт уведомление. Когда он снова заработает — ещё одно.">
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
                          ? 'такого сервиса сейчас нет на сервере'
                          : undefined
                    }
                    badge={
                      kind
                        ? { text: `сейчас ${SERVICE_STATE[kind]}`, color: stateColor }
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
                    {watched.length ? 'Следить за ещё одним сервисом' : 'Выбрать сервис'}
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
                        placeholder="Найти: nginx, postgres…"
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
                        Готово
                      </ThemedText>
                    </Pressable>
                  </View>
                  <ThemedText
                    style={[styles.small, styles.pickNote, { color: theme.textSecondary }]}>
                    Нажмите на сервис, чтобы следить за ним
                  </ThemedText>
                  {systemd.loading && !systemd.data && <ActivityIndicator />}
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
                        Следить за «{shortService(typedUnit)}», даже если его пока нет
                      </ThemedText>
                    </Pressable>
                  )}
                  {systemd.data && candidates.length === 0 && !canAddTyped && (
                    <ThemedText
                      style={[styles.sub, styles.pickNote, { color: theme.textSecondary }]}>
                      Ничего не найдено
                    </ThemedText>
                  )}
                  {!needle && systemd.data && (
                    <ThemedText
                      style={[styles.small, styles.pickNote, { color: theme.textSecondary }]}>
                      Системные сервисы скрыты — найдите их поиском.
                    </ThemedText>
                  )}
                </View>
              )}
            </Group>

            {other.length > 0 && (
              <Group
                header="Другие правила"
                footer="Созданы вручную или для контейнеров, которых больше нет.">
                {other.map((r) => (
                  <ToggleRow
                    key={r.id}
                    title={r.name || describeRule(r)}
                    subtitle={describeRule(r)}
                    on={r.enabled}
                    onToggle={(v) =>
                      setDraft(rules.map((x) => (x.id === r.id ? { ...x, enabled: v } : x)))
                    }
                    onDelete={() => setDraft(rules.filter((x) => x.id !== r.id))}
                  />
                ))}
              </Group>
            )}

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
                      notify('Уже есть', 'Все правила по умолчанию уже в списке.');
                    else setDraft([...rules, ...missing]);
                  } catch {
                    notify('Обновите агент', 'Правила по умолчанию есть в агенте 0.2.0 и новее.');
                  }
                }}>
                <ThemedText style={[styles.sub, { color: theme.accent }]}>
                  Вернуть правила по умолчанию
                </ThemedText>
              </Pressable>
            )}
          </>
        )}

        {server && server.host !== 'demo' && <HostWatch server={server} />}

        {/* Phone */}
        <Group
          header="Как уведомления попадают на телефон"
          footer="Push приходит сразу: агент сам отправляет его на телефон. Фоновая проверка — запасной путь: телефон сам заходит на серверы примерно раз в 15 минут, когда разрешит система.">
          <View style={styles.row}>
            <IconBox icon={{ ios: 'bolt.fill', android: 'bolt', web: 'bolt' }} color="#FF9500" />
            <View style={styles.flex}>
              <ThemedText style={styles.title}>Push от сервера</ThemedText>
              <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                мгновенно, даже когда приложение закрыто
              </ThemedText>
            </View>
            <SmallButton label="Подключить" disabled={!!busy || muted} onPress={enablePush} />
          </View>
          <View style={styles.row}>
            <IconBox
              icon={{ ios: 'arrow.clockwise', android: 'sync', web: 'sync' }}
              color="#34C759"
            />
            <View style={styles.flex}>
              <ThemedText style={styles.title}>Фоновая проверка</ThemedText>
              <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                {bg && !bg.available && Platform.OS !== 'web'
                  ? 'запрещена системой (энергосбережение)'
                  : 'все серверы, примерно раз в 15 мин'}
              </ThemedText>
            </View>
            {bg ? (
              <Switch
                value={bg.enabled}
                disabled={!bg.available}
                onValueChange={toggleBackground}
              />
            ) : (
              <ActivityIndicator />
            )}
          </View>
          <View style={styles.row}>
            <IconBox
              icon={{ ios: 'bell.badge.fill', android: 'notifications', web: 'notifications' }}
              color="#FF3B30"
            />
            <View style={styles.flex}>
              <ThemedText style={styles.title}>Проверка</ThemedText>
              <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                приходят ли уведомления
              </ThemedText>
            </View>
            <SmallButton label="Тест" onPress={testLocal} />
            <SmallButton
              label="Опросить"
              onPress={async () => {
                const n = await checkAlertsNow();
                notify('Готово', n ? `Новых алертов: ${n}` : 'Новых алертов нет');
              }}
            />
          </View>
          {__DEV__ && Platform.OS !== 'web' && (
            <View style={styles.row}>
              <ThemedText style={[styles.flex, styles.sub, { color: theme.textSecondary }]}>
                Разработка: запустить фоновую задачу
              </ThemedText>
              <SmallButton
                label="Фон"
                onPress={async () => {
                  const ok = await triggerBackgroundForTesting();
                  notify(
                    'Фоновая задача',
                    ok ? 'Запущена — смотрите уведомления' : 'Не удалось запустить',
                  );
                }}
              />
            </View>
          )}
        </Group>

        {dirty && <View style={styles.saveSpacer} />}
      </Screen>

      {/* Floating save bar */}
      {dirty && (
        <View
          style={[
            styles.saveBar,
            { backgroundColor: theme.backgroundElement, bottom: insets.bottom + 10 },
          ]}>
          <View style={styles.flex}>
            <ThemedText style={[styles.title, styles.bold]}>Есть изменения</ThemedText>
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              заработают после сохранения
            </ThemedText>
          </View>
          <SmallButton label="Отменить" onPress={() => setDraft(null)} disabled={!!busy} />
          <Button title="Сохранить" onPress={save} loading={busy?.startsWith('alerts set')} />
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
            <ThemedText style={[styles.sub, { color: theme.textSecondary }]} numberOfLines={2}>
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
        {onToggle && <Switch value={!!on} onValueChange={onToggle} />}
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
        {label ?? `Уведомить, если выше${unit.startsWith(' ') ? `, ${unit.trim()}` : ''}`}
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
            И держится не меньше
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
      ? 'Упал или перезапускается'
      : metric === 'container_unhealthy'
        ? 'Не проходит проверку здоровья'
        : metric === 'container_cpu'
          ? 'Нагружает процессор'
          : 'Занимает много памяти';
  return (
    <View style={[styles.subRow, { borderTopColor: theme.border }]}>
      <View style={styles.subRowHead}>
        <View style={styles.flex}>
          <ThemedText style={styles.sub2}>{title}</ThemedText>
          {on && viaAny ? (
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              по общему правилу для всех контейнеров
            </ThemedText>
          ) : on && withThreshold && rule ? (
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              выше {rule.threshold}% дольше {durationText(rule.forSeconds)}
            </ThemedText>
          ) : null}
        </View>
        <Switch value={on} onValueChange={(v) => onChange(v)} />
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
  headerButton: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center' },
  headerBadge: { position: 'absolute', top: 4, right: 3, width: 8, height: 8, borderRadius: 4 },
  bold: { fontWeight: '600' },
  loader: { marginTop: 16 },
  card: { borderRadius: 16, padding: 16, gap: 12 },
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
