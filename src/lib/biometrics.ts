import * as LocalAuthentication from 'expo-local-authentication';
import { Platform } from 'react-native';

/** Name of what the phone will ask for, or null if nothing is set up. */
export async function biometricLabel(): Promise<string | null> {
  if (Platform.OS === 'web') return null;
  const [hardware, enrolled, level] = await Promise.all([
    LocalAuthentication.hasHardwareAsync(),
    LocalAuthentication.isEnrolledAsync(),
    LocalAuthentication.getEnrolledLevelAsync(),
  ]);
  if (level === LocalAuthentication.SecurityLevel.NONE) return null;
  if (hardware && enrolled) {
    const types = await LocalAuthentication.supportedAuthenticationTypesAsync();
    if (types.includes(LocalAuthentication.AuthenticationType.FACIAL_RECOGNITION)) {
      return Platform.OS === 'ios' ? 'Face ID' : 'Распознавание лица';
    }
    if (types.includes(LocalAuthentication.AuthenticationType.FINGERPRINT)) {
      return Platform.OS === 'ios' ? 'Touch ID' : 'Отпечаток пальца';
    }
  }
  return 'Код-пароль';
}

export async function authenticate(reason: string): Promise<boolean> {
  if (Platform.OS === 'web') return true;
  const res = await LocalAuthentication.authenticateAsync({
    promptMessage: reason,
    cancelLabel: 'Отмена',
  });
  return res.success;
}
