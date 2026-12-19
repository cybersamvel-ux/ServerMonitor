import * as Haptics from 'expo-haptics';
import { router, useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  StyleSheet,
  Switch,
  TextInput,
  View,
} from 'react-native';

import { Button } from '@/components/button';
import { Fail2banCard } from '@/components/fail2ban-card';
import { FirewallInstall } from '@/components/firewall-install';
import { FirewallRebootNotice, useFirewallReboot } from '@/components/firewall-reboot';
import { ListRow, ListSection } from '@/components/grouped-list';
import { offerKeepSsh } from '@/components/keep-ssh';
import { Screen } from '@/components/screen';
import { SegmentedControl } from '@/components/segmented-control';
import { ThemedText } from '@/components/themed-text';
import { confirmAction, ErrorText, notify } from '@/components/ui';
import { PanelNotice } from '@/components/panel-notice';
import { ScreenSkeleton, SkeletonSection } from '@/components/skeleton';
import { useTheme } from '@/hooks/use-theme';
import { useAgentAction } from '@/hooks/use-agent-action';
import { insuredNote } from '@/lib/access-guard';
import { useAgentQuery } from '@/lib/agent';
import {
  ACTION_LABEL,
  KNOWN_PORTS,
  OTHER_FW_COMMAND,
  SENSITIVE,
  otherExposure,
  parseOtherFirewall,
  describeTo,
  exposure,
  groupRules,
  isAny,
  isLocal,
  isPrivate,
  uniquePorts,
  type Exposure,
  type Firewall,
  type Port,
  type RuleGroup,
} from '@/lib/firewall';
import { pl, tr } from '@/lib/i18n';
import { OWN_RULES_COMMAND, parseOwnRules, withOwnRules } from '@/lib/iptables';
import { usePrivacy } from '@/lib/privacy';
import { useBusyState } from '@/lib/refresh-tracker';
import { updateServer, useServer, type Server } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import {
  changeUfw,
  denyByDefault,
  disableUfw,
  enableUfw,
  normalizePorts,
  parseUfw,
  planAdd,
  planClose,
  planOpen,
  planRemove,
  UFW_COMMAND,
  validSource,
  type Step,
} from '@/lib/ufw';
import { isLinuxish, isWindows, useServerPlatform } from '@/lib/platform';

const MONO = Platform.select({ ios: 'Menlo', default: 'monospace' });

const PRESETS = [
  { key: 'ssh', label: 'SSH', port: '22', proto: 'tcp' as const },
  { key: 'http', label: 'HTTP', port: '80', proto: 'tcp' as const },
  { key: 'https', label: 'HTTPS', port: '443', proto: 'tcp' as const },
  { key: 'custom', label: tr('Другой порт', 'Other port'), port: '', proto: 'tcp' as const },
];

const RULES_SHOWN = 6;

