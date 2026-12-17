import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { StyleSheet, Switch, View, type TextInputProps } from 'react-native';

import { Button } from '@/components/button';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { Screen } from '@/components/screen';
import { Field, Input } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { metricsCommand, parseMetrics } from '@/lib/metrics';
import { loadSecret, saveSecret, type SshSecret } from '@/lib/secrets';
import {
  addServer,
  newServerId,
  updateServer,
  useServer,
  type AuthType,
  type NewServer,
} from '@/lib/servers';
import { suspendServer } from '@/lib/monitor';
import { connectTo } from '@/lib/ssh/connection-manager';
import { usePrivacy } from '@/lib/privacy';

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
  const [privateKey, setPrivateKey] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [fingerprint, setFingerprint] = useState(existing?.hostKeyFingerprint);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);

  // Prefill secrets when editing.
  useEffect(() => {
    if (!existing) return;
    let cancelled = false;
    loadSecret(existing.id).then((secret) => {
      if (cancelled || !secret) return;
      setPassword(secret.password ?? '');
      setPrivateKey(secret.privateKey ?? '');
      setPassphrase(secret.passphrase ?? '');
    });
    return () => {
      cancelled = true;
    };
  }, [existing?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const trimmedHost = host.trim();
  const isDemo = trimmedHost === 'demo';
  const portNum = Number(port);
  const portValid = Number.isInteger(portNum) && portNum > 0 && portNum < 65536;
  const hasSecret = authType === 'password' ? password.length > 0 : privateKey.trim().length > 0;
  const valid = trimmedHost.length > 0 && (isDemo || (portValid && username.trim() && hasSecret));

  const draft = (): NewServer => ({
    name: name.trim() || trimmedHost,
    host: trimmedHost,
    port: portValid ? portNum : 22,
    username: username.trim(),
    authType,
    hostKeyFingerprint: fingerprint,
  });

  const secret = (): SshSecret =>
    authType === 'password'
      ? { password }
      : { privateKey: privateKey.trim() + '\n', passphrase: passphrase || undefined };

  // One-off connection to validate the settings; closed right after.
  const onTest = async () => {
    setTesting(true);
    setTestResult(null);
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
        setTestResult({
          ok: true,
          text: `Подключено: ${privacy.host(metrics.hostname)} · ${metrics.platform}`,
        });
      } finally {
        await conn.disconnect().catch(() => {});
      }
    } catch (e) {
      setTestResult({ ok: false, text: e instanceof Error ? e.message : 'Ошибка подключения' });
    } finally {
      setTesting(false);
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
      setTestResult({ ok: false, text: e instanceof Error ? e.message : 'Не удалось сохранить' });
    } finally {
      setSaving(false);
    }
  };

  const input = (props: TextInputProps) => <Input {...props} />;

  return (
    <Screen>
      <Stack.Screen options={{ title: existing ? 'Изменить сервер' : 'Новый сервер' }} />
        <Field label="Название">
          {input({ value: name, onChangeText: setName, placeholder: 'Мой VPS', autoCapitalize: 'sentences' })}
        </Field>

        <Field label="Хост (IP или домен)" hint="Введите demo, чтобы получить тестовые данные">
          {input({ value: host, onChangeText: setHost, placeholder: '203.0.113.10', keyboardType: 'url' })}
        </Field>

        {!isDemo && (
          <>
            <View style={styles.row}>
              <View style={styles.flex}>
                <Field label="Пользователь">
                  {input({ value: username, onChangeText: setUsername, placeholder: 'root' })}
                </Field>
              </View>
              <View style={styles.portField}>
                <Field label="Порт">
                  {input({ value: port, onChangeText: setPort, keyboardType: 'number-pad' })}
                </Field>
              </View>
            </View>

            <View style={styles.switchRow}>
              <ThemedText type="smallBold">Вход по ключу</ThemedText>
              <Switch
                value={authType === 'key'}
                onValueChange={(v) => setAuthType(v ? 'key' : 'password')}
              />
            </View>

            {authType === 'password' ? (
              <Field label="Пароль" hint="Хранится в защищённом хранилище устройства">
                {input({ value: password, onChangeText: setPassword, secureTextEntry: true, placeholder: '••••••' })}
              </Field>
            ) : (
              <>
                <Field label="Приватный ключ" hint="OpenSSH / PEM, рекомендуется ed25519">
                  {input({
                    value: privateKey,
                    onChangeText: setPrivateKey,
                    multiline: true,
                    placeholder: '-----BEGIN OPENSSH PRIVATE KEY-----',
                    style: styles.keyInput,
                  })}
                </Field>
                <Field label="Passphrase" hint="Если ключ зашифрован">
                  {input({ value: passphrase, onChangeText: setPassphrase, secureTextEntry: true })}
                </Field>
              </>
            )}

            {fingerprint && (
              <ThemedView type="backgroundElement" style={styles.fingerprint}>
                <ThemedText type="smallBold">Отпечаток ключа хоста</ThemedText>
                <ThemedText type="code" selectable>
                  {fingerprint}
                </ThemedText>
                <Button
                  title="Сбросить отпечаток"
                  variant="secondary"
                  onPress={() => setFingerprint(undefined)}
                />
              </ThemedView>
            )}
          </>
        )}

        {testResult && (
          <ThemedText type="small" style={{ color: testResult.ok ? theme.success : theme.danger }}>
            {testResult.text}
          </ThemedText>
        )}

        <View style={styles.actions}>
          <Button
            title="Проверить подключение"
            variant="secondary"
            onPress={onTest}
            loading={testing}
            disabled={!valid}
          />
          <Button
            title={existing ? 'Сохранить' : 'Добавить'}
            onPress={onSave}
            loading={saving}
            disabled={!valid}
          />
        </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', gap: Spacing.two },
  flex: { flex: 1 },
  portField: { width: 96 },
  keyInput: { minHeight: 120, paddingTop: Spacing.two, fontSize: 12, textAlignVertical: 'top' },
  switchRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  fingerprint: { borderRadius: Spacing.three, padding: Spacing.three, gap: Spacing.two },
  actions: { gap: Spacing.two, marginTop: Spacing.two },
});
