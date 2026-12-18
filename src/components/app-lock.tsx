import { tr } from '@/lib/i18n';
import { SymbolView } from 'expo-symbols';
import { useEffect, useState } from 'react';
import { AppState, Modal, StyleSheet, useWindowDimensions, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { PinPad } from '@/components/pin-pad';
import { ThemedText } from '@/components/themed-text';
import { confirmAction } from '@/components/ui';
import { Spacing, ALL_ORIENTATIONS } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import {
  eraseAllAndUnlock,
  isLocked,
  lockApp,
  lockReady,
  lockSupported,
  unlockApp,
  useLocked,
  verifyPin,
  waitSeconds,
} from '@/lib/app-lock';
import { authenticate, biometricLabel } from '@/lib/biometrics';
import { getSettings, useSettings } from '@/lib/settings';

/**
 * Full-screen lock. It's a Modal so it covers native modal screens too, and the
 * Android back button can't dismiss it. Locks when the app goes to the
 * background; Face ID is offered once per lock (not on "inactive": the Face ID
 * prompt itself makes the app inactive).
 */
export function AppLock() {
  const locked = useLocked();
  const { pinEnabled } = useSettings();
  const [covered, setCovered] = useState(false);

  // Hide content in the app switcher snapshot while a passcode is set.
  useEffect(() => {
    if (!lockSupported) return;
    const sub = AppState.addEventListener('change', (s) => setCovered(s !== 'active'));
    return () => sub.remove();
  }, []);

  if (locked) return <LockScreen />;
  if (covered && pinEnabled) return <PrivacyCover />;
  return null;
}

function PrivacyCover() {
  const theme = useTheme();
  return (
    <Modal
      supportedOrientations={ALL_ORIENTATIONS}
      visible
      animationType="none"
      presentationStyle="fullScreen"
      onRequestClose={() => {}}>
      <View style={[styles.center, { backgroundColor: theme.background }]}>
        <SymbolView
          name={{ ios: 'lock.fill', android: 'lock', web: 'lock' }}
          size={44}
          tintColor={theme.textSecondary}
        />
      </View>
    </Modal>
  );
}

function LockScreen() {
  const theme = useTheme();
  const win = useWindowDimensions();
  const landscape = win.width > win.height && win.height < 600;
  const { biometrics, pinEnabled } = useSettings();
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const [wait, setWait] = useState(0);
  const [bioLabel, setBioLabel] = useState<string | null>(null);

  // Live countdown while tries are blocked.
  useEffect(() => {
    const tick = () => setWait(waitSeconds());
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    biometricLabel()
      .then(setBioLabel)
      .catch(() => {});
    // On launch: offer Face ID right away (returns from background are handled below).
    lockReady.then(() => {
      if (AppState.currentState === 'active') tryBiometrics();
    });
  }, []);

  const onComplete = async (pin: string) => {
    const res = await verifyPin(pin);
    if (res.ok) {
      unlockApp();
      return true;
    }
    setWait(res.wait);
    setError(true);
    setMessage(
      res.wait > 0
        ? null
        : tr('Неверный код', 'Wrong passcode') +
            (res.left > 0 && res.left <= 3
              ? tr(`. Осталось попыток: ${res.left}`, `. Attempts left: ${res.left}`)
              : ''),
    );
    return false;
  };

  const forgot = async () => {
    const ok = await confirmAction(
      tr('Забыли код-пароль?', 'Forgot passcode?'),
      tr(
        'Сбросить код можно только вместе с данными: будут удалены все серверы, их пароли и ключи. Агенты на самих серверах не пострадают.',
        'The passcode can only be reset together with your data: all servers, their passwords and keys will be deleted. Agents on the servers themselves are not affected.',
      ),
      tr('Удалить всё', 'Delete everything'),
    );
    if (ok) await eraseAllAndUnlock();
  };

  const waitText =
    wait >= 60
      ? tr(
          `${Math.floor(wait / 60)} мин ${wait % 60} с`,
          `${Math.floor(wait / 60)} min ${wait % 60} s`,
        )
      : tr(`${wait} с`, `${wait} s`);

  return (
    <Modal
      supportedOrientations={ALL_ORIENTATIONS}
      visible
      animationType="none"
      presentationStyle="fullScreen"
      onRequestClose={() => {}}>
      <SafeAreaView style={[styles.screen, { backgroundColor: theme.background }]}>
        <View style={[styles.brand, landscape && styles.hidden]}>
          <SymbolView
            name={{ ios: 'lock.fill', android: 'lock', web: 'lock' }}
            size={22}
            tintColor={theme.textSecondary}
          />
          <ThemedText type="small" themeColor="textSecondary">
            ServerMonitor
          </ThemedText>
        </View>
        <View style={styles.center}>
          {pinEnabled && (
            <PinPad
              title={tr('Введите код-пароль', 'Enter passcode')}
              message={
                wait > 0
                  ? tr(
                      `Слишком много попыток. Повторите через ${waitText}`,
                      `Too many attempts. Try again in ${waitText}`,
                    )
                  : message
              }
              error={error || wait > 0}
              disabled={wait > 0}
              onComplete={onComplete}
              biometric={
                biometrics && bioLabel
                  ? {
                      icon: {
                        ios: bioLabel === 'Touch ID' ? 'touchid' : 'faceid',
                        android: 'fingerprint',
                        web: 'fingerprint',
                      },
                      onPress: tryBiometrics,
                    }
                  : null
              }
              footer={{ label: tr('Забыли код?', 'Forgot passcode?'), onPress: forgot }}
            />
          )}
        </View>
      </SafeAreaView>
    </Modal>
  );
}

// Lock as soon as the app leaves the screen, even if no component is mounted yet.
AppState.addEventListener('change', (s) => {
  if (s === 'background') lockApp();
});

// One Face ID prompt at a time, only while locked.
let prompting = false;
async function tryBiometrics() {
  if (prompting || !isLocked() || !getSettings().biometrics) return;
  prompting = true;
  try {
    if (await authenticate(tr('Разблокировать ServerMonitor', 'Unlock ServerMonitor'))) unlockApp();
  } catch {
    // cancelled or failed: the keypad stays
  } finally {
    prompting = false;
  }
}

// After returning from the background, offer Face ID once.
let prevState = AppState.currentState;
AppState.addEventListener('change', (s) => {
  if (s === 'active' && prevState === 'background') tryBiometrics();
  prevState = s;
});

const styles = StyleSheet.create({
  screen: { flex: 1 },
  brand: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: Spacing.two,
    paddingTop: Spacing.three,
  },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  hidden: { display: 'none' },
});
