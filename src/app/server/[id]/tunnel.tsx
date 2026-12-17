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

  // Close the tunnel when leaving the screen.
  useEffect(
    () => () => {
      current.current?.close().catch(() => {});
    },
    [],
  );

  const start = async (p: number, secure: boolean, title: string) => {
    const s = getServer(id);
    if (!s) return;
    setConnecting(p);
    setClosed(null);
    try {
      await current.current?.close().catch(() => {});
      const fwd = await openTunnel(s, p, '127.0.0.1', (reason) => {
        if (current.current === fwd) {
          current.current = null;
          setOpen(null);
          if (reason) setClosed(reason);
        }
      });
      current.current = fwd;
      setOpen({ port: p, https: secure, title, fwd });
      logAction(s, `Туннель к порту ${p}`, { detail: title, ok: true });
    } catch (e) {
      Alert.alert('Туннель не открыт', e instanceof Error ? e.message : String(e));
    } finally {
      setConnecting(null);
    }
  };

  const stop = async () => {
    const f = current.current;
    current.current = null;
    setOpen(null);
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
        <WebView
          key={reload}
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
        Туннель живёт, пока открыт этот экран и приложение на переднем плане.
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
  center: { textAlign: 'center' },
});
