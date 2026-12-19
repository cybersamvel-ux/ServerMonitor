import { EdgeScroll } from '@/components/edge-scroll';
import { ServerDashboard } from '@/components/server-dashboard';
import { useSideInsets } from '@/hooks/use-side-insets';
import {
  LIST_COLUMN_WIDTH,
  selectServer,
  useSelectedServer,
  useWideLayout,
} from '@/lib/wide-layout';
import { withActivity } from '@/lib/live-activity';
import * as Haptics from 'expo-haptics';
import { router, Stack } from 'expo-router';
import { HeaderHeightContext } from 'expo-router/react-navigation';
import { SymbolView, type SymbolViewProps } from 'expo-symbols';
import { useEffect, useRef, useState } from 'react';
import {
  ActionSheetIOS,
  ActivityIndicator,
  Alert,
  AppState,
  Platform,
  Pressable,
  RefreshControl,
  StyleSheet,
  useWindowDimensions,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import Animated, {
  FadeIn,
  FadeOut,
  LayoutAnimationConfig,
  LinearTransition,
  useAnimatedScrollHandler,
  useSharedValue,
} from 'react-native-reanimated';

import { AgentUpdateBanner } from '@/components/agent-update-banner';
import { openMute } from '@/components/maintenance';
import { EmptyServers } from '@/components/empty-servers';
import { HomeHeader, LargeTitle, useHeaderHeight } from '@/components/home-header';
import { FleetSummary, HomeActions, type HomeAction } from '@/components/fleet-summary';
import { SegmentedControl } from '@/components/segmented-control';
import { ServerCard } from '@/components/server-card';
import { ThemedText } from '@/components/themed-text';
import { askText } from '@/components/text-prompt';
import { Chip } from '@/components/ui';
import { SkeletonCard } from '@/components/skeleton';
import { MaxContentWidth, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import {
  describeResults,
  latestAgentVersion,
  maybeAutoUpdateAgents,
  agentOutdated,
  updateAgents,
  useLatestAgentVersion,
} from '@/lib/agent-update';
import { refreshMonitors, serverHealth, useFleetStates, useWatchServers } from '@/lib/monitor';
import {
  describeKeyResults,
  installDeviceKeyMany,
  loadDeviceKey,
  switchManyToDeviceKey,
} from '@/lib/device-key';
import { deleteSecret } from '@/lib/secrets';
import {
  allTags,
  getServer,
  ordered,
  removeServer,
  serversReady,
  useServers,
  type Server,
} from '@/lib/servers';
import { getSettings, settingsReady, useSettings } from '@/lib/settings';
import { rebootMany, rebootPreflightMany } from '@/lib/power';
import { installAgent } from '@/lib/agent';
import { describeBulk, eachLimited, upgradeMany } from '@/lib/updates';
import { pl, tr } from '@/lib/i18n';
import { dockSessions, setDockHidden, useSessionsVersion } from '@/lib/terminal/sessions';
import { showSheet } from '@/lib/action-sheet';
import {
  deleteGroup,
  groupNames,
  homeSections,
  renameGroup,
  setHomeView,
  setServersGroup,
  toggleCollapsed,
  useGroupsState,
  type HomeSection,
  type HomeView,
} from '@/lib/groups';

/** Search and the problems filter appear once the list stops fitting on one screen. */
const TOOLS_FROM = 4;

type Filter = 'all' | 'problems';

/** A row of the home list: a section header or a server card. */
type Row =
  { kind: 'head'; key: string; sec: HomeSection } | { kind: 'server'; key: string; server: Server };

const VIEW_LABEL: Record<HomeView, () => string> = {
  groups: () => tr('По группам', 'By group'),
  tags: () => tr('По меткам', 'By tag'),
  list: () => tr('Списком', 'As a list'),
};

const isIOS = Platform.OS === 'ios';

export default function ServersScreen() {
  const { servers, loaded } = useServers();
  const theme = useTheme();
  const wide = useWideLayout();
  const selectedId = useSelectedServer();
  const ids = servers.map((s) => s.id);
  const states = useFleetStates(ids);
  const { refreshSeconds } = useSettings();
  // Off-screen servers: slower background polling keeps the summary and filter honest.
  useWatchServers(ids, Math.max(refreshSeconds * 3, 30) * 1000);
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [filter, setFilter] = useState<Filter>('all');
  const [tag, setTag] = useState<string | null>(null);
  const groupsState = useGroupsState();
  const view = groupsState.view;
  const tagList = allTags(servers);
  const activeTag = view !== 'tags' && tag && tagList.includes(tag) ? tag : null;
  const [refreshing, setRefreshing] = useState(false);
  // null = normal mode; a set = bulk selection.
  const [selected, setSelected] = useState<Set<string> | null>(null);
  const [bulk, setBulk] = useState<string | null>(null);
  const insets = useSafeAreaInsets();
  const side = useSideInsets(Spacing.three);
  // The bulk bar stays as wide as the list column, not the whole iPad/Mac window.
  const { width: winWidth } = useWindowDimensions();
  const barGutter = ((wide ? LIST_COLUMN_WIDTH : winWidth) - (MaxContentWidth - 32)) / 2;
  const selecting = selected != null;
  // The bulk action bar takes the bottom of the screen: the terminal dock steps aside.
  useEffect(() => {
    setDockHidden(selecting);
    return () => setDockHidden(false);
  }, [selecting]);
  useSessionsVersion();
  const dockOn = dockSessions().length > 0;

  // Automatic agent update (if on in settings): on launch and when the app comes back.
  useEffect(() => {
    const run = () =>
      Promise.all([serversReady, settingsReady]).then(() => maybeAutoUpdateAgents());
    run();
    const sub = AppState.addEventListener('change', (s) => s === 'active' && run());
    return () => sub.remove();
  }, []);

  const startSelect = (first?: string) => {
    if (Platform.OS !== 'web') Haptics.selectionAsync();
    setSelected(new Set(first ? [first] : []));
  };
  const toggleSelect = (sid: string) =>
    setSelected((cur) => {
      const next = new Set(cur ?? []);
      if (next.has(sid)) next.delete(sid);
      else next.add(sid);
      return next;
    });
  const chosen = servers.filter((s) => selected?.has(s.id));
  const n = chosen.length;
  const nServers = `${n} ${pl(n, 'сервер', 'сервера', 'серверов', 'server', 'servers')}`;

  const latestAgent = useLatestAgentVersion();
  const outdated = servers.filter((s, i) =>
    agentOutdated(states[i]?.metrics?.agentVersion, latestAgent),
  );
  const updateOutdated = async () => {
    const total = outdated.length;
    setBulk(tr(`Обновляю агент: 0 из ${total}`, `Updating agent: 0 of ${total}`));
    const results = await updateAgents(outdated, {
      onProgress: (done, all) =>
        setBulk(tr(`Обновляю агент: ${done} из ${all}`, `Updating agent: ${done} of ${all}`)),
    });
    setBulk(null);
    const failed = results.filter((r) => r.outcome.kind === 'error');
    if (failed.length)
      Alert.alert(tr('Агент', 'Agent'), describeResults(results) || tr('Готово', 'Done'));
    else if (Platform.OS !== 'web')
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
  };

  const bulkUpdate = async () => {
    const latest = await latestAgentVersion(true);
    const go = async (install: boolean) => {
      setBulk(tr(`Обновление агента: 0 из ${n}`, `Updating agent: 0 of ${n}`));
      const results = await updateAgents(chosen, {
        install,
        onProgress: (done, total) =>
          setBulk(
            tr(`Обновление агента: ${done} из ${total}`, `Updating agent: ${done} of ${total}`),
          ),
      });
      setBulk(null);
      setSelected(null);
      Alert.alert(tr('Агент', 'Agent'), describeResults(results) || tr('Готово', 'Done'));
    };
    Alert.alert(
      tr(`Обновить агент на ${nServers}?`, `Update the agent on ${nServers}?`),
      tr(
        `${latest ? `Будет установлена версия ${latest} с GitHub. ` : ''}Где агент уже последней версии, ничего не изменится.`,
        `${latest ? `Version ${latest} will be installed from GitHub. ` : ''}Servers already on the latest version won't change.`,
      ),
      [
        { text: tr('Обновить', 'Update'), onPress: () => go(false) },
        {
          text: tr('Обновить и установить, где нет', 'Update and install where missing'),
          onPress: () => go(true),
        },
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
      ],
    );
  };

  const bulkKey = async () => {
    const targets = chosen.filter((s) => s.host !== 'demo');
    if (!targets.length) return;
    const t = `${targets.length} ${pl(targets.length, 'сервер', 'сервера', 'серверов', 'server', 'servers')}`;
    const hasKey = !!(await loadDeviceKey());
    const ok = await new Promise<boolean>((resolve) =>
      Alert.alert(
        tr(`Добавить SSH-ключ на ${t}?`, `Add an SSH key to ${t}?`),
        tr(
          `${hasKey ? '' : 'Сначала будет создан ключ этого телефона (Ed25519). '}Публичная часть допишется в ~/.ssh/authorized_keys, существующие ключи не меняются. На каждом сервере вход с ключом будет проверен. Как приложение входит сейчас — не изменится.`,
          `${hasKey ? '' : "This phone's key (Ed25519) will be created first. "}The public part is appended to ~/.ssh/authorized_keys; existing keys stay as they are. Key login is verified on each server. The way the app signs in now won't change.`,
        ),
        [
          { text: tr('Отмена', 'Cancel'), style: 'cancel', onPress: () => resolve(false) },
          { text: tr('Добавить', 'Add'), onPress: () => resolve(true) },
        ],
      ),
    );
    if (!ok) return;
    setBulk(tr(`SSH-ключ: 0 из ${targets.length}`, `SSH key: 0 of ${targets.length}`));
    try {
      const results = await installDeviceKeyMany(targets, (done, all) =>
        setBulk(tr(`SSH-ключ: ${done} из ${all}`, `SSH key: ${done} of ${all}`)),
      );
      setBulk(null);
      setSelected(null);
      const onPassword = results.filter((r) => r.ok && r.server.authType === 'password');
      const summary = describeKeyResults(results);
      if (!onPassword.length) {
        Alert.alert(tr('SSH-ключ', 'SSH key'), summary);
        return;
      }
      const m = `${onPassword.length} ${pl(onPassword.length, 'сервер', 'сервера', 'серверов', 'server', 'servers')}`;
      Alert.alert(
        tr('SSH-ключ', 'SSH key'),
        tr(
          `${summary}\n\nПерейти на вход по ключу на ${m}, где сейчас пароль? Пароль останется сохранённым для sudo.`,
          `${summary}\n\nSwitch to key login on ${m} that use a password now? The password stays saved for sudo.`,
        ),
        [
          { text: tr('Позже', 'Later'), style: 'cancel' },
          {
            text: tr('Перейти', 'Switch'),
            onPress: async () => {
              setBulk(tr('Переключаю вход…', 'Switching login…'));
              const sw = await switchManyToDeviceKey(onPassword.map((r) => r.server));
              setBulk(null);
              Alert.alert(tr('Вход по ключу', 'Key login'), describeKeyResults(sw));
            },
          },
        ],
      );
    } catch (e) {
      setBulk(null);
      Alert.alert(tr('SSH-ключ', 'SSH key'), e instanceof Error ? e.message : String(e));
    }
  };

  const bulkPackages = (kind: 'upgrade-security' | 'upgrade-all') => {
    const safe = getSettings().safeUpdates;
    Alert.alert(
      kind === 'upgrade-all'
        ? tr(`Обновить все пакеты на ${nServers}?`, `Update all packages on ${nServers}?`)
        : tr(`Обновления безопасности на ${nServers}?`, `Install security updates on ${nServers}?`),
      [
        tr(
          'По 3 сервера одновременно; на каждом обновление идёт в фоне и не прервётся, если закрыть приложение.',
          '3 servers at a time; on each, the update runs in the background and keeps going if you close the app.',
        ),
        safe
          ? tr(
              'Безопасный режим: проверка перед обновлением, копия /etc и версий пакетов, после — проверка входа по SSH (сломанный конфиг SSH вернётся из копии). Откатить можно на экране «Обновления» сервера.',
              "Safe mode: pre-update check, backup of /etc and package versions, then an SSH login check (a broken SSH config is restored from the backup). You can roll back on the server's Updates screen.",
            )
          : tr(
              'Безопасный режим выключен (его включают на экране «Обновления»).',
              'Safe mode is off (turn it on in the Updates screen).',
            ),
        tr('Серверы не перезагружаются.', "Servers won't be rebooted."),
      ].join('\n\n'),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        {
          text: tr('Обновить', 'Update'),
          onPress: async () => {
            setBulk(tr(`Пакеты: 0 из ${n}`, `Packages: 0 of ${n}`));
            const title = tr('Обновление пакетов', 'Package update');
            const results = await withActivity(
              'bulk-upgrade',
              {
                title,
                server: `${n} ${pl(n, 'сервер', 'сервера', 'серверов', 'server', 'servers')}`,
                step: tr(`0 из ${n}`, `0 of ${n}`),
                progress: 0,
              },
              (progress) =>
                upgradeMany(chosen, kind, {
                  safe,
                  onProgress: (done, total) => {
                    setBulk(tr(`Пакеты: ${done} из ${total}`, `Packages: ${done} of ${total}`));
                    progress(tr(`${done} из ${total}`, `${done} of ${total}`), done / total);
                  },
                }),
            );
            setBulk(null);
            setSelected(null);
            Alert.alert(
              tr('Обновление пакетов', 'Package update'),
              describeBulk(results) || tr('Готово', 'Done'),
            );
          },
        },
      ],
    );
  };

  const bulkUpdateMenu = () => {
    const pick = (i: number) =>
      i === 0
        ? bulkUpdate()
        : i === 1
          ? bulkPackages('upgrade-security')
          : i === 2
            ? bulkPackages('upgrade-all')
            : undefined;
    if (Platform.OS === 'ios') {
      ActionSheetIOS.showActionSheetWithOptions(
        {
          title: tr(`Обновить ${nServers}`, `Update ${nServers}`),
          options: [
            tr('Агент smagent', 'smagent agent'),
            tr('Пакеты: только безопасность', 'Packages: security only'),
            tr('Пакеты: все', 'Packages: all'),
            tr('Отмена', 'Cancel'),
          ],
          cancelButtonIndex: 3,
        },
        pick,
      );
    } else {
      Alert.alert(tr(`Обновить ${nServers}`, `Update ${nServers}`), undefined, [
        { text: tr('Агент smagent', 'smagent agent'), onPress: () => pick(0) },
        { text: tr('Пакеты: безопасность', 'Packages: security'), onPress: () => pick(1) },
        { text: tr('Пакеты: все', 'Packages: all'), onPress: () => pick(2) },
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
      ]);
    }
  };

  const bulkMute = () => openMute(chosen.filter((s) => s.host !== 'demo').map((s) => s.id));

  const bulkAgent = () => {
    const list = chosen.filter((s) => s.host !== 'demo');
    const m = list.length;
    if (!m) return;
    Alert.alert(
      tr('Установить агент?', 'Install the agent?'),
      tr(
        `smagent с GitHub на ${m} ${pl(m, 'сервер', 'сервера', 'серверов', 'server', 'servers')}. Где он уже есть — обновится. Нужен root или sudo.`,
        `smagent from GitHub on ${m} ${pl(m, 'сервер', 'сервера', 'серверов', 'server', 'servers')}. Updated where present. Needs root or sudo.`,
      ),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        {
          text: tr('Установить', 'Install'),
          onPress: async () => {
            let done = 0;
            const failed: string[] = [];
            setBulk(tr(`Агент: 0 из ${m}`, `Agent: 0 of ${m}`));
            await withActivity(
              'bulk-agent',
              {
                title: tr('Установка агента', 'Agent install'),
                server: `${m} ${pl(m, 'сервер', 'сервера', 'серверов', 'server', 'servers')}`,
                step: tr(`0 из ${m}`, `0 of ${m}`),
                progress: 0,
              },
              (progress) =>
                eachLimited(list, async (s) => {
                  try {
                    await installAgent(s);
                  } catch {
                    failed.push(s.name);
                  }
                  done++;
                  setBulk(tr(`Агент: ${done} из ${m}`, `Agent: ${done} of ${m}`));
                  progress(tr(`${done} из ${m}`, `${done} of ${m}`), done / m);
                }),
            );
            setBulk(null);
            setSelected(null);
            Alert.alert(
              tr('Установка агента', 'Agent install'),
              failed.length
                ? tr(
                    `Готово: ${m - failed.length} из ${m}. Не удалось: ${failed.join(', ')}`,
                    `Done: ${m - failed.length} of ${m}. Failed: ${failed.join(', ')}`,
                  )
                : tr(`Установлен на ${m}`, `Installed on ${m}`),
            );
          },
        },
      ],
    );
  };

  const bulkReboot = () => {
    const list = chosen.filter((s) => s.host !== 'demo');
    const m = list.length;
    if (!m) return;
    const what = `${m} ${pl(m, 'сервер', 'сервера', 'серверов', 'server', 'servers')}`;
    const run = async (targets: Server[], skipped: Server[]) => {
      const k = targets.length;
      setBulk(tr(`Перезагрузка: 0 из ${k}`, `Rebooting: 0 of ${k}`));
      const results = await withActivity(
        'bulk-reboot',
        {
          title: tr('Перезагрузка', 'Reboot'),
          server: `${k} ${pl(k, 'сервер', 'сервера', 'серверов', 'server', 'servers')}`,
          step: tr(`0 из ${k}`, `0 of ${k}`),
          progress: 0,
        },
        (progress) =>
          rebootMany(targets, (done, total) => {
            setBulk(tr(`Перезагрузка: ${done} из ${total}`, `Rebooting: ${done} of ${total}`));
            progress(tr(`${done} из ${total}`, `${done} of ${total}`), done / total);
          }),
      );
      setBulk(null);
      setSelected(null);
      Alert.alert(
        tr('Перезагрузка', 'Reboot'),
        describeBulk([
          ...results,
          ...skipped.map((server) => ({
            server,
            state: 'skipped' as const,
            message: tr('пропущен: проверка не прошла', 'skipped: checks failed'),
          })),
        ]) || tr('Готово', 'Done'),
      );
    };
    Alert.alert(
      tr(`Перезагрузить ${what}?`, `Reboot ${what}?`),
      tr(
        'По 3 сервера одновременно. Каждый будет недоступен обычно 30–90 секунд (Windows — 1–5 минут): сайты и контейнеры остановятся и запустятся снова. Сначала приложение проверит на каждом, что SSH поднимется, а после — дождётся серверов.',
        '3 servers at a time. Each is usually unavailable for 30–90 seconds (Windows: 1–5 minutes): sites and containers stop and start again. First the app checks on each that SSH will come back, and afterwards waits for the servers.',
      ),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        {
          text: tr('Перезагрузить', 'Reboot'),
          style: 'destructive',
          onPress: async () => {
            setBulk(tr('Проверяю, что SSH поднимется…', 'Checking that SSH will come back…'));
            const risky = await rebootPreflightMany(list);
            if (!risky.length) return run(list, []);
            setBulk(null);
            const bad = new Set(risky.map((r) => r.server.id));
            const safe = list.filter((s) => !bad.has(s.id));
            Alert.alert(
              tr('Перезагрузка опасна', 'Reboot is risky'),
              `${risky.map((r) => `• ${r.server.name}: ${r.problems.join('; ')}`).join('\n')}\n\n${tr('На этих серверах можно потерять доступ.', 'You may lose access to these servers.')}`,
              [
                { text: tr('Отмена', 'Cancel'), style: 'cancel' },
                ...(safe.length
                  ? [
                      {
                        text: tr(
                          `Только остальные (${safe.length})`,
                          `Only the others (${safe.length})`,
                        ),
                        onPress: () =>
                          void run(
                            safe,
                            risky.map((r) => r.server),
                          ),
                      },
                    ]
                  : []),
                {
                  text: tr('Все равно все', 'All anyway'),
                  style: 'destructive' as const,
                  onPress: () => void run(list, []),
                },
              ],
            );
          },
        },
      ],
    );
  };

  const bulkDelete = () =>
    Alert.alert(
      tr(`Удалить ${nServers}?`, `Delete ${nServers}?`),
      tr(
        'Серверы и их пароли или ключи будут удалены из приложения. На самих серверах ничего не изменится — агент останется.',
        'The servers and their passwords or keys will be removed from the app. Nothing changes on the servers themselves — the agent stays.',
      ),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        {
          text: tr('Удалить', 'Delete'),
          style: 'destructive',
          onPress: () => {
            for (const s of chosen) {
              removeServer(s.id);
              deleteSecret(s.id).catch(() => {});
            }
            setSelected(null);
          },
        },
      ],
    );

  const problemIds = new Set<string>();
  // Red is for no connection and critical values only; a warning is orange.
  const severeIds = new Set<string>();
  servers.forEach((s, i) => {
    const h = serverHealth(states[i]);
    if (h === 'offline' || h === 'critical') severeIds.add(s.id);
    if (h === 'offline' || h === 'critical' || h === 'warn') problemIds.add(s.id);
  });
  const showTools = servers.length >= TOOLS_FROM;
  const q = query.trim().toLowerCase();
  const visible = ordered(servers).filter(
    (s) =>
      (!showTools || filter === 'all' || problemIds.has(s.id)) &&
      (!activeTag || !!s.tags?.includes(activeTag)) &&
      (!q || `${s.name} ${s.host} ${s.username}`.toLowerCase().includes(q)),
  );
  const sections = homeSections(view, visible, servers, groupsState);
  const rows: Row[] = sections
    ? sections.flatMap((sec) => [
        { kind: 'head' as const, key: `h:${sec.key}`, sec },
        ...(sec.collapsed && !q
          ? []
          : sec.servers.map((server) => ({
              kind: 'server' as const,
              key: `${sec.key}|${server.id}`,
              server,
            }))),
      ])
    : visible.map((server) => ({ kind: 'server' as const, key: server.id, server }));

  const chooseView = () =>
    showSheet(tr('Вид списка', 'List view'), undefined, [
      ...(['groups', 'tags', 'list'] as const).map((v) => ({
        text: `${VIEW_LABEL[v]()}${v === view ? '  ✓' : ''}`,
        run: () => setHomeView(v),
      })),
      { text: tr('Управлять группами…', 'Manage groups…'), run: () => router.push('/groups') },
    ]);

  const moveToGroup = (ids: string[], after?: () => void) => {
    const names = groupNames(servers);
    const newGroup = async () => {
      const name = await askText({
        title: tr('Новая группа', 'New group'),
        message: tr(
          'Например «Прод», «Клиенты», «Домашние»',
          'E.g. "Production", "Clients", "Home"',
        ),
      });
      if (name) {
        setServersGroup(ids, name);
        after?.();
      }
    };
    showSheet(
      tr('Переместить в группу', 'Move to group'),
      `${ids.length} ${pl(ids.length, 'сервер', 'сервера', 'серверов', 'server', 'servers')}`,
      [
        ...names.map((g) => ({
          text: g,
          run: () => {
            setServersGroup(ids, g);
            after?.();
          },
        })),
        { text: tr('Новая группа…', 'New group…'), run: () => void newGroup() },
        ...(servers.some((x) => ids.includes(x.id) && x.group)
          ? [
              {
                text: tr('Убрать из группы', 'Remove from group'),
                destructive: true,
                run: () => {
                  setServersGroup(ids, null);
                  after?.();
                },
              },
            ]
          : []),
      ],
    );
  };

  const sectionMenu = (sec: HomeSection) => {
    const ids = sec.servers.map((x) => x.id);
    const g = sec.group;
    showSheet(sec.title, undefined, [
      {
        text: tr('Выбрать серверы', 'Select servers'),
        run: () => {
          if (Platform.OS !== 'web') Haptics.selectionAsync();
          setSelected(new Set(ids));
        },
      },
      {
        text: sec.collapsed ? tr('Развернуть', 'Expand') : tr('Свернуть', 'Collapse'),
        run: () => toggleCollapsed(sec.key),
      },
      ...(g
        ? [
            {
              text: tr('Переименовать', 'Rename'),
              run: async () => {
                const name = await askText({
                  title: tr('Название группы', 'Group name'),
                  value: g,
                });
                if (name) renameGroup(g, name);
              },
            },
            { text: tr('Цвет и порядок…', 'Colour and order…'), run: () => router.push('/groups') },
            {
              text: tr('Удалить группу', 'Delete group'),
              destructive: true,
              run: () =>
                Alert.alert(
                  tr(`Удалить группу «${g}»?`, `Delete group "${g}"?`),
                  tr(
                    'Серверы останутся, просто без группы.',
                    'The servers stay, just without a group.',
                  ),
                  [
                    { text: tr('Отмена', 'Cancel'), style: 'cancel' },
                    {
                      text: tr('Удалить', 'Delete'),
                      style: 'destructive',
                      onPress: () => deleteGroup(g),
                    },
                  ],
                ),
            },
          ]
        : []),
    ]);
  };

  // Window narrowed (iPad Split View, Mac window, folded phone): the server that was open
  // on the right keeps showing, as its own screen.
  const wasWide = useRef(wide);
  useEffect(() => {
    if (wasWide.current && !wide && selectedId && getServer(selectedId))
      router.push({ pathname: '/server/[id]', params: { id: selectedId } });
    wasWide.current = wide;
  }, [wide, selectedId]);

  const firstVisible = visible[0]?.id;
  useEffect(() => {
    // Wide layout: the right column is never empty while there are servers.
    if (wide && firstVisible && !getServer(selectedId ?? '')) selectServer(firstVisible);
  }, [wide, firstVisible, selectedId]);

  const headerHeight = useHeaderHeight();
  // 0 when the list is at the top (iOS offsets start at -inset).
  const scrollY = useSharedValue(0);
  const onScroll = useAnimatedScrollHandler((e) => {
    scrollY.value = e.contentOffset.y + (isIOS ? headerHeight : 0);
  });

  const onRefresh = async () => {
    setRefreshing(true);
    // Pulling down also rechecks GitHub for a new agent release.
    await Promise.all([refreshMonitors(), latestAgentVersion(true)]);
    setRefreshing(false);
  };

  const real = servers.filter((s) => s.host !== 'demo').length;
  const actions: HomeAction[] = [
    ...(real > 0
      ? [
          {
            key: 'alerts',
            icon: { ios: 'bell.fill', android: 'notifications', web: 'notifications' } as const,
            color: '#1A62F2',
            label: tr('Алерты', 'Alerts'),
            hint: tr('Алерты и боты', 'Alerts and bots'),
            onPress: () => router.push('/alerts'),
          },
        ]
      : []),
    ...(real > 1
      ? [
          {
            key: 'compare',
            icon: { ios: 'chart.xyaxis.line', android: 'monitoring', web: 'monitoring' } as const,
            color: '#30B0C7',
            label: tr('Сравнение', 'Compare'),
            hint: tr('Сравнить серверы', 'Compare servers'),
            onPress: () => router.push('/compare'),
          },
          {
            key: 'fleet',
            icon: { ios: 'square.stack.3d.up.fill', android: 'layers', web: 'layers' } as const,
            color: '#5856D6',
            label: tr('Массово', 'Bulk'),
            hint: tr('Массовые операции', 'Bulk operations'),
            onPress: () => router.push('/fleet'),
          },
        ]
      : []),
    {
      key: 'import',
      icon: { ios: 'plus.rectangle.on.rectangle', android: 'library_add', web: 'library_add' },
      color: '#34C759',
      label: tr('Импорт', 'Import'),
      hint: tr('Добавить много серверов', 'Add many servers'),
      onPress: () => router.push('/import-servers'),
    },
  ];

  const header = (
    <View style={styles.headerBlock}>
      <LargeTitle title={tr('Серверы', 'Servers')} />

      {servers.length > 0 && (
        <FleetSummary
          servers={servers}
          states={states}
          onShowIssues={showTools ? () => setFilter('problems') : undefined}
        />
      )}
      {servers.length > 0 && !selecting && <HomeActions actions={actions} />}

      {outdated.length > 0 && !selecting && (
        <AgentUpdateBanner
          title={tr(`Доступен агент ${latestAgent}`, `Agent ${latestAgent} available`)}
          subtitle={`${tr('Старая версия на', 'Outdated on')} ${outdated.length} ${pl(outdated.length, 'сервере', 'серверах', 'серверах', 'server', 'servers')}: ${outdated
            .slice(0, 3)
            .map((s) => s.name)
            .join(', ')}${outdated.length > 3 ? '…' : ''}`}
          busy={bulk}
          onPress={updateOutdated}
        />
      )}

      {showTools && (
        <>
          <SegmentedControl
            value={filter}
            onChange={setFilter}
            options={[
              { value: 'all', label: `${tr('Все', 'All')} · ${servers.length}` },
              {
                value: 'problems',
                label: `${tr('Проблемы', 'Issues')} · ${problemIds.size}`,
                color: severeIds.size ? theme.danger : problemIds.size ? theme.warning : undefined,
              },
            ]}
          />
        </>
      )}

      {tagList.length > 0 && view !== 'tags' && (
        <EdgeScroll contentContainerStyle={styles.tags}>
          <Chip
            label={tr('Все метки', 'All tags')}
            active={!activeTag}
            onPress={() => setTag(null)}
          />
          {tagList.map((t) => (
            <Chip
              key={t}
              label={`${t} · ${servers.filter((s) => s.tags?.includes(t)).length}`}
              active={activeTag === t}
              onPress={() => setTag(activeTag === t ? null : t)}
            />
          ))}
        </EdgeScroll>
      )}

      {servers.length > 0 && (
        <View style={styles.listHead}>
          <ThemedText type="small" themeColor="textSecondary" style={styles.sectionHeader}>
            {tr('МОИ СЕРВЕРЫ', 'MY SERVERS')}
          </ThemedText>
          {servers.length > 1 && !selecting && (
            <Pressable
              onPress={chooseView}
              hitSlop={8}
              style={({ pressed }) => [styles.viewBtn, pressed && { opacity: 0.6 }]}>
              <SymbolView
                name={{
                  ios: view === 'list' ? 'list.bullet' : view === 'tags' ? 'tag' : 'folder',
                  android: 'view_list',
                  web: 'view_list',
                }}
                size={14}
                tintColor={theme.accent}
              />
              <ThemedText type="small" style={[styles.viewText, { color: theme.accent }]}>
                {VIEW_LABEL[view]()}
              </ThemedText>
              <SymbolView
                name={{
                  ios: 'chevron.up.chevron.down',
                  android: 'unfold_more',
                  web: 'unfold_more',
                }}
                size={11}
                tintColor={theme.accent}
              />
            </Pressable>
          )}
        </View>
      )}
    </View>
  );

  const list = (
    <>
      <Stack.Screen options={{ headerShown: false }} />
      <HomeHeader
        scrollY={scrollY}
        title={tr('Серверы', 'Servers')}
        onSettings={() => router.push('/settings')}
        onAdd={() =>
          showSheet(tr('Добавить', 'Add'), undefined, [
            { text: tr('Один сервер', 'One server'), run: () => router.push('/add-server') },
            {
              text: tr('Импорт списка (CSV, ssh config)', 'Import a list (CSV, ssh config)'),
              run: () => router.push('/import-servers'),
            },
          ])
        }
        onSelect={servers.length > 1 ? () => startSelect() : undefined}
        selection={
          selecting
            ? {
                count: n,
                total: visible.length,
                onToggleAll: () =>
                  setSelected(n === visible.length ? new Set() : new Set(visible.map((s) => s.id))),
                onDone: () => setSelected(null),
              }
            : null
        }
        search={
          showTools
            ? {
                active: searching,
                query,
                onChange: setQuery,
                onOpen: () => setSearching(true),
                onClose: () => {
                  setSearching(false);
                  setQuery('');
                },
              }
            : null
        }
      />
      {/* Cards present at first render don't fade in; later ones (filter, scroll) do. */}
      <LayoutAnimationConfig skipEntering>
        <Animated.FlatList<Row>
          style={{ backgroundColor: theme.background }}
          contentContainerStyle={[styles.content, side, !isIOS && { paddingTop: headerHeight }]}
          contentInsetAdjustmentBehavior="never"
          // iOS: inset keeps pull-to-refresh below the bar; Android uses padding instead.
          contentInset={isIOS ? { top: headerHeight } : undefined}
          contentOffset={isIOS ? { x: 0, y: -headerHeight } : undefined}
          scrollIndicatorInsets={isIOS ? { top: headerHeight } : undefined}
          onScroll={onScroll}
          scrollEventThrottle={16}
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
          data={loaded ? rows : []}
          keyExtractor={(r) => r.key}
          renderItem={({ item }) =>
            item.kind === 'head' ? (
              <SectionHead
                sec={item.sec}
                problems={item.sec.servers.filter((x) => problemIds.has(x.id)).length}
                severe={item.sec.servers.some((x) => severeIds.has(x.id))}
                selecting={selecting}
                allSelected={item.sec.servers.every((x) => selected?.has(x.id))}
                onPress={() => {
                  if (!selecting) return toggleCollapsed(item.sec.key);
                  const ids = item.sec.servers.map((x) => x.id);
                  setSelected((cur) => {
                    const next = new Set(cur ?? []);
                    const all = ids.every((id) => next.has(id));
                    for (const id of ids) {
                      if (all) next.delete(id);
                      else next.add(id);
                    }
                    return next;
                  });
                }}
                onLongPress={() => sectionMenu(item.sec)}
              />
            ) : (
              <Animated.View entering={FadeIn.duration(220)} exiting={FadeOut.duration(150)}>
                <ServerCard
                  server={item.server}
                  selecting={selecting}
                  selected={!!selected?.has(item.server.id)}
                  onToggleSelect={() => toggleSelect(item.server.id)}
                  onStartSelect={servers.length > 1 ? () => startSelect(item.server.id) : undefined}
                />
              </Animated.View>
            )
          }
          // Cards that stay slide to their new place instead of jumping.
          itemLayoutAnimation={LinearTransition.duration(260)}
          ItemSeparatorComponent={Separator}
          ListHeaderComponent={header}
          ListEmptyComponent={
            !loaded ? (
              <View style={styles.skeleton}>
                <SkeletonCard height={150} />
                <SkeletonCard height={150} />
                <SkeletonCard height={150} />
              </View>
            ) : servers.length === 0 ? (
              <EmptyServers />
            ) : (
              <View style={styles.nothing}>
                <ThemedText themeColor="textSecondary" style={styles.center}>
                  {filter === 'problems' && !q
                    ? tr(
                        'Проблем нет: все проверенные серверы в порядке',
                        'No issues: all checked servers are fine',
                      )
                    : tr('Ничего не найдено', 'Nothing found')}
                </ThemedText>
              </View>
            )
          }
          ListFooterComponent={
            selecting ? (
              <View style={styles.barSpace} />
            ) : visible.length > 0 && Platform.OS !== 'web' ? (
              <ThemedText
                type="small"
                themeColor="textSecondary"
                style={[styles.footer, dockOn && styles.dockRoom]}>
                {tr(
                  'Удерживайте карточку, чтобы изменить или удалить сервер',
                  'Press and hold a card to edit or delete a server',
                )}
              </ThemedText>
            ) : dockOn ? (
              <View style={styles.barSpace} />
            ) : undefined
          }
          refreshControl={
            servers.length > 0 ? (
              <RefreshControl
                refreshing={refreshing}
                onRefresh={onRefresh}
                progressViewOffset={isIOS ? 0 : headerHeight}
              />
            ) : undefined
          }
          // Cards off screen unmount; their servers are still watched at a slower interval.
          initialNumToRender={6}
          maxToRenderPerBatch={4}
          windowSize={5}
        />
      </LayoutAnimationConfig>

      {selecting && (
        <View
          style={[
            styles.actionBar,
            {
              backgroundColor: theme.backgroundElement,
              bottom: insets.bottom + 10,
              left: Math.max(16, insets.left, barGutter),
              right: Math.max(16, insets.right, barGutter),
            },
          ]}>
          {bulk ? (
            <View style={styles.bulkRow}>
              <ActivityIndicator />
              <ThemedText style={styles.bulkText}>{bulk}</ThemedText>
            </View>
          ) : (
            <>
              <BarAction
                icon={{ ios: 'arrow.down.circle', android: 'system_update', web: 'system_update' }}
                label={tr('Обновить', 'Update')}
                disabled={!n}
                onPress={bulkUpdateMenu}
              />
              {Platform.OS !== 'web' && (
                <BarAction
                  icon={{ ios: 'key', android: 'key', web: 'key' }}
                  label={tr('SSH-ключ', 'SSH key')}
                  disabled={!n}
                  onPress={bulkKey}
                />
              )}
              <BarAction
                icon={{ ios: 'terminal', android: 'terminal', web: 'terminal' }}
                label={tr('Команда', 'Command')}
                disabled={!n}
                onPress={() =>
                  router.push({
                    pathname: '/snippets',
                    params: { servers: chosen.map((s) => s.id).join(',') },
                  })
                }
              />
              <BarAction
                icon={{ ios: 'cpu', android: 'memory', web: 'memory' }}
                label={tr('Агент', 'Agent')}
                disabled={!n}
                onPress={bulkAgent}
              />
              <BarAction
                icon={{ ios: 'folder', android: 'folder', web: 'folder' }}
                label={tr('Группа', 'Group')}
                disabled={!n}
                onPress={() => moveToGroup(chosen.map((s) => s.id))}
              />
              <BarAction
                icon={{ ios: 'moon', android: 'bedtime', web: 'bedtime' }}
                label={tr('Тишина', 'Mute')}
                disabled={!n}
                onPress={bulkMute}
              />
              <BarAction
                icon={{ ios: 'arrow.clockwise', android: 'restart_alt', web: 'restart_alt' }}
                label={tr('Перезапуск', 'Reboot')}
                color={theme.warning}
                disabled={!n}
                onPress={bulkReboot}
              />
              <BarAction
                icon={{ ios: 'trash', android: 'delete', web: 'delete' }}
                label={tr('Удалить', 'Delete')}
                color={theme.danger}
                disabled={!n}
                onPress={bulkDelete}
              />
            </>
          )}
        </View>
      )}
    </>
  );

  if (!wide) return list;
  const shown = selectedId && servers.some((x) => x.id === selectedId) ? selectedId : null;
  return (
    <View style={[styles.split, { backgroundColor: theme.background }]}>
      <View style={[styles.listColumn, { borderRightColor: theme.backgroundSelected }]}>
        {list}
      </View>
      <View style={styles.detailColumn}>
        {shown ? (
          // The right column starts under the same bar as the list (status bar + home bar).
          <HeaderHeightContext.Provider value={headerHeight}>
            <ServerDashboard key={shown} id={shown} embedded />
          </HeaderHeightContext.Provider>
        ) : (
          <View style={styles.detailEmpty}>
            <ThemedText themeColor="textSecondary" style={styles.center}>
              {servers.length
                ? tr('Выберите сервер слева', 'Choose a server on the left')
                : tr('Добавьте первый сервер', 'Add your first server')}
            </ThemedText>
          </View>
        )}
      </View>
    </View>
  );
}