export default function FirewallScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const privacy = usePrivacy();
  const server = useServer(id);
  const platform = useServerPlatform(id);
  // The firewall part (ufw, fail2ban) is Linux only; elsewhere: the listening ports.
  const linux = isLinuxish(platform);
  const ports = useAgentQuery<Port[]>(id, ['ports'], { root: true });
  const demo = server?.host === 'demo';
  const demoFw = useAgentQuery<Firewall>(demo ? id : undefined, ['firewall', 'status']);
  const realFw = useShellQuery(
    demo ? undefined : id,
    linux ? UFW_COMMAND : null,
    (r) => {
      if (r.exitCode) throw new Error(r.stderr.trim() || 'ufw');
      return parseUfw(r.stdout);
    },
    { root: true },
  );
  const fw = demo ? demoFw : realFw;
  const { run: runDemo } = useAgentAction(demo ? id : undefined);
  const [busy, setBusy] = useBusyState<string | null>(null, 'firewall.busy');
  const [showLocal, setShowLocal] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [allRules, setAllRules] = useState(false);

  // New rule form
  const [preset, setPreset] = useState('http');
  const [customPort, setCustomPort] = useState('');
  const [proto, setProto] = useState<'tcp' | 'udp' | 'any'>('tcp');
  const [source, setSource] = useState<'any' | 'ip'>('any');
  const [fromIp, setFromIp] = useState('');

  const ownQ = useShellQuery(
    id,
    linux && !demo ? OWN_RULES_COMMAND : null,
    (r) => parseOwnRules(r.stdout),
    { root: true },
  );
  const refreshAll = () => {
    ports.refresh();
    fw.refresh();
    ownQ.refresh();
  };

  const offerReboot = useFirewallReboot(id, refreshAll);

  const f = fw.data;
  const ufw = f?.backend === 'ufw';
  // firewalld or hand-written nftables/iptables rules: ufw isn't what filters here.
  const otherQ = useShellQuery(
    id,
    linux && f && !(ufw && f.active) && !demo ? OTHER_FW_COMMAND : null,
    (r) => parseOtherFirewall(r.stdout),
    { root: true },
  );
  const other = ufw && f.active ? null : (otherQ.data ?? null);
  const list = uniquePorts(ports.data ?? []);
  const inside = (p: Port) => isLocal(p.address) || isPrivate(p.address);
  const external = list.filter((p) => !inside(p));
  const local = list.filter(inside);
  // Until the firewall is known nothing is called open.
  const known = !linux || (!!f && ((ufw && f.active) || demo || !!otherQ.updatedAt));
  const unsure = !known && !!(fw.error ?? otherQ.error);
  const sshPorts = new Set([
    22,
    ...(server ? [server.port] : []),
    ...list.filter((p) => /sshd/.test(p.process)).map((p) => p.port),
  ]);
  const groups = f ? groupRules(f.rules) : [];
  const exposed = external.map((p) => {
    const x = other ? { kind: otherExposure(p, other), rule: undefined } : exposure(p, f ?? null);
    const kind = withOwnRules(x.kind, p, ownQ.data ?? []);
    // ufw limits the port, Docker publishes it all the same.
    const past = kind === 'docker' && !other && exposure({ ...p, process: '' }, f ?? null);
    return {
      p,
      ...x,
      kind,
      /** The app's own iptables rule decided, not ufw. */
      own: kind !== x.kind,
      bypass: !!past && !!past.rule && (past.kind === 'blocked' || past.kind === 'restricted'),
    };
  });
  const otherName =
    other?.kind === 'firewalld'
      ? `firewalld${other.zone ? ` (${tr('зона', 'zone')} ${other.zone})` : ''}`
      : other?.kind;
  const openCount = exposed.filter((x) => x.kind === 'open' || x.kind === 'docker').length;

  // ---------- actions ----------

  /** Runs the change; `demoArgs` is what the demo server does instead. */
  const act = async (
    label: string,
    work: (s: Server) => Promise<unknown>,
    demoArgs: string[][],
  ) => {
    if (!server || busy) return false;
    if (demo) {
      for (const a of demoArgs) if (!(await runDemo(a))) return false;
      refreshAll();
      return true;
    }
    setBusy(label);
    try {
      if ((await work(server)) === null) return false;
      if (Platform.OS !== 'web')
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      return true;
    } catch (e) {
      if (Platform.OS !== 'web')
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      notify(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      refreshAll();
      setBusy(null);
    }
  };

  /** What listens now and would stop opening with everything but the rules denied. */
  const closingText = () => {
    if (!f) return '';
    const after = { ...f, active: true, defaultIncoming: 'deny' };
    const nums = (ps: Port[]) => [...new Set(ps.map((p) => p.port))].join(', ');
    const shut = external.filter(
      (p) => !sshPorts.has(p.port) && exposure(p, after).kind === 'blocked',
    );
    const inner = local.filter(
      (p) =>
        isPrivate(p.address) &&
        !/docker-proxy/.test(p.process) &&
        exposure({ ...p, address: '0.0.0.0' }, after).kind === 'blocked',
    );
    return [
      shut.length
        ? tr(
            `Закроются из интернета: ${nums(shut)}. Если они нужны, сначала добавьте для них правила.`,
            `These close to the internet: ${nums(shut)}. If you need them, add rules for them first.`,
          )
        : tr('То, что работает сейчас, останется доступным.', 'What works now stays reachable.'),
      inner.length
        ? tr(
            `Контейнеры и внутренняя сеть потеряют доступ к портам: ${nums(inner)}.`,
            `Containers and the inner network lose access to ports: ${nums(inner)}.`,
          )
        : '',
    ]
      .filter(Boolean)
      .join('\n\n');
  };

  const toggleFirewall = async (turnOn: boolean) => {
    const yes = await confirmAction(
      turnOn
        ? tr('Включить файрвол?', 'Turn on firewall?')
        : tr('Выключить файрвол?', 'Turn off firewall?'),
      turnOn
        ? `${tr('Порт SSH останется открытым.', 'The SSH port stays open.')}\n\n${closingText()}\n\n${insuredNote(server)}`
        : tr(
            'Все слушающие порты станут доступны из интернета.',
            'All listening ports will be reachable from the internet.',
          ),
      turnOn ? tr('Включить', 'Turn on') : tr('Выключить', 'Turn off'),
    );
    if (!yes) return;
    const done = await act('toggle', (s) => (turnOn ? enableUfw(s, platform) : disableUfw(s)), [
      ['firewall', turnOn ? 'enable' : 'disable'],
    ]);
    if (!done || demo) return;
    if (turnOn) await offerReboot();
    else updateServer(id, { rebootAdvised: undefined });
  };

  const closeByDefault = async () => {
    const yes = await confirmAction(
      tr('Закрыть всё, кроме правил?', 'Close everything but the rules?'),
      `${tr('Порт SSH останется открытым.', 'The SSH port stays open.')}\n\n${closingText()}\n\n${insuredNote(server)}`,
      tr('Закрыть', 'Close'),
    );
    if (yes) await act('default', denyByDefault, []);
  };

  const change = (label: string, plan: (fw: Firewall) => Step[], demoArgs: string[][]) =>
    act(label, (s) => offerKeepSsh((keep) => changeUfw(s, plan, keep)), demoArgs);

  const openPort = async (p: Port) => {
    if (
      SENSITIVE.has(p.port) &&
      !(await confirmAction(
        tr('Открыть всему интернету?', 'Open to the whole internet?'),
        tr(
          `${KNOWN_PORTS[p.port] ?? p.port} обычно держат закрытым: такие порты постоянно перебирают. Безопаснее разрешить доступ только со своего IP через «Добавить правило».`,
          `${KNOWN_PORTS[p.port] ?? p.port} is usually kept closed: such ports are attacked all the time. It is safer to allow only your IP with “Add rule”.`,
        ),
        tr('Открыть', 'Open'),
      ))
    )
      return;
    await change('port', (now) => planOpen(now, p.port, p.proto as 'tcp'), [
      ['firewall', 'allow', `${p.port}/${p.proto}`],
    ]);
  };
  const closePort = (p: Port) =>
    change('port', (now) => planClose(now, p.port, p.proto as 'tcp'), [
      ['firewall', 'deny', `${p.port}/${p.proto}`],
    ]);

  const deleteGroup = async (g: RuleGroup) => {
    const { port, service, dest } = describeTo(g.to);
    const ok = await confirmAction(
      tr('Удалить правило?', 'Delete rule?'),
      [
        `${ACTION_LABEL[g.action]} ${port}${service ? ` (${service})` : ''} ${isAny(g.from) ? tr('отовсюду', 'from anywhere') : `${tr('с', 'from')} ${privacy.host(g.from)}`}`,
        dest ? `${tr('на адрес', 'to')} ${privacy.host(dest)}` : '',
        g.comment,
      ]
        .filter(Boolean)
        .join('\n'),
      tr('Удалить', 'Delete'),
      true,
    );
    if (!ok) return;
    await change(
      'delete',
      (now) => planRemove(now, g),
      [...g.nums].sort((a, b) => b - a).map((n) => ['firewall', 'delete', String(n)]),
    );
  };

  const portActions = ({ p, kind, own, bypass }: (typeof exposed)[number]) => {
    const name = `${p.port}/${p.proto}${KNOWN_PORTS[p.port] ? ` (${KNOWN_PORTS[p.port]})` : ''}`;
    if (kind === 'docker' || own) {
      Alert.alert(
        `${tr('Порт', 'Port')} ${name}`,
        own
          ? tr(
              'Доступ к порту решает ваше правило iptables: оно проверяется раньше ufw.',
              'Your iptables rule decides about this port: it is checked before ufw.',
            )
          : `${
              bypass
                ? tr(
                    'В ufw этот порт ограничен, но правило не действует. ',
                    'ufw limits this port, but the rule has no effect. ',
                  )
                : ''
            }${tr(
              `Порт публикует Docker, и он обходит правила ufw. Закрыть его может правило iptables. Или укажите в docker-compose "127.0.0.1:${p.port}:…" вместо "${p.port}:…" и пересоздайте контейнер.`,
              `Docker publishes the port, bypassing the ufw rules. An iptables rule can close it. Or use "127.0.0.1:${p.port}:…" instead of "${p.port}:…" in docker-compose and recreate the container.`,
            )}`,
        [
          { text: tr('Отмена', 'Cancel'), style: 'cancel' },
          {
            text: tr('Правило iptables', 'iptables rule'),
            onPress: () =>
              router.push({
                pathname: '/server/[id]/iptables',
                params: { id, port: String(p.port), proto: p.proto.replace(/6$/, '') },
              }),
          },
        ],
      );
      return;
    }
    if (other) {
      Alert.alert(
        `${tr('Порт', 'Port')} ${name}`,
        other.kind === 'firewalld'
          ? tr(
              `Порты здесь открывает firewalld. Открыть: firewall-cmd --permanent --add-port=${p.port}/${p.proto} && firewall-cmd --reload; закрыть — то же с --remove-port.`,
              `firewalld opens ports here. To open: firewall-cmd --permanent --add-port=${p.port}/${p.proto} && firewall-cmd --reload; to close — the same with --remove-port.`,
            )
          : tr(
              `На сервере свои правила ${other.kind}. Приложение их не меняет и не может точно сказать, пропускают ли они этот порт.`,
              `The server has its own ${other.kind} rules. The app doesn’t change them and can’t tell for sure whether they let this port in.`,
            ),
      );
      return;
    }
    if (!known || unsure || !f) return;
    if (!f.active) {
      Alert.alert(
        `${tr('Порт', 'Port')} ${name}`,
        tr(
          'Файрвол не включён, поэтому порт открыт всем. Включите файрвол, чтобы закрыть его.',
          'The firewall is not on, so the port is open to everyone. Turn it on to close the port.',
        ),
      );
      return;
    }
    const isSsh = sshPorts.has(p.port);
    const buttons: { text: string; style?: 'cancel' | 'destructive'; onPress?: () => void }[] = [];
    if (kind !== 'allowed') {
      buttons.push({
        text: tr('Открыть для всех', 'Open to Everyone'),
        onPress: () => void openPort(p),
      });
    }
    if (kind !== 'blocked' && !isSsh) {
      buttons.push({
        text: tr('Закрыть', 'Close'),
        style: 'destructive',
        onPress: () => void closePort(p),
      });
    }
    buttons.push({ text: tr('Отмена', 'Cancel'), style: 'cancel' });
    Alert.alert(
      `${tr('Порт', 'Port')} ${name}`,
      isSsh && kind !== 'blocked'
        ? tr(
            'Это порт SSH — через него приложение подключается к серверу, закрывать его нельзя.',
            'This is the SSH port — the app connects to the server through it, so it can’t be closed.',
          )
        : p.process
          ? tr(`Слушает ${p.process}.`, `${p.process} is listening.`)
          : undefined,
      buttons,
    );
  };

  // ---------- form ----------

  const pr = PRESETS.find((x) => x.key === preset)!;
  const port = preset === 'custom' ? normalizePorts(customPort) : pr.port;
  const from = source === 'ip' ? fromIp.trim() : undefined;
  const canAdd = !!port && (from == null || validSource(from)) && !busy;
  const submit = async (action: 'allow' | 'deny') => {
    if (!port) return;
    if (
      await change(action, (now) => planAdd(now, { action, port, proto, from }), [
        [
          'firewall',
          action,
          proto === 'any' ? port : `${port}/${proto}`,
          ...(from ? ['--from', from] : []),
        ],
      ])
    ) {
      setCustomPort('');
      setFromIp('');
    }
  };

  return (
    <Screen
      refreshing={(ports.loading && !!ports.data) || (fw.loading && !!fw.data)}
      onRefresh={refreshAll}>
      {linux && <PanelNotice serverId={id} area="firewall" />}
      <ErrorText error={linux ? fw.error : null} />
      {linux && fw.loading && !f && <ScreenSkeleton card={90} sections={[3]} />}
      {!linux && (
        <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
          <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
            {isWindows(platform)
              ? tr(
                  'Правила брандмауэра Windows приложение не меняет — ниже порты, которые слушает сервер. Настроить доступ можно в «Брандмауэре Защитника Windows» или через New-NetFirewallRule.',
                  'The app doesn’t change Windows Firewall rules — below are the ports the server listens on. Manage access in Windows Defender Firewall or with New-NetFirewallRule.',
                )
              : tr(
                  'Правила pf/ipfw приложение не меняет — ниже порты, которые слушает сервер. Доступ настраивается в /etc/pf.conf или ipfw.',
                  'The app doesn’t change pf/ipfw rules — below are the ports the server listens on. Manage access in /etc/pf.conf or ipfw.',
                )}
          </ThemedText>
        </View>
      )}

      {/* Status */}
      {f && (
        <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
          <View style={styles.statusRow}>
            <View
              style={[
                styles.shield,
                {
                  backgroundColor: other
                    ? theme.success
                    : !ufw
                      ? theme.textSecondary
                      : f.active
                        ? theme.success
                        : theme.danger,
                },
              ]}>
              <SymbolView
                name={
                  f.active || other
                    ? { ios: 'checkmark.shield.fill', android: 'shield', web: 'shield' }
                    : {
                        ios: 'shield.slash.fill',
                        android: 'remove_moderator',
                        web: 'remove_moderator',
                      }
                }
                size={22}
                tintColor="#fff"
              />
            </View>
            <View style={styles.flex}>
              <ThemedText style={styles.statusTitle}>
                {other
                  ? tr('Файрвол включён', 'Firewall is on')
                  : !ufw
                    ? !otherQ.updatedAt && !otherQ.error
                      ? tr('Проверяю файрвол…', 'Checking the firewall…')
                      : tr('Файрвол не установлен', 'Firewall not installed')
                    : f.active
                      ? tr('Файрвол включён', 'Firewall is on')
                      : tr('Файрвол выключен', 'Firewall is off')}
              </ThemedText>
              <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                {other
                  ? other.kind === 'firewalld'
                    ? tr(
                        `${otherName} · управляется firewall-cmd`,
                        `${otherName} · managed with firewall-cmd`,
                      )
                    : tr(
                        `свои правила ${other.kind} — приложение их не меняет`,
                        `custom ${other.kind} rules — the app doesn’t change them`,
                      )
                  : !ufw
                    ? !otherQ.updatedAt && !otherQ.error
                      ? ''
                      : tr(
                          'Сейчас все порты открыты для интернета',
                          'All ports are open to the internet now',
                        )
                    : f.active
                      ? `ufw · ${groups.length} ${pl(groups.length, 'правило', 'правила', 'правил', 'rule', 'rules')}`
                      : tr('ufw · правила не действуют', 'ufw · rules not in effect')}
              </ThemedText>
            </View>
            {busy === 'toggle' && <ActivityIndicator />}
            {ufw && !other && (
              <Switch
                style={styles.switch}
                value={f.active}
                disabled={!!busy}
                onValueChange={(on) => void toggleFirewall(on)}
              />
            )}
          </View>
          {ufw && (
            <View style={[styles.policies, { borderTopColor: theme.border }]}>
              <Policy label={tr('Входящие', 'Incoming')} value={f.defaultIncoming} incoming />
              <Policy label={tr('Исходящие', 'Outgoing')} value={f.defaultOutgoing} />
            </View>
          )}
        </View>
      )}

      {linux && f && !ufw && !other && !!otherQ.updatedAt && ports.data && server && !demo && (
        <FirewallInstall
          server={server}
          ports={[...external, ...local.filter((p) => isPrivate(p.address))]}
          sshPorts={sshPorts}
          onDone={refreshAll}
        />
      )}

      {ufw && f && !other && !demo && /allow/i.test(f.defaultIncoming) && (
        <ListSection
          footer={tr(
            'Сейчас файрвол пропускает всё, для чего нет запрета.',
            'The firewall now lets in everything that isn’t denied.',
          )}>
          <ListRow
            icon={{ ios: 'lock.shield.fill', android: 'shield_lock', web: 'shield_lock' }}
            iconColor="#FF9500"
            title={tr('Закрыть всё, кроме правил', 'Close everything but the rules')}
            onPress={busy ? undefined : () => void closeByDefault()}
            right={busy === 'default' ? <ActivityIndicator /> : undefined}
          />
        </ListSection>
      )}

      <FirewallRebootNotice serverId={id} onDone={refreshAll} />

      {linux && server && !demo && <Fail2banCard server={server} />}

      {linux && server && !demo && (
        <ListSection>
          <ListRow
            icon={{ ios: 'line.3.horizontal.decrease', android: 'filter_list', web: 'filter_list' }}
            iconColor="#FF6482"
            title="iptables"
            subtitle={tr(
              'Все правила сервера, свои правила, порты Docker',
              'All rules of the server, your own rules, Docker ports',
            )}
            onPress={() => router.push(`/server/${id}/iptables`)}
            chevron
          />
        </ListSection>
      )}

      {/* New rule */}
      {ufw && f && (
        <View style={styles.section}>
          <View style={[styles.card, styles.form, { backgroundColor: theme.backgroundElement }]}>
            <Pressable onPress={() => setShowForm((v) => !v)} style={styles.formHead}>
              <View style={[styles.plus, { backgroundColor: theme.accent }]}>
                <SymbolView
                  name={{ ios: 'plus', android: 'add', web: 'add' }}
                  size={15}
                  weight="bold"
                  tintColor="#fff"
                />
              </View>
              <ThemedText style={[styles.formTitle, styles.flex]}>
                {tr('Добавить правило', 'Add rule')}
              </ThemedText>
              <SymbolView
                name={
                  showForm
                    ? { ios: 'chevron.up', android: 'expand_less', web: 'expand_less' }
                    : { ios: 'chevron.down', android: 'expand_more', web: 'expand_more' }
                }
                size={12}
                tintColor={theme.textSecondary}
              />
            </Pressable>
            {showForm && (
              <>
                <FormLabel>{tr('Порт', 'Port')}</FormLabel>
                <View style={styles.chips}>
                  {PRESETS.map((x) => (
                    <Chip
                      key={x.key}
                      label={x.key === 'custom' ? x.label : `${x.label} · ${x.port}`}
                      active={preset === x.key}
                      onPress={() => {
                        setPreset(x.key);
                        setProto(x.proto);
                      }}
                    />
                  ))}
                </View>
                {preset === 'custom' && (
                  <TextInput
                    value={customPort}
                    onChangeText={setCustomPort}
                    placeholder={tr('8080, несколько или 6000-6010', '8080, several or 6000-6010')}
                    placeholderTextColor={theme.textSecondary}
                    keyboardType="numbers-and-punctuation"
                    style={[
                      styles.input,
                      { backgroundColor: theme.backgroundSelected, color: theme.text },
                    ]}
                  />
                )}
                <FormLabel>{tr('Протокол', 'Protocol')}</FormLabel>
                <SegmentedControl
                  value={proto}
                  onChange={setProto}
                  options={[
                    { value: 'tcp', label: 'TCP' },
                    { value: 'udp', label: 'UDP' },
                    { value: 'any', label: tr('Оба', 'Both') },
                  ]}
                />
                <FormLabel>{tr('Откуда', 'From')}</FormLabel>
                <SegmentedControl
                  value={source}
                  onChange={setSource}
                  options={[
                    { value: 'any', label: tr('Отовсюду', 'Anywhere') },
                    { value: 'ip', label: tr('Только с IP', 'Specific IP') },
                  ]}
                />
                {source === 'ip' && (
                  <TextInput
                    value={fromIp}
                    onChangeText={setFromIp}
                    placeholder={tr(
                      '203.0.113.5 или 203.0.113.0/24',
                      '203.0.113.5 or 203.0.113.0/24',
                    )}
                    placeholderTextColor={theme.textSecondary}
                    autoCapitalize="none"
                    autoCorrect={false}
                    keyboardType="numbers-and-punctuation"
                    style={[
                      styles.input,
                      { backgroundColor: theme.backgroundSelected, color: theme.text },
                    ]}
                  />
                )}
                <View style={styles.buttons}>
                  <View style={styles.flex}>
                    <Button
                      title={tr('Разрешить', 'Allow')}
                      disabled={!canAdd}
                      loading={busy === 'allow'}
                      onPress={() => submit('allow')}
                    />
                  </View>
                  <View style={styles.flex}>
                    <Button
                      title={tr('Запретить', 'Deny')}
                      variant="secondary"
                      disabled={!canAdd}
                      loading={busy === 'deny'}
                      onPress={() => submit('deny')}
                    />
                  </View>
                </View>
              </>
            )}
          </View>
        </View>
      )}
      {/* Exposure */}
      <ErrorText error={ports.error} />
      {ports.loading && !ports.data && <SkeletonSection rows={5} />}
      {ports.data && (
        <ListSection
          header={tr('Доступ из интернета', 'Internet access')}
          footer={
            !linux
              ? tr(
                  'Порты, которые слушают не только localhost. Закрыт ли порт снаружи, решает файрвол системы.',
                  'Ports that listen beyond localhost. Whether they’re reachable depends on the system firewall.',
                )
              : !known
                ? undefined
                : openCount
                  ? `${openCount} ${pl(openCount, 'порт открыт', 'порта открыты', 'портов открыто', 'port is', 'ports are')} ${tr(
                      'без защиты файрвола. Нажмите на порт, чтобы открыть или закрыть его.',
                      'open without firewall protection. Tap a port to open or close it.',
                    )}`
                  : tr(
                      'Нажмите на порт, чтобы открыть или закрыть его.',
                      'Tap a port to open or close it.',
                    )
          }
          plain>
          {exposed.length === 0 ? (
            <View style={styles.row}>
              <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                {tr('Снаружи ничего не слушает', 'Nothing listens from outside')}
              </ThemedText>
            </View>
          ) : (
            exposed.map((x) => {
              const { p, kind, rule, bypass } = x;
              return (
                <PortRow
                  key={`${p.proto}-${p.port}`}
                  p={p}
                  kind={kind}
                  ruleFrom={rule && !isAny(rule.from) ? privacy.host(rule.from) : undefined}
                  address={privacy.host(p.address)}
                  onPress={linux && known && !busy ? () => portActions(x) : undefined}
                  noFirewall={!linux || unsure}
                  pending={!known && !unsure}
                  bypass={bypass}
                />
              );
            })
          )}
          {local.length > 0 && (
            <Pressable
              onPress={() => setShowLocal((v) => !v)}
              style={({ pressed }) => [styles.row, pressed && { opacity: 0.6 }]}>
              <ThemedText style={[styles.flex, styles.sub, { color: theme.textSecondary }]}>
                {tr('Только внутри сервера', 'Inside the server only')}: {local.length}{' '}
                {pl(local.length, 'порт', 'порта', 'портов', 'port', 'ports')}
              </ThemedText>
              <SymbolView
                name={
                  showLocal
                    ? { ios: 'chevron.up', android: 'expand_less', web: 'expand_less' }
                    : { ios: 'chevron.down', android: 'expand_more', web: 'expand_more' }
                }
                size={12}
                tintColor={theme.textSecondary}
              />
            </Pressable>
          )}
          {showLocal &&
            local.map((p) => (
              <PortRow
                key={`l-${p.proto}-${p.port}`}
                p={p}
                kind={isLocal(p.address) ? 'local' : 'private'}
                address={privacy.host(p.address)}
              />
            ))}
        </ListSection>
      )}

      {/* Rules */}
      {ufw && f && (
        <ListSection
          header={tr('Правила', 'Rules')}
          footer={
            !f.active && groups.length
              ? tr(
                  'Начнут действовать, когда файрвол включён. Нажмите, чтобы удалить.',
                  'They take effect once the firewall is on. Tap to delete.',
                )
              : groups.length
                ? tr(
                    'Правила проверяются сверху вниз, срабатывает первое подходящее. Нажмите, чтобы удалить.',
                    'Rules are checked top to bottom; the first match applies. Tap to delete.',
                  )
                : undefined
          }
          plain>
          {groups.length === 0 ? (
            <View style={styles.row}>
              <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                {tr('Правил нет', 'No rules')}
              </ThemedText>
            </View>
          ) : (
            groups.slice(0, allRules ? undefined : RULES_SHOWN).map((g) => {
              const { port, service, dest } = describeTo(g.to);
              const color =
                g.action === 'allow'
                  ? theme.success
                  : g.action === 'limit'
                    ? theme.warning
                    : theme.danger;
              return (
                <Pressable
                  key={g.key}
                  disabled={!!busy}
                  onPress={() => deleteGroup(g)}
                  style={({ pressed }) => [
                    styles.row,
                    pressed && { backgroundColor: theme.backgroundSelected },
                  ]}>
                  <View style={[styles.actionPill, { backgroundColor: `${color}22` }]}>
                    <ThemedText style={[styles.actionText, { color }]}>
                      {ACTION_LABEL[g.action]}
                    </ThemedText>
                  </View>
                  <View style={styles.flex}>
                    <ThemedText style={styles.portTitle} numberOfLines={1}>
                      <ThemedText style={[styles.portTitle, styles.mono]}>{port}</ThemedText>
                      {service ? `  ${service}` : ''}
                    </ThemedText>
                    <ThemedText
                      style={[styles.sub, { color: theme.textSecondary }]}
                      numberOfLines={1}>
                      {g.outgoing
                        ? tr('исходящие · ', 'outgoing · ')
                        : g.routed
                          ? tr('транзит · ', 'routed · ')
                          : ''}
                      {isAny(g.from)
                        ? tr('отовсюду', 'from anywhere')
                        : `${tr('с', 'from')} ${privacy.host(g.from)}`}
                      {dest ? ` · ${tr('на', 'to')} ${privacy.host(dest)}` : ''}
                      {g.v4 && g.v6
                        ? tr(' · IPv4 и IPv6', ' · IPv4 and IPv6')
                        : g.v6
                          ? tr(' · только IPv6', ' · IPv6 only')
                          : ''}
                      {g.comment ? ` · ${g.comment}` : ''}
                    </ThemedText>
                  </View>
                </Pressable>
              );
            })
          )}
          {groups.length > RULES_SHOWN && (
            <Pressable
              onPress={() => setAllRules((v) => !v)}
              style={({ pressed }) => [styles.row, pressed && { opacity: 0.6 }]}>
              <ThemedText style={[styles.sub, { color: theme.accent }]}>
                {allRules
                  ? tr('Свернуть', 'Show less')
                  : tr(`Показать все (${groups.length})`, `Show all (${groups.length})`)}
              </ThemedText>
            </Pressable>
          )}
        </ListSection>
      )}
      {exposed.some((x) => x.kind === 'docker') && (
        <ListSection
          footer={tr(
            'Порты, которые открывает Docker, файрвол не закрывает — их настраивают в compose-файле.',
            'The firewall doesn’t close ports that Docker opens — configure them in the compose file.',
          )}>
          <ListRow
            icon={{ ios: 'shippingbox.fill', android: 'inventory_2', web: 'inventory_2' }}
            iconColor="#0A84FF"
            title={tr('Порты контейнеров Docker', 'Docker container ports')}
            subtitle={tr(
              'Какой контейнер что открывает и как закрыть',
              'Which container opens what, and how to close it',
            )}
            chevron
            onPress={() => router.push(`/server/${id}/docker-network`)}
          />
        </ListSection>
      )}
    </Screen>
  );
}

