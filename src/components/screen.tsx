import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useFocusEffect } from 'expo-router';
import { HeaderHeightContext } from 'expo-router/react-navigation';
import { useSideInsets } from '@/hooks/use-side-insets';
import {
  AppState,
  Platform,
  RefreshControl,
  StyleSheet,
  useWindowDimensions,
  View,
} from 'react-native';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Animated, {
  LayoutAnimationConfig,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';

import { ScreenSkeleton } from '@/components/skeleton';
import { MaxContentWidth, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { ScreenGateContext, type ScreenGate } from '@/lib/screen-ready';
import { dockSessions, isDockHidden, useSessionsVersion } from '@/lib/terminal/sessions';

type Props = {
  children: ReactNode;
  /** The data is being reloaded. Shown as the pull spinner only after a pull. */
  refreshing?: boolean;
  onRefresh?: () => void;
  /** Called when the user scrolls close to the bottom (infinite lists). */
  onEndReached?: () => void;
  /**
   * Shown while the screen's first answers are on their way (default: a generic list
   * skeleton). `false`: show the content at once, each block with its own placeholder.
   */
  skeleton?: ReactNode | false;
  /** The screen's header is opaque (content starts below it): no inset for it. */
  opaqueHeader?: boolean;
};

/** The longest a screen waits for all its blocks before showing what it has. */
const GATE_MAX_MS = 2500;
/** A query that starts a moment later (it waited for the platform) still counts. */
const GATE_GRACE_MS = 120;

/**
 * Collects the first loads of the queries under it; `ready` once all have answered,
 * or after GATE_MAX_MS. Decided before the first paint when nothing is loading.
 */
function useGate(enabled: boolean) {
  const pending = useRef(0);
  const [ready, setReady] = useState(!enabled);
  const readyRef = useRef(!enabled);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const open = useCallback(() => {
    if (readyRef.current) return;
    readyRef.current = true;
    clearTimeout(timer.current);
    setReady(true);
  }, []);
  const check = useCallback(() => {
    clearTimeout(timer.current);
    if (pending.current === 0 && !readyRef.current)
      timer.current = setTimeout(() => pending.current === 0 && open(), GATE_GRACE_MS);
  }, [open]);
  const gate = useMemo<ScreenGate>(
    () => ({
      hold: () => {
        if (readyRef.current) return () => {};
        pending.current++;
        clearTimeout(timer.current);
        let done = false;
        return () => {
          if (done) return;
          done = true;
          pending.current--;
          check();
        };
      },
    }),
    [check],
  );
  // Children's layout effects run first: by now every query that loads has registered.
  useLayoutEffect(() => {
    if (pending.current === 0) open();
    const t = setTimeout(open, GATE_MAX_MS);
    return () => {
      clearTimeout(t);
      clearTimeout(timer.current);
    };
  }, [open]);
  return { gate, ready };
}

const PULL_MAX_MS = 8000;

/**
 * Pull-to-refresh state that only follows the user's own pull.
 *
 * On iOS, turning a RefreshControl on from code (a reload after an action, polling) moves
 * the scroll position to show the spinner, and with the translucent header it doesn't come
 * back: the content ends up under the header. So the spinner shows only after a pull,
 * and stays until the reload it started has finished.
 *
 * It also lets go when the screen or the app goes away: iOS freezes a spinner that was
 * turning then, and it would hang at the top after coming back. And it never waits longer
 * than PULL_MAX_MS: one slow server of many goes on loading without it.
 */
export function usePullRefresh(refreshing: boolean | undefined, onRefresh?: () => void) {
  const [pulled, setPulled] = useState(false);
  const started = useRef(false);
  useEffect(() => {
    if (!pulled) return;
    if (refreshing) started.current = true;
    else if (started.current) setPulled(false);
  }, [refreshing, pulled]);
  useEffect(() => {
    if (!pulled) return;
    // A refresh that never reported "loading" (or finished at once) still lets go.
    const t = setTimeout(() => !started.current && setPulled(false), 700);
    const max = setTimeout(() => setPulled(false), PULL_MAX_MS);
    const sub = AppState.addEventListener('change', (s) => s !== 'active' && setPulled(false));
    return () => {
      clearTimeout(t);
      clearTimeout(max);
      sub.remove();
    };
  }, [pulled]);
  useFocusEffect(useCallback(() => () => setPulled(false), []));
  return {
    refreshing: pulled,
    onRefresh: () => {
      started.current = false;
      setPulled(true);
      onRefresh?.();
    },
  };
}

/** The header is measured within this time after a screen opens. */
const HEADER_SETTLE_MS = 1500;

/**
 * The header height to start the list at. iOS moves the list whenever `contentOffset`
 * changes, and it measures the header again on a tap on its buttons, so following the
 * height threw the list back to the top. It's followed only while the screen opens and
 * after a rotation or a window resize.
 */
function useStartOffset(top: number) {
  const { width } = useWindowDimensions();
  const [settled, setSettled] = useState(false);
  const [start, setStart] = useState({ top, width });
  useEffect(() => {
    const t = setTimeout(() => setSettled(true), HEADER_SETTLE_MS);
    return () => clearTimeout(t);
  }, []);
  if (start.top !== top && (!settled || start.width !== width)) setStart({ top, width });
  return start.top;
}

/**
 * Scroll view props that keep content below the translucent header.
 *
 * iOS's automatic insets (contentInsetAdjustmentBehavior="automatic") get recomputed when
 * the app returns from the background or a full-screen cover goes away, and the content
 * then sat under the header. A fixed inset of the header's height doesn't move. On
 * Android the header height goes into the top padding instead.
 */
export function useHeaderInset(enabled = true) {
  const header = useContext(HeaderHeightContext) ?? 0;
  const insets = useSafeAreaInsets();
  const top = enabled ? header : 0;
  const start = useStartOffset(top);
  const ios = Platform.OS === 'ios';
  return {
    padTop: ios ? 0 : top,
    scrollProps: ios
      ? {
          contentInsetAdjustmentBehavior: 'never' as const,
          contentInset: { top, bottom: insets.bottom },
          contentOffset: { x: 0, y: -start },
          scrollIndicatorInsets: { top, bottom: insets.bottom },
        }
      : { contentInsetAdjustmentBehavior: 'never' as const },
  };
}

/**
 * Standard scrollable screen body. Uses keyboard-controller so focused inputs
 * glide above the keyboard smoothly (frame-synced with the keyboard animation).
 */
export function Screen({
  children,
  refreshing,
  onRefresh,
  onEndReached,
  skeleton,
  opaqueHeader,
}: Props) {
  const theme = useTheme();
  const inset = useHeaderInset(!opaqueHeader);
  const side = useSideInsets(Spacing.three);
  // Room for the terminal dock so it never covers the last row.
  useSessionsVersion();
  const dock = dockSessions().length > 0 && !isDockHidden();
  const pull = usePullRefresh(refreshing, onRefresh);
  const { gate, ready } = useGate(skeleton !== false);
  const reduceMotion = useReducedMotion();
  const opacity = useSharedValue(ready ? 1 : 0);
  // Ready before the first frame (nothing to wait for): no fade, it's simply there.
  const firstFrame = useRef(true);
  useEffect(() => {
    const raf = requestAnimationFrame(() => (firstFrame.current = false));
    return () => cancelAnimationFrame(raf);
  }, []);
  useLayoutEffect(() => {
    if (!ready) return;
    if (reduceMotion || firstFrame.current) opacity.value = 1;
    else opacity.value = withTiming(1, { duration: 180 });
  }, [ready, reduceMotion, opacity]);
  const shown = useAnimatedStyle(() => ({ opacity: opacity.value }));
  return (
    <KeyboardAwareScrollView
      bottomOffset={Spacing.five + 44}
      style={{ backgroundColor: theme.background }}
      contentContainerStyle={[
        styles.content,
        inset.padTop ? { paddingTop: inset.padTop + Spacing.three } : null,
      ]}
      keyboardShouldPersistTaps="handled"
      scrollEventThrottle={onEndReached ? 200 : undefined}
      onScroll={
        onEndReached
          ? ({ nativeEvent: e }) => {
              if (e.layoutMeasurement.height + e.contentOffset.y >= e.contentSize.height - 800)
                onEndReached();
            }
          : undefined
      }
      {...inset.scrollProps}
      refreshControl={
        onRefresh ? (
          <RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} />
        ) : undefined
      }>
      {/* Rows and sections already there when the screen opens appear at once; only what
          arrives or leaves later (after loading, after an action) fades and slides. */}
      <View style={[styles.inner, side, dock && styles.dockRoom]}>
        {/* Until the first answers are in, the content is laid out but hidden under a
            skeleton, so its blocks come in together, not one by one. */}
        {!ready && (skeleton || <ScreenSkeleton sections={[4, 3]} />)}
        <Animated.View
          style={[styles.body, !ready && styles.hidden, shown]}
          pointerEvents={ready ? 'auto' : 'none'}
          aria-hidden={!ready}>
          <ScreenGateContext.Provider value={ready ? null : gate}>
            <LayoutAnimationConfig skipEntering skipExiting>
              {children}
            </LayoutAnimationConfig>
          </ScreenGateContext.Provider>
        </Animated.View>
      </View>
    </KeyboardAwareScrollView>
  );
}

const styles = StyleSheet.create({
  content: { flexDirection: 'row', justifyContent: 'center', paddingVertical: Spacing.three },
  inner: {
    flex: 1,
    maxWidth: MaxContentWidth,
    paddingHorizontal: Spacing.three,
    paddingBottom: Spacing.five,
  },
  body: { gap: Spacing.three },
  dockRoom: { paddingBottom: Spacing.five + 56 },
  hidden: { position: 'absolute', top: 0, left: Spacing.three, right: Spacing.three },
});