function BarAction({
  icon,
  label,
  color,
  disabled,
  onPress,
}: {
  icon: SymbolViewProps['name'];
  label: string;
  color?: string;
  disabled?: boolean;
  onPress: () => void;
}) {
  const theme = useTheme();
  const c = color ?? theme.accent;
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      style={({ pressed }) => [styles.barAction, { opacity: disabled ? 0.35 : pressed ? 0.6 : 1 }]}>
      <SymbolView name={icon} size={22} tintColor={c} />
      <ThemedText
        style={[styles.barLabel, { color: c }]}
        numberOfLines={1}
        adjustsFontSizeToFit
        minimumFontScale={0.8}>
        {label}
      </ThemedText>
    </Pressable>
  );
}

function SectionHead({
  sec,
  problems,
  severe,
  selecting,
  allSelected,
  onPress,
  onLongPress,
}: {
  sec: HomeSection;
  problems: number;
  /** Some of the problems are critical. */
  severe: boolean;
  selecting: boolean;
  allSelected: boolean;
  onPress: () => void;
  onLongPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      onLongPress={onLongPress}
      accessibilityRole="button"
      accessibilityState={{ expanded: !sec.collapsed }}
      style={({ pressed }) => [styles.secHead, pressed && { opacity: 0.6 }]}>
      {sec.color ? (
        <View style={[styles.secDot, { backgroundColor: sec.color }]} />
      ) : (
        <SymbolView
          name={
            sec.key.startsWith('t:')
              ? { ios: 'tag', android: 'label', web: 'label' }
              : { ios: 'tray', android: 'inbox', web: 'inbox' }
          }
          size={13}
          tintColor={theme.textSecondary}
        />
      )}
      <ThemedText style={styles.secTitle} numberOfLines={1}>
        {sec.title}
      </ThemedText>
      <ThemedText type="small" themeColor="textSecondary" style={styles.secCount}>
        {sec.servers.length}
      </ThemedText>
      {problems > 0 && (
        <View style={[styles.secBadge, { backgroundColor: severe ? theme.danger : theme.warning }]}>
          <ThemedText style={styles.secBadgeText}>{problems}</ThemedText>
        </View>
      )}
      <View style={styles.flex1} />
      {selecting ? (
        <ThemedText type="small" style={[styles.secAction, { color: theme.accent }]}>
          {allSelected ? tr('Снять', 'Deselect') : tr('Выбрать', 'Select')}
        </ThemedText>
      ) : (
        <SymbolView
          name={{ ios: 'chevron.down', android: 'expand_more', web: 'expand_more' }}
          size={13}
          weight="semibold"
          tintColor={theme.textSecondary}
          style={{ transform: [{ rotate: sec.collapsed ? '-90deg' : '0deg' }] }}
        />
      )}
    </Pressable>
  );
}