function Policy({ label, value, incoming }: { label: string; value: string; incoming?: boolean }) {
  const theme = useTheme();
  const v = value.toLowerCase();
  const text = v.startsWith('allow')
    ? tr('разрешены все', 'all allowed')
    : v.startsWith('deny') || v.startsWith('reject')
      ? incoming
        ? tr('запрещены, кроме правил', 'denied except by rules')
        : tr('запрещены', 'denied')
      : value || '—';
  const color = incoming
    ? v.startsWith('allow')
      ? theme.warning
      : theme.success
    : theme.textSecondary;
  return (
    <View style={styles.flex}>
      <ThemedText style={[styles.policyLabel, { color: theme.textSecondary }]}>{label}</ThemedText>
      <ThemedText style={[styles.policyValue, { color }]}>{text}</ThemedText>
    </View>
  );
}

const EXPOSURE: Record<
  Exposure,
  { label: string; tone: 'danger' | 'warning' | 'success' | 'accent' | 'muted' }
> = {
  open: { label: tr('открыт всем', 'open to all'), tone: 'warning' },
  docker: { label: tr('Docker, мимо файрвола', 'Docker, bypasses firewall'), tone: 'warning' },
  filtered: { label: tr('по правилам сервера', 'server’s own rules'), tone: 'muted' },
  allowed: { label: tr('разрешён всем', 'allowed for all'), tone: 'accent' },
  restricted: { label: tr('только с IP', 'specific IPs'), tone: 'success' },
  blocked: { label: tr('закрыт', 'closed'), tone: 'success' },
  local: { label: tr('локально', 'local'), tone: 'muted' },
  private: { label: tr('внутренняя сеть', 'inner network'), tone: 'muted' },
};

