import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import { ActivityIndicator, Alert, Pressable, StyleSheet, View } from 'react-native';

import { useFirewallReboot } from '@/components/firewall-reboot';
import { ThemedText } from '@/components/themed-text';
import { useTheme } from '@/hooks/use-theme';
import { runShell } from '@/lib/agent';
import { KNOWN_PORTS, type Port } from '@/lib/firewall';
import type { Server } from '@/lib/servers';
import { tr } from '@/lib/i18n';
import { installScript, packaged, svc, type PkgSpec } from '@/lib/os-packages';
import { useServerPlatform, type ServerPlatform } from '@/lib/platform';
import { useBusyState } from '@/lib/refresh-tracker';

type Opt = { port: number; proto: 'tcp' | 'udp'; label: string; locked?: boolean };

/** ufw by distro: Debian/Ubuntu, EPEL on RHEL clones, Alpine community, Arch. openSUSE uses firewalld. */
const UFW_PKG: PkgSpec = {
  apt: 'ufw',
  dnf: 'ufw',
  yum: 'ufw',
  apk: 'ufw',
  pacman: 'ufw',
  zypper: null,
  pkg: null,
};

/**
 * Shell script: installs ufw, allows the chosen ports (SSH always) and only
 * then turns it on (and on at boot, with the server's init). Refuses when
 * firewalld is running, to avoid two firewalls.
 */
export function ufwInstallCommand(allow: Opt[], p?: ServerPlatform) {
  const rules = allow.map((o) => `ufw allow ${o.port}/${o.proto} >/dev/null`);
  return [
    'set -e',
    `if systemctl is-active --quiet firewalld 2>/dev/null || pgrep -x firewalld >/dev/null 2>&1; then echo "${tr('На сервере уже работает firewalld. Два файрвола одновременно мешают друг другу — управляйте firewalld или отключите его.', 'firewalld is already running on the server. Two firewalls at once get in each other’s way — manage firewalld or turn it off.')}" >&2; exit 3; fi`,
    'if ! command -v ufw >/dev/null 2>&1; then',
    `  ${installScript(p, UFW_PKG, { what: 'ufw', epel: true })}`,
    'fi',
    'ufw default deny incoming >/dev/null',
    'ufw default allow outgoing >/dev/null',
    ...rules,
    'ufw --force enable',
    // Arch and Alpine don't start ufw at boot until its service is enabled.
    `{ ${svc(p, 'enable', 'ufw')}; } >/dev/null 2>&1 || true`,
    'ufw status | head -1',
  ].join('\n');
}

