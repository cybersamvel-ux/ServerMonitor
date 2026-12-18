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

import { ThemedText } from '@/components/themed-text';
import { useTheme } from '@/hooks/use-theme';
import { runShell } from '@/lib/agent';
import {
  BANTIMES,
  CLIENT_IP_COMMAND,
  MAXRETRIES,
  bantimeLabel,
  installCommand,
  parseClientIp,
  parseStatus,
  setOptionCommand,
  setWhitelistCommand,
  startCommand,
  statusCommand,
  stopCommand,
  unbanCommand,
  validIp,
} from '@/lib/fail2ban';
import { pl, tr } from '@/lib/i18n';
import { useServerPlatform } from '@/lib/platform';
import { usePrivacy } from '@/lib/privacy';
import type { Server } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { useBusyState } from '@/lib/refresh-tracker';

const MONO = Platform.select({ ios: 'Menlo', default: 'monospace' });

function ipv4ToInt(ip: string) {
  const p = ip.split('.').map(Number);
  return p.length === 4 ? ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0 : null;
}

/** Whether `ip` is in the list (exact, or inside an IPv4 subnet). */
function covered(ip: string, list: string[]) {
  return list.some((entry) => {
    if (entry === ip) return true;
    const [net, bits] = entry.split('/');
    if (bits == null) return false;
    const a = ipv4ToInt(ip);
    const b = ipv4ToInt(net);
    if (a == null || b == null) return false;
    const mask = Number(bits) === 0 ? 0 : (~0 << (32 - Number(bits))) >>> 0;
    return (a & mask) === (b & mask);
  });
}

