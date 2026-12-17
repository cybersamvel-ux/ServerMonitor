import * as Clipboard from 'expo-clipboard';
import { router, Stack, useLocalSearchParams } from 'expo-router';
import { SymbolView, type SymbolViewProps } from 'expo-symbols';
import { useEffect, useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
  Platform,
  Pressable,
  StyleSheet,
  TextInput,
  View,
  type TextInputProps,
} from 'react-native';

import { Button } from '@/components/button';
import { Screen } from '@/components/screen';
import { SegmentedControl } from '@/components/segmented-control';
import { ThemedText } from '@/components/themed-text';
import { useTheme } from '@/hooks/use-theme';
import { metricsCommand, parseMetrics } from '@/lib/metrics';
import { suspendServer } from '@/lib/monitor';
import { usePrivacy } from '@/lib/privacy';
import { createDeviceKey, useDeviceKey } from '@/lib/device-key';
import { loadSecret, saveSecret, type SshSecret } from '@/lib/secrets';
import {
  addServer,
  jumpCandidates,
  newServerId,
  updateServer,
  useServer,
  type AuthType,
  type NewServer,
} from '@/lib/servers';
import { connectTo } from '@/lib/ssh/connection-manager';
import { showSheet } from '@/lib/action-sheet';

const MONO = Platform.select({ ios: 'Menlo', default: 'monospace' });

type Test =
  | { state: 'idle' }
  | { state: 'testing' }
  | { state: 'ok'; host: string; platform: string }
  | { state: 'error'; title: string; detail: string };

/** Turns an SSH error into something a person can act on. */
function explainError(message: string): { title: string; detail: string } {
  const m = message.toLowerCase();
  if (/auth|permission denied|password|publickey/.test(m))
    return {
      title: 'Неверный логин, пароль или ключ',
      detail: 'Сервер ответил, но не пустил. Проверьте пользователя и пароль или ключ.',
    };
  if (/timed? ?out|timeout|etimedout/.test(m))
    return {
      title: 'Сервер не отвечает',
      detail: 'Проверьте адрес и порт, и что SSH не закрыт файрволом.',
    };
  if (/refused|econnrefused/.test(m))
    return {
      title: 'Подключение отклонено',
      detail: 'Сервер доступен, но на этом порту SSH не работает. Проверьте порт.',
    };
  if (/not found|enotfound|resolve|unknown host|getaddrinfo/.test(m))
    return { title: 'Адрес не найден', detail: 'Проверьте домен или IP-адрес.' };
  if (/host key|fingerprint/.test(m))
    return {
      title: 'Ключ сервера изменился',
      detail:
        'Если вы переустанавливали сервер, сбросьте отпечаток ниже. Иначе это может быть подмена.',
    };
  if (/key|parse|pem|passphrase/.test(m))
    return {
      title: 'Не удалось прочитать ключ',
      detail:
        'Нужен приватный ключ OpenSSH или PEM целиком. Если он зашифрован, укажите пароль ключа.',
    };
  return { title: 'Не удалось подключиться', detail: message };
}

