import * as Clipboard from 'expo-clipboard';
import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useHeaderHeight } from 'expo-router/react-navigation';
import { SymbolView } from 'expo-symbols';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActionSheetIOS,
  ActivityIndicator,
  Alert,
  AppState,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useKeyboardState } from 'react-native-keyboard-controller';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';

import { Button } from '@/components/button';
import { ThemedText } from '@/components/themed-text';
import { useTheme } from '@/hooks/use-theme';
import { tr } from '@/lib/i18n';
import { getServer, useServer } from '@/lib/servers';
import { updateSettings, useSettings } from '@/lib/settings';
import { TERM_BG, terminalPage } from '@/lib/terminal/page';
import {
  KEYS,
  applyModifiers,
  bytesToBase64,
  clearSessionHistory,
  closeSession,
  getSession,
  joinChunks,
  listenSession,
  resizeSession,
  startSession,
  targetKey,
  targetTitle,
  useSessionsVersion,
  writeSession,
  type TermTarget,
} from '@/lib/terminal/sessions';

type Params = {
  id: string;
  /** host (default) | docker | k8s */
  kind?: string;
  root?: string;
  cid?: string;
  cname?: string;
  ctx?: string;
  ns?: string;
  pod?: string;
  c?: string;
};

function targetOf(p: Params): TermTarget {
  if (p.kind === 'docker' && p.cid) return { kind: 'docker', id: p.cid, name: p.cname || p.cid };
  if (p.kind === 'k8s' && p.ns && p.pod)
    return {
      kind: 'k8s',
      context: p.ctx || undefined,
      ns: p.ns,
      pod: p.pod,
      container: p.c || undefined,
    };
  return { kind: 'host', root: p.root === '1' };
}

const FONT_MIN = 9;
const FONT_MAX = 22;

