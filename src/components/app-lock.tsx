import { useEffect, useRef, useState } from "react";
import { AppState, Modal, StyleSheet, View } from "react-native";

import { PinPad } from "@/components/pin-pad";
import { useTheme } from "@/hooks/use-theme";
import {
  isLocked,
  lockApp,
  lockReady,
  unlockApp,
  useLocked,
  verifyPin,
} from "@/lib/app-lock";
import { authenticate, biometricLabel } from "@/lib/biometrics";
import { getSettings, useSettings } from "@/lib/settings";

/**
 * Covers the app while it's locked. Locks when the app goes to the background
 * (not on "inactive": the Face ID prompt itself makes the app inactive).
 * Face ID is offered automatically once per lock; the passcode always works.
 */
export function AppLock() {
  const theme = useTheme();
  const locked = useLocked();
  const { biometrics } = useSettings();
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const [bioLabel, setBioLabel] = useState<string | null>(null);
  const prompting = useRef(false);

  const tryBiometrics = async () => {
    if (prompting.current || !isLocked() || !getSettings().biometrics) return;
    prompting.current = true;
    try {
      if (await authenticate("Разблокировать ServerMonitor")) unlockApp();
    } catch {
      // prompt failed or was cancelled: the keypad is still there
    } finally {
      prompting.current = false;
    }
  };

  useEffect(() => {
    biometricLabel()
      .then(setBioLabel)
      .catch(() => {});
    lockReady.then(tryBiometrics);
    let prev = AppState.currentState;
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "background") lockApp();
      // Prompt only when really coming back from the background.
      if (state === "active" && prev === "background") tryBiometrics();
      prev = state;
    });
    return () => sub.remove();
  }, []);

  if (!locked) return null;

  const onComplete = async (pin: string) => {
    const res = await verifyPin(pin);
    if (res.ok) {
      setMessage(null);
      setError(false);
      unlockApp();
      return true;
    }
    setError(true);
    setMessage(
      res.wait > 0
        ? `Слишком много попыток. Подождите ${res.wait} с`
        : `Неверный код${res.left > 0 && res.left <= 3 ? `. Осталось попыток: ${res.left}` : ""}`,
    );
    return false;
  };

  return (
    // A Modal, so the lock also covers native modal screens (add server etc.).
    <Modal
      visible
      animationType="none"
      presentationStyle="fullScreen"
      onRequestClose={() => {}}
    >
      <View style={[styles.wrap, { backgroundColor: theme.background }]}>
        {getSettings().pinEnabled && (
          <PinPad
            title="Введите код-пароль"
            message={message}
            error={error}
            onComplete={onComplete}
            biometric={
              biometrics && bioLabel
                ? {
                    icon: {
                      ios: bioLabel === "Touch ID" ? "touchid" : "faceid",
                      android: "fingerprint",
                      web: "fingerprint",
                    },
                    onPress: tryBiometrics,
                  }
                : null
            }
          />
        )}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  wrap: { flex: 1, alignItems: "center", justifyContent: "center" },
});