/** fail2ban on this server: install with a whitelist, on/off, bans, settings. */
export function Fail2banCard({ server }: { server: Server }) {
  const theme = useTheme();
  const privacy = usePrivacy();
  const platform = useServerPlatform(server.id);
  const q = useShellQuery(server.id, statusCommand(platform), parseStatus, {
    root: true,
    pollMs: 30_000,
  });
  const ipq = useShellQuery(server.id, CLIENT_IP_COMMAND, parseClientIp);
  const myIp = ipq.data ?? null;
  const [busy, setBusy] = useBusyState<string | null>(null, 'Fail2banCard.busy');
  const [error, setError] = useState<string | null>(null);
  const [extra, setExtra] = useState<string[]>([]);
  const [input, setInput] = useState('');
  const [showBans, setShowBans] = useState(false);
  const [open, setOpen] = useState(false);

  const f = q.data;

  const act = async (label: string, command: string) => {
    setBusy(label);
    setError(null);
    try {
      const r = await runShell(server, command, { root: true });
      if (r.exitCode !== 0) {
        const msg = (r.stderr || r.stdout).trim().split('\n').slice(-3).join('\n');
        throw new Error(
          msg ||
            tr(
              `Команда завершилась с кодом ${r.exitCode}`,
              `The command exited with code ${r.exitCode}`,
            ),
        );
      }
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setBusy(null);
      q.refresh();
    }
  };

  const whitelist = f?.installed ? f.whitelist : extra;
  const inputValid = validIp(input) && !whitelist.includes(input.trim());

  const addIp = async () => {
    const ip = input.trim();
    if (!validIp(ip)) return;
    if (f?.installed) {
      if (await act('whitelist', setWhitelistCommand([...f.whitelist, ip], platform))) setInput('');
    } else {
      setExtra((l) => [...l, ip]);
      setInput('');
    }
  };

  const removeIp = (ip: string) => {
    if (!f?.installed) {
      setExtra((l) => l.filter((x) => x !== ip));
      return;
    }
    const mine = myIp && covered(myIp, [ip]);
    Alert.alert(
      tr('Убрать из белого списка?', 'Remove from whitelist?'),
      mine
        ? tr(
            'Это ваш текущий адрес. После нескольких неверных паролей fail2ban сможет заблокировать и вас.',
            'This is your current address. After a few wrong passwords, fail2ban could ban you too.',
          )
        : tr(
            `${privacy.host(ip)} снова сможет быть заблокирован.`,
            `${privacy.host(ip)} can be banned again.`,
          ),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        {
          text: tr('Убрать', 'Remove'),
          style: 'destructive',
          onPress: () =>
            act(
              'whitelist',
              setWhitelistCommand(
                f.whitelist.filter((x) => x !== ip),
                platform,
              ),
            ),
        },
      ],
    );
  };

  const install = () => {
    const list = [...new Set([...(myIp ? [myIp] : []), ...extra])];
    Alert.alert(
      tr('Установить fail2ban?', 'Install fail2ban?'),
      tr(
        `Сначала белый список (${list.length ? list.map(privacy.host).join(', ') : 'пусто'}), потом установка через пакетный менеджер и запуск. Обычно до минуты.`,
        `First the whitelist (${list.length ? list.map(privacy.host).join(', ') : 'empty'}), then install via the package manager and start. Usually under a minute.`,
      ),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        {
          text: tr('Установить', 'Install'),
          onPress: async () => {
            if (await act('install', installCommand(list, server.port, platform))) setExtra([]);
          },
        },
      ],
    );
  };

  const toggle = (on: boolean) => {
    if (!f?.installed) return;
    if (on && myIp && !covered(myIp, f.whitelist)) {
      // Never start without the user's own address in the whitelist.
      act(
        'start',
        `${setWhitelistCommand([...f.whitelist, myIp], platform)}\n${startCommand(platform)}`,
      );
      return;
    }
    if (!on) {
      Alert.alert(
        tr('Выключить fail2ban?', 'Turn off fail2ban?'),
        tr(
          'Подбор паролей по SSH перестанет блокироваться.',
          'SSH password guessing will no longer be blocked.',
        ),
        [
          { text: tr('Отмена', 'Cancel'), style: 'cancel' },
          {
            text: tr('Выключить', 'Turn Off'),
            style: 'destructive',
            onPress: () => act('stop', stopCommand(platform)),
          },
        ],
      );
      return;
    }
    act('start', startCommand(platform));
  };

  const banned = f?.installed ? [...new Set(f.jails.flatMap((j) => j.banned))] : [];
  const bannedNow = f?.installed ? f.jails.reduce((a, j) => a + j.currentlyBanned, 0) : 0;
  const bannedTotal = f?.installed ? f.jails.reduce((a, j) => a + j.totalBanned, 0) : 0;
  const failed = f?.installed ? f.jails.reduce((a, j) => a + j.totalFailed, 0) : 0;
  const meMissing = !!myIp && f?.installed && !covered(myIp, f.whitelist);

  const color = !f?.installed ? theme.textSecondary : f.active ? theme.success : theme.warning;

  return (
    <View style={styles.section}>
      <ThemedText style={[styles.sectionHeader, { color: theme.textSecondary }]}>
        {tr('ЗАЩИТА ОТ ПОДБОРА ПАРОЛЕЙ', 'PASSWORD GUESSING PROTECTION')}
      </ThemedText>
      <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
        <View style={styles.head}>
          <View style={[styles.icon, { backgroundColor: color }]}>
            <SymbolView
              name={{ ios: 'lock.shield.fill', android: 'security', web: 'security' }}
              size={20}
              tintColor="#fff"
            />
          </View>
          <Pressable
            style={styles.flex}
            disabled={!f?.installed}
            onPress={() => setOpen((v) => !v)}>
            <View style={styles.titleRow}>
              <ThemedText style={styles.title}>fail2ban</ThemedText>
              {f?.installed && (
                <SymbolView
                  name={
                    open
                      ? { ios: 'chevron.up', android: 'expand_less', web: 'expand_less' }
                      : { ios: 'chevron.down', android: 'expand_more', web: 'expand_more' }
                  }
                  size={12}
                  tintColor={theme.textSecondary}
                />
              )}
            </View>
            <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
              {!f
                ? tr('проверяю…', 'checking…')
                : !f.installed
                  ? tr('не установлен', 'not installed')
                  : f.active
                    ? tr(
                        `работает · блокирует после ${f.maxretry ?? 5} ошибок на ${bantimeLabel(f.bantime)}`,
                        `running · bans after ${f.maxretry ?? 5} failures for ${bantimeLabel(f.bantime)}`,
                      )
                    : tr('установлен, но выключен', 'installed but off')}
            </ThemedText>
          </Pressable>
          {busy ? (
            <ActivityIndicator />
          ) : (
            f?.installed && <Switch value={f.active} onValueChange={toggle} />
          )}
        </View>

        {q.error && (
          <ThemedText style={[styles.sub, { color: theme.danger }]}>{q.error.message}</ThemedText>
        )}

        {f && !f.installed && (
          <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
            {tr(
              'Следит за попытками входа по SSH и на время блокирует адреса, с которых много раз ввели неверный пароль. Перед установкой адреса из белого списка добавляются в исключения — их fail2ban не заблокирует никогда.',
              'Watches SSH login attempts and temporarily bans addresses that entered a wrong password many times. Before installing, whitelisted addresses are added as exceptions — fail2ban will never ban them.',
            )}
          </ThemedText>
        )}

        {f?.installed && f.active && (
          <View style={styles.stats}>
            <Stat
              value={bannedNow}
              label={tr('заблокировано сейчас', 'banned now')}
              color={bannedNow ? theme.danger : undefined}
            />
            <Stat value={bannedTotal} label={tr('блокировок всего', 'bans total')} />
            <Stat value={failed} label={tr('неверных входов', 'failed logins')} />
          </View>
        )}

        {meMissing && (
          <View style={[styles.warn, { backgroundColor: `${theme.warning}1F` }]}>
            <ThemedText style={[styles.sub, styles.flex, { color: theme.warning }]}>
              {tr(
                `Ваш текущий адрес ${privacy.host(myIp!)} не в белом списке.`,
                `Your current address ${privacy.host(myIp!)} isn’t whitelisted.`,
              )}
            </ThemedText>
            <Pressable
              disabled={!!busy}
              onPress={() =>
                f?.installed &&
                act('whitelist', setWhitelistCommand([...f.whitelist, myIp!], platform))
              }>
              <ThemedText style={[styles.sub, styles.bold, { color: theme.accent }]}>
                {tr('Добавить', 'Add')}
              </ThemedText>
            </Pressable>
          </View>
        )}

        {(open || !f?.installed) && (
          <>
            {/* Banned */}
            {banned.length > 0 && (
              <View style={styles.block}>
                <Pressable onPress={() => setShowBans((v) => !v)} style={styles.blockHead}>
                  <ThemedText style={[styles.label, styles.flex]}>
                    {tr('Заблокированы', 'Banned')} · {banned.length}
                  </ThemedText>
                  <SymbolView
                    name={
                      showBans
                        ? { ios: 'chevron.up', android: 'expand_less', web: 'expand_less' }
                        : { ios: 'chevron.down', android: 'expand_more', web: 'expand_more' }
                    }
                    size={12}
                    tintColor={theme.textSecondary}
                  />
                </Pressable>
                {showBans &&
                  banned.slice(0, 50).map((ip) => (
                    <View key={ip} style={styles.ipRow}>
                      <ThemedText
                        style={[styles.ip, { color: myIp === ip ? theme.danger : theme.text }]}>
                        {privacy.host(ip)}
                        {myIp === ip ? tr('  (это вы)', '  (you)') : ''}
                      </ThemedText>
                      <Pressable
                        disabled={!!busy}
                        hitSlop={6}
                        onPress={() => act('unban', unbanCommand(ip))}>
                        <ThemedText style={[styles.sub, { color: theme.accent }]}>
                          {tr('Разблокировать', 'Unban')}
                        </ThemedText>
                      </Pressable>
                    </View>
                  ))}
              </View>
            )}

            {/* Whitelist */}
            {f && (
              <View style={styles.block}>
                <ThemedText style={styles.label}>
                  {tr('Белый список — никогда не блокировать', 'Whitelist — never ban')}
                </ThemedText>
                {!f.installed && myIp && (
                  <View style={styles.ipRow}>
                    <ThemedText style={[styles.ip, styles.flex]}>{privacy.host(myIp)}</ThemedText>
                    <ThemedText style={[styles.small, { color: theme.success }]}>
                      {tr('ваш IP сейчас', 'your IP now')}
                    </ThemedText>
                  </View>
                )}
                {whitelist.map((ip) => (
                  <View key={ip} style={styles.ipRow}>
                    <ThemedText style={[styles.ip, styles.flex]}>{privacy.host(ip)}</ThemedText>
                    {myIp && covered(myIp, [ip]) && (
                      <ThemedText style={[styles.small, { color: theme.success }]}>
                        {tr('это вы', 'you')}
                      </ThemedText>
                    )}
                    <Pressable disabled={!!busy} hitSlop={8} onPress={() => removeIp(ip)}>
                      <SymbolView
                        name={{
                          ios: 'minus.circle.fill',
                          android: 'remove_circle',
                          web: 'remove_circle',
                        }}
                        size={20}
                        tintColor={theme.danger}
                      />
                    </Pressable>
                  </View>
                ))}
                {f.installed && whitelist.length === 0 && (
                  <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                    {tr('Пусто', 'Empty')}
                  </ThemedText>
                )}
                <View style={styles.addRow}>
                  <TextInput
                    value={input}
                    onChangeText={setInput}
                    placeholder={tr(
                      'IP или подсеть, 203.0.113.0/24',
                      'IP or subnet, 203.0.113.0/24',
                    )}
                    placeholderTextColor={theme.textSecondary}
                    keyboardType="numbers-and-punctuation"
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={[
                      styles.input,
                      { backgroundColor: theme.backgroundSelected, color: theme.text },
                    ]}
                  />
                  <Pressable
                    disabled={!inputValid || !!busy}
                    onPress={addIp}
                    style={[
                      styles.addBtn,
                      { backgroundColor: theme.accent, opacity: inputValid && !busy ? 1 : 0.4 },
                    ]}>
                    <SymbolView
                      name={{ ios: 'plus', android: 'add', web: 'add' }}
                      size={16}
                      weight="bold"
                      tintColor="#fff"
                    />
                  </Pressable>
                </View>
                <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                  {tr(
                    'Мобильный интернет часто меняет IP. Добавьте адрес дома, офиса или VPN.',
                    'Mobile internet often changes IPs. Add your home, office or VPN address.',
                  )}
                </ThemedText>
              </View>
            )}

            {/* Settings */}
            {f?.installed && (
              <View style={styles.block}>
                <ThemedText style={styles.label}>{tr('Блокировать после', 'Ban after')}</ThemedText>
                <View style={styles.choices}>
                  {MAXRETRIES.map((n) => (
                    <Choice
                      key={n}
                      label={`${n} ${pl(Number(n), 'ошибки', 'ошибок', 'ошибок', 'failure', 'failures')}`}
                      active={(f.maxretry ?? '5') === n}
                      disabled={!!busy}
                      onPress={() => act('maxretry', setOptionCommand('maxretry', n, platform))}
                    />
                  ))}
                </View>
                <ThemedText style={styles.label}>{tr('На сколько', 'For how long')}</ThemedText>
                <View style={styles.choices}>
                  {BANTIMES.map(([v, label]) => (
                    <Choice
                      key={v}
                      label={label}
                      active={(f.bantime ?? '10m') === v}
                      disabled={!!busy}
                      onPress={() => act('bantime', setOptionCommand('bantime', v, platform))}
                    />
                  ))}
                </View>
                {!f.managed && (
                  <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                    {tr(
                      'Настройки из вашего jail.local: приложение меняет только эти строки.',
                      'Settings from your jail.local: the app changes only these lines.',
                    )}
                  </ThemedText>
                )}
              </View>
            )}
          </>
        )}

        {error && (
          <ThemedText style={[styles.sub, { color: theme.danger }]} selectable>
            {privacy.text(error)}
          </ThemedText>
        )}

        {f && !f.installed && (
          <Pressable
            disabled={!!busy}
            onPress={install}
            style={({ pressed }) => [
              styles.primary,
              { backgroundColor: theme.accent, opacity: busy ? 0.5 : pressed ? 0.8 : 1 },
            ]}>
            {busy === 'install' ? (
              <ActivityIndicator color="#fff" />
            ) : (
              <ThemedText style={styles.primaryText}>
                {tr('Установить и включить', 'Install and Turn On')}
              </ThemedText>
            )}
          </Pressable>
        )}
        {busy === 'install' && (
          <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
            {tr('Устанавливаю… обычно до минуты', 'Installing… usually under a minute')}
          </ThemedText>
        )}
      </View>
    </View>
  );
}