function PortRow({
  p,
  kind,
  address,
  ruleFrom,
  onPress,
  noFirewall,
  pending,
  bypass,
}: {
  p: Port;
  kind: Exposure;
  address: string;
  ruleFrom?: string;
  onPress?: () => void;
  /** Firewall state unknown (not Linux): say "listens" rather than "open to all". */
  noFirewall?: boolean;
  /** The firewall isn't read yet. */
  pending?: boolean;
  /** Docker goes past the ufw rule for this port. */
  bypass?: boolean;
}) {
  const theme = useTheme();
  const e =
    noFirewall && kind === 'open'
      ? { label: tr('слушает снаружи', 'listens externally'), tone: 'warning' as const }
      : bypass
        ? { label: tr('ufw не действует', 'ufw has no effect'), tone: 'danger' as const }
        : EXPOSURE[kind];
  const sensitive =
    !pending &&
    !noFirewall &&
    SENSITIVE.has(p.port) &&
    (kind === 'open' || kind === 'docker' || kind === 'allowed');
  const tone = sensitive ? 'danger' : e.tone;
  const color =
    tone === 'danger'
      ? theme.danger
      : tone === 'warning'
        ? theme.warning
        : tone === 'success'
          ? theme.success
          : tone === 'accent'
            ? theme.accent
            : theme.textSecondary;
  const service = KNOWN_PORTS[p.port];
  return (
    <Pressable
      disabled={!onPress}
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        pressed && { backgroundColor: theme.backgroundSelected },
      ]}>
      <View style={styles.portNumBox}>
        <ThemedText style={[styles.portNum, styles.mono]}>{p.port}</ThemedText>
        <ThemedText style={[styles.proto, { color: theme.textSecondary }]}>{p.proto}</ThemedText>
      </View>
      <View style={styles.flex}>
        <ThemedText style={styles.portTitle} numberOfLines={1}>
          {service ?? p.process ?? '—'}
        </ThemedText>
        <ThemedText
          style={[styles.sub, { color: sensitive ? theme.danger : theme.textSecondary }]}
          numberOfLines={1}>
          {sensitive
            ? tr('не стоит держать открытым в интернет', 'shouldn’t be open to the internet')
            : [
                service && p.process ? p.process : null,
                kind === 'local' || kind === 'private' ? address : null,
                ruleFrom ? `${tr('с', 'from')} ${ruleFrom}` : null,
              ]
                .filter(Boolean)
                .join(' · ') || (p.process ? '' : tr('процесс неизвестен', 'unknown process'))}
        </ThemedText>
      </View>
      {pending ? (
        <ActivityIndicator />
      ) : (
        <View style={[styles.statusPill, { backgroundColor: `${color}1F` }]}>
          <View style={[styles.dot, { backgroundColor: color }]} />
          <ThemedText style={[styles.statusText, { color }]}>{e.label}</ThemedText>
        </View>
      )}
    </Pressable>
  );
}

