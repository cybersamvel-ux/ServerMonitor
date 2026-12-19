import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { ALL_ORIENTATIONS } from '@/constants/theme';
import { router, Stack, useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  Platform,
  Pressable,
  StyleSheet,
  Modal,
  ScrollView,
  StatusBar,
  Text,
  TextInput,
  View,
} from 'react-native';
import {
  KeyboardController,
  useKeyboardState,
  useReanimatedKeyboardAnimation,
} from 'react-native-keyboard-controller';
import Animated, { useAnimatedStyle } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';

import { Button } from '@/components/button';
import { InsuranceBar } from '@/components/insurance-bar';
import { INSURANCE_MINUTES, insure, isRiskyCommand, useInsurance } from '@/lib/access-guard';
import { isLinuxish, platformOf } from '@/lib/platform';
import { tr } from '@/lib/i18n';
import { usePrivacy } from '@/lib/privacy';
import { getServer, useServer } from '@/lib/servers';
import { useSnippets, type Snippet } from '@/lib/snippets';
import { getSettings, updateSettings, useSettings } from '@/lib/settings';
import { shq } from '@/lib/agent';
import { plainPunctuation } from '@/lib/plain-text';
import { askEnd } from '@/lib/terminal/ask-end';
import { terminalPage } from '@/lib/terminal/page';
import {
  TERM_FONTS,
  TERM_THEMES,
  termTheme,
  xtermTheme,
  type TermTheme,
} from '@/lib/terminal/themes';
import {
  KEYS,
  applyModifiers,
  bytesToBase64,
  clearSessionHistory,
  closeSession,
  cursorKey,
  getSession,
  joinChunks,
  leftByUser,
  listenSession,
  pasteText,
  redrawSession,
  resizeSession,
  restartSession,
  sessionReplay,
  startSession,
  nextTab,
  serverTabs,
  sessionKey,
  targetTitle,
  useSessionsVersion,
  writeSession,
  type Session,
  type TermTarget,
} from '@/lib/terminal/sessions';
import { showSheet } from '@/lib/action-sheet';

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
  /** Tab number (second and later tabs of the same target). */
  tab?: string;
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

function buildPage() {
  const s = getSettings();
  return terminalPage(s.terminalFont, s.terminalTheme, s.terminalFontFamily);
}