export default function TerminalScreen() {
  const params = useLocalSearchParams<Params>();
  const { id } = params;
  const server = useServer(id);
  const theme = useTheme();
  const settings = useSettings();
  const headerHeight = useHeaderHeight();
  const insets = useSafeAreaInsets();
  const kb = useKeyboardState();
  const keyboard = kb.isVisible ? kb.height : 0;
  useSessionsVersion();

  const target = useMemo(
    () => targetOf(params),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      params.kind,
      params.root,
      params.cid,
      params.cname,
      params.ctx,
      params.ns,
      params.pod,
      params.c,
    ],
  );
  const key = targetKey(id, target);
  const session = getSession(key);
  const web = useRef<WebView<object>>(null);
  const [ready, setReady] = useState(false);
  const size = useRef({ cols: 80, rows: 24 });
  const [ctrl, setCtrl] = useState(false);
  const [alt, setAlt] = useState(false);
  // The first font size the page was built with; later changes go through smFont.
  const [html] = useState(() => terminalPage(settings.terminalFont));

  // Output → page: batched so a fast stream doesn't flood the bridge.
  const pending = useRef<Uint8Array[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flush = useCallback(() => {
    timer.current = null;
    const chunks = pending.current;
    pending.current = [];
    if (!chunks.length) return;
    web.current?.injectJavaScript(`window.smWrite('${bytesToBase64(joinChunks(chunks))}');true;`);
  }, []);
  const push = useCallback(
    (chunk: Uint8Array) => {
      pending.current.push(chunk);
      if (!timer.current) timer.current = setTimeout(flush, 16);
    },
    [flush],
  );
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const connect = useCallback(() => {
    const s = getServer(id);
    if (s) void startSession(s, target, size.current);
  }, [id, target]);

  // Page ready: replay what the session already showed, then follow it.
  useEffect(() => {
    if (!ready) return;
    const s = getSession(key);
    if (s?.chunks.length) push(joinChunks(s.chunks));
    const off = listenSession(key, push);
    if (!s || s.state === 'closed') {
      if (!s?.error) connect();
    }
    return off;
    // The listener must follow the session object, which a reconnect keeps.
  }, [ready, key, push, connect]);

  // Back from the background: the OS closed the connection meanwhile.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (st) => {
      const s = getSession(key);
      if (st === 'active' && s?.state === 'closed' && s.tmux) connect();
    });
    return () => sub.remove();
  }, [key, connect]);

  const send = (data: string) => {
    writeSession(key, applyModifiers(data, ctrl, alt));
    if (ctrl) setCtrl(false);
    if (alt) setAlt(false);
  };

  const onMessage = (e: WebViewMessageEvent) => {
    let m: { t: string; d?: string; cols?: number; rows?: number };
    try {
      m = JSON.parse(e.nativeEvent.data);
    } catch {
      return;
    }
    if (m.t === 'ready' || m.t === 'size') {
      size.current = { cols: m.cols ?? 80, rows: m.rows ?? 24 };
      resizeSession(key, size.current.cols, size.current.rows);
      if (m.t === 'ready') setReady(true);
    } else if (m.t === 'in' && m.d) send(m.d);
    else if (m.t === 'copy') {
      void Clipboard.setStringAsync(m.d ?? '');
      Alert.alert(tr('Скопировано', 'Copied'));
    }
  };

  const js = (code: string) => web.current?.injectJavaScript(`${code};true;`);

  const setFont = (n: number) => {
    const v = Math.max(FONT_MIN, Math.min(FONT_MAX, n));
    updateSettings({ terminalFont: v });
    js(`window.smFont(${v})`);
  };

  const paste = async () => {
    const text = await Clipboard.getStringAsync();
    if (text) writeSession(key, text.replace(/\r?\n/g, '\r'));
  };

  const restart = () => {
    js('window.smReset()');
    clearSessionHistory(key);
    connect();
  };

  const end = () =>
    Alert.alert(
      tr('Завершить сеанс?', 'End the session?'),
      session?.tmux
        ? tr(
            'Соединение закроется. Сеанс tmux на сервере останется — к нему можно вернуться.',
            'The connection closes. The tmux session stays on the server, so you can come back to it.',
          )
        : tr(
            'Оболочка на сервере закроется вместе с запущенными в ней программами.',
            'The shell on the server closes along with programs running in it.',
          ),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        {
          text: tr('Завершить', 'End'),
          style: 'destructive',
          onPress: () => {
            js('window.smReset()');
            void closeSession(key);
          },
        },
      ],
    );

  const menu = () => {
    const items: { title: string; run: () => void; destructive?: boolean }[] = [
      { title: tr('Вставить', 'Paste'), run: paste },
      {
        title: tr('Копировать (выделение или всё)', 'Copy (selection or all)'),
        run: () => js('window.smCopy()'),
      },
      { title: tr('Крупнее', 'Larger'), run: () => setFont(settings.terminalFont + 1) },
      { title: tr('Мельче', 'Smaller'), run: () => setFont(settings.terminalFont - 1) },
    ];
    if (target.kind === 'host')
      items.push({
        title: settings.terminalTmux
          ? tr('Не держать в tmux (новые сеансы)', 'Don’t keep in tmux (new sessions)')
          : tr('Держать сеанс в tmux', 'Keep the session in tmux'),
        run: () => {
          const on = !settings.terminalTmux;
          updateSettings({ terminalTmux: on });
          if (on)
            Alert.alert(
              tr('Сеанс в tmux', 'Session in tmux'),
              tr(
                'Новые сеансы откроются в tmux, если он есть на сервере: оболочка переживёт обрыв связи и уход приложения в фон, приложение подключится к ней снова. Пролистывать вывод в tmux — жестом или Ctrl-B, затем [.',
                'New sessions open in tmux when the server has it: the shell survives a dropped connection and the app going to the background, and the app attaches to it again. To scroll in tmux, swipe or press Ctrl-B then [.',
              ),
            );
        },
      });
    if (target.kind === 'host' && !target.root && server && server.username !== 'root')
      items.push({
        title: tr('Открыть как root', 'Open as root'),
        run: () => router.push({ pathname: '/server/[id]/terminal', params: { id, root: '1' } }),
      });
    items.push({ title: tr('Начать заново', 'Start over'), run: restart });
    if (session)
      items.push({ title: tr('Завершить сеанс', 'End session'), run: end, destructive: true });
    if (Platform.OS === 'ios')
      ActionSheetIOS.showActionSheetWithOptions(
        {
          options: [...items.map((i) => i.title), tr('Отмена', 'Cancel')],
          cancelButtonIndex: items.length,
          destructiveButtonIndex: items.findIndex((i) => i.destructive),
        },
        (i) => items[i]?.run(),
      );
    else
      Alert.alert(targetTitle(target), undefined, [
        ...items.map((i) => ({
          text: i.title,
          style: i.destructive ? ('destructive' as const) : ('default' as const),
          onPress: i.run,
        })),
        { text: tr('Отмена', 'Cancel'), style: 'cancel' as const },
      ]);
  };

  const state = session?.state ?? 'connecting';
  const title =
    target.kind === 'host'
      ? `${server?.name ?? ''}${target.root ? ' · root' : ''}`
      : targetTitle(target);

  return (
    <View style={[styles.fill, { backgroundColor: TERM_BG, paddingTop: headerHeight }]}>
      <Stack.Screen
        options={{
          title,
          headerRight: () => (
            <Pressable onPress={menu} hitSlop={10}>
              <SymbolView
                name={{ ios: 'ellipsis.circle', android: 'more_vert', web: 'more_vert' }}
                size={22}
                tintColor={theme.accent}
              />
            </Pressable>
          ),
        }}
      />
      {state !== 'open' && (
        <View style={[styles.banner, { backgroundColor: theme.backgroundElement }]}>
          {state === 'connecting' ? (
            <>
              <ActivityIndicator />
              <ThemedText style={styles.bannerText}>{tr('Подключаюсь…', 'Connecting…')}</ThemedText>
            </>
          ) : (
            <>
              <ThemedText style={styles.bannerText} numberOfLines={3}>
                {session?.error ??
                  (session?.exitCode != null
                    ? tr(
                        `Сеанс завершён (код ${session.exitCode})`,
                        `Session ended (code ${session.exitCode})`,
                      )
                    : tr('Соединение прервалось', 'The connection dropped'))}
              </ThemedText>
              <Button
                title={
                  session?.tmux ? tr('Подключиться', 'Reconnect') : tr('Новый сеанс', 'New session')
                }
                onPress={session?.tmux ? connect : restart}
              />
            </>
          )}
        </View>
      )}
      <WebView
        ref={web}
        source={{ html }}
        originWhitelist={['*']}
        style={[styles.fill, { backgroundColor: TERM_BG }]}
        onMessage={onMessage}
        keyboardDisplayRequiresUserAction={false}
        hideKeyboardAccessoryView
        scrollEnabled={false}
        bounces={false}

        automaticallyAdjustContentInsets={false}
        contentInsetAdjustmentBehavior="never"
        setSupportMultipleWindows={false}
        javaScriptEnabled
      />
      <View
        style={[
          styles.keybar,
          {
            backgroundColor: theme.backgroundElement,
            marginBottom: keyboard,
            paddingBottom: keyboard ? 4 : Math.max(insets.bottom, 4),
          },
        ]}>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="always">
          <Key label="Esc" onPress={() => send(KEYS.esc)} />
          <Key label="Tab" onPress={() => send(KEYS.tab)} />
          <Key label="Ctrl" active={ctrl} onPress={() => setCtrl((v) => !v)} />
          <Key label="Alt" active={alt} onPress={() => setAlt((v) => !v)} />
          <Key label="↑" onPress={() => send(KEYS.up)} />
          <Key label="↓" onPress={() => send(KEYS.down)} />
          <Key label="←" onPress={() => send(KEYS.left)} />
          <Key label="→" onPress={() => send(KEYS.right)} />
          <Key label="^C" onPress={() => writeSession(key, KEYS.ctrlC)} />
          <Key label="^D" onPress={() => writeSession(key, KEYS.ctrlD)} />
          <Key label="|" onPress={() => send('|')} />
          <Key label="~" onPress={() => send('~')} />
          <Key label="/" onPress={() => send('/')} />
          <Key label="-" onPress={() => send('-')} />
          <Key label="Home" onPress={() => send(KEYS.home)} />
          <Key label="End" onPress={() => send(KEYS.end)} />
          <Key label="PgUp" onPress={() => send(KEYS.pgup)} />
          <Key label="PgDn" onPress={() => send(KEYS.pgdn)} />
          <Key label={tr('Вставить', 'Paste')} onPress={paste} />
          <Key label="⌨" onPress={() => js(keyboard ? 'window.smBlur()' : 'window.smFocus()')} />
        </ScrollView>
      </View>
    </View>
  );
}

function Key({ label, active, onPress }: { label: string; active?: boolean; onPress: () => void }) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        styles.key,
        { backgroundColor: active ? theme.accent : theme.background },
        pressed && { opacity: 0.6 },
      ]}>
      <Text style={[styles.keyText, { color: active ? '#fff' : theme.text }]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  bannerText: { flex: 1, fontSize: 13 },
  keybar: { paddingTop: 4, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: '#0003' },
  key: {
    minWidth: 40,
    height: 34,
    paddingHorizontal: 10,
    marginLeft: 6,
    borderRadius: 7,
    alignItems: 'center',
    justifyContent: 'center',
  },
  keyText: { fontSize: 14, fontWeight: '600' },
});
