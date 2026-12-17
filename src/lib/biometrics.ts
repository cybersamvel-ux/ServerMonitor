import { tr } from '@/lib/i18n';
import * as LocalAuthentication from 'expo-local-authentication';
import { Platform } from 'react-native';

/** "Face ID" / "Touch ID" if the phone has biometrics set up, otherwise null. */
export async function biometricLabel(): Promise<string | null> {
  if (Platform.OS === 'web') return null;
  const [hardware, enrolled] = await Promise.all([
    LocalAuthentication.hasHardwareAsync(),
    LocalAuthentication.isEnrolledAsync(),
  ]);
  if (hardware && enrolled) {
    const types = await LocalAuthentication.supportedAuthenticationTypesAsync();
    if (types.includes(LocalAuthentication.AuthenticationType.FACIAL_RECOGNITION)) {
      return Platform.OS === 'ios' ? 'Face ID' : tr('Распознавание лица', 'Face recognition');
    }
    if (types.includes(LocalAuthentication.AuthenticationType.FINGERPRINT)) {
      return Platform.OS === 'ios' ? 'Touch ID' : tr('Отпечаток пальца', 'Fingerprint');
    }
  }
  return null;
}

export async function authenticate(reason: string): Promise<boolean> {
  if (Platform.OS === 'web') return true;
  const res = await LocalAuthentication.authenticateAsync({
    promptMessage: reason,
    cancelLabel: tr('Отмена', 'Cancel'),
    // The app has its own passcode: "Ввести код" closes the prompt and shows our keypad.
    fallbackLabel: tr('Ввести код', 'Enter passcode'),
    disableDeviceFallback: true,
  });
  return res.success;
}