function FormLabel({ children }: { children: string }) {
  const theme = useTheme();
  return (
    <ThemedText style={[styles.formLabel, { color: theme.textSecondary }]}>{children}</ThemedText>
  );
}

function Chip({ label, active, onPress }: { label: string; active: boolean; onPress: () => void }) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      style={[styles.chip, { backgroundColor: active ? theme.text : theme.backgroundSelected }]}>
      <ThemedText style={[styles.chipText, { color: active ? theme.background : theme.text }]}>
        {label}
      </ThemedText>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  switch: { alignSelf: 'center' },
  formHead: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  formTitle: { fontSize: 16, lineHeight: 21, fontWeight: '600' },
  plus: { width: 28, height: 28, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  flex: { flex: 1 },
  loader: { marginTop: 24 },
  mono: { fontFamily: MONO },
  card: { borderRadius: 16, padding: 16, gap: 12 },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  shield: {
    width: 44,
    height: 44,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  statusTitle: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  sub: { fontSize: 13, lineHeight: 18 },
  policies: {
    flexDirection: 'row',
    gap: 12,
    paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  policyLabel: { fontSize: 12, lineHeight: 16 },
  policyValue: { fontSize: 14, lineHeight: 19, fontWeight: '600' },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 52,
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  portNumBox: { width: 58 },
  portNum: { fontSize: 16, lineHeight: 20, fontWeight: '600' },
  proto: { fontSize: 11, lineHeight: 14 },
  portTitle: { fontSize: 16, lineHeight: 21 },
  statusPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
  },
  dot: { width: 6, height: 6, borderRadius: 3 },
  statusText: { fontSize: 12, lineHeight: 16, fontWeight: '600' },
  actionPill: {
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 2,
    minWidth: 84,
    alignItems: 'center',
  },
  actionText: { fontSize: 12, lineHeight: 16, fontWeight: '700' },
  section: { gap: 6 },
  sectionHeader: { fontSize: 13, lineHeight: 18, marginLeft: 16 },
  form: { gap: 10 },
  formLabel: { fontSize: 13, lineHeight: 18, fontWeight: '600' },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  chip: { borderRadius: 15, paddingHorizontal: 12, height: 30, justifyContent: 'center' },
  chipText: { fontSize: 13, lineHeight: 18, fontWeight: '600' },
  input: { borderRadius: 10, paddingHorizontal: 12, height: 40, fontSize: 16 },
  buttons: { flexDirection: 'row', gap: 10, marginTop: 4 },
});
