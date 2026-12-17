import { Stack, useLocalSearchParams } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, StyleSheet, View } from 'react-native';
import { WebView } from 'react-native-webview';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { SegmentedControl } from '@/components/segmented-control';
import { ThemedText } from '@/components/themed-text';
import { ErrorText, Input } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { logAction } from '@/lib/action-log';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { openTunnel } from '@/lib/ssh/connection-manager';
import type { LocalForward } from '@/lib/ssh/types';
import { useServerPlatform } from '@/lib/platform';
import { parsePorts, portsCommand } from '@/lib/tunnel';
import { tr } from '@/lib/i18n';

const parse = (r: { stdout: string }) => parsePorts(r.stdout);

type Open = { port: number; https: boolean; title: string; fwd: LocalForward };

/** A web panel on the server opened through the SSH connection, no public port needed. */
export default function TunnelScreen() {
  // host/port/title: open a forward right away (Kubernetes service → ClusterIP:port).
  const params = useLocalSearchParams<{
    id: string;
    host?: string;
    port?: string;
    title?: string;
  }>();
  const { id } = params;
  const theme = useTheme();
  const platform = useServerPlatform(id);
  const q = useShellQuery(id, portsCommand(platform), parse, { root: true });
  const [open, setOpen] = useState<Open | null>(null);
  const [closed, setClosed] = useState<string | null>(null);
  const [connecting, setConnecting] = useState<number | null>(null);
  const [port, setPort] = useState('');
  const [https, setHttps] = useState(false);
  const [reload, setReload] = useState(0);
  const current = useRef<LocalForward | null>(null);

  const [reconnecting, setReconnecting] = useState(false);
  /** What the user opened; null once they closed it or left the screen. */
  const wanted = useRef<{ port: number; https: boolean; title: string; host?: string } | null>(
    null,
  );
  const retry = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Close the tunnel when leaving the screen.
  useEffect(
    () => () => {
      wanted.current = null;
      if (retry.current) clearTimeout(retry.current);
      current.current?.close().catch(() => {});
    },
    [],
  );

  /** Opens the forward; when it drops on its own (network change), reopens it. */
  const connect = async (attempt: number): Promise<boolean> => {
    const s = getServer(id);
    const w = wanted.current;
    if (!s || !w) return false;
    try {
      const fwd = await openTunnel(s, w.port, w.host ?? '127.0.0.1', (reason) => {
        if (current.current !== fwd) return;
        current.current = null;
        if (!wanted.current) return;
        // Dropped under us: the phone changed network or the connection broke.
        setReconnecting(true);
        retry.current = setTimeout(() => void reopen(0, reason), 800);
      });
      if (wanted.current !== w) {
        fwd.close().catch(() => {});
        return false;
      }
      current.current = fwd;
      setOpen({ ...w, fwd });
      setReconnecting(false);
      return true;
    } catch (e) {
      if (attempt === 0 && !open)
        Alert.alert(
          tr('Туннель не открыт', 'Tunnel not opened'),
          e instanceof Error ? e.message : String(e),
        );
      return false;
    }
  };

  const reopen = async (attempt: number, reason: string | undefined) => {
    retry.current = null;
    if (!wanted.current) return;
    if (await connect(attempt + 1)) return;
    if (attempt < 4 && wanted.current) {
      retry.current = setTimeout(
        () => void reopen(attempt + 1, reason),
        [1500, 3000, 5000, 8000][attempt],
      );
      return;
    }
    wanted.current = null;
    setReconnecting(false);
    setOpen(null);
    setClosed(reason ?? tr('соединение пропало', 'connection lost'));
  };

  const start = async (p: number, secure: boolean, title: string, host?: string) => {
    const s = getServer(id);
    if (!s) return;
    setConnecting(p);
    setClosed(null);
    if (retry.current) clearTimeout(retry.current);
    const prev = current.current;
    current.current = null;
    await prev?.close().catch(() => {});
    wanted.current = { port: p, https: secure, title, host };
    if (await connect(0))
      logAction(s, tr(`Туннель к порту ${p}`, `Tunnel to port ${p}`), {
        detail: host ? `${title} (${host})` : title,
        ok: true,
      });
    else wanted.current = null;
    setConnecting(null);
  };

  // Opened from another screen with a target: connect at once.
  const auto = useRef(false);
  useEffect(() => {
    const p = Number(params.port);
    if (auto.current || !params.port || !Number.isInteger(p) || p < 1 || p > 65535) return;
    if (params.host && !/^[0-9a-fA-F.:]+$/.test(params.host)) return;
    const t = setTimeout(() => {
      auto.current = true;
      void start(p, p === 443 || p === 8443, params.title || `:${p}`, params.host);
    }, 0);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params.port, params.host]);

  const stop = async () => {
    wanted.current = null;
    if (retry.current) clearTimeout(retry.current);
    const f = current.current;
    current.current = null;
    setOpen(null);
    setReconnecting(false);
    await f?.close().catch(() => {});
  };

  if (open) {
    const uri = `${open.https ? 'https' : 'http'}://127.0.0.1:${open.fwd.localPort}/`;
    return (
      <View style={[styles.fill, { backgroundColor: theme.background }]}>
        <Stack.Screen
          options={{
            title: `${open.title} · :${open.port}`,
            headerRight: () => (
              <View style={styles.headerButtons}>
                <Pressable onPress={() => setReload((n) => n + 1)} hitSlop={10}>
                  <ThemedText style={{ color: theme.accent }}>
                    {tr('Обновить', 'Reload')}
                  </ThemedText>
                </Pressable>
                <Pressable onPress={stop} hitSlop={10}>
                  <ThemedText style={{ color: theme.accent, fontWeight: '600' }}>
                    {tr('Закрыть', 'Close')}
                  </ThemedText>
                </Pressable>
              </View>
            ),
          }}
        />
        {reconnecting && (
          <View style={[styles.banner, { backgroundColor: theme.warning }]}>
            <ActivityIndicator color="#fff" />
            <ThemedText style={styles.bannerText}>
              {tr(
                'Сеть сменилась — переподключаю туннель…',
                'Network changed — reconnecting the tunnel…',
              )}
            </ThemedText>
          </View>
        )}
        <WebView
          key={`${reload}-${open.fwd.localPort}`}
          source={{ uri }}
          style={styles.fill}
          startInLoadingState
          renderLoading={() => <ActivityIndicator style={styles.webLoader} />}
          sharedCookiesEnabled={false}
          incognito
          allowsBackForwardNavigationGestures
          renderError={(_d: string | undefined, _c: number, desc: string) => (
            <View style={styles.webError}>
              <ThemedText style={styles.center}>
                {tr(`Панель не открылась: ${desc}`, `The panel didn’t open: ${desc}`)}
              </ThemedText>
              <ThemedText style={[styles.small, styles.center, { color: theme.textSecondary }]}>
                {open.https
                  ? tr(
                      'Если панель отдаёт самоподписанный сертификат, встроенный браузер его не примет — попробуйте http.',
                      'If the panel uses a self-signed certificate, the built-in browser won’t accept it — try http.',
                    )
                  : tr(
                      'Возможно, панель работает по https — откройте заново с переключателем https.',
                      'The panel may use https — open it again with the https switch.',
                    )}
              </ThemedText>
              <Button
                title={tr('Закрыть туннель', 'Close tunnel')}
                variant="secondary"
                onPress={stop}
              />
            </View>
          )}
        />
      </View>
    );
  }

  const ports = q.data ?? [];
  const local = ports.filter((p) => p.local);
  const pub = ports.filter((p) => !p.local);

  const row = (p: (typeof ports)[number]) => (
    <ListRow
      key={p.port}
      icon={{ ios: 'arrow.left.arrow.right.circle.fill', android: 'swap_horiz', web: 'swap_horiz' }}
      iconColor={p.local ? '#5856D6' : '#8E8E93'}
      title={`${p.port}${p.hint ? ` · ${p.hint.name}` : ''}`}
      subtitle={`${p.process || tr('процесс неизвестен', 'unknown process')}${p.hint?.https ? ' · https' : ''}`}
      right={connecting === p.port ? <ActivityIndicator /> : undefined}
      onPress={() =>
        start(p.port, !!p.hint?.https, p.hint?.name ?? p.process ?? tr('Порт', 'Port'))
      }
    />
  );

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      {closed && (
        <ThemedText style={[styles.small, { color: theme.warning }]}>
          {tr(`Туннель закрылся: ${closed}`, `Tunnel closed: ${closed}`)}
        </ThemedText>
      )}
      <ErrorText error={q.error} />
      {q.loading && !q.data && <ActivityIndicator style={styles.loader} />}
      {q.data && (
        <>
          <ListSection
            header={tr('Только для сервера', 'Server-only')}
            footer={tr(
              'Эти программы слушают только 127.0.0.1 — снаружи их не открыть. Туннель проводит их через то же SSH-соединение прямо в приложение: порт в интернет не открывается.',
              'These programs listen on 127.0.0.1 only, so they can’t be reached from outside. The tunnel brings them into the app over the same SSH connection; no port is opened to the internet.',
            )}>
            {local.length ? (
              local.map(row)
            ) : (
              <ListRow
                icon={{ ios: 'tray', android: 'inbox', web: 'inbox' }}
                iconColor="#8E8E93"
                title={tr('Таких портов нет', 'No such ports')}
              />
            )}
          </ListSection>
          {pub.length > 0 && (
            <ListSection
              header={tr('Открытые наружу', 'Publicly open')}
              footer={tr(
                'Их можно открыть и через туннель — трафик пойдёт зашифрованным внутри SSH.',
                'You can open these through the tunnel too — traffic goes encrypted inside SSH.',
              )}>
              {pub.map(row)}
            </ListSection>
          )}
        </>
      )}
      <ListSection header={tr('Другой порт', 'Other port')}>
        <View style={styles.pad}>
          <View style={styles.portRow}>
            <View style={styles.flex}>
              <Input
                value={port}
                onChangeText={(v) => setPort(v.replace(/\D/g, '').slice(0, 5))}
                placeholder={tr('Например, 8080', 'For example, 8080')}
                keyboardType="number-pad"
              />
            </View>
            <View style={styles.scheme}>
              <SegmentedControl<string>
                value={https ? 'https' : 'http'}
                options={[
                  { value: 'http', label: 'http' },
                  { value: 'https', label: 'https' },
                ]}
                onChange={(v) => setHttps(v === 'https')}
              />
            </View>
          </View>
          <Button
            title={tr('Открыть', 'Open')}
            loading={connecting === Number(port)}
            disabled={!port || Number(port) < 1 || Number(port) > 65535 || connecting != null}
            onPress={() => start(Number(port), https, tr('Порт', 'Port'))}
          />
        </View>
      </ListSection>
      <ThemedText style={[styles.small, styles.center, { color: theme.textSecondary }]}>
        {tr(
          'Туннель живёт, пока открыт этот экран и приложение на переднем плане. При смене сети (Wi-Fi ↔ мобильная) он переподключится сам.',
          'The tunnel stays open while this screen is open and the app is in the foreground. It reconnects on its own when the network changes (Wi-Fi ↔ cellular).',
        )}
      </ThemedText>
    </Screen>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  flex: { flex: 1 },
  loader: { marginTop: 40 },
  pad: { padding: 12, gap: 10 },
  portRow: { flexDirection: 'row', gap: 10, alignItems: 'center' },
  scheme: { width: 140 },
  headerButtons: { flexDirection: 'row', gap: 16 },
  webLoader: { position: 'absolute', top: 40, left: 0, right: 0 },
  webError: { flex: 1, padding: 24, gap: 14, justifyContent: 'center' },
  small: { fontSize: 13, lineHeight: 18 },
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  bannerText: { color: '#fff', fontSize: 13, fontWeight: '600' },
  center: { textAlign: 'center' },
});
