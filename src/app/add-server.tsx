import { tr } from '@/lib/i18n';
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
import { useBusyState } from '@/lib/refresh-tracker';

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
      title: tr('Неверный логин, пароль или ключ', 'Wrong username, password or key'),
      detail: tr(
        'Сервер ответил, но не пустил. Проверьте пользователя и пароль или ключ.',
        'The server answered but refused access. Check the username and password or key.',
      ),
    };
  if (/timed? ?out|timeout|etimedout/.test(m))
    return {
      title: tr('Сервер не отвечает', 'Server not responding'),
      detail: tr(
        'Проверьте адрес и порт, и что SSH не закрыт файрволом.',
        "Check the address and port, and that SSH isn't blocked by a firewall.",
      ),
    };
  if (/refused|econnrefused/.test(m))
    return {
      title: tr('Подключение отклонено', 'Connection refused'),
      detail: tr(
        'Сервер доступен, но на этом порту SSH не работает. Проверьте порт.',
        "The server is reachable, but SSH isn't running on this port. Check the port.",
      ),
    };
  if (/not found|enotfound|resolve|unknown host|getaddrinfo/.test(m))
    return {
      title: tr('Адрес не найден', 'Address not found'),
      detail: tr('Проверьте домен или IP-адрес.', 'Check the domain or IP address.'),
    };
  if (/host key|fingerprint/.test(m))
    return {
      title: tr('Ключ сервера изменился', 'Host key changed'),
      detail: tr(
        'Если вы переустанавливали сервер, сбросьте отпечаток ниже. Иначе это может быть подмена.',
        'If you reinstalled the server, reset the fingerprint below. Otherwise it may be an impostor.',
      ),
    };
  if (/key|parse|pem|passphrase/.test(m))
    return {
      title: tr('Не удалось прочитать ключ', "Couldn't read the key"),
      detail: tr(
        'Нужен приватный ключ OpenSSH или PEM целиком. Если он зашифрован, укажите пароль ключа.',
        'The full OpenSSH or PEM private key is needed. If it is encrypted, enter the key passphrase.',
      ),
    };
  return { title: tr('Не удалось подключиться', "Couldn't connect"), detail: message };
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
  const [creatingKey, setCreatingKey] = useBusyState(false, 'creatingKey');
  const [fingerprint, setFingerprint] = useState(existing?.hostKeyFingerprint);
  const [saving, setSaving] = useBusyState(false, 'saving');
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
        title: tr('Не удалось создать ключ', "Couldn't create the key"),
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
        if (seenFingerprint) setFingerprint(seenFingerprint);
        try {
          const { metrics } = parseMetrics(res.stdout, null);
          setTest({
            state: 'ok',
            host: privacy.host(metrics.hostname),
            platform: metrics.platform,
          });
        } catch (e) {
          // Not Linux (Windows, FreeBSD without the agent): the login works,
          // metrics come once the agent is installed.
          const u = await conn.exec('uname -sr');
          const win = u.exitCode !== 0 ? await conn.exec('cmd /c ver') : null;
          const name = (win?.stdout ?? u.stdout).trim().split('\n').pop()?.trim();
          if (!name) throw e;
          setTest({
            state: 'ok',
            host: privacy.host(win ? 'Windows' : name.split(' ')[0]),
            platform: `${name} — ${tr('метрики после установки агента', 'metrics after installing the agent')}`,
          });
        }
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
        title: tr('Не удалось сохранить', "Couldn't save"),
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
          title: existing ? tr('Изменить сервер', 'Edit server') : tr('Новый сервер', 'New server'),
          headerLeft: () => (
            <Pressable onPress={() => router.back()} hitSlop={8}>
              <ThemedText style={[styles.headerBtn, { color: theme.accent }]}>
                {tr('Отмена', 'Cancel')}
              </ThemedText>
            </Pressable>
          ),
        }}
      />

      {/* Server */}
      <Section
        header={tr('Сервер', 'Server')}
        footer={
          isDemo
            ? tr(
                'Демо-режим: сервер с тестовыми данными, без настоящего подключения.',
                'Demo mode: a server with sample data, no real connection.',
              )
            : tr(
                'Можно вставить сразу «root@1.2.3.4:2222» — пользователь и порт заполнятся сами. Введите demo, чтобы посмотреть приложение на тестовых данных.',
                'You can paste “root@1.2.3.4:2222” — the user and port fill in automatically. Enter demo to try the app with sample data.',
              )
        }>
        <FormRow label={tr('Название', 'Name')}>
          <FormInput
            value={name}
            onChangeText={setName}
            placeholder={trimmedHost || tr('Мой VPS', 'My VPS')}
            autoCapitalize="sentences"
          />
        </FormRow>
        <FormRow label={tr('Адрес', 'Address')}>
          <FormInput
            value={host}
            onChangeText={setHost}
            onBlur={onHostBlur}
            placeholder={tr('IP или домен', 'IP or domain')}
            keyboardType="url"
            mono
          />
        </FormRow>
        {!isDemo && (
          <FormRow
            label={tr('Порт', 'Port')}
            error={!portValid && port !== '' ? tr('от 1 до 65535', '1 to 65535') : undefined}>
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
              showSheet(
                tr('Подключаться через', 'Connect via'),
                tr(
                  'Сервер-посредник (jump-хост, бастион)',
                  'Intermediate server (jump host, bastion)',
                ),
                [
                  { text: tr('Напрямую', 'Directly'), run: () => setJumpId(undefined) },
                  ...jumps.map((s) => ({ text: s.name, run: () => setJumpId(s.id) })),
                ],
              )
            }>
            <FormRow label={tr('Через', 'Via')}>
              <ThemedText
                style={[styles.input, { color: jump ? theme.text : theme.textSecondary }]}
                numberOfLines={1}>
                {jump ? jump.name : tr('напрямую', 'directly')}
              </ThemedText>
            </FormRow>
          </Pressable>
        )}
      </Section>
      {!isDemo && jump && (
        <ThemedText style={[styles.small, styles.jumpNote, { color: theme.textSecondary }]}>
          {tr(
            `Приложение зайдёт на «${jump.name}», а оттуда — на ${trimmedHost || 'этот адрес'}:${portValid ? portNum : 22}. Адрес указывается так, как его видит посредник: например, внутренний 10.0.0.5. Ключ этого сервера проверяется как обычно.`,
            `The app will connect to “${jump.name}” and from there to ${trimmedHost || 'this address'}:${portValid ? portNum : 22}. Enter the address as the intermediate server sees it, e.g. an internal 10.0.0.5. This server's host key is checked as usual.`,
          )}
        </ThemedText>
      )}

      {/* Login */}
      {!isDemo && (
        <Section
          header={tr('Вход', 'Login')}
          footer={
            authType === 'password'
              ? tr(
                  'Пароль хранится только на этом телефоне, в защищённом хранилище iOS.',
                  'The password is stored only on this phone, in iOS secure storage.',
                )
              : usePhoneKey
                ? tr(
                    'Ключ этого телефона создаётся один раз и хранится в защищённом хранилище. На сервер его добавляет кнопка «Добавить SSH-ключ на сервер» на экране сервера.',
                    "This phone's key is created once and kept in secure storage. The “Add an SSH key to the server” button on the server screen adds it to the server.",
                  )
                : tr(
                    'Нужен приватный ключ целиком, вместе со строками BEGIN и END. Лучше ed25519. Ключ хранится только на этом телефоне.',
                    'Paste the whole private key, including the BEGIN and END lines. ed25519 is preferred. The key is stored only on this phone.',
                  )
          }>
          <FormRow label={tr('Пользователь', 'User')}>
            <FormInput value={username} onChangeText={setUsername} placeholder="root" mono />
          </FormRow>
          <View style={styles.segmentRow}>
            <SegmentedControl
              value={authType}
              onChange={setAuthType}
              options={[
                { value: 'password', label: tr('Пароль', 'Password') },
                { value: 'key', label: tr('SSH-ключ', 'SSH key') },
              ]}
            />
          </View>
          {authType === 'password' ? (
            <FormRow label={tr('Пароль', 'Password')}>
              <FormInput
                value={password}
                onChangeText={setPassword}
                secureTextEntry={!showPassword}
                placeholder={tr('обязательно', 'required')}
                textContentType="password"
              />
              <IconButton
                icon={
                  showPassword
                    ? { ios: 'eye.slash', android: 'visibility_off', web: 'visibility_off' }
                    : { ios: 'eye', android: 'visibility', web: 'visibility' }
                }
                label={
                  showPassword
                    ? tr('Скрыть пароль', 'Hide password')
                    : tr('Показать пароль', 'Show password')
                }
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
                    { value: 'phone', label: tr('Ключ телефона', 'Phone key') },
                    { value: 'own', label: tr('Свой ключ', 'Own key') },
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
                          {tr(
                            'Добавлен на этот сервер, вход проверен',
                            'Added to this server, login tested',
                          )}
                        </ThemedText>
                      ) : (
                        <ThemedText style={[styles.small, { color: theme.warning }]}>
                          {existing
                            ? tr(
                                'Ключ ещё не добавлен на этот сервер. Добавьте его кнопкой на экране сервера или проверьте подключение ниже.',
                                "The key isn't on this server yet. Add it with the button on the server screen or test the connection below.",
                              )
                            : tr(
                                'Если ключ уже есть на сервере, проверьте подключение ниже. Иначе добавьте сервер по паролю и потом нажмите «Добавить SSH-ключ на сервер».',
                                'If the key is already on the server, test the connection below. Otherwise add the server with a password, then tap “Add an SSH key to the server”.',
                              )}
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
                          {tr('Создать ключ этого телефона', "Create this phone's key")}
                        </ThemedText>
                      )}
                    </Pressable>
                  )}
                </View>
              ) : (
                <>
                  <View style={styles.keyBlock}>
                    <View style={styles.keyHead}>
                      <ThemedText style={styles.label}>
                        {tr('Приватный ключ', 'Private key')}
                      </ThemedText>
                      {privateKey ? (
                        <ThemedText
                          style={[
                            styles.small,
                            { color: keyLooksValid ? theme.success : theme.warning },
                          ]}>
                          {keyLooksValid
                            ? tr('похоже на ключ', 'looks like a key')
                            : tr('не похоже на ключ', "doesn't look like a key")}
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
                          {tr('Вставить', 'Paste')}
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
                  <FormRow label={tr('Пароль ключа', 'Key passphrase')}>
                    <FormInput
                      value={passphrase}
                      onChangeText={setPassphrase}
                      secureTextEntry
                      placeholder={tr('если есть', 'if any')}
                    />
                  </FormRow>
                </>
              )}
              {username.trim() !== 'root' && (
                <FormRow label={tr('Пароль sudo', 'sudo password')}>
                  <FormInput
                    value={password}
                    onChangeText={setPassword}
                    secureTextEntry={!showPassword}
                    placeholder={tr('если sudo просит', 'if sudo asks for it')}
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
                  ? tr('Подключение работает', 'Connection works')
                  : test.state === 'error'
                    ? test.title
                    : test.state === 'testing'
                      ? tr('Подключаюсь…', 'Connecting…')
                      : tr('Проверка подключения', 'Connection test')}
              </ThemedText>
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                {test.state === 'ok'
                  ? `${test.host} · ${test.platform}`
                  : test.state === 'error'
                    ? test.detail
                    : test.state === 'testing'
                      ? tr('до 15 секунд', 'up to 15 seconds')
                      : tr(
                          'Убедитесь, что всё верно, до сохранения',
                          'Make sure everything is right before saving',
                        )}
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
              {test.state === 'error'
                ? tr('Проверить ещё раз', 'Test again')
                : tr('Проверить подключение', 'Test connection')}
            </ThemedText>
          </Pressable>
        </View>
      )}

      {/* Host key */}
      {!isDemo && fingerprint && (
        <Section
          header={tr('Ключ сервера', 'Host key')}
          footer={tr(
            'Приложение запомнило ключ сервера при первом подключении и не подключится, если он изменится — это защита от подмены. Сбросьте, только если переустанавливали сервер.',
            'The app remembered the host key on first connection and won’t connect if it changes — this protects against impostors. Reset it only if you reinstalled the server.',
          )}>
          <View style={styles.fpRow}>
            <ThemedText style={[styles.fp, { color: theme.textSecondary }]} selectable>
              {fingerprint}
            </ThemedText>
          </View>
          <Pressable
            onPress={() => setFingerprint(undefined)}
            style={({ pressed }) => [styles.fpRow, pressed && { opacity: 0.6 }]}>
            <ThemedText style={[styles.label, { color: theme.danger, fontWeight: '400' }]}>
              {tr('Сбросить ключ', 'Reset key')}
            </ThemedText>
          </Pressable>
        </Section>
      )}

      <Button
        title={
          existing
            ? tr('Сохранить', 'Save')
            : isDemo
              ? tr('Добавить демо-сервер', 'Add demo server')
              : tr('Добавить сервер', 'Add server')
        }
        onPress={onSave}
        loading={saving}
        disabled={!valid}
      />
      {!valid && !isDemo && (
        <ThemedText style={[styles.small, styles.center, { color: theme.textSecondary }]}>
          {!trimmedHost
            ? tr('Укажите адрес сервера', 'Enter the server address')
            : !username.trim()
              ? tr('Укажите пользователя', 'Enter the user')
              : !portValid
                ? tr('Проверьте порт', 'Check the port')
                : authType === 'password'
                  ? tr('Введите пароль', 'Enter the password')
                  : usePhoneKey && !phoneKey
                    ? tr('Создайте ключ этого телефона', "Create this phone's key")
                    : usePhoneKey
                      ? tr(
                          'Проверьте подключение с ключом телефона',
                          "Test the connection with the phone's key",
                        )
                      : tr('Вставьте приватный ключ', 'Paste the private key')}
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