function Separator() {
  return <View style={styles.separator} />;
}

const styles = StyleSheet.create({
  split: { flex: 1, flexDirection: 'row' },
  listColumn: { width: LIST_COLUMN_WIDTH, borderRightWidth: StyleSheet.hairlineWidth },
  detailColumn: { flex: 1 },
  detailEmpty: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: Spacing.four },
  tags: { gap: 6, paddingVertical: 2 },
  content: {
    width: '100%',
    maxWidth: MaxContentWidth,
    alignSelf: 'center',
    paddingHorizontal: Spacing.three,
    paddingBottom: Spacing.five,
  },
  headerBlock: { gap: Spacing.three, marginBottom: Spacing.three },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: Spacing.two,
  },
  headerButtons: { flexDirection: 'row', gap: Spacing.two + 4 },
  title: { fontSize: 34, lineHeight: 41, fontWeight: '700' },
  addButton: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pressed: { opacity: 0.6 },
  sectionHeader: { fontSize: 13, lineHeight: 18 },
  separator: { height: Spacing.two + 4 },
  listHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: Spacing.three,
    marginTop: Spacing.two,
    marginBottom: -Spacing.two,
  },
  viewBtn: { flexDirection: 'row', alignItems: 'center', gap: 5, paddingVertical: 2 },
  viewText: { fontSize: 13, lineHeight: 18, fontWeight: '600' },
  secHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingTop: 6,
    paddingHorizontal: 4,
    minHeight: 30,
  },
  secDot: { width: 10, height: 10, borderRadius: 5 },
  secTitle: { fontSize: 15, lineHeight: 20, fontWeight: '700', flexShrink: 1 },
  secCount: { fontSize: 13, lineHeight: 18, fontVariant: ['tabular-nums'] },
  secBadge: {
    minWidth: 18,
    height: 18,
    borderRadius: 9,
    paddingHorizontal: 5,
    justifyContent: 'center',
  },
  secBadgeText: {
    color: '#fff',
    fontSize: 11,
    lineHeight: 14,
    fontWeight: '700',
    textAlign: 'center',
  },
  secAction: { fontSize: 13, lineHeight: 18, fontWeight: '600' },
  flex1: { flex: 1 },
  loader: { marginTop: Spacing.five },
  skeleton: { gap: Spacing.three },
  nothing: { paddingVertical: Spacing.five },
  center: { textAlign: 'center' },
  barSpace: { height: 170 },
  dockRoom: { paddingBottom: 64 },
  actionBar: {
    position: 'absolute',
    left: 16,
    right: 16,
    borderRadius: 20,
    paddingVertical: 8,
    paddingHorizontal: 4,
    flexDirection: 'row',
    flexWrap: 'wrap',
    rowGap: 4,
    minHeight: 64,
    alignItems: 'center',
    shadowColor: '#000',
    shadowOpacity: 0.15,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 4 },
    elevation: 6,
  },
  barAction: { width: '25%', alignItems: 'center', gap: 4, paddingVertical: 6 },
  barLabel: { fontSize: 11, lineHeight: 14, fontWeight: '600' },
  bulkRow: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
  },
  bulkText: { fontSize: 15, lineHeight: 20, fontWeight: '600' },
  footer: { fontSize: 13, lineHeight: 18, textAlign: 'center', marginTop: Spacing.three },
});
