import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { router, useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useEffect, useRef, useState } from 'react';
import { Alert, Linking, Platform, Pressable, StyleSheet, TextInput, View } from 'react-native';

import QRCode from 'react-native-qrcode-svg';

import { Button } from '@/components/button';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { useTheme } from '@/hooks/use-theme';
import { getServer, useServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { checkTotp } from '@/lib/totp';
import {
  TFA_STATUS_COMMAND,
  disableTwoFactor,
  discardSecret,
  enableTwoFactor,
  otpauthUrl,
  parseTfaStatus,
  prepareSecret,
  tfaBlocker,
} from '@/lib/two-factor';
import { tr } from '@/lib/i18n';
import { useBusyState } from '@/lib/refresh-tracker';

const parse = (r: { stdout: string }) => parseTfaStatus(r.stdout);

type Step =
  | { kind: 'idle' }
  | { kind: 'secret'; secret: string; codes: string[] }
  | { kind: 'done'; codes: string[] };

const group = (s: string) => s.match(/.{1,4}/g)?.join(' ') ?? s;

export default function TwoFactorScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const server = useServer(id);
  const theme = useTheme();
  const q = useShellQuery(id, TFA_STATUS_COMMAND, parse, { root: true });
  const [step, setStep] = useState<Step>({ kind: 'idle' });
  const [code, setCode] = useState('');
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');

  const st = q.data;
  const blocker = server && st ? tfaBlocker(server, st) : null;

  // A secret prepared but not activated is removed when leaving the screen.
  const pending = useRef<string | null>(null);
  useEffect(
    () => () => {
      const s = getServer(id);
      if (s && pending.current) discardSecret(s, pending.current);
    },
    [id],
  );

  const haptic = (t: Haptics.NotificationFeedbackType) => {
    if (Platform.OS !== 'web') Haptics.notificationAsync(t).catch(() => {});
  };
  const copy = (text: string) => {
    Clipboard.setStringAsync(text).catch(() => {});
    if (Platform.OS !== 'web') Haptics.selectionAsync().catch(() => {});
  };
  const fail = (title: string, e: unknown) => {
    haptic(Haptics.NotificationFeedbackType.Error);
    Alert.alert(title, e instanceof Error ? e.message : String(e));
  };

  const prepare = async () => {
    const s = getServer(id);
    if (!s || !st) return;
    setBusy('prepare');
    try {
      const r = await prepareSecret(s, st);
      pending.current = st.user;
      setCode('');
      setStep({ kind: 'secret', ...r });
    } catch (e) {
      fail(tr('Не получилось', 'That didn’t work'), e);
    } finally {
      setBusy(null);
    }
  };

  const valid = step.kind === 'secret' && checkTotp(step.secret, code);
  const wrong = step.kind === 'secret' && code.replace(/\s/g, '').length === 6 && !valid;

  const activate = () => {
    const s = getServer(id);
    if (!s || !st || step.kind !== 'secret' || !valid) return;
    const codes = step.codes;
    const run = async () => {
      setBusy('activate');
      try {
        await enableTwoFactor(s, st);
        pending.current = null;
        haptic(Haptics.NotificationFeedbackType.Success);
        setStep({ kind: 'done', codes });
      } catch (e) {
        fail(tr('2FA не включена', '2FA not turned on'), e);
      } finally {
        setBusy(null);
        q.refresh();
      }
    };
    if (st.enabled) {
      run();
      return;
    }
    Alert.alert(
      tr('Включить двухфакторный вход?', 'Turn on two-factor login?'),
      tr(
        `Вход по паролю на ${s.name} будет требовать код из приложения-аутентификатора. Вход по SSH-ключу не изменится.\n\nПользователи, у которых код не настроен, продолжат входить только по паролю — настройте им код отдельно (google-authenticator).\n\nПосле изменения приложение войдёт заново; если не получится — всё вернётся как было.`,
        `Password login on ${s.name} will require a code from an authenticator app. SSH key login won’t change.\n\nUsers without a code set up will keep logging in with just a password — set up their codes separately (google-authenticator).\n\nAfter the change the app logs in again; if that fails, everything is rolled back.`,
      ),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        { text: tr('Включить', 'Turn On'), onPress: run },
      ],
    );
  };

  const disable = () => {
    const s = getServer(id);
    if (!s || !st) return;
    Alert.alert(
      tr('Выключить двухфакторный вход?', 'Turn off two-factor login?'),
      tr(
        'Для входа по паролю снова будет достаточно одного пароля. Ключ в ~/.google_authenticator останется — его можно включить снова.',
        'A password alone will be enough to log in again. The key in ~/.google_authenticator stays — you can turn it back on.',
      ),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        {
          text: tr('Выключить', 'Turn Off'),
          style: 'destructive',
          onPress: async () => {
            setBusy('disable');
            try {
              await disableTwoFactor(s, st);
              haptic(Haptics.NotificationFeedbackType.Success);
            } catch (e) {
              fail(tr('Не получилось', 'That didn’t work'), e);
            } finally {
              setBusy(null);
              q.refresh();
            }
          },
        },
      ],
    );
  };

  return (
    <Screen refreshing={false} onRefresh={step.kind === 'idle' ? q.refresh : undefined}>
      {/* Status */}
      <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
        <View style={styles.row}>
          <SymbolView
            name={
              st?.enabled
                ? { ios: 'lock.shield.fill', android: 'verified_user', web: 'verified_user' }
                : { ios: 'lock.shield', android: 'shield', web: 'shield' }
            }
            size={30}
            tintColor={st?.enabled ? theme.success : theme.textSecondary}
          />
          <View style={styles.flex}>
            <ThemedText style={styles.title}>
              {!st
                ? tr('Проверяю…', 'Checking…')
                : st.enabled
                  ? tr('Двухфакторный вход включён', 'Two-factor login is on')
                  : tr('Двухфакторный вход', 'Two-factor login')}
            </ThemedText>
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              {!st
                ? ' '
                : st.enabled
                  ? tr(
                      `пароль + код из аутентификатора${st.hasSecret ? ` · код настроен для ${st.user}` : ''}`,
                      `password + authenticator code${st.hasSecret ? ` · code set up for ${st.user}` : ''}`,
                    )
                  : tr(
                      'для входа по паролю нужен ещё и код с телефона',
                      'password login also needs a code from your phone',
                    )}
            </ThemedText>
          </View>
          {!st && q.loading && <ScreenSkeleton card={100} sections={[3]} />}
        </View>
        {st && !st.enabled && (
          <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
            {tr(
              'Даже если пароль подсмотрят или подберут, без кода из приложения-аутентификатора (Пароли на iPhone, Google Authenticator, 1Password…) войти не получится. Вход по SSH-ключу, в том числе у этого приложения, не меняется.',
              'Even if someone sees or guesses the password, they can’t log in without a code from an authenticator app (Passwords on iPhone, Google Authenticator, 1Password…). SSH key login, including this app’s, doesn’t change.',
            )}
          </ThemedText>
        )}
      </View>
      <ErrorText error={q.error} />

      {st && step.kind === 'idle' && (
        <>
          {blocker && !st.enabled ? (
            <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
              <ThemedText style={styles.body}>{blocker}</ThemedText>
              {server?.authType !== 'key' && (
                <Button
                  title={tr('Открыть сервер', 'Open server')}
                  variant="secondary"
                  onPress={() => router.push(`/server/${id}`)}
                />
              )}
            </View>
          ) : st.enabled ? (
            <>
              <Button
                title={
                  st.hasSecret
                    ? tr('Сменить ключ аутентификатора', 'Change authenticator key')
                    : tr(`Настроить код для ${st.user}`, `Set up code for ${st.user}`)
                }
                variant="secondary"
                onPress={prepare}
                loading={busy === 'prepare'}
                disabled={!!busy}
              />
              <Button
                title={tr('Выключить 2FA', 'Turn Off 2FA')}
                variant="danger"
                onPress={disable}
                loading={busy === 'disable'}
                disabled={!!busy}
              />
            </>
          ) : (
            <Button
              title={tr(`Настроить для ${st.user}`, `Set up for ${st.user}`)}
              onPress={prepare}
              loading={busy === 'prepare'}
              disabled={!!busy}
            />
          )}
        </>
      )}

      {/* Step: add the secret, type a code */}
      {step.kind === 'secret' && st && (
        <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
          <ThemedText style={styles.label}>
            {tr('1. Добавьте ключ в аутентификатор', '1. Add the key to an authenticator')}
          </ThemedText>
          <Button
            title={tr('Открыть в приложении-аутентификаторе', 'Open in authenticator app')}
            onPress={() =>
              Linking.openURL(
                otpauthUrl(step.secret, `${st.user}@${server?.name ?? 'server'}`),
              ).catch(() =>
                Alert.alert(
                  tr('Нет приложения', 'No app'),
                  tr(
                    'Не нашлось приложения для кодов. Скопируйте ключ и добавьте его вручную.',
                    'No authenticator app found. Copy the key and add it by hand.',
                  ),
                ),
              )
            }
          />
          <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
            {tr(
              'Аутентификатор на другом устройстве — отсканируйте:',
              'Authenticator on another device? Scan this:',
            )}
          </ThemedText>
          <View style={styles.qr}>
            <QRCode
              value={otpauthUrl(step.secret, `${st.user}@${server?.name ?? 'server'}`)}
              size={190}
              backgroundColor="#ffffff"
              color="#000000"
            />
          </View>
          <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
            {tr(
              'Или введите ключ вручную (тип — по времени, 6 цифр):',
              'Or enter the key by hand (time-based, 6 digits):',
            )}
          </ThemedText>
          <Pressable
            onPress={() => copy(step.secret)}
            style={({ pressed }) => [
              styles.code,
              { backgroundColor: theme.background },
              pressed && { opacity: 0.6 },
            ]}>
            <ThemedText style={styles.mono} selectable>
              {group(step.secret)}
            </ThemedText>
            <SymbolView
              name={{ ios: 'doc.on.doc', android: 'content_copy', web: 'content_copy' }}
              size={16}
              tintColor={theme.accent}
            />
          </Pressable>

          <ThemedText style={[styles.label, styles.stepGap]}>
            {tr('2. Введите код из него', '2. Enter the code from it')}
          </ThemedText>
          <TextInput
            value={code}
            onChangeText={(t) => setCode(t.replace(/\D/g, '').slice(0, 6))}
            placeholder="000000"
            placeholderTextColor={theme.textSecondary}
            keyboardType="number-pad"
            textContentType="oneTimeCode"
            style={[
              styles.codeInput,
              { color: theme.text, backgroundColor: theme.background },
              valid && { borderColor: theme.success, borderWidth: 2 },
              wrong && { borderColor: theme.danger, borderWidth: 2 },
            ]}
          />
          {wrong && (
            <ThemedText style={[styles.small, { color: theme.danger }]}>
              {tr(
                'Код не подходит. Проверьте, что время на телефоне выставлено автоматически.',
                'Wrong code. Make sure the phone’s time is set automatically.',
              )}
            </ThemedText>
          )}
          <Button
            title={
              st.enabled
                ? tr('Сохранить новый ключ', 'Save New Key')
                : tr('Включить 2FA', 'Turn On 2FA')
            }
            onPress={activate}
            loading={busy === 'activate'}
            disabled={!valid || !!busy}
          />
          <Pressable
            disabled={!!busy}
            onPress={() => {
              const s = getServer(id);
              if (s) discardSecret(s, st.user);
              pending.current = null;
              setStep({ kind: 'idle' });
            }}
            hitSlop={8}>
            <ThemedText style={[styles.link, { color: theme.accent }]}>
              {tr('Отмена', 'Cancel')}
            </ThemedText>
          </Pressable>
        </View>
      )}

      {/* Done: emergency codes */}
      {step.kind === 'done' && (
        <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
          <View style={styles.row}>
            <SymbolView
              name={{ ios: 'checkmark.circle.fill', android: 'check_circle', web: 'check_circle' }}
              size={26}
              tintColor={theme.success}
            />
            <ThemedText style={[styles.title, styles.flex]}>{tr('Готово', 'Done')}</ThemedText>
          </View>
          <ThemedText style={styles.body}>
            {tr(
              'Сохраните резервные коды — каждый подойдёт один раз вместо кода из приложения, если телефон потеряется:',
              'Save these backup codes — each works once instead of an app code if you lose your phone:',
            )}
          </ThemedText>
          <Pressable
            onPress={() => copy(step.codes.join('\n'))}
            style={({ pressed }) => [
              styles.codesBox,
              { backgroundColor: theme.background },
              pressed && { opacity: 0.6 },
            ]}>
            {step.codes.map((c) => (
              <ThemedText key={c} style={styles.mono} selectable>
                {c}
              </ThemedText>
            ))}
            <ThemedText style={[styles.small, { color: theme.accent }]}>
              {tr('Нажмите, чтобы скопировать', 'Tap to copy')}
            </ThemedText>
          </Pressable>
          <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
            {tr(
              'При входе по паролю (ssh с компьютера) после пароля появится запрос «Verification code». Приложение продолжит входить по ключу без кода.',
              'When logging in with a password (ssh from a computer), you’ll see a “Verification code” prompt after the password. The app keeps logging in with its key, no code needed.',
            )}
          </ThemedText>
          <Button title={tr('Понятно', 'Got It')} onPress={() => setStep({ kind: 'idle' })} />
        </View>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  card: { borderRadius: 16, padding: 16, gap: 10 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  title: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  label: { fontSize: 16, lineHeight: 21, fontWeight: '600' },
  stepGap: { marginTop: 8 },
  body: { fontSize: 15, lineHeight: 20 },
  small: { fontSize: 13, lineHeight: 18 },
  link: { fontSize: 15, lineHeight: 20, textAlign: 'center', fontWeight: '600' },
  mono: {
    fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }),
    fontSize: 15,
    lineHeight: 21,
  },
  code: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  codeInput: {
    borderRadius: 10,
    height: 52,
    fontSize: 26,
    letterSpacing: 6,
    textAlign: 'center',
    fontVariant: ['tabular-nums'],
    borderWidth: 2,
    borderColor: 'transparent',
  },
  qr: {
    alignSelf: 'center',
    padding: 14,
    borderRadius: 14,
    backgroundColor: '#ffffff',
  },
  codesBox: { borderRadius: 10, padding: 12, gap: 2, alignItems: 'center' },
});
