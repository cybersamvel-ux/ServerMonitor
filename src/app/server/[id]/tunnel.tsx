import { Stack, useLocalSearchParams } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, StyleSheet, View } from 'react-native';
import { useHeaderHeight } from 'expo-router/react-navigation';
import * as WebBrowser from 'expo-web-browser';
import { WebView } from 'react-native-webview';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { SegmentedControl } from '@/components/segmented-control';
import { ThemedText } from '@/components/themed-text';
import { ErrorText, Input } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { useTheme } from '@/hooks/use-theme';
import { logAction } from '@/lib/action-log';
import { runShell } from '@/lib/agent';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { openTunnel } from '@/lib/ssh/connection-manager';
import type { LocalForward } from '@/lib/ssh/types';
import { isWindows, useServerPlatform } from '@/lib/platform';
import { parsePorts, parseScheme, portsCommand, schemeProbe } from '@/lib/tunnel';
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
    /** Path to open first (a panel's one-time login link): "/ispmgr?func=auth&key=…". */
    path?: string;
    https?: string;
  }>();
  const { id } = params;
  const theme = useTheme();
  const headerHeight = useHeaderHeight();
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
    // The port number alone doesn't say http or https: ask the server.
    let scheme = secure;
    if (!isWindows(platform)) {
      try {
        const r = parseScheme((await runShell(s, schemeProbe(host ?? '127.0.0.1', p))).stdout);
        if (r) scheme = r === 'https';
      } catch {
        // keep the guess
      }
    }
    wanted.current = { port: p, https: scheme, title, host };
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
      void start(
        p,
        params.https ? params.https === '1' : p === 443 || p === 8443,
        params.title || `:${p}`,
        params.host,
      );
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
    const base = `${open.https ? 'https' : 'http'}://127.0.0.1:${open.fwd.localPort}`;
    const firstPath = params.path && /^\/[\x21-\x7e]*$/.test(params.path) ? params.path : '/';
    // A login key in the path is shown nowhere: the subtitle shows the address only.
    const uri = base + firstPath;
    const inSafari = () =>
      WebBrowser.openBrowserAsync(uri, {
        presentationStyle: WebBrowser.WebBrowserPresentationStyle.PAGE_SHEET,
      }).catch(() => {});
    // https through a tunnel never matches its certificate (127.0.0.1): the built-in view
    // refuses it outright, the system browser sheet lets you continue.
    if (open.https)
      return (
        <Screen>
          <Stack.Screen options={{ title: `${open.title} · :${open.port}` }} />
          <ListSection
            header={tr('Туннель открыт', 'Tunnel is open')}
            footer={tr(
              'Панель работает по HTTPS, а её сертификат выписан не на 127.0.0.1 — поэтому она открывается в окне Safari. Если появится «Подключение не защищено», нажмите «Подробнее» → «Посетить этот веб-сайт»: трафик всё равно идёт внутри SSH. Не закрывайте этот экран, пока работаете с панелью.',
              'The panel uses HTTPS and its certificate isn’t issued for 127.0.0.1, so it opens in a Safari sheet. If you see “This connection is not private”, tap “Show Details” → “visit this website”: the traffic still goes inside SSH. Keep this screen open while you use the panel.',
            )}>
            <ListRow
              icon={{ ios: 'lock.fill', android: 'lock', web: 'lock' }}
              iconColor="#34C759"
              title={`${open.title} · :${open.port}`}
              subtitle={`${base}/`}
            />
          </ListSection>
          {reconnecting && (
            <ThemedText style={[styles.small, { color: theme.warning }]}>
              {tr('Сеть сменилась — переподключаю туннель…', 'Network changed — reconnecting…')}
            </ThemedText>
          )}
          <Button title={tr('Открыть панель', 'Open the panel')} onPress={inSafari} />
          <Button
            title={tr('Закрыть туннель', 'Close tunnel')}
            variant="secondary"
            onPress={stop}
          />
        </Screen>
      );
    return (
      <View style={[styles.fill, { backgroundColor: theme.background, paddingTop: headerHeight }]}>
        <Stack.Screen
          options={{
            title: `${open.title} · :${open.port}`,
            headerRight: () => (
              <View style={styles.headerButtons}>
                <Pressable onPress={inSafari} hitSlop={10}>
                  <ThemedText style={{ color: theme.accent }}>Safari</ThemedText>
                </Pressable>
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
                {tr(
                  'Программа на этом порту не отвечает как веб-страница, или она ещё запускается. Попробуйте «Обновить» или откройте в Safari.',
                  'The program on this port doesn’t answer like a web page, or it is still starting. Try Reload or open it in Safari.',
                )}
              </ThemedText>
              <Button title={tr('Открыть в Safari', 'Open in Safari')} onPress={inSafari} />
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
      title={`${p.label} · ${p.port}`}
      subtitle={
        [
          p.container
            ? tr(`контейнер ${p.container}`, `container ${p.container}`)
            : p.process && p.process !== p.label
              ? p.process
              : '',
          p.guess ? tr(`обычно здесь ${p.guess}`, `usually ${p.guess}`) : '',
          p.target !== '127.0.0.1' ? tr(`адрес ${p.target}`, `address ${p.target}`) : '',
        ]
          .filter(Boolean)
          .join(' · ') || undefined
      }
      right={connecting === p.port ? <ActivityIndicator /> : undefined}
      onPress={() =>
        start(p.port, !!p.hint?.https, p.label, p.target !== '127.0.0.1' ? p.target : undefined)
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
      {q.loading && !q.data && <ScreenSkeleton sections={[4]} />}
      {q.data && (
        <>
          <ListSection
            header={tr('Доступны только с сервера', 'Reachable from the server only')}
            footer={tr(
              'Эти программы слушают только 127.0.0.1 — из интернета их не открыть. Туннель проводит их в приложение через то же SSH-соединение, наружу ничего не открывается.',
              'These programs listen on 127.0.0.1 only, so the internet can’t reach them. The tunnel brings them into the app over the same SSH connection; nothing is opened to the outside.',
            )}>
            {local.length ? (
              local.map(row)
            ) : (
              <ListRow
                icon={{ ios: 'tray', android: 'inbox', web: 'inbox' }}
                iconColor="#8E8E93"
                title={tr('Таких программ нет', 'No such programs')}
              />
            )}
          </ListSection>
          {pub.length > 0 && (
            <ListSection
              header={tr('Открыты в интернет', 'Open to the internet')}
              footer={tr(
                'Они доступны и снаружи, но через туннель трафик идёт зашифрованным внутри SSH. Базы данных, почта, SSH и прочее не-веб здесь не показываются.',
                'They are reachable from outside too, but through the tunnel the traffic goes encrypted inside SSH. Databases, mail, SSH and other non-web services are not listed.',
              )}>
              {pub.map(row)}
            </ListSection>
          )}
        </>
      )}
      <ListSection
        header={tr('Другой порт', 'Other port')}
        footer={tr(
          'Порт на самом сервере (127.0.0.1). http или https определится само; переключатель — на случай, если сервер не ответит.',
          'A port on the server itself (127.0.0.1). http or https is detected; the switch is for when the server can’t tell.',
        )}>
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
            <View
              style={styles.scheme}
              accessibilityHint={tr('Если сервер не скажет сам', 'If the server can’t tell')}>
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
            onPress={() => start(Number(port), https, tr(`Порт ${port}`, `Port ${port}`))}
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
