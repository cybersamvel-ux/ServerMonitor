import { useState } from 'react';
import { Modal, StyleSheet, View } from 'react-native';

import { PinPad } from '@/components/pin-pad';
import { useTheme } from '@/hooks/use-theme';
import { disablePin, enablePin, verifyPin } from '@/lib/app-lock';

export type PinFlowMode = 'enable' | 'change' | 'disable';

type Step = 'verify' | 'new' | 'confirm';

const TITLES: Record<Step, string> = {
  verify: 'Введите текущий код-пароль',
  new: 'Придумайте код-пароль',
  confirm: 'Повторите код-пароль',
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

  const fail = (text: string) => {
    setMessage(text);
    setError(true);
    return false;
  };

  const onComplete = async (pin: string) => {
    if (step === 'verify') {
      const res = await verifyPin(pin);
      if (!res.ok) {
        return fail(res.wait > 0 ? `Слишком много попыток. Подождите ${res.wait} с` : 'Неверный код');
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
        return fail('Слишком простой код, придумайте другой');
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
      return fail('Коды не совпали, попробуйте ещё раз');
    }
    await enablePin(pin);
    onClose();
    return true;
  };

  return (
    <Modal visible={mode != null} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <View style={[styles.wrap, { backgroundColor: theme.background }]}>
        <PinPad
          key={step}
          title={TITLES[step]}
          message={message ?? (step === 'new' ? '4 цифры' : null)}
          error={error}
          onComplete={onComplete}
          onCancel={onClose}
        />
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  wrap: { flex: 1, alignItems: 'center', justifyContent: 'center' },
});
