import { SymbolView } from 'expo-symbols';
import { useEffect, useRef, useState } from 'react';
import { AppState, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { authenticate } from '@/lib/biometrics';
import { getSettings, settingsReady, useSettings } from '@/lib/settings';

/**
 * Covers the app until the user passes Face ID / Touch ID / passcode, when the
 * lock is on. Locks again whenever the app goes to the background.
 */
export function AppLock() {
  const theme = useTheme();
  const { lock } = useSettings();
  const [locked, setLocked] = useState(true);
  const [ready, setReady] = useState(false);
  const prompting = useRef(false);

  const unlock = async () => {
    if (prompting.current) return;
    prompting.current = true;
    try {
      if (await authenticate('Разблокировать ServerMonitor')) setLocked(false);
    } finally {
      prompting.current = false;
    }
  };

  useEffect(() => {
    settingsReady.then(() => {
      setReady(true);
      if (getSettings().lock) unlock();
      else setLocked(false);
    });
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'background' && getSettings().lock) setLocked(true);
      if (state === 'active' && getSettings().lock) unlock();
    });
    return () => sub.remove();
  }, []);

  if (ready && (!lock || !locked)) return null;

  return (
    <View style={[StyleSheet.absoluteFill, styles.wrap, { backgroundColor: theme.background }]}>
      {ready && (
        <>
          <SymbolView
            name={{ ios: 'lock.fill', android: 'lock', web: 'lock' }}
            size={44}
            tintColor={theme.textSecondary}
          />
          <ThemedText style={styles.title}>ServerMonitor заблокирован</ThemedText>
          <Button title="Разблокировать" onPress={unlock} />
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { alignItems: 'center', justifyContent: 'center', gap: Spacing.three, zIndex: 1000 },
  title: { fontSize: 20, lineHeight: 26, fontWeight: '600' },
});