/** Shown on the firewall screen when ufw isn't there. */
export function FirewallInstall({
  server,
  ports,
  sshPorts,
  onDone,
}: {
  server: Server;
  ports: Port[];
  sshPorts: Set<number>;
  onDone: () => void;
}) {
  const theme = useTheme();
  const platform = useServerPlatform(server.id);
  const [busy, setBusy] = useBusyState(false, 'FirewallInstall.busy');
  const [error, setError] = useState<string | null>(null);
  const offerReboot = useFirewallReboot(server.id, onDone);

  // SSH (locked), the usual web ports, and whatever already listens publicly.
  const ssh = [...new Set([server.port, ...sshPorts])];
  const options: Opt[] = [
    ...ssh.map((p) => ({ port: p, proto: 'tcp' as const, label: 'SSH', locked: true })),
    { port: 80, proto: 'tcp', label: 'HTTP' },
    { port: 443, proto: 'tcp', label: 'HTTPS' },
  ];
  for (const p of ports) {
    const proto = p.proto.startsWith('udp') ? 'udp' : 'tcp';
    if (options.some((o) => o.port === p.port && o.proto === proto)) continue;
    options.push({ port: p.port, proto, label: KNOWN_PORTS[p.port] ?? p.process ?? '' });
  }
  const listening = new Set(ports.map((p) => p.port));
  const key = (o: Opt) => `${o.port}/${o.proto}`;
  // Ports in use stay open by default, so nothing that works now breaks.
  const [picked, setPicked] = useState<Set<string>>(
    () => new Set(options.filter((o) => o.locked || listening.has(o.port)).map((o) => key(o))),
  );

  const toggle = (o: Opt) => {
    if (o.locked) {
      Alert.alert(
        tr('SSH всегда открыт', 'SSH is always open'),
        tr(
          'Иначе вы потеряете доступ к серверу из приложения.',
          'Otherwise you’d lose access to the server from the app.',
        ),
      );
      return;
    }
    setPicked((s) => {
      const n = new Set(s);
      if (n.has(key(o))) n.delete(key(o));
      else n.add(key(o));
      return n;
    });
  };

  const install = () => {
    const allow = options.filter((o) => picked.has(key(o)));
    const closed = options.filter((o) => !picked.has(key(o)) && listening.has(o.port));
    Alert.alert(
      tr('Установить файрвол?', 'Install firewall?'),
      [
        `${tr('Будут открыты', 'Will be open')}: ${allow.map((o) => o.port).join(', ')}.`,
        closed.length
          ? `${tr('Закроются из интернета', 'Will be closed to the internet')}: ${closed.map((o) => o.port).join(', ')}.`
          : '',
        tr(
          'Остальные входящие подключения будут запрещены. Сначала добавляются правила, потом файрвол включается.',
          'All other incoming connections will be blocked. The rules are added first, then the firewall is turned on.',
        ),
      ]
        .filter(Boolean)
        .join('\n\n'),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        {
          text: tr('Установить', 'Install'),
          onPress: async () => {
            setBusy(true);
            setError(null);
            try {
              const r = await runShell(server, ufwInstallCommand(allow, platform), {
                root: true,
              });
              if (r.exitCode !== 0) {
                const msg = (r.stderr || r.stdout).trim().split('\n').slice(-3).join('\n');
                throw new Error(msg || tr(`Код выхода ${r.exitCode}`, `Exit code ${r.exitCode}`));
              }
              void offerReboot();
            } catch (e) {
              setError(e instanceof Error ? e.message : String(e));
            } finally {
              setBusy(false);
              onDone();
            }
          },
        },
      ],
    );
  };

  if (!packaged(platform, UFW_PKG))
    return (
      <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
        <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
          {tr(
            `ufw нет в репозиториях ${platform?.pretty ?? 'этой системы'}. Здесь стандартный файрвол — firewalld (firewall-cmd или YaST).`,
            `ufw isn’t packaged for ${platform?.pretty ?? 'this system'}. Its standard firewall is firewalld (firewall-cmd or YaST).`,
          )}
        </ThemedText>
      </View>
    );

  return (
    <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
      <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
        {tr(
          'Файрвол ufw закрывает всё, что не разрешено явно. Отметьте порты, которые должны быть доступны из интернета: те, что сейчас слушают, уже отмечены.',
          'The ufw firewall blocks everything not explicitly allowed. Select the ports that should be reachable from the internet: those listening now are already selected.',
        )}
      </ThemedText>
      <View style={styles.chips}>
        {options.map((o) => {
          const on = picked.has(key(o));
          return (
            <Pressable
              key={key(o)}
              onPress={() => toggle(o)}
              disabled={busy}
              style={[
                styles.chip,
                {
                  backgroundColor: on ? `${theme.accent}22` : theme.backgroundSelected,
                  borderColor: on ? theme.accent : 'transparent',
                },
              ]}>
              <SymbolView
                name={
                  o.locked
                    ? { ios: 'lock.fill', android: 'lock', web: 'lock' }
                    : on
                      ? { ios: 'checkmark', android: 'check', web: 'check' }
                      : { ios: 'xmark', android: 'close', web: 'close' }
                }
                size={11}
                weight="bold"
                tintColor={on ? theme.accent : theme.textSecondary}
              />
              <ThemedText style={[styles.chipText, { color: on ? theme.accent : theme.text }]}>
                {o.port}
                {o.proto === 'udp' ? '/udp' : ''}
              </ThemedText>
              {!!o.label && (
                <ThemedText style={[styles.chipLabel, { color: theme.textSecondary }]}>
                  {o.label}
                </ThemedText>
              )}
            </Pressable>
          );
        })}
      </View>
      {error && (
        <ThemedText style={[styles.sub, { color: theme.danger }]} selectable>
          {error}
        </ThemedText>
      )}
      <Pressable
        disabled={busy}
        onPress={install}
        style={({ pressed }) => [
          styles.primary,
          { backgroundColor: theme.accent, opacity: busy ? 0.5 : pressed ? 0.8 : 1 },
        ]}>
        {busy ? (
          <ActivityIndicator color="#fff" />
        ) : (
          <ThemedText style={styles.primaryText}>
            {tr('Установить и включить', 'Install and Turn On')}
          </ThemedText>
        )}
      </Pressable>
      {busy && (
        <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
          {tr('Устанавливаю ufw… обычно до минуты', 'Installing ufw… usually under a minute')}
        </ThemedText>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderRadius: 16, padding: 16, gap: 14 },
  sub: { fontSize: 13, lineHeight: 18 },
  small: { fontSize: 12, lineHeight: 16, textAlign: 'center' },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    height: 32,
    paddingHorizontal: 10,
    borderRadius: 9,
    borderWidth: 1,
  },
  chipText: { fontSize: 14, lineHeight: 18, fontWeight: '600', fontVariant: ['tabular-nums'] },
  chipLabel: { fontSize: 12, lineHeight: 16 },
  primary: { height: 48, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  primaryText: { color: '#fff', fontSize: 16, lineHeight: 21, fontWeight: '600' },
});
