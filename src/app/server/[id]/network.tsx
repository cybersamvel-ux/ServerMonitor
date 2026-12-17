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
import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { SegmentedControl } from '@/components/segmented-control';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { useAgentAction } from '@/hooks/use-agent-action';
import { useAgentQuery } from '@/lib/agent';
import {
  ACTION_LABEL,
  KNOWN_PORTS,
  SENSITIVE,
  describeTo,
  exposure,
  groupRules,
  isAny,
  isLocal,
  parseTo,
  uniquePorts,
  type Exposure,
  type Firewall,
  type Port,
  type RuleGroup,
} from '@/lib/firewall';
import { plural } from '@/lib/format';
import { usePrivacy } from '@/lib/privacy';
import { useServer } from '@/lib/servers';

const MONO = Platform.select({ ios: 'Menlo', default: 'monospace' });

const PRESETS = [
  { key: 'ssh', label: 'SSH', port: '22', proto: 'tcp' as const },
  { key: 'http', label: 'HTTP', port: '80', proto: 'tcp' as const },
  { key: 'https', label: 'HTTPS', port: '443', proto: 'tcp' as const },
  { key: 'custom', label: 'Другой порт', port: '', proto: 'tcp' as const },
];

const RULES_SHOWN = 6;

export default function FirewallScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const privacy = usePrivacy();
  const server = useServer(id);
  const ports = useAgentQuery<Port[]>(id, ['ports'], { root: true });
  const fw = useAgentQuery<Firewall>(id, ['firewall', 'status'], { root: true });
  const { run, busy } = useAgentAction(id);
  const [showLocal, setShowLocal] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [allRules, setAllRules] = useState(false);

  // New rule form
  const [preset, setPreset] = useState('http');
  const [customPort, setCustomPort] = useState('');
  const [proto, setProto] = useState<'tcp' | 'udp' | 'any'>('tcp');
  const [source, setSource] = useState<'any' | 'ip'>('any');
  const [fromIp, setFromIp] = useState('');

  const refreshAll = () => {
    ports.refresh();
    fw.refresh();
  };

  const f = fw.data;
  const ufw = f?.backend === 'ufw';
  const list = uniquePorts(ports.data ?? []);
  const external = list.filter((p) => !isLocal(p.address));
  const local = list.filter((p) => isLocal(p.address));
  const sshPorts = new Set([22, ...list.filter((p) => /sshd/.test(p.process)).map((p) => p.port)]);
  const groups = f ? groupRules(f.rules) : [];
  const exposed = external.map((p) => ({ p, ...exposure(p, f ?? null) }));
  const openCount = exposed.filter((x) => x.kind === 'open' || x.kind === 'docker').length;

  // ---------- actions ----------

  const toggleFirewall = (on: boolean) =>
    run(['firewall', on ? 'enable' : 'disable'], {
      confirm: on
        ? [
            'Включить файрвол?',
            `Порт SSH будет разрешён автоматически. Остальные входящие подключения — только по правилам${groups.length ? '' : ' (их пока нет)'}.`,
          ]
        : ['Выключить файрвол?', 'Все слушающие порты станут доступны из интернета.'],
      onDone: refreshAll,
    });

  const addRule = (
    action: 'allow' | 'deny',
    port: string,
    p: 'tcp' | 'udp' | 'any',
    from?: string,
  ) => {
    const spec = p === 'any' ? port : `${port}/${p}`;
    return run(['firewall', action, spec, ...(from ? ['--from', from] : [])], {
      onDone: refreshAll,
    });
  };

  const deleteGroup = async (g: RuleGroup) => {
    const { port, service } = describeTo(g.to);
    const t = parseTo(g.to);
    const isSsh = !!t?.ranges.some(([a, b]) => [...sshPorts].some((s) => s >= a && s <= b));
    const lockout = isSsh && g.action !== 'deny' && f?.active;
    const ok = await new Promise<boolean>((resolve) =>
      Alert.alert(
        lockout ? 'Удалить правило для SSH?' : 'Удалить правило?',
        lockout
          ? 'Если других правил для SSH нет, вы потеряете доступ к серверу, и приложение не сможет подключиться.'
          : `${ACTION_LABEL[g.action]} ${port}${service ? ` (${service})` : ''} ${isAny(g.from) ? 'отовсюду' : `с ${privacy.host(g.from)}`}`,
        [
          { text: 'Отмена', style: 'cancel', onPress: () => resolve(false) },
          { text: 'Удалить', style: 'destructive', onPress: () => resolve(true) },
        ],
      ),
    );
    if (!ok) return;
    // Higher numbers first: deleting a rule renumbers the ones after it.
    for (const num of [...g.nums].sort((a, b) => b - a)) {
      if (!(await run(['firewall', 'delete', String(num)]))) break;
    }
    refreshAll();
  };

  const portActions = (p: Port, kind: Exposure) => {
    const name = `${p.port}/${p.proto}${KNOWN_PORTS[p.port] ? ` (${KNOWN_PORTS[p.port]})` : ''}`;
    if (kind === 'docker') {
      Alert.alert(
        `Порт ${name}`,
        'Этот порт публикует Docker, и он обходит правила ufw. Чтобы закрыть порт, в docker-compose укажите "127.0.0.1:' +
          p.port +
          ':…" вместо "' +
          p.port +
          ':…" и пересоздайте контейнер.',
      );
      return;
    }
    if (!f?.active) {
      Alert.alert(
        `Порт ${name}`,
        'Файрвол выключен, поэтому порт открыт всем. Включите файрвол, чтобы закрыть его.',
      );
      return;
    }
    const isSsh = sshPorts.has(p.port);
    const buttons: { text: string; style?: 'cancel' | 'destructive'; onPress?: () => void }[] = [];
    if (kind !== 'allowed') {
      buttons.push({
        text: 'Открыть для всех',
        onPress: () => addRule('allow', String(p.port), p.proto as 'tcp'),
      });
    }
    if (kind !== 'blocked' && !isSsh) {
      buttons.push({
        text: 'Закрыть',
        style: 'destructive',
        onPress: () => addRule('deny', String(p.port), p.proto as 'tcp'),
      });
    }
    buttons.push({ text: 'Отмена', style: 'cancel' });
    Alert.alert(
      `Порт ${name}`,
      isSsh && kind !== 'blocked'
        ? 'Это порт SSH — через него приложение подключается к серверу, закрывать его нельзя.'
        : p.process
          ? `Слушает ${p.process}.`
          : undefined,
      buttons,
    );
  };

  // ---------- form ----------

  const pr = PRESETS.find((x) => x.key === preset)!;
  const port = preset === 'custom' ? customPort.trim() : pr.port;
  const portValid = (() => {
    const m = port.match(/^(\d{1,5})(?::(\d{1,5}))?$/);
    if (!m) return false;
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    return a >= 1 && b <= 65535 && a <= b;
  })();
  const ipValid =
    source === 'any' ||
    /^(\d{1,3}\.){3}\d{1,3}(\/\d{1,2})?$|^[0-9a-f:]+(\/\d{1,3})?$/i.test(fromIp.trim());
  const canAdd = portValid && ipValid && !busy;
  const submit = async (action: 'allow' | 'deny') => {
    if (action === 'deny' && sshPorts.has(Number(port)) && source === 'any') {
      Alert.alert('Нельзя', 'Запрет порта SSH отрежет доступ к серверу.');
      return;
    }
    if (await addRule(action, port, proto, source === 'ip' ? fromIp.trim() : undefined)) {
      setCustomPort('');
      setFromIp('');
    }
  };

  return (
    <Screen
      refreshing={(ports.loading && !!ports.data) || (fw.loading && !!fw.data)}
      onRefresh={refreshAll}>
      <ErrorText error={fw.error} />
      {fw.loading && !f && <ActivityIndicator style={styles.loader} />}

      {/* Status */}
      {f && (
        <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
          <View style={styles.statusRow}>
            <View
              style={[
                styles.shield,
                {
                  backgroundColor: !ufw
                    ? theme.textSecondary
                    : f.active
                      ? theme.success
                      : theme.danger,
                },
              ]}>
              <SymbolView
                name={
                  f.active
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
                {!ufw ? 'Файрвол не установлен' : f.active ? 'Файрвол включён' : 'Файрвол выключен'}
              </ThemedText>
              <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                {!ufw
                  ? 'Сейчас все порты открыты для интернета'
                  : f.active
                    ? `ufw · ${groups.length} ${plural(groups.length, 'правило', 'правила', 'правил')}`
                    : 'ufw · правила не действуют'}
              </ThemedText>
            </View>
            {ufw && (
              <Switch
                value={f.active}
                disabled={!!busy}
                onValueChange={(on) => void toggleFirewall(on)}
              />
            )}
          </View>
          {ufw && (
            <View style={[styles.policies, { borderTopColor: theme.border }]}>
              <Policy label="Входящие" value={f.defaultIncoming} incoming />
              <Policy label="Исходящие" value={f.defaultOutgoing} />
            </View>
          )}
        </View>
      )}

      {f && !ufw && ports.data && server && server.host !== 'demo' && (
        <FirewallInstall server={server} ports={external} sshPorts={sshPorts} onDone={refreshAll} />
      )}

      {server && server.host !== 'demo' && <Fail2banCard server={server} />}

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
              <ThemedText style={[styles.formTitle, styles.flex]}>Добавить правило</ThemedText>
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
                <FormLabel>Порт</FormLabel>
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
                    placeholder="8080 или диапазон 6000:6010"
                    placeholderTextColor={theme.textSecondary}
                    keyboardType="numbers-and-punctuation"
                    style={[
                      styles.input,
                      { backgroundColor: theme.backgroundSelected, color: theme.text },
                    ]}
                  />
                )}
                <FormLabel>Протокол</FormLabel>
                <SegmentedControl
                  value={proto}
                  onChange={setProto}
                  options={[
                    { value: 'tcp', label: 'TCP' },
                    { value: 'udp', label: 'UDP' },
                    { value: 'any', label: 'Оба' },
                  ]}
                />
                <FormLabel>Откуда</FormLabel>
                <SegmentedControl
                  value={source}
                  onChange={setSource}
                  options={[
                    { value: 'any', label: 'Отовсюду' },
                    { value: 'ip', label: 'Только с IP' },
                  ]}
                />
                {source === 'ip' && (
                  <TextInput
                    value={fromIp}
                    onChangeText={setFromIp}
                    placeholder="203.0.113.5 или 203.0.113.0/24"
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
                      title="Разрешить"
                      disabled={!canAdd}
                      loading={busy?.startsWith('firewall allow')}
                      onPress={() => submit('allow')}
                    />
                  </View>
                  <View style={styles.flex}>
                    <Button
                      title="Запретить"
                      variant="secondary"
                      disabled={!canAdd}
                      loading={busy?.startsWith('firewall deny')}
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
      {ports.loading && !ports.data && <ActivityIndicator style={styles.loader} />}
      {ports.data && (
        <ListSection
          header="Доступ из интернета"
          footer={
            openCount
              ? `${openCount} ${plural(openCount, 'порт открыт', 'порта открыты', 'портов открыто')} без защиты файрвола. Нажмите на порт, чтобы открыть или закрыть его.`
              : 'Нажмите на порт, чтобы открыть или закрыть его.'
          }
          plain>
          {exposed.length === 0 ? (
            <View style={styles.row}>
              <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                Снаружи ничего не слушает
              </ThemedText>
            </View>
          ) : (
            exposed.map(({ p, kind, rule }) => (
              <PortRow
                key={`${p.proto}-${p.port}`}
                p={p}
                kind={kind}
                ruleFrom={rule && !isAny(rule.from) ? privacy.host(rule.from) : undefined}
                address={privacy.host(p.address)}
                onPress={() => portActions(p, kind)}
              />
            ))
          )}
          {local.length > 0 && (
            <Pressable
              onPress={() => setShowLocal((v) => !v)}
              style={({ pressed }) => [styles.row, pressed && { opacity: 0.6 }]}>
              <ThemedText style={[styles.flex, styles.sub, { color: theme.textSecondary }]}>
                Только локально: {local.length} {plural(local.length, 'порт', 'порта', 'портов')}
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
                kind="local"
                address={privacy.host(p.address)}
              />
            ))}
        </ListSection>
      )}

      {/* Rules */}
      {ufw && f && (
        <ListSection
          header="Правила"
          footer={
            groups.length
              ? 'Правила проверяются сверху вниз, срабатывает первое подходящее. Нажмите, чтобы удалить.'
              : undefined
          }
          plain>
          {groups.length === 0 ? (
            <View style={styles.row}>
              <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                Правил нет
              </ThemedText>
            </View>
          ) : (
            groups.slice(0, allRules ? undefined : RULES_SHOWN).map((g) => {
              const { port, service } = describeTo(g.to);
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
                      {g.outgoing ? 'исходящие · ' : ''}
                      {isAny(g.from) ? 'отовсюду' : `с ${privacy.host(g.from)}`}
                      {g.v4 && g.v6 ? ' · IPv4 и IPv6' : g.v6 ? ' · только IPv6' : ''}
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
                {allRules ? 'Свернуть' : `Показать все (${groups.length})`}
              </ThemedText>
            </Pressable>
          )}
        </ListSection>
      )}
      {exposed.some((x) => x.kind === 'docker') && (
        <ListSection footer="Порты, которые открывает Docker, файрвол не закрывает — их настраивают в compose-файле.">
          <ListRow
            icon={{ ios: 'shippingbox.fill', android: 'inventory_2', web: 'inventory_2' }}
            iconColor="#0A84FF"
            title="Порты контейнеров Docker"
            subtitle="Какой контейнер что открывает и как закрыть"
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
    ? 'разрешены все'
    : v.startsWith('deny') || v.startsWith('reject')
      ? incoming
        ? 'запрещены, кроме правил'
        : 'запрещены'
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
  open: { label: 'открыт всем', tone: 'warning' },
  docker: { label: 'Docker, мимо ufw', tone: 'warning' },
  allowed: { label: 'разрешён всем', tone: 'accent' },
  restricted: { label: 'только с IP', tone: 'success' },
  blocked: { label: 'закрыт', tone: 'success' },
  local: { label: 'локально', tone: 'muted' },
};

function PortRow({
  p,
  kind,
  address,
  ruleFrom,
  onPress,
}: {
  p: Port;
  kind: Exposure;
  address: string;
  ruleFrom?: string;
  onPress?: () => void;
}) {
  const theme = useTheme();
  const e = EXPOSURE[kind];
  const sensitive =
    SENSITIVE.has(p.port) && (kind === 'open' || kind === 'docker' || kind === 'allowed');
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
            ? 'не стоит держать открытым в интернет'
            : [
                service && p.process ? p.process : null,
                kind === 'local' ? address : null,
                ruleFrom ? `с ${ruleFrom}` : null,
              ]
                .filter(Boolean)
                .join(' · ') || (p.process ? '' : 'процесс неизвестен')}
        </ThemedText>
      </View>
      <View style={[styles.statusPill, { backgroundColor: `${color}1F` }]}>
        <View style={[styles.dot, { backgroundColor: color }]} />
        <ThemedText style={[styles.statusText, { color }]}>{e.label}</ThemedText>
      </View>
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
