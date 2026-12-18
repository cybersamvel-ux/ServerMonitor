import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Input, notify } from '@/components/ui';
import {
  describeFirebaseResult,
  pickServiceAccount,
  setFirebaseKey,
  setPushRelay,
} from '@/lib/firebase-push';
import { tr } from '@/lib/i18n';
import { pushProvider } from '@/lib/notifications';
import { useBusyState } from '@/lib/refresh-tracker';

/**
 * Settings: how the servers deliver Firebase pushes. Shown only in builds
 * whose push provider is Firebase (app.json → extra.pushProvider = "fcm").
 */
export function FirebaseSection() {
  const [mode, setMode] = useState<'relay' | null>(null);
  const [url, setUrl] = useState('');
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useBusyState(false, 'FirebaseSection.busy');

  if (pushProvider !== 'fcm') return null;

  const run = async (work: () => ReturnType<typeof setFirebaseKey>) => {
    setBusy(true);
    try {
      notify(
        tr('Firebase на серверах', 'Firebase on servers'),
        describeFirebaseResult(await work()),
      );
      setMode(null);
    } catch (e) {
      notify(tr('Не получилось', 'Failed'), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const key = async () => {
    try {
      const picked = await pickServiceAccount();
      if (picked) await run(() => setFirebaseKey(picked.json));
    } catch (e) {
      notify(tr('Не тот файл', 'Wrong file'), e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <ListSection
      header={tr('Уведомления через Firebase', 'Notifications via Firebase')}
      footer={tr(
        'Серверы отправляют push в Firebase сами — по ключу сервисного аккаунта — или через ваш сервер (relay), тогда ключ остаётся только там. Нужен агент 0.3.2+.',
        'Servers send pushes to Firebase themselves, with a service-account key, or through your own server (relay), which then keeps the key. Needs agent 0.3.2+.',
      )}>
      <ListRow
        icon={{ ios: 'key.fill', android: 'key', web: 'key' }}
        iconColor="#FF9500"
        title={tr('Ключ сервисного аккаунта…', 'Service-account key…')}
        subtitle={tr(
          'JSON из консоли Firebase, на все серверы',
          'JSON from the Firebase console, to all servers',
        )}
        onPress={busy ? undefined : key}
        chevron
      />
      <ListRow
        icon={{ ios: 'arrow.triangle.branch', android: 'alt_route', web: 'alt_route' }}
        iconColor="#5856D6"
        title={tr('Через свой сервер (relay)…', 'Through your own server (relay)…')}
        onPress={busy ? undefined : () => setMode(mode === 'relay' ? null : 'relay')}
        chevron
      />
      {mode === 'relay' && (
        <View style={styles.pad}>
          <Input
            value={url}
            onChangeText={setUrl}
            placeholder="https://push.example.com/send"
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
          />
          <Input
            value={secret}
            onChangeText={setSecret}
            placeholder={tr('Секрет (от 16 символов)', 'Secret (16+ characters)')}
            autoCapitalize="none"
            autoCorrect={false}
            secureTextEntry
          />
          <Button
            title={
              busy
                ? tr('Настраиваю…', 'Setting up…')
                : tr('Применить на всех серверах', 'Apply to all servers')
            }
            disabled={busy || !url.startsWith('https://') || secret.length < 16}
            onPress={() => run(() => setPushRelay(url.trim(), secret))}
          />
        </View>
      )}
      <ListRow
        icon={{ ios: 'xmark.circle.fill', android: 'cancel', web: 'cancel' }}
        iconColor="#FF3B30"
        title={tr('Убрать ключ и relay с серверов', 'Remove key and relay from servers')}
        onPress={
          busy
            ? undefined
            : () =>
                run(async () => {
                  await setPushRelay(null);
                  return setFirebaseKey(null);
                })
        }
      />
    </ListSection>
  );
}

const styles = StyleSheet.create({
  pad: { padding: 12, gap: 10 },
});
