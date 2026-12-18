import { useState } from 'react';
import { ActivityIndicator, Platform, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Input, notify } from '@/components/ui';
import { locale, tr } from '@/lib/i18n';
import { showSheet } from '@/lib/action-sheet';
import { disableSync, enableSync, syncAvailable, syncNow, useSyncStatus } from '@/lib/sync';
import { useBusyState } from '@/lib/refresh-tracker';

/** Settings: keep servers in step across the user's iPhones/iPads through iCloud. */
export function SyncSection() {
  const st = useSyncStatus();
  const [open, setOpen] = useState(false);
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [busy, setBusy] = useBusyState(false, 'SyncSection.busy');

  if (Platform.OS !== 'ios') return null;

  const turnOn = async () => {
    if (pw.length < 8)
      return notify(
        tr('Короткий пароль', 'Password too short'),
        tr('Нужно хотя бы 8 символов.', 'Use at least 8 characters.'),
      );
    if (pw2 && pw !== pw2)
      return notify(
        tr('Пароли не совпадают', 'Passwords do not match'),
        tr('Введите один и тот же пароль дважды.', 'Enter the same password twice.'),
      );
    setBusy(true);
    try {
      const r = await enableSync(pw);
      setOpen(false);
      setPw('');
      setPw2('');
      notify(
        tr('Синхронизация включена', 'Sync is on'),
        r.existing
          ? tr(
              'Серверы с других устройств добавлены сюда, а здешние — туда.',
              'Servers from your other devices were added here, and these were added there.',
            )
          : tr(
              'Включите синхронизацию с этим же паролем на других iPhone и iPad.',
              'Turn on sync with the same password on your other iPhones and iPads.',
            ),
      );
    } catch (e) {
      notify(tr('Не получилось', 'Could not turn on'), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const turnOff = () =>
    showSheet(
      tr('Выключить синхронизацию?', 'Turn off sync?'),
      tr('Серверы на этом устройстве останутся.', 'Servers on this device stay.'),
      [
        {
          text: tr('Выключить на этом устройстве', 'Turn off on this device'),
          run: () => disableSync(false),
        },
        {
          text: tr('Выключить и удалить копию из iCloud', 'Turn off and delete the iCloud copy'),
          destructive: true,
          run: () => disableSync(true),
        },
      ],
    );

  const last = st.lastSync
    ? new Date(st.lastSync).toLocaleString(locale, {
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
      })
    : null;

  return (
    <ListSection
      header={tr('Синхронизация через iCloud', 'iCloud sync')}
      footer={tr(
        'Серверы, пароли и ключи, заметки, группы и команды — на всех ваших iPhone и iPad с этим Apple ID. Данные шифруются паролем синхронизации до отправки (AES-256): Apple видит только шифр. Пароль нужно ввести на каждом устройстве; восстановить его нельзя.',
        'Servers, passwords and keys, notes, groups and commands — on every iPhone and iPad with this Apple ID. Data is encrypted with your sync password before it leaves the device (AES-256); Apple only sees ciphertext. Enter the password on each device; it cannot be recovered.',
      )}>
      {st.enabled ? (
        <>
          <ListRow
            icon={{ ios: 'icloud.fill', android: 'cloud', web: 'cloud' }}
            iconColor="#0A84FF"
            title={tr('Синхронизировать сейчас', 'Sync now')}
            subtitle={
              st.error
                ? st.error
                : last
                  ? tr(`Последняя: ${last}`, `Last: ${last}`)
                  : tr('Ещё не было', 'Not yet')
            }
            onPress={st.busy ? undefined : () => syncNow()}
            right={st.busy ? <ActivityIndicator /> : undefined}
          />
          <ListRow
            icon={{ ios: 'icloud.slash.fill', android: 'cloud_off', web: 'cloud_off' }}
            iconColor="#FF3B30"
            title={tr('Выключить', 'Turn off')}
            onPress={turnOff}
          />
        </>
      ) : (
        <>
          <ListRow
            icon={{ ios: 'icloud.fill', android: 'cloud', web: 'cloud' }}
            iconColor="#0A84FF"
            title={tr('Включить синхронизацию', 'Turn on sync')}
            subtitle={
              syncAvailable()
                ? undefined
                : tr(
                    'Нужен вход в iCloud и новая сборка приложения',
                    'Needs iCloud sign-in and a new app build',
                  )
            }
            onPress={busy ? undefined : () => setOpen((o) => !o)}
            chevron
          />
          {open && (
            <View style={styles.pad}>
              <Input
                value={pw}
                onChangeText={setPw}
                placeholder={tr(
                  'Пароль синхронизации (от 8 символов)',
                  'Sync password (8+ characters)',
                )}
                secureTextEntry
              />
              <Input
                value={pw2}
                onChangeText={setPw2}
                placeholder={tr(
                  'Ещё раз (на втором устройстве можно пропустить)',
                  'Again (optional on your second device)',
                )}
                secureTextEntry
              />
              <Button
                title={busy ? tr('Шифрую…', 'Encrypting…') : tr('Включить', 'Turn on')}
                disabled={busy || !pw}
                onPress={turnOn}
              />
            </View>
          )}
        </>
      )}
    </ListSection>
  );
}

const styles = StyleSheet.create({
  pad: { padding: 12, gap: 10 },
});
