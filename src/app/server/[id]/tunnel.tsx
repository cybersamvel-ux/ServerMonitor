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
import { parsePorts, PORTS_COMMAND } from '@/lib/tunnel';

const parse = (r: { stdout: string }) => parsePorts(r.stdout);

type Open = { port: number; https: boolean; title: string; fwd: LocalForward };

/** A web panel on the server opened through the SSH connection, no public port needed. */
export default function TunnelScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const q = useShellQuery(id, PORTS_COMMAND, parse, { root: true });
  const [open, setOpen] = useState<Open | null>(null);
  const [closed, setClosed] = useState<string | null>(null);
  const [connecting, setConnecting] = useState<number | null>(null);
  const [port, setPort] = useState('');
  const [https, setHttps] = useState(false);
  const [reload, setReload] = useState(0);
  const current = useRef<LocalForward | null>(null);

  const [reconnecting, setReconnecting] = useState(false);
  /** What the user opened; null once they closed it or left the screen. */
  const wanted = useRef<{ port: number; https: boolean; title: string } | null>(null);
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
      const fwd = await openTunnel(s, w.port, '127.0.0.1', (reason) => {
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
        Alert.alert('Туннель не открыт', e instanceof Error ? e.message : String(e));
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
    setClosed(reason ?? 'соединение пропало');
  };

  const start = async (p: number, secure: boolean, title: string) => {
    const s = getServer(id);
    if (!s) return;
    setConnecting(p);
    setClosed(null);
    if (retry.current) clearTimeout(retry.current);
    const prev = current.current;
    current.current = null;
    await prev?.close().catch(() => {});
    wanted.current = { port: p, https: secure, title };
    if (await connect(0)) logAction(s, `Туннель к порту ${p}`, { detail: title, ok: true });
    else wanted.current = null;
    setConnecting(null);
  };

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
                  <ThemedText style={{ color: theme.accent }}>Обновить</ThemedText>
                </Pressable>
                <Pressable onPress={stop} hitSlop={10}>
                  <ThemedText style={{ color: theme.accent, fontWeight: '600' }}>
                    Закрыть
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
              Сеть сменилась — переподключаю туннель…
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
              <ThemedText style={styles.center}>{`Панель не открылась: ${desc}`}</ThemedText>
              <ThemedText style={[styles.small, styles.center, { color: theme.textSecondary }]}>
                {open.https
                  ? 'Если панель отдаёт самоподписанный сертификат, встроенный браузер его не примет — попробуйте http.'
                  : 'Возможно, панель работает по https — откройте заново с переключателем https.'}
              </ThemedText>
              <Button title="Закрыть туннель" variant="secondary" onPress={stop} />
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
      subtitle={`${p.process || 'процесс неизвестен'}${p.hint?.https ? ' · https' : ''}`}
      right={connecting === p.port ? <ActivityIndicator /> : undefined}
      onPress={() => start(p.port, !!p.hint?.https, p.hint?.name ?? p.process ?? 'Порт')}
    />
  );

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      {closed && (
        <ThemedText style={[styles.small, { color: theme.warning }]}>
          {`Туннель закрылся: ${closed}`}
        </ThemedText>
      )}
      <ErrorText error={q.error} />
      {q.loading && !q.data && <ActivityIndicator style={styles.loader} />}
      {q.data && (
        <>
          <ListSection
            header="Только для сервера"
            footer="Эти программы слушают только 127.0.0.1 — снаружи их не открыть. Туннель проводит их через то же SSH-соединение прямо в приложение: порт в интернет не открывается.">
            {local.length ? (
              local.map(row)
            ) : (
              <ListRow
                icon={{ ios: 'tray', android: 'inbox', web: 'inbox' }}
                iconColor="#8E8E93"
                title="Таких портов нет"
              />
            )}
          </ListSection>
          {pub.length > 0 && (
            <ListSection
              header="Открытые наружу"
              footer="Их можно открыть и через туннель — трафик пойдёт зашифрованным внутри SSH.">
              {pub.map(row)}
            </ListSection>
          )}
        </>
      )}
      <ListSection header="Другой порт">
        <View style={styles.pad}>
          <View style={styles.portRow}>
            <View style={styles.flex}>
              <Input
                value={port}
                onChangeText={(v) => setPort(v.replace(/\D/g, '').slice(0, 5))}
                placeholder="Например, 8080"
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
            title="Открыть"
            loading={connecting === Number(port)}
            disabled={!port || Number(port) < 1 || Number(port) > 65535 || connecting != null}
            onPress={() => start(Number(port), https, 'Порт')}
          />
        </View>
      </ListSection>
      <ThemedText style={[styles.small, styles.center, { color: theme.textSecondary }]}>
        Туннель живёт, пока открыт этот экран и приложение на переднем плане. При смене сети (Wi-Fi
        ↔ мобильная) он переподключится сам.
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
