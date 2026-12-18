import { tr, pl } from '@/lib/i18n';
import { useState } from 'react';
import { ActivityIndicator, StyleSheet, Switch, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Input, notify } from '@/components/ui';
import { exportServers, importServers, pickExportFile } from '@/lib/transfer';
import type { Sealed } from '@/lib/transfer-crypto';
import { useBusyState } from '@/lib/refresh-tracker';

/** Settings: export every server to a password-encrypted file and back. */
export function TransferSection() {
  const [mode, setMode] = useState<'export' | 'import' | null>(null);
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [withKey, setWithKey] = useState(true);
  const [file, setFile] = useState<Sealed | null>(null);
  const [busy, setBusy] = useBusyState(false, 'TransferSection.busy');

  const reset = () => {
    setMode(null);
    setPw('');
    setPw2('');
    setFile(null);
  };

  const doExport = async () => {
    if (pw.length < 8)
      return notify(
        tr('Короткий пароль', 'Password too short'),
        tr('Нужно хотя бы 8 символов.', 'At least 8 characters are needed.'),
      );
    if (pw !== pw2)
      return notify(
        tr('Пароли не совпадают', "Passwords don't match"),
        tr('Введите один и тот же пароль дважды.', 'Enter the same password twice.'),
      );
    setBusy(true);
    try {
      const n = await exportServers(pw, withKey);
      reset();
      notify(
        tr('Файл готов', 'File ready'),
        tr(
          `${n} ${pl(n, 'сервер', 'сервера', 'серверов', 'server', 'servers')} с паролями и ключами. Без пароля файл не открыть — и восстановить пароль нельзя.`,
          `${n} ${pl(n, 'сервер', 'сервера', 'серверов', 'server', 'servers')} with passwords and keys. The file can't be opened without the password, and the password can't be recovered.`,
        ),
      );
    } catch (e) {
      notify(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const choose = async () => {
    try {
      const f = await pickExportFile();
      if (!f) return;
      setFile(f);
      setMode('import');
    } catch (e) {
      notify(tr('Не тот файл', 'Wrong file'), e instanceof Error ? e.message : String(e));
    }
  };

  const doImport = async () => {
    if (!file) return;
    setBusy(true);
    try {
      const r = await importServers(file, pw);
      reset();
      notify(
        tr('Импорт', 'Import'),
        [
          tr(
            `Добавлено: ${r.added} ${pl(r.added, 'сервер', 'сервера', 'серверов', 'server', 'servers')}.`,
            `Added: ${r.added} ${pl(r.added, 'сервер', 'сервера', 'серверов', 'server', 'servers')}.`,
          ),
          r.skipped ? tr(`Уже были: ${r.skipped}.`, `Already present: ${r.skipped}.`) : '',
          r.snippets ? tr(`Команд: ${r.snippets}.`, `Commands: ${r.snippets}.`) : '',
          r.deviceKey
            ? tr(
                'Ключ SSH с прежнего телефона перенесён.',
                "The previous phone's SSH key was moved.",
              )
            : '',
        ]
          .filter(Boolean)
          .join(' '),
      );
    } catch (e) {
      notify(tr('Не открылось', "Couldn't open"), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ListSection
      header={tr('Перенос на другой телефон', 'Move to another phone')}
      footer={tr(
        'Файл зашифрован вашим паролем (AES-256): серверы, пароли и ключи, заметки, группы и команды. Отправьте его себе и откройте на новом телефоне. При импорте уже добавленные серверы пропускаются.',
        'The file is encrypted with your password (AES-256): servers, passwords and keys, notes, groups and commands. Send it to yourself and open it on the new phone. Servers that are already added are skipped on import.',
      )}>
      <ListRow
        icon={{ ios: 'square.and.arrow.up.fill', android: 'upload', web: 'upload' }}
        iconColor="#0A84FF"
        title={tr('Экспортировать в файл', 'Export to file')}
        onPress={
          busy
            ? undefined
            : () => {
                const opening = mode !== 'export';
                reset();
                if (opening) setMode('export');
              }
        }
        chevron
      />
      {mode === 'export' && (
        <View style={styles.pad}>
          <Input
            value={pw}
            onChangeText={setPw}
            placeholder={tr('Пароль для файла (от 8 символов)', 'File password (8+ characters)')}
            secureTextEntry
          />
          <Input
            value={pw2}
            onChangeText={setPw2}
            placeholder={tr('Ещё раз', 'Repeat')}
            secureTextEntry
          />
          <View style={styles.switchRow}>
            <ListRow
              icon={{ ios: 'key.fill', android: 'key', web: 'key' }}
              iconColor="#FF9500"
              title={tr('С ключом этого телефона', "Include this phone's key")}
              subtitle={tr(
                'чтобы входить по нему и с нового телефона',
                'to log in with it from the new phone too',
              )}
              right={<Switch value={withKey} onValueChange={setWithKey} />}
            />
          </View>
          <Button
            title={busy ? tr('Шифрую…', 'Encrypting…') : tr('Создать файл', 'Create file')}
            disabled={busy}
            onPress={doExport}
          />
        </View>
      )}
      <ListRow
        icon={{ ios: 'square.and.arrow.down.fill', android: 'download', web: 'download' }}
        iconColor="#34C759"
        title={tr('Импортировать из файла', 'Import from file')}
        onPress={busy ? undefined : choose}
        right={busy && mode === 'import' ? <ActivityIndicator /> : undefined}
        chevron
      />
      {mode === 'import' && file && (
        <View style={styles.pad}>
          <Input
            value={pw}
            onChangeText={setPw}
            placeholder={tr('Пароль от файла', 'File password')}
            secureTextEntry
          />
          <Button
            title={busy ? tr('Расшифровываю…', 'Decrypting…') : tr('Импортировать', 'Import')}
            disabled={busy || !pw}
            onPress={doImport}
          />
        </View>
      )}
    </ListSection>
  );
}

const styles = StyleSheet.create({
  pad: { padding: 12, gap: 10 },
  switchRow: { marginHorizontal: -12 },
});