function Stat({ value, label, color }: { value: number; label: string; color?: string }) {
  const theme = useTheme();
  return (
    <View style={styles.stat}>
      <ThemedText style={[styles.statValue, color ? { color } : null]}>{value}</ThemedText>
      <ThemedText style={[styles.small, styles.center, { color: theme.textSecondary }]}>
        {label}
      </ThemedText>
    </View>
  );
}

function Choice({
  label,
  active,
  disabled,
  onPress,
}: {
  label: string;
  active: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      disabled={disabled || active}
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

const styles = StyleSheet.create({
  flex: { flex: 1 },
  bold: { fontWeight: '600' },
  center: { textAlign: 'center' },
  section: { gap: 6 },
  sectionHeader: { fontSize: 13, lineHeight: 18, marginLeft: 16 },
  card: { borderRadius: 16, padding: 16, gap: 14 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  icon: { width: 40, height: 40, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  title: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  label: { fontSize: 14, lineHeight: 19, fontWeight: '600' },
  sub: { fontSize: 13, lineHeight: 18 },
  small: { fontSize: 12, lineHeight: 16 },
  stats: { flexDirection: 'row', gap: 8 },
  stat: { flex: 1, alignItems: 'center', gap: 2 },
  statValue: { fontSize: 22, lineHeight: 28, fontWeight: '700', fontVariant: ['tabular-nums'] },
  warn: { flexDirection: 'row', alignItems: 'center', gap: 10, borderRadius: 10, padding: 10 },
  block: { gap: 8 },
  blockHead: { flexDirection: 'row', alignItems: 'center' },
  ipRow: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 28 },
  ip: { fontFamily: MONO, fontSize: 14, lineHeight: 19 },
  addRow: { flexDirection: 'row', gap: 8 },
  input: { flex: 1, height: 40, borderRadius: 10, paddingHorizontal: 12, fontSize: 15 },
  addBtn: {
    width: 40,
    height: 40,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  choices: { flexDirection: 'row', gap: 6 },
  choice: { flex: 1, height: 34, borderRadius: 9, alignItems: 'center', justifyContent: 'center' },
  choiceText: { fontSize: 13, lineHeight: 17, fontWeight: '600' },
  primary: { height: 48, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  primaryText: { color: '#fff', fontSize: 16, lineHeight: 21, fontWeight: '600' },
});