export default function TerminalScreen() {
  const params = useLocalSearchParams<Params>();
  const { id } = params;
  const server = useServer(id);
  const settings = useSettings();
  const privacy = usePrivacy();
  const [scrolledUp, setScrolledUp] = useState(false);
  const [selected, setSelected] = useState('');
  const insets = useSafeAreaInsets();
  const kb = useKeyboardState();
  const keyboard = kb.isVisible;
  // The key bar rides on the keyboard frame by frame (no jump when it opens or closes).
  const kbAnim = useReanimatedKeyboardAnimation();
  const bottomPad = insets.bottom;
  const barStyle = useAnimatedStyle(() => ({
    paddingBottom: Math.max(-kbAnim.height.value, bottomPad) + 6,
  }));
  const hideKeyboard = () => {
    js('window.smBlur()');
    void KeyboardController.dismiss();
  };
  useSessionsVersion();

  // The tab on screen. Every session of this server is a tab; switching keeps the others running.
  const [active, setActive] = useState(() => ({
    target: targetOf(params),
    tab: Number(params.tab) || 0,
  }));
  const target = active.target;
  const key = sessionKey(id, target, active.tab);
  const tabs = serverTabs(id);
  const session = getSession(key);
  const web = useRef<WebView<object>>(null);
  // Bumped each time the page (re)loads: a fresh page gets the output replayed.
  const [page, setPage] = useState(0);
  const size = useRef({ cols: 80, rows: 24 });
  const [ctrl, setCtrl] = useState(false);
  const [alt, setAlt] = useState(false);
  const [line, setLine] = useState('');
  const [combos, setCombos] = useState(false);
  // The page as built when it opened; later changes of its look go through sm* functions.
  // The system may kill its process: a new one is built with the current look.
  const [view, setView] = useState(() => ({ n: 0, html: buildPage() }));
  const rebuild = () => setView((v) => ({ n: v.n + 1, html: buildPage() }));
  // What the program in the terminal switched on: arrow keys and paste follow it.
  const mode = useRef({ app: false, paste: false });
  const snippets = useSnippets();
  const colors = termTheme(settings.terminalTheme);
  const [looks, setLooks] = useState(false);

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
    if (s) void startSession(s, target, size.current, active.tab);
  }, [id, target, active.tab]);

  // Page ready: replay what the session already showed, then follow it.
  useEffect(() => {
    if (!page) return;
    // A tab switch: the page starts clean and shows this session's output.
    pending.current = [];
    web.current?.injectJavaScript('window.smReset();true;');
    resizeSession(key, size.current.cols, size.current.rows);
    const off = listenSession(key, push);
    const s = getSession(key);
    const replay = (x: Session) =>
      web.current?.injectJavaScript(`window.smReplay('${bytesToBase64(sessionReplay(x))}');true;`);
    if (s && s.state !== 'closed') {
      if (s.chunks.length) {
        replay(s);
        redrawSession(key);
      }
    } else if (!s?.error) {
      // Nothing running (or it ended while the screen was closed): a fresh shell.
      clearSessionHistory(key);
      connect();
    } else if (s.chunks.length) replay(s);
    return off;
  }, [page, key, push, connect]);

  // Back from the background: the OS closed the connection meanwhile.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (st) => {
      const s = getSession(key);
      if (st === 'active' && s?.state === 'closed' && s.tmux) connect();
    });
    return () => sub.remove();
  }, [key, connect]);

  // The connection dropped under a tmux session: attach again by itself, once per drop.
  const dropped =
    session?.state === 'closed' &&
    session.tmux &&
    !session.error &&
    session.exitCode == null &&
    (session.ranMs ?? 0) > 5000;
  useEffect(() => {
    if (!dropped || !page) return;
    const h = setTimeout(() => {
      if (AppState.currentState === 'active') connect();
    }, 1000);
    return () => clearTimeout(h);
  }, [dropped, page, connect]);

  const send = (data: string) => {
    writeSession(key, cursorKey(applyModifiers(data, ctrl, alt), mode.current.app));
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
      if (m.t === 'ready') setPage((n) => n + 1);
    } else if (m.t === 'in' && m.d) send(m.d);
    else if (m.t === 'raw' && m.d) writeSession(key, m.d);
    else if (m.t === 'mode') {
      const { app, paste } = m as { app?: boolean; paste?: boolean };
      mode.current = { app: !!app, paste: !!paste };
    } else if (m.t === 'sel') setSelected(m.d ?? '');
    else if (m.t === 'haptic') {
      if (Platform.OS !== 'web') void Haptics.selectionAsync().catch(() => {});
    } else if (m.t === 'up') setScrolledUp(!!(m as { up?: boolean }).up);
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

  const setTheme = (t: TermTheme) => {
    updateSettings({ terminalTheme: t.id });
    js(`window.smTheme(${JSON.stringify(xtermTheme(t))})`);
  };

  const setFontFamily = (id: string) => {
    const f = TERM_FONTS.find((x) => x.id === id);
    if (!f) return;
    updateSettings({ terminalFontFamily: id });
    js(`window.smFontFamily(${JSON.stringify(f.css)})`);
  };

  const insurance = useInsurance(id);
  const canInsure = !!server && server.host !== 'demo' && isLinuxish(platformOf(server));
  const startInsurance = async () => {
    const s = getServer(id);
    if (!s) return false;
    try {
      await insure(s);
      return true;
    } catch (e) {
      Alert.alert(
        tr('Страховка не включилась', 'Insurance didn’t turn on'),
        e instanceof Error ? e.message : String(e),
      );
      return false;
    }
  };

  /** Puts text into the shell without running it, as far as the shell allows. */
  const insert = (raw: string) => {
    const text = pasteText(raw);
    if (!text) return;
    const go = () => js(`window.smPaste(${JSON.stringify(text)})`);
    const lines = text.split('\n').length;
    if (target.kind === 'host' && !insurance && canInsure && isRiskyCommand(text)) {
      showSheet(
        tr('Команда может закрыть доступ', 'The command may cut off access'),
        tr(
          `Со страховкой сервер сам вернёт настройки SSH, файрвола, сети и пользователей через ${INSURANCE_MINUTES} минут, если вы не подтвердите, что всё работает.`,
          `With insurance the server puts the SSH, firewall, network and user settings back in ${INSURANCE_MINUTES} minutes unless you confirm that everything works.`,
        ),
        [
          {
            text: tr('Включить страховку и вставить', 'Turn insurance on and paste'),
            run: () => void startInsurance().then((ok) => ok && go()),
          },
          { text: tr('Вставить без страховки', 'Paste without it'), destructive: true, run: go },
        ],
      );
      return;
    }
    // Without paste mode (old bash, sh in containers) every Return runs its line at once.
    if (lines < 2 || mode.current.paste) return go();
    Alert.alert(
      tr(`Вставить строк: ${lines}?`, `Paste ${lines} lines?`),
      tr(
        'Эта оболочка выполнит каждую строку сразу, как только получит её.',
        'This shell runs each line as soon as it gets it.',
      ),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        { text: tr('Вставить', 'Paste'), onPress: go },
      ],
    );
  };

  const paste = async () => insert(await Clipboard.getStringAsync());

  const fresh = async () => {
    const s = getServer(id);
    if (!s) return;
    try {
      const started = restartSession(s, target, size.current, active.tab);
      js('window.smReset()');
      await started;
    } catch (e) {
      Alert.alert(
        tr('Не удалось начать заново', 'Couldn’t start over'),
        e instanceof Error ? e.message : String(e),
      );
    }
  };

  const restart = () => {
    if (getSession(key)?.state !== 'open') return void fresh();
    Alert.alert(
      tr('Начать заново?', 'Start over?'),
      tr(
        'Запущенные в этой вкладке программы остановятся, откроется новая оболочка.',
        'Programs running in this tab stop and a new shell opens.',
      ),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        {
          text: tr('Начать заново', 'Start over'),
          style: 'destructive',
          onPress: () => void fresh(),
        },
      ],
    );
  };

  const fromLibrary = (s: Snippet) =>
    insert(
      s.root && server && server.username !== 'root' ? `sudo sh -c ${shq(s.command)}` : s.command,
    );

  /** After a tab is gone the screen moves to a neighbouring one, or closes with the last. */
  const moveOn = (k: string) => {
    if (k !== key) return;
    const i = tabs.findIndex((t) => t.key === k);
    const rest = serverTabs(id).filter((t) => t.key !== k);
    const next = rest[Math.min(Math.max(i, 0), rest.length - 1)];
    if (next) setActive({ target: next.target, tab: next.tab });
    else if (router.canGoBack()) router.back();
  };

  const askClose = (s: Session) => askEnd(s, s.title, () => moveOn(s.key));

  /** Closes the tab whose session has ended. */
  const leave = () => {
    void closeSession(key);
    moveOn(key);
  };

  const openTab = (t: TermTarget) => {
    setSelected('');
    setScrolledUp(false);
    setActive({ target: t, tab: nextTab(id, t) });
  };

  const newTabMenu = () => {
    const rootOk = server && server.username !== 'root';
    showSheet(tr('Новая вкладка', 'New tab'), undefined, [
      { text: tr('Терминал', 'Terminal'), run: () => openTab({ kind: 'host' }) },
      ...(rootOk
        ? [
            {
              text: tr('Терминал (root)', 'Terminal (root)'),
              run: () => openTab({ kind: 'host', root: true }),
            },
          ]
        : []),
      ...(target.kind !== 'host'
        ? [
            {
              text: tr(`Ещё: ${targetTitle(target)}`, `Another: ${targetTitle(target)}`),
              run: () => openTab(target),
            },
          ]
        : []),
    ]);
  };

  const end = () => session && askClose(session);

  const menu = () => {
    const items: { title: string; run: () => void; destructive?: boolean }[] = [
      { title: tr('Вставить', 'Paste'), run: paste },
      ...(snippets?.length
        ? [
            {
              title: tr('Вставить из сохранённых команд', 'Insert a saved command'),
              run: () =>
                showSheet(
                  tr('Сохранённые команды', 'Saved commands'),
                  tr(
                    'Команда встанет в строку, запустить её нужно самому.',
                    'The command goes to the prompt, you run it yourself.',
                  ),
                  snippets.map((s) => ({ text: s.name, run: () => fromLibrary(s) })),
                ),
            },
          ]
        : []),
      { title: tr('Выделить всё', 'Select all'), run: () => js('window.smSelAll()') },
      {
        title: tr('Копировать (выделение или всё)', 'Copy (selection or all)'),
        run: () => js('window.smCopy()'),
      },
      { title: tr('Вид: шрифт и цвета', 'Look: font and colours'), run: () => setLooks(true) },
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
                'Новые сеансы откроются в tmux, если он есть на сервере: оболочка переживёт обрыв связи и уход приложения в фон, приложение подключится к ней снова. Пролистывать вывод в tmux — свайпом или Ctrl-B, затем [.',
                'New sessions open in tmux when the server has it: the shell survives a dropped connection and the app going to the background, and the app attaches to it again. To scroll in tmux, swipe or press Ctrl-B then [.',
              ),
            );
        },
      });
    if (target.kind === 'host' && !target.root && server && server.username !== 'root')
      items.push({
        title: tr('Открыть как root', 'Open as root'),
        run: () => openTab({ kind: 'host', root: true }),
      });
    if (canInsure && !insurance)
      items.push({
        title: tr('Страховка доступа', 'Access insurance'),
        run: () =>
          Alert.alert(
            tr('Включить страховку доступа?', 'Turn access insurance on?'),
            tr(
              `Полезно перед настройкой SSH, файрвола или сети. Сервер запомнит их настройки, пользователей и ключи. Если за ${INSURANCE_MINUTES} минут не нажать «Всё работает», он вернёт их сам, даже если связи уже нет. Остальные файлы не меняются.`,
              `Handy before changing SSH, the firewall or the network. The server remembers their settings, users and keys. Unless you tap “It works” within ${INSURANCE_MINUTES} minutes, it puts them back by itself, even with the connection gone. Other files are left alone.`,
            ),
            [
              { text: tr('Отмена', 'Cancel'), style: 'cancel' },
              { text: tr('Включить', 'Turn on'), onPress: () => void startInsurance() },
            ],
          ),
      });
    items.push({ title: tr('Начать заново', 'Start over'), run: restart });
    if (session)
      items.push({ title: tr('Завершить сеанс', 'End session'), run: end, destructive: true });
    showSheet(
      title,
      undefined,
      items.map((i) => ({ text: i.title, destructive: i.destructive, run: i.run })),
    );
  };

  const state = session?.state ?? 'connecting';

  // The shell ended normally (exit, Ctrl+D): close the screen like a terminal window.
  // Only a shell this screen saw running: one that ended earlier gets a fresh start instead.
  const exited = !!session && leftByUser(session);
  const sawOpen = useRef('');
  useEffect(() => {
    if (state === 'open') sawOpen.current = key;
    if (exited && sawOpen.current === key) leave();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, exited, key]);
  const title =
    target.kind === 'host'
      ? `${server?.name ?? ''}${target.root ? ' · root' : ''}`
      : targetTitle(target);

  // Line input: typed text goes out on Return; with Ctrl/Alt on, one typed letter is sent
  // as that combination right away.
  const onLine = (text: string) => {
    if ((ctrl || alt) && text.length === line.length + 1 && text.startsWith(line)) {
      send(text.slice(-1));
      return;
    }
    setLine(plainPunctuation(text));
  };
  const submitLine = () => {
    writeSession(key, `${line}\r`);
    setLine('');
  };
  const combo = (data: string) => {
    writeSession(key, data);
    setCombos(false);
  };

  return (
    <View style={[styles.fill, { backgroundColor: colors.background }]}>
      <Stack.Screen options={{ headerShown: false }} />
      {/* The terminal's header is dark in the light theme too. */}
      <StatusBar barStyle="light-content" />
      <View
        style={[
          styles.header,
          {
            paddingTop: insets.top,
            paddingLeft: Math.max(10, insets.left),
            paddingRight: Math.max(10, insets.right),
          },
        ]}>
        {/* Minimise: the session keeps running; the dock at the bottom brings it back. */}
        <Pressable
          onPress={() => router.back()}
          hitSlop={8}
          accessibilityLabel={tr('Свернуть терминал', 'Minimise terminal')}
          style={({ pressed }) => [styles.headBtn, pressed && styles.pressed]}>
          <SymbolView
            name={{ ios: 'chevron.down', android: 'expand_more', web: 'expand_more' }}
            size={18}
            weight="semibold"
            tintColor={CHROME.text}
          />
        </Pressable>
        <View style={styles.headText}>
          <Text style={styles.headTitle} numberOfLines={1}>
            {title}
          </Text>
          <View style={styles.headSub}>
            <View
              style={[
                styles.dot,
                {
                  backgroundColor:
                    state === 'open' ? '#30D158' : state === 'connecting' ? '#FFD60A' : '#FF453A',
                },
              ]}
            />
            <Text style={styles.headSubText} numberOfLines={1}>
              {[
                server ? `${server.username}@${privacy.host(server.host)}` : '',
                session?.tmux
                  ? 'tmux'
                  : session?.noTmux
                    ? tr('tmux не установлен', 'no tmux here')
                    : '',
                state === 'connecting'
                  ? tr('подключение', 'connecting')
                  : state === 'closed'
                    ? tr('отключён', 'disconnected')
                    : '',
              ]
                .filter(Boolean)
                .join(' · ')}
            </Text>
          </View>
        </View>
        <Pressable
          onPress={menu}
          hitSlop={8}
          style={({ pressed }) => [styles.headBtn, pressed && styles.pressed]}>
          <SymbolView
            name={{ ios: 'ellipsis', android: 'more_vert', web: 'more_vert' }}
            size={18}
            weight="semibold"
            tintColor={CHROME.text}
          />
        </Pressable>
      </View>
      {/* Tabs: every terminal of this server, like browser tabs. */}
      <View
        style={[
          styles.tabBar,
          { paddingLeft: Math.max(6, insets.left), paddingRight: Math.max(6, insets.right) },
        ]}>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.tabRow}
          keyboardShouldPersistTaps="always">
          {(tabs.some((t) => t.key === key) ? tabs : [...tabs, null]).map((t) => {
            const k = t?.key ?? key;
            const on = k === key;
            const st = t?.state ?? 'connecting';
            return (
              <Pressable
                key={k}
                onPress={() => {
                  if (!t || on) return;
                  setSelected('');
                  setScrolledUp(false);
                  setActive({ target: t.target, tab: t.tab });
                }}
                onLongPress={() => t && askClose(t)}
                style={[styles.tab, on && styles.tabOn]}>
                <View
                  style={[
                    styles.tabDot,
                    {
                      backgroundColor: t?.restored
                        ? CHROME.hint
                        : st === 'open'
                          ? '#30D158'
                          : st === 'connecting'
                            ? '#FFD60A'
                            : '#FF453A',
                    },
                  ]}
                />
                <Text style={[styles.tabText, on && styles.tabTextOn]} numberOfLines={1}>
                  {t?.title ?? targetTitle(target)}
                </Text>
                {t && (
                  <Pressable
                    onPress={() => askClose(t)}
                    hitSlop={8}
                    accessibilityLabel={tr('Закрыть вкладку', 'Close tab')}>
                    <SymbolView
                      name={{ ios: 'xmark', android: 'close', web: 'close' }}
                      size={10}
                      weight="bold"
                      tintColor={on ? CHROME.text : CHROME.hint}
                    />
                  </Pressable>
                )}
              </Pressable>
            );
          })}
        </ScrollView>
        <Pressable
          onPress={newTabMenu}
          hitSlop={6}
          accessibilityLabel={tr('Новая вкладка', 'New tab')}
          style={({ pressed }) => [styles.tabAdd, pressed && styles.pressed]}>
          <SymbolView
            name={{ ios: 'plus', android: 'add', web: 'add' }}
            size={15}
            weight="semibold"
            tintColor={CHROME.text}
          />
        </Pressable>
      </View>
      {state !== 'open' && (
        <View style={styles.banner}>
          {state === 'connecting' ? (
            <>
              <ActivityIndicator color={CHROME.text} />
              <Text style={styles.bannerText}>{tr('Подключаюсь…', 'Connecting…')}</Text>
            </>
          ) : (
            <>
              <Text style={styles.bannerText} numberOfLines={3}>
                {session?.error ??
                  (session?.exitCode != null
                    ? tr(
                        `Сеанс завершён (код ${session.exitCode})`,
                        `Session ended (code ${session.exitCode})`,
                      )
                    : tr('Соединение прервалось', 'The connection dropped'))}
              </Text>
              <Button
                title={
                  session?.tmux ? tr('Подключиться', 'Reconnect') : tr('Новый сеанс', 'New session')
                }
                onPress={session?.tmux ? connect : restart}
              />
              <Button title={tr('Закрыть', 'Close')} variant="secondary" onPress={leave} />
            </>
          )}
        </View>
      )}
      <InsuranceBar serverId={id} />
      {/* Terminal area: overlays (copy bar, scroll-to-end) are placed within it, so they
          follow the header, banner, key bar and keyboard instead of fixed offsets. */}
      <View style={[styles.fill, { paddingLeft: insets.left, paddingRight: insets.right }]}>
        <WebView
          key={view.n}
          ref={web}
          source={{ html: view.html }}
          originWhitelist={['*']}
          style={[styles.fill, { backgroundColor: colors.background }]}
          onMessage={onMessage}
          keyboardDisplayRequiresUserAction={false}
          hideKeyboardAccessoryView
          scrollEnabled={false}
          bounces={false}
          automaticallyAdjustContentInsets={false}
          contentInsetAdjustmentBehavior="never"
          setSupportMultipleWindows={false}
          javaScriptEnabled
          onContentProcessDidTerminate={rebuild}
          onRenderProcessGone={rebuild}
        />
        {!!selected && (
          <View style={[styles.selBar, { top: 10 }]}>
            <Pressable
              onPress={() => {
                void Clipboard.setStringAsync(selected);
                js('window.smClearSel()');
                setSelected('');
                if (Platform.OS !== 'web')
                  void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(
                    () => {},
                  );
              }}
              style={({ pressed }) => [styles.selBtn, pressed && styles.pressed]}>
              <Text style={styles.selText}>{tr('Копировать', 'Copy')}</Text>
            </Pressable>
            <Pressable
              onPress={() => js('window.smSelAll()')}
              style={({ pressed }) => [styles.selBtn, pressed && styles.pressed]}>
              <Text style={styles.selText}>{tr('Всё', 'All')}</Text>
            </Pressable>
            <Pressable
              onPress={() => {
                js('window.smClearSel()');
                setSelected('');
              }}
              style={({ pressed }) => [styles.selBtn, pressed && styles.pressed]}>
              <Text style={[styles.selText, { color: CHROME.hint }]}>{tr('Отмена', 'Cancel')}</Text>
            </Pressable>
          </View>
        )}
        {scrolledUp && (
          <Pressable
            onPress={() => js('window.smBottom()')}
            style={({ pressed }) => [styles.toEnd, pressed && styles.pressed]}>
            <SymbolView
              name={{
                ios: 'arrow.down.to.line',
                android: 'vertical_align_bottom',
                web: 'vertical_align_bottom',
              }}
              size={16}
              tintColor={CHROME.text}
            />
          </Pressable>
        )}
      </View>
      <Animated.View
        style={[
          styles.bottom,
          { paddingLeft: Math.max(4, insets.left), paddingRight: Math.max(4, insets.right) },
          barStyle,
        ]}>
        {combos && (
          <View style={styles.combos}>
            {COMBOS.map((c) => (
              <Pressable
                key={c.label}
                onPress={() => (c.data === 'paste' ? (setCombos(false), paste()) : combo(c.data))}
                style={({ pressed }) => [styles.combo, pressed && styles.pressed]}>
                <Text style={styles.comboKey}>{c.label}</Text>
                <Text style={styles.comboHint} numberOfLines={1}>
                  {c.hint}
                </Text>
              </Pressable>
            ))}
          </View>
        )}
        <View style={styles.keyRow}>
          <Key label="Esc" onPress={() => send(KEYS.esc)} />
          <Key label="Tab" onPress={() => send(KEYS.tab)} />
          <Key label="Ctrl" active={ctrl} onPress={() => setCtrl((v) => !v)} />
          <Key label="Alt" active={alt} onPress={() => setAlt((v) => !v)} />
          <Key label="^C" onPress={() => writeSession(key, KEYS.ctrlC)} />
          <Key label="Home" small onPress={() => send(KEYS.home)} />
          <Key label="↑" onPress={() => send(KEYS.up)} />
          <Key label="End" small onPress={() => send(KEYS.end)} />
        </View>
        <View style={styles.keyRow}>
          <Key label="|" onPress={() => send('|')} />
          <Key label="/" onPress={() => send('/')} />
          <Key label="~" onPress={() => send('~')} />
          <Key label="-" onPress={() => send('-')} />
          <Key label="⌃…" active={combos} onPress={() => setCombos((v) => !v)} />
          <Key label="←" onPress={() => send(KEYS.left)} />
          <Key label="↓" onPress={() => send(KEYS.down)} />
          <Key label="→" onPress={() => send(KEYS.right)} />
        </View>
        <View style={styles.inputRow}>
          <TextInput
            value={line}
            onChangeText={onLine}
            onSubmitEditing={submitLine}
            submitBehavior="submit"
            placeholder={tr('Команда — Enter отправит', 'Command — Return sends it')}
            placeholderTextColor={CHROME.hint}
            autoCapitalize="none"
            autoCorrect={false}
            spellCheck={false}
            returnKeyType="send"
            keyboardAppearance="dark"
            style={styles.input}
          />
          <Pressable
            onPress={submitLine}
            hitSlop={6}
            style={({ pressed }) => [styles.iconBtn, pressed && styles.pressed]}>
            <SymbolView
              name={{ ios: 'return', android: 'keyboard_return', web: 'keyboard_return' }}
              size={18}
              tintColor={CHROME.text}
            />
          </Pressable>
          <Pressable
            onPress={() => (keyboard ? hideKeyboard() : js('window.smFocus()'))}
            hitSlop={6}
            style={({ pressed }) => [styles.iconBtn, pressed && styles.pressed]}>
            <SymbolView
              name={
                keyboard
                  ? {
                      ios: 'keyboard.chevron.compact.down',
                      android: 'keyboard_hide',
                      web: 'keyboard_hide',
                    }
                  : { ios: 'keyboard', android: 'keyboard', web: 'keyboard' }
              }
              size={18}
              tintColor={CHROME.text}
            />
          </Pressable>
        </View>
      </Animated.View>
      <Modal
        supportedOrientations={ALL_ORIENTATIONS}
        visible={looks}
        transparent
        animationType="slide"
        onRequestClose={() => setLooks(false)}>
        <Pressable style={styles.fill} onPress={() => setLooks(false)} />
        <View style={[styles.sheet, { paddingBottom: Math.max(insets.bottom, 12) }]}>
          <View style={styles.sheetHead}>
            <Text style={styles.sheetTitle}>{tr('Вид терминала', 'Terminal look')}</Text>
            <Pressable onPress={() => setLooks(false)} hitSlop={10}>
              <Text style={[styles.sheetDone, { color: CHROME.accent }]}>
                {tr('Готово', 'Done')}
              </Text>
            </Pressable>
          </View>

          <Text style={styles.sheetLabel}>{tr('Размер шрифта', 'Font size')}</Text>
          <View style={styles.sizeRow}>
            <Pressable
              onPress={() => setFont(settings.terminalFont - 1)}
              disabled={settings.terminalFont <= FONT_MIN}
              style={({ pressed }) => [
                styles.sizeBtn,
                (pressed || settings.terminalFont <= FONT_MIN) && styles.pressed,
              ]}>
              <Text style={styles.sizeBtnText}>A−</Text>
            </Pressable>
            <Text style={styles.sizeValue}>{settings.terminalFont}</Text>
            <Pressable
              onPress={() => setFont(settings.terminalFont + 1)}
              disabled={settings.terminalFont >= FONT_MAX}
              style={({ pressed }) => [
                styles.sizeBtn,
                (pressed || settings.terminalFont >= FONT_MAX) && styles.pressed,
              ]}>
              <Text style={[styles.sizeBtnText, { fontSize: 20 }]}>A+</Text>
            </Pressable>
          </View>

          <Text style={styles.sheetLabel}>{tr('Шрифт', 'Font')}</Text>
          <View style={styles.chips}>
            {TERM_FONTS.map((f) => {
              const on = f.id === (settings.terminalFontFamily || 'menlo');
              return (
                <Pressable
                  key={f.id}
                  onPress={() => setFontFamily(f.id)}
                  style={[styles.chip, on && { backgroundColor: CHROME.accent }]}>
                  <Text style={styles.chipText}>{f.name}</Text>
                </Pressable>
              );
            })}
          </View>

          <Text style={styles.sheetLabel}>{tr('Цвета', 'Colours')}</Text>
          <ScrollView style={styles.themes} contentContainerStyle={styles.themeGrid}>
            {TERM_THEMES.map((t) => {
              const on = t.id === colors.id;
              return (
                <Pressable
                  key={t.id}
                  onPress={() => setTheme(t)}
                  style={[styles.themeCard, on && { borderColor: CHROME.accent }]}>
                  <View style={[styles.swatch, { backgroundColor: t.background }]}>
                    <Text style={[styles.swatchText, { color: t.foreground }]}>
                      <Text style={{ color: t.ansi[2] }}>user@host</Text>
                      <Text style={{ color: t.foreground }}>:</Text>
                      <Text style={{ color: t.ansi[4] }}>~</Text>
                      <Text style={{ color: t.foreground }}>$ ls</Text>
                    </Text>
                    <View style={styles.dots}>
                      {t.ansi.slice(1, 7).map((c, i) => (
                        <View key={i} style={[styles.swDot, { backgroundColor: c }]} />
                      ))}
                    </View>
                  </View>
                  <Text style={styles.themeName} numberOfLines={1}>
                    {t.name}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      </Modal>
    </View>
  );
}

/** Terminal chrome: always dark, whatever the app theme. */
const CHROME = {
  bar: '#16191e',
  key: '#2b3038',
  keyPressed: '#3a404a',
  text: '#e8eaed',
  hint: '#8b929c',
  accent: '#0A84FF',
};

const COMBOS: { label: string; hint: string; data: string }[] = [
  { label: 'Ctrl+C', hint: tr('прервать', 'interrupt'), data: '\x03' },
  { label: 'Ctrl+D', hint: tr('выход / конец ввода', 'exit / end of input'), data: '\x04' },
  { label: 'Ctrl+Z', hint: tr('в фон', 'suspend'), data: '\x1a' },
  { label: 'Ctrl+L', hint: tr('очистить экран', 'clear screen'), data: '\x0c' },
  { label: 'Ctrl+R', hint: tr('поиск в истории', 'history search'), data: '\x12' },
  { label: 'Ctrl+A', hint: tr('в начало строки', 'line start'), data: '\x01' },
  { label: 'Ctrl+E', hint: tr('в конец строки', 'line end'), data: '\x05' },
  { label: 'Ctrl+U', hint: tr('стереть строку', 'erase line'), data: '\x15' },
  { label: 'Ctrl+W', hint: tr('стереть слово', 'erase word'), data: '\x17' },
  { label: 'Ctrl+K', hint: tr('стереть до конца', 'erase to end'), data: '\x0b' },
  { label: 'Ctrl+O', hint: tr('nano: сохранить', 'nano: save'), data: '\x0f' },
  { label: 'Ctrl+X', hint: tr('nano: выйти', 'nano: exit'), data: '\x18' },
  { label: ':wq', hint: tr('vim: сохранить, выйти', 'vim: save, quit'), data: '\x1b:wq\r' },
  { label: ':q!', hint: tr('vim: выйти без записи', 'vim: quit, discard'), data: '\x1b:q!\r' },
  { label: 'Ctrl+B [', hint: tr('tmux: листать', 'tmux: scroll'), data: '\x02[' },
  { label: 'PgUp', hint: tr('страница вверх', 'page up'), data: KEYS.pgup },
  { label: 'PgDn', hint: tr('страница вниз', 'page down'), data: KEYS.pgdn },
  { label: tr('Вставить', 'Paste'), hint: tr('из буфера', 'from clipboard'), data: 'paste' },
];

function Key({
  label,
  active,
  small,
  onPress,
}: {
  label: string;
  active?: boolean;
  small?: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        styles.key,
        { backgroundColor: active ? CHROME.accent : pressed ? CHROME.keyPressed : CHROME.key },
      ]}>
      <Text
        style={[styles.keyText, small && styles.keySmall]}
        numberOfLines={1}
        adjustsFontSizeToFit
        minimumFontScale={0.7}>
        {label}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 10,
    paddingBottom: 8,
    backgroundColor: CHROME.bar,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#ffffff1a',
  },
  headBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: CHROME.key,
  },
  headText: { flex: 1, alignItems: 'center' },
  headTitle: { fontSize: 16, fontWeight: '600', color: CHROME.text },
  headSub: { flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 1 },
  headSubText: { fontSize: 12, color: CHROME.hint, fontFamily: 'Menlo', flexShrink: 1 },
  dot: { width: 7, height: 7, borderRadius: 4 },
  selBar: {
    position: 'absolute',
    alignSelf: 'center',
    flexDirection: 'row',
    borderRadius: 12,
    overflow: 'hidden',
    backgroundColor: '#3a404a',
    shadowColor: '#000',
    shadowOpacity: 0.4,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
  },
  selBtn: { paddingHorizontal: 16, paddingVertical: 10 },
  selText: { fontSize: 15, fontWeight: '600', color: CHROME.text },
  sheet: {
    backgroundColor: CHROME.bar,
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    paddingHorizontal: 16,
    paddingTop: 14,
    maxHeight: '75%',
    width: '100%',
    maxWidth: 600,
    alignSelf: 'center',
  },
  sheetHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  sheetTitle: { fontSize: 17, fontWeight: '700', color: CHROME.text },
  sheetDone: { fontSize: 16, fontWeight: '600' },
  sheetLabel: { fontSize: 13, color: CHROME.hint, marginTop: 16, marginBottom: 8 },
  sizeRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  sizeBtn: {
    flex: 1,
    height: 44,
    borderRadius: 10,
    backgroundColor: CHROME.key,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sizeBtnText: { fontSize: 15, fontWeight: '700', color: CHROME.text },
  sizeValue: {
    minWidth: 44,
    textAlign: 'center',
    fontSize: 20,
    fontWeight: '700',
    color: CHROME.text,
    fontVariant: ['tabular-nums'],
  },
  chips: { flexDirection: 'row', gap: 8 },
  chip: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 16,
    backgroundColor: CHROME.key,
  },
  chipText: { fontSize: 14, fontWeight: '600', color: CHROME.text },
  themes: { flexGrow: 0 },
  themeGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, paddingBottom: 8 },
  themeCard: {
    width: '48%',
    flexGrow: 1,
    borderRadius: 12,
    borderWidth: 2,
    borderColor: 'transparent',
    overflow: 'hidden',
    backgroundColor: CHROME.key,
  },
  swatch: { padding: 10, gap: 8 },
  swatchText: { fontFamily: 'Menlo', fontSize: 12 },
  dots: { flexDirection: 'row', gap: 5 },
  swDot: { width: 10, height: 10, borderRadius: 5 },
  themeName: { fontSize: 13, fontWeight: '600', color: CHROME.text, padding: 8 },
  tabBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 5,
    backgroundColor: CHROME.bar,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#ffffff1a',
  },
  tabRow: { gap: 6, alignItems: 'center' },
  tab: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    height: 30,
    maxWidth: 200,
    paddingHorizontal: 10,
    borderRadius: 8,
    backgroundColor: 'transparent',
  },
  tabOn: { backgroundColor: CHROME.key },
  tabDot: { width: 6, height: 6, borderRadius: 3 },
  tabText: { fontSize: 13, fontWeight: '600', color: CHROME.hint, flexShrink: 1 },
  tabTextOn: { color: CHROME.text },
  tabAdd: {
    width: 30,
    height: 30,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: CHROME.key,
  },
  toEnd: {
    position: 'absolute',
    right: 12,
    bottom: 12,
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: CHROME.key,
    opacity: 0.92,
  },
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    backgroundColor: CHROME.bar,
  },
  bannerText: { flex: 1, fontSize: 13, color: CHROME.text },
  bottom: {
    backgroundColor: CHROME.bar,
    paddingTop: 6,
    paddingHorizontal: 4,
    gap: 5,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: '#ffffff1a',
  },
  keyRow: { flexDirection: 'row', gap: 5, width: '100%', maxWidth: 680, alignSelf: 'center' },
  key: {
    flex: 1,
    height: 36,
    borderRadius: 7,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 2,
  },
  keyText: { fontSize: 15, fontWeight: '600', color: CHROME.text },
  keySmall: { fontSize: 12 },
  combos: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 5,
    paddingBottom: 2,
    width: '100%',
    maxWidth: 680,
    alignSelf: 'center',
  },
  combo: {
    width: '32.4%',
    flexGrow: 1,
    paddingVertical: 6,
    paddingHorizontal: 8,
    borderRadius: 8,
    backgroundColor: CHROME.key,
  },
  comboKey: { fontSize: 14, fontWeight: '700', color: CHROME.text, fontFamily: 'Menlo' },
  comboHint: { fontSize: 11, color: CHROME.hint, marginTop: 1 },
  pressed: { opacity: 0.6 },
  inputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    width: '100%',
    maxWidth: 680,
    alignSelf: 'center',
  },
  input: {
    flex: 1,
    height: 38,
    borderRadius: 9,
    paddingHorizontal: 10,
    backgroundColor: '#0d0f12',
    color: CHROME.text,
    fontFamily: 'Menlo',
    fontSize: 14,
  },
  iconBtn: {
    width: 40,
    height: 38,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: CHROME.key,
  },
});
