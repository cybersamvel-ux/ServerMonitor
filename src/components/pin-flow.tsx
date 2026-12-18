import { tr } from '@/lib/i18n';
import { useEffect, useState } from 'react';
import { ALL_ORIENTATIONS } from '@/constants/theme';
import { AppState, Modal, StyleSheet } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { PinPad } from '@/components/pin-pad';
import { useTheme } from '@/hooks/use-theme';
import { disablePin, enablePin, verifyPin } from '@/lib/app-lock';

export type PinFlowMode = 'enable' | 'change' | 'disable';

type Step = 'verify' | 'new' | 'confirm';

const TITLES: Record<Step, string> = {
  verify: tr('Введите текущий код-пароль', 'Enter your current passcode'),
  new: tr('Придумайте код-пароль', 'Create a passcode'),
  confirm: tr('Повторите код-пароль', 'Repeat the passcode'),
};

/**
 * Modal passcode flows:
 *  enable  — new → confirm
 *  change  — verify → new → confirm
 *  disable — verify (turns off passcode and Face ID)
 */
export function PinFlow({ mode, onClose }: { mode: PinFlowMode | null; onClose: () => void }) {
  const theme = useTheme();
  const [step, setStep] = useState<Step>(mode === 'enable' ? 'new' : 'verify');
  const [first, setFirst] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState(false);

  // Leaving the app cancels the flow: the lock screen must be the only thing on top.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'background') onClose();
    });
    return () => sub.remove();
  }, [onClose]);

  const fail = (text: string) => {
    setMessage(text);
    setError(true);
    return false;
  };

  const onComplete = async (pin: string) => {
    if (step === 'verify') {
      const res = await verifyPin(pin);
      if (!res.ok) {
        return fail(
          res.wait > 0
            ? tr(
                `Слишком много попыток. Повторите через ${res.wait} с`,
                `Too many attempts. Try again in ${res.wait} s`,
              )
            : tr('Неверный код', 'Wrong passcode') +
                (res.left > 0 && res.left <= 3
                  ? tr(`. Осталось попыток: ${res.left}`, `. Attempts left: ${res.left}`)
                  : ''),
        );
      }
      if (mode === 'disable') {
        await disablePin();
        onClose();
        return true;
      }
      setMessage(null);
      setError(false);
      setStep('new');
      return true;
    }
    if (step === 'new') {
      if (/^(\d)\1+$/.test(pin) || '0123456789'.includes(pin) || '9876543210'.includes(pin)) {
        return fail(
          tr(
            'Слишком простой код, придумайте другой',
            'This passcode is too simple, choose another',
          ),
        );
      }
      setFirst(pin);
      setMessage(null);
      setError(false);
      setStep('confirm');
      return true;
    }
    if (pin !== first) {
      setStep('new');
      setFirst('');
      return fail(tr('Коды не совпали, попробуйте ещё раз', "Passcodes don't match, try again"));
    }
    await enablePin(pin);
    onClose();
    return true;
  };

  return (
    <Modal
      supportedOrientations={ALL_ORIENTATIONS}
      visible={mode != null}
      animationType="slide"
      presentationStyle="fullScreen"
      onRequestClose={onClose}>
      <SafeAreaView style={[styles.wrap, { backgroundColor: theme.background }]}>
        <PinPad
          key={step}
          title={TITLES[step]}
          message={message ?? (step === 'new' ? tr(tr('4 цифры', '4 digits'), '4 digits') : null)}
          error={error}
          onComplete={onComplete}
          onCancel={onClose}
        />
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  wrap: { flex: 1, alignItems: 'center', justifyContent: 'center' },
});
