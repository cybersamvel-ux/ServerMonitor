import { router, useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import { ActivityIndicator, Alert, Pressable, StyleSheet, TextInput, View } from 'react-native';

import { ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { SegmentedControl } from '@/components/segmented-control';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { useAgentAction } from '@/hooks/use-agent-action';
import { useAgentQuery } from '@/lib/agent';
import { plural } from '@/lib/format';

type Service = { name: string; active: string; sub: string; description: string };
type Kind = 'running' | 'done' | 'failed' | 'starting' | 'stopped';
type Filter = 'all' | 'running' | 'stopped' | 'failed';

/** Plumbing every Linux box has; hidden unless asked for. */
const SYSTEM =
  /^(systemd-|getty@|serial-getty@|user@|user-runtime-dir@|dbus|polkit|udisks|multipathd|ModemManager|networkd-dispatcher|unattended-upgrades|rsyslog|apport|snapd|lvm2|blk-availability|kmod|setvtrgb|console-|keyboard-|plymouth|finalrd|irqbalance|packagekit|qemu-guest-agent|cloud-|apparmor|e2scrub|fwupd|rtkit|accounts-daemon|thermald|upower|wpa_supplicant|NetworkManager|open-vm-tools|vgauth|grub-|ufw\.|iscsid|open-iscsi|mdmonitor|lxd-|pollinate|motd-news|secureboot|sysstat|atd|ua-|ubuntu-|esm-|hv-|walinuxagent|google-|amazon-|rc-local|emergency|rescue)/i;

/** Services whose stop cuts the app off or takes a lot down with it. */
const CRITICAL: Record<string, string> = {
  ssh: 'Через SSH приложение подключается к серверу. После остановки подключиться не получится, пока сервис не запустят с консоли хостинга.',
  sshd: 'Через SSH приложение подключается к серверу. После остановки подключиться не получится, пока сервис не запустят с консоли хостинга.',
  smagent: 'Это агент приложения: перестанут работать алерты и управление сервером.',
  docker: 'Остановятся все контейнеры на сервере.',
  containerd: 'Остановятся все контейнеры на сервере.',
};

function kindOf(s: Service): Kind {
  if (s.active === 'failed') return 'failed';
  if (s.active === 'activating' || s.active === 'reloading' || s.active === 'deactivating') {
    return 'starting';
  }
  if (s.active === 'active') return s.sub === 'exited' ? 'done' : 'running';
  return 'stopped';
}

const KIND_LABEL: Record<Kind, string> = {
  running: 'работает',
  done: 'выполнен',
  failed: 'ошибка',
  starting: 'запускается',
  stopped: 'остановлен',
};

const short = (name: string) => name.replace(/\.service$/, '');

export default function ServicesScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const q = useAgentQuery<Service[]>(id, ['services'], { pollMs: 15_000 });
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

  const all = (q.data ?? []).map((s) => ({ s, k: kindOf(s), system: SYSTEM.test(s.name) }));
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
            action === 'stop' ? `Остановить ${name}?` : `Перезапустить ${name}?`,
            critical && action === 'stop'
              ? critical
              : action === 'stop'
                ? `${s.description}. Сервис не запустится сам до перезагрузки сервера.`
                : `${s.description}. Сервис будет недоступен несколько секунд.`,
          ];
    await run(['service', 'action', action, s.name], { confirm, onDone: q.refresh });
  };

  const open = (s: Service, k: Kind) => {
    const buttons: { text: string; style?: 'cancel' | 'destructive'; onPress?: () => void }[] = [];
    if (k === 'running' || k === 'starting' || k === 'done') {
      buttons.push({ text: 'Перезапустить', onPress: () => act(s, 'restart') });
      buttons.push({ text: 'Остановить', style: 'destructive', onPress: () => act(s, 'stop') });
    } else {
      buttons.push({ text: 'Запустить', onPress: () => act(s, 'start') });
      if (k === 'failed') buttons.push({ text: 'Перезапустить', onPress: () => act(s, 'restart') });
    }
    buttons.push({
      text: 'Уведомлять, если упадёт',
      onPress: () =>
        router.push({ pathname: '/server/[id]/alerts', params: { id, service: s.name } }),
    });
    buttons.push({ text: 'Отмена', style: 'cancel' });
    Alert.alert(
      short(s.name),
      `${s.description}\nСостояние: ${KIND_LABEL[k]} (${s.active}/${s.sub})`,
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
                {all.length} {plural(all.length, 'сервис', 'сервиса', 'сервисов')}
              </ThemedText>
              <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                {running.length} {plural(running.length, 'работает', 'работают', 'работают')}
                {failed.length === 0 ? ' · ошибок нет' : ''}
              </ThemedText>
            </View>
            {failed.length > 0 && (
              <Pressable
                onPress={() => setFilter('failed')}
                style={[styles.failPill, { backgroundColor: theme.danger }]}>
                <ThemedText style={styles.failText}>
                  {failed.length} {plural(failed.length, 'ошибка', 'ошибки', 'ошибок')}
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
              placeholder="Имя или описание"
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
              { value: 'all', label: 'Все' },
              { value: 'running', label: 'Работают' },
              { value: 'stopped', label: 'Стоят' },
              {
                value: 'failed',
                label: `Ошибки${failed.length ? ` · ${failed.length}` : ''}`,
                color: failed.length ? theme.danger : undefined,
              },
            ]}
          />

          <ListSection
            plain
            footer="Нажмите на сервис, чтобы запустить, остановить или перезапустить его.">
            {shown.length === 0 ? (
              <View style={styles.row}>
                <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                  {filter === 'failed' ? 'Упавших сервисов нет' : 'Ничего не найдено'}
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
                        {s.description}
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
                  ? 'Скрыть системные сервисы'
                  : `Показать системные: ещё ${hidden} ${plural(hidden, 'сервис', 'сервиса', 'сервисов')}`}
              </ThemedText>
            </Pressable>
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