export default function AddServerScreen() {
  const privacy = usePrivacy();
  const { id } = useLocalSearchParams<{ id?: string }>();
  const existing = useServer(id);
  const theme = useTheme();

  const [name, setName] = useState(existing?.name ?? '');
  const [host, setHost] = useState(existing?.host ?? '');
  const [port, setPort] = useState(String(existing?.port ?? 22));
  const [username, setUsername] = useState(existing?.username ?? 'root');
  const [authType, setAuthType] = useState<AuthType>(existing?.authType ?? 'password');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [privateKey, setPrivateKey] = useState('');
  const [passphrase, setPassphrase] = useState('');
  // SSH key: this phone's own (lib/device-key) or one pasted by the user.
  const [keySource, setKeySource] = useState<'phone' | 'own'>('phone');
  const { key: phoneKey } = useDeviceKey();
  const [creatingKey, setCreatingKey] = useState(false);
  const [fingerprint, setFingerprint] = useState(existing?.hostKeyFingerprint);
  const [saving, setSaving] = useState(false);
  const [jumpId, setJumpId] = useState(existing?.jumpId);
  const jumps = jumpCandidates(existing?.id);
  const jump = jumps.find((s) => s.id === jumpId);
  const [test, setTest] = useState<Test>({ state: 'idle' });

  // Prefill secrets when editing.
  useEffect(() => {
    if (!existing) return;
    let cancelled = false;
    loadSecret(existing.id).then((secret) => {
      if (cancelled || !secret) return;
      setPassword(secret.password ?? '');
      setPrivateKey(secret.privateKey ?? '');
      setPassphrase(secret.passphrase ?? '');
      setKeySource(secret.deviceKey || !secret.privateKey ? 'phone' : 'own');
    });
    return () => {
      cancelled = true;
    };
  }, [existing?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const trimmedHost = host.trim();
  const isDemo = trimmedHost === 'demo';
  const portNum = Number(port);
  const portValid = Number.isInteger(portNum) && portNum > 0 && portNum < 65536;
  const usePhoneKey = authType === 'key' && keySource === 'phone';
  const hasSecret =
    authType === 'password'
      ? password.length > 0
      : usePhoneKey
        ? !!phoneKey
        : privateKey.trim().length > 0;
  // Switching to the phone key only after a login with it was proven.
  const phoneKeyProven =
    !usePhoneKey || !!existing?.deviceKeyInstalled || test.state === 'ok' || isDemo;
  const valid =
    trimmedHost.length > 0 &&
    (isDemo || (portValid && !!username.trim() && hasSecret && phoneKeyProven));
  const keyLooksValid = /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(privateKey);

  // "user@host:port" pasted into the address field fills all three.
  const onHostBlur = () => {
    const m = trimmedHost.match(/^(?:ssh:\/\/)?(?:([^@\s]+)@)?([^:\s/]+)(?::(\d+))?\/?$/);
    if (!m || (!m[1] && !m[3])) return;
    if (m[1]) setUsername(m[1]);
    setHost(m[2]);
    if (m[3]) setPort(m[3]);
  };

  const draft = (): NewServer => ({
    name: name.trim() || trimmedHost,
    host: trimmedHost,
    port: portValid ? portNum : 22,
    username: username.trim(),
    authType,
    jumpId: jump?.id,
    hostKeyFingerprint: fingerprint,
    // Key reset or re-learned here: the old mismatch no longer applies.
    ...(fingerprint !== existing?.hostKeyFingerprint
      ? { hostKeyMismatch: undefined, hostKeyAlgorithm: undefined }
      : {}),
  });

  // With a key the password stays saved for sudo (non-root users).
  const secret = (): SshSecret =>
    authType === 'password'
      ? { password }
      : usePhoneKey
        ? { deviceKey: true, password: password || undefined }
        : {
            privateKey: privateKey.trim() + '\n',
            passphrase: passphrase || undefined,
            password: password || undefined,
          };

  const makePhoneKey = async () => {
    setCreatingKey(true);
    try {
      await createDeviceKey();
    } catch (e) {
      setTest({
        state: 'error',
        title: 'Не удалось создать ключ',
        detail: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setCreatingKey(false);
    }
  };

  // One-off connection to validate the settings; closed right after.
  const onTest = async () => {
    setTest({ state: 'testing' });
    let seenFingerprint: string | undefined;
    // Keep the "one connection per server" rule: drop the pooled one while testing.
    const resume = existing ? suspendServer(existing.id) : null;
    try {
      const conn = await connectTo({ ...draft(), id: 'draft', createdAt: 0 }, secret(), {
        onHostKey: (fp) => (seenFingerprint = fp),
      });
      try {
        const res = await conn.exec(metricsCommand(true));
        const { metrics } = parseMetrics(res.stdout, null);
        if (seenFingerprint) setFingerprint(seenFingerprint);
        setTest({
          state: 'ok',
          host: privacy.host(metrics.hostname),
          platform: metrics.platform,
        });
      } finally {
        await conn.disconnect().catch(() => {});
      }
    } catch (e) {
      setTest({
        state: 'error',
        ...explainError(e instanceof Error ? e.message : String(e)),
      });
    } finally {
      resume?.();
    }
  };

  const onSave = async () => {
    if (!valid) return;
    setSaving(true);
    try {
      const serverId = existing?.id ?? newServerId();
      // Secret first, so the pooled connection never starts without it.
      if (!isDemo) await saveSecret(serverId, secret());
      if (existing) {
        updateServer(existing.id, draft());
        router.back();
      } else {
        addServer(draft(), serverId);
        router.back();
        router.push({ pathname: '/server/[id]', params: { id: serverId } });
      }
    } catch (e) {
      setTest({
        state: 'error',
        title: 'Не удалось сохранить',
        detail: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setSaving(false);
    }
  };

  const pasteKey = async () => {
    const text = await Clipboard.getStringAsync();
    if (text) setPrivateKey(text.trim());
  };

  return (
    <Screen>
      <Stack.Screen
        options={{
          title: existing ? 'Изменить сервер' : 'Новый сервер',
          headerLeft: () => (
            <Pressable onPress={() => router.back()} hitSlop={8}>
              <ThemedText style={[styles.headerBtn, { color: theme.accent }]}>Отмена</ThemedText>
            </Pressable>
          ),
        }}
      />

      {/* Server */}
      <Section
        header="Сервер"
        footer={
          isDemo
            ? 'Демо-режим: сервер с тестовыми данными, без настоящего подключения.'
            : 'Можно вставить сразу «root@1.2.3.4:2222» — пользователь и порт заполнятся сами. Введите demo, чтобы посмотреть приложение на тестовых данных.'
        }>
        <FormRow label="Название">
          <FormInput
            value={name}
            onChangeText={setName}
            placeholder={trimmedHost || 'Мой VPS'}
            autoCapitalize="sentences"
          />
        </FormRow>
        <FormRow label="Адрес">
          <FormInput
            value={host}
            onChangeText={setHost}
            onBlur={onHostBlur}
            placeholder="IP или домен"
            keyboardType="url"
            mono
          />
        </FormRow>
        {!isDemo && (
          <FormRow label="Порт" error={!portValid && port !== '' ? 'от 1 до 65535' : undefined}>
            <FormInput
              value={port}
              onChangeText={setPort}
              keyboardType="number-pad"
              placeholder="22"
              mono
            />
          </FormRow>
        )}
        {!isDemo && jumps.length > 0 && (
          <Pressable
            onPress={() =>
              showSheet('Подключаться через', 'Сервер-посредник (jump-хост, бастион)', [
                { text: 'Напрямую', run: () => setJumpId(undefined) },
                ...jumps.map((s) => ({ text: s.name, run: () => setJumpId(s.id) })),
              ])
            }>
            <FormRow label="Через">
              <ThemedText
                style={[styles.input, { color: jump ? theme.text : theme.textSecondary }]}
                numberOfLines={1}>
                {jump ? jump.name : 'напрямую'}
              </ThemedText>
            </FormRow>
          </Pressable>
        )}
      </Section>
      {!isDemo && jump && (
        <ThemedText style={[styles.small, styles.jumpNote, { color: theme.textSecondary }]}>
          {`Приложение зайдёт на «${jump.name}», а оттуда — на ${trimmedHost || 'этот адрес'}:${portValid ? portNum : 22}. Адрес указывается так, как его видит посредник: например, внутренний 10.0.0.5. Ключ этого сервера проверяется как обычно.`}
        </ThemedText>
      )}

      {/* Login */}
      {!isDemo && (
        <Section
          header="Вход"
          footer={
            authType === 'password'
              ? 'Пароль хранится только на этом телефоне, в защищённом хранилище iOS.'
              : usePhoneKey
                ? 'Ключ этого телефона создаётся один раз и хранится в защищённом хранилище. На сервер его добавляет кнопка «Добавить SSH-ключ на сервер» на экране сервера.'
                : 'Нужен приватный ключ целиком, вместе со строками BEGIN и END. Лучше ed25519. Ключ хранится только на этом телефоне.'
          }>
          <FormRow label="Пользователь">
            <FormInput value={username} onChangeText={setUsername} placeholder="root" mono />
          </FormRow>
          <View style={styles.segmentRow}>
            <SegmentedControl
              value={authType}
              onChange={setAuthType}
              options={[
                { value: 'password', label: 'Пароль' },
                { value: 'key', label: 'SSH-ключ' },
              ]}
            />
          </View>
          {authType === 'password' ? (
            <FormRow label="Пароль">
              <FormInput
                value={password}
                onChangeText={setPassword}
                secureTextEntry={!showPassword}
                placeholder="обязательно"
                textContentType="password"
              />
              <IconButton
                icon={
                  showPassword
                    ? { ios: 'eye.slash', android: 'visibility_off', web: 'visibility_off' }
                    : { ios: 'eye', android: 'visibility', web: 'visibility' }
                }
                label={showPassword ? 'Скрыть пароль' : 'Показать пароль'}
                onPress={() => setShowPassword((v) => !v)}
              />
            </FormRow>
          ) : (
            <>
              <View style={styles.segmentRow}>
                <SegmentedControl
                  value={keySource}
                  onChange={setKeySource}
                  options={[
                    { value: 'phone', label: 'Ключ телефона' },
                    { value: 'own', label: 'Свой ключ' },
                  ]}
                />
              </View>
              {keySource === 'phone' ? (
                <View style={styles.keyBlock}>
                  {phoneKey ? (
                    <>
                      <ThemedText style={styles.label}>Ed25519</ThemedText>
                      <ThemedText
                        style={[styles.small, { color: theme.textSecondary }]}
                        numberOfLines={1}>
                        {phoneKey.fingerprint}
                      </ThemedText>
                      {existing?.deviceKeyInstalled ? (
                        <ThemedText style={[styles.small, { color: theme.success }]}>
                          Добавлен на этот сервер, вход проверен
                        </ThemedText>
                      ) : (
                        <ThemedText style={[styles.small, { color: theme.warning }]}>
                          {existing
                            ? 'Ключ ещё не добавлен на этот сервер. Добавьте его кнопкой на экране сервера или проверьте подключение ниже.'
                            : 'Если ключ уже есть на сервере, проверьте подключение ниже. Иначе добавьте сервер по паролю и потом нажмите «Добавить SSH-ключ на сервер».'}
                        </ThemedText>
                      )}
                    </>
                  ) : (
                    <Pressable
                      onPress={makePhoneKey}
                      disabled={creatingKey}
                      style={({ pressed }) => [
                        styles.createKey,
                        { backgroundColor: theme.backgroundSelected, opacity: pressed ? 0.7 : 1 },
                      ]}>
                      {creatingKey ? (
                        <ActivityIndicator />
                      ) : (
                        <ThemedText style={[styles.bold, { color: theme.accent }]}>
                          Создать ключ этого телефона
                        </ThemedText>
                      )}
                    </Pressable>
                  )}
                </View>
              ) : (
                <>
                  <View style={styles.keyBlock}>
                    <View style={styles.keyHead}>
                      <ThemedText style={styles.label}>Приватный ключ</ThemedText>
                      {privateKey ? (
                        <ThemedText
                          style={[
                            styles.small,
                            { color: keyLooksValid ? theme.success : theme.warning },
                          ]}>
                          {keyLooksValid ? 'похоже на ключ' : 'не похоже на ключ'}
                        </ThemedText>
                      ) : null}
                      <Pressable onPress={pasteKey} hitSlop={6} style={styles.pasteBtn}>
                        <SymbolView
                          name={{
                            ios: 'doc.on.clipboard',
                            android: 'content_paste',
                            web: 'content_paste',
                          }}
                          size={14}
                          tintColor={theme.accent}
                        />
                        <ThemedText style={[styles.small, styles.bold, { color: theme.accent }]}>
                          Вставить
                        </ThemedText>
                      </Pressable>
                    </View>
                    <TextInput
                      value={privateKey}
                      onChangeText={setPrivateKey}
                      multiline
                      placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                      placeholderTextColor={theme.textSecondary}
                      autoCapitalize="none"
                      autoCorrect={false}
                      style={[
                        styles.keyInput,
                        { backgroundColor: theme.backgroundSelected, color: theme.text },
                      ]}
                    />
                  </View>
                  <FormRow label="Пароль ключа">
                    <FormInput
                      value={passphrase}
                      onChangeText={setPassphrase}
                      secureTextEntry
                      placeholder="если есть"
                    />
                  </FormRow>
                </>
              )}
              {username.trim() !== 'root' && (
                <FormRow label="Пароль sudo">
                  <FormInput
                    value={password}
                    onChangeText={setPassword}
                    secureTextEntry={!showPassword}
                    placeholder="если sudo просит"
                    textContentType="password"
                  />
                </FormRow>
              )}
            </>
          )}
        </Section>
      )}

      {/* Check */}
      {!isDemo && (
        <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
          <View style={styles.checkHead}>
            <View
              style={[
                styles.checkIcon,
                {
                  backgroundColor:
                    test.state === 'ok'
                      ? theme.success
                      : test.state === 'error'
                        ? theme.danger
                        : theme.textSecondary,
                },
              ]}>
              {test.state === 'testing' ? (
                <ActivityIndicator color="#fff" />
              ) : (
                <SymbolView
                  name={
                    test.state === 'ok'
                      ? { ios: 'checkmark', android: 'check', web: 'check' }
                      : test.state === 'error'
                        ? { ios: 'xmark', android: 'close', web: 'close' }
                        : { ios: 'bolt.horizontal', android: 'cable', web: 'cable' }
                  }
                  size={18}
                  weight="bold"
                  tintColor="#fff"
                />
              )}
            </View>
            <View style={styles.flex}>
              <ThemedText style={[styles.label, test.state === 'error' && { color: theme.danger }]}>
                {test.state === 'ok'
                  ? 'Подключение работает'
                  : test.state === 'error'
                    ? test.title
                    : test.state === 'testing'
                      ? 'Подключаюсь…'
                      : 'Проверка подключения'}
              </ThemedText>
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                {test.state === 'ok'
                  ? `${test.host} · ${test.platform}`
                  : test.state === 'error'
                    ? test.detail
                    : test.state === 'testing'
                      ? 'до 15 секунд'
                      : 'Убедитесь, что всё верно, до сохранения'}
              </ThemedText>
            </View>
          </View>
          <Pressable
            onPress={onTest}
            disabled={!valid || test.state === 'testing'}
            style={({ pressed }) => [
              styles.checkBtn,
              {
                backgroundColor: theme.backgroundSelected,
                opacity: !valid || test.state === 'testing' ? 0.45 : pressed ? 0.7 : 1,
              },
            ]}>
            <ThemedText style={[styles.label, { color: theme.accent }]}>
              {test.state === 'error' ? 'Проверить ещё раз' : 'Проверить подключение'}
            </ThemedText>
          </Pressable>
        </View>
      )}

      {/* Host key */}
      {!isDemo && fingerprint && (
        <Section
          header="Ключ сервера"
          footer="Приложение запомнило ключ сервера при первом подключении и не подключится, если он изменится — это защита от подмены. Сбросьте, только если переустанавливали сервер.">
          <View style={styles.fpRow}>
            <ThemedText style={[styles.fp, { color: theme.textSecondary }]} selectable>
              {fingerprint}
            </ThemedText>
          </View>
          <Pressable
            onPress={() => setFingerprint(undefined)}
            style={({ pressed }) => [styles.fpRow, pressed && { opacity: 0.6 }]}>
            <ThemedText style={[styles.label, { color: theme.danger, fontWeight: '400' }]}>
              Сбросить ключ
            </ThemedText>
          </Pressable>
        </Section>
      )}

      <Button
        title={existing ? 'Сохранить' : isDemo ? 'Добавить демо-сервер' : 'Добавить сервер'}
        onPress={onSave}
        loading={saving}
        disabled={!valid}
      />
      {!valid && !isDemo && (
        <ThemedText style={[styles.small, styles.center, { color: theme.textSecondary }]}>
          {!trimmedHost
            ? 'Укажите адрес сервера'
            : !username.trim()
              ? 'Укажите пользователя'
              : !portValid
                ? 'Проверьте порт'
                : authType === 'password'
                  ? 'Введите пароль'
                  : usePhoneKey && !phoneKey
                    ? 'Создайте ключ этого телефона'
                    : usePhoneKey
                      ? 'Проверьте подключение с ключом телефона'
                      : 'Вставьте приватный ключ'}
        </ThemedText>
      )}
    </Screen>
  );
}

function Section({
  header,
  footer,
  children,
}: {
  header?: string;
  footer?: string;
  children: ReactNode;
}) {
  const theme = useTheme();
  const items = (Array.isArray(children) ? children.flat() : [children]).filter(Boolean);
  return (
    <View style={styles.section}>
      {header && (
        <ThemedText style={[styles.sectionHeader, { color: theme.textSecondary }]}>
          {header.toUpperCase()}
        </ThemedText>
      )}
      <View style={[styles.group, { backgroundColor: theme.backgroundElement }]}>
        {items.map((child, i) => (
          <View key={i}>
            {i > 0 && <View style={[styles.separator, { backgroundColor: theme.border }]} />}
            {child}
          </View>
        ))}
      </View>
      {footer && (
        <ThemedText style={[styles.sectionFooter, { color: theme.textSecondary }]}>
          {footer}
        </ThemedText>
      )}
    </View>
  );
}

function FormRow({
  label,
  error,
  children,
}: {
  label: string;
  error?: string;
  children: ReactNode;
}) {
  const theme = useTheme();
  return (
    <View style={styles.formRow}>
      <View style={styles.labelCol}>
        <ThemedText style={styles.rowLabel}>{label}</ThemedText>
        {error && <ThemedText style={[styles.small, { color: theme.danger }]}>{error}</ThemedText>}
      </View>
      {children}
    </View>
  );
}

function FormInput({ mono, style, ...props }: TextInputProps & { mono?: boolean }) {
  const theme = useTheme();
  return (
    <TextInput
      autoCapitalize="none"
      autoCorrect={false}
      placeholderTextColor={theme.textSecondary}
      {...props}
      style={[styles.input, mono && styles.mono, { color: theme.text }, style]}
    />
  );
}

function IconButton({
  icon,
  label,
  onPress,
}: {
  icon: SymbolViewProps['name'];
  label: string;
  onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable onPress={onPress} hitSlop={8} accessibilityLabel={label}>
      <SymbolView name={icon} size={18} tintColor={theme.textSecondary} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  jumpNote: { marginTop: -12, marginBottom: 8, paddingHorizontal: 16 },
  createKey: { height: 44, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  flex: { flex: 1 },
  bold: { fontWeight: '600' },
  center: { textAlign: 'center' },
  headerBtn: { fontSize: 17, lineHeight: 22 },
  section: { gap: 6 },
  sectionHeader: { fontSize: 13, lineHeight: 18, marginLeft: 16 },
  sectionFooter: { fontSize: 13, lineHeight: 18, marginHorizontal: 16 },
  group: { borderRadius: 12, overflow: 'hidden' },
  separator: { height: StyleSheet.hairlineWidth, marginLeft: 16 },
  formRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 48,
    paddingHorizontal: 16,
  },
  labelCol: { width: 116 },
  rowLabel: { fontSize: 16, lineHeight: 21 },
  input: { flex: 1, fontSize: 16, paddingVertical: 12 },
  mono: { fontFamily: MONO, fontSize: 15 },
  segmentRow: { padding: 10 },
  label: { fontSize: 16, lineHeight: 21, fontWeight: '600' },
  small: { fontSize: 12, lineHeight: 16 },
  keyBlock: { padding: 12, paddingHorizontal: 16, gap: 8 },
  keyHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  pasteBtn: { flexDirection: 'row', alignItems: 'center', gap: 4, marginLeft: 'auto' },
  keyInput: {
    minHeight: 110,
    borderRadius: 10,
    padding: 10,
    fontFamily: MONO,
    fontSize: 11,
    textAlignVertical: 'top',
  },
  card: { borderRadius: 16, padding: 14, gap: 12 },
  checkHead: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  checkIcon: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkBtn: { height: 44, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  fpRow: { paddingHorizontal: 16, paddingVertical: 12 },
  fp: { fontFamily: MONO, fontSize: 12, lineHeight: 17 },
});
