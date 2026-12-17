import { useState } from 'react';
import { ActivityIndicator, StyleSheet, Switch, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Input, notify } from '@/components/ui';
import { plural } from '@/lib/format';
import { exportServers, importServers, pickExportFile } from '@/lib/transfer';
import type { Sealed } from '@/lib/transfer-crypto';

/** Settings: export every server to a password-encrypted file and back. */
export function TransferSection() {
  const [mode, setMode] = useState<'export' | 'import' | null>(null);
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [withKey, setWithKey] = useState(true);
  const [file, setFile] = useState<Sealed | null>(null);
  const [busy, setBusy] = useState(false);

  const reset = () => {
    setMode(null);
    setPw('');
    setPw2('');
    setFile(null);
  };

  const doExport = async () => {
    if (pw.length < 8) return notify('Короткий пароль', 'Нужно хотя бы 8 символов.');
    if (pw !== pw2) return notify('Пароли не совпадают', 'Введите один и тот же пароль дважды.');
    setBusy(true);
    try {
      const n = await exportServers(pw, withKey);
      reset();
      notify(
        'Файл готов',
        `${n} ${plural(n, 'сервер', 'сервера', 'серверов')} с паролями и ключами. Без пароля файл не открыть — и восстановить пароль нельзя.`,
      );
    } catch (e) {
      notify('Не получилось', e instanceof Error ? e.message : String(e));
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
      notify('Не тот файл', e instanceof Error ? e.message : String(e));
    }
  };

  const doImport = async () => {
    if (!file) return;
    setBusy(true);
    try {
      const r = await importServers(file, pw);
      reset();
      notify(
        'Импорт',
        [
          `Добавлено: ${r.added} ${plural(r.added, 'сервер', 'сервера', 'серверов')}.`,
          r.skipped ? `Уже были: ${r.skipped}.` : '',
          r.snippets ? `Команд: ${r.snippets}.` : '',
          r.deviceKey ? 'Ключ SSH с прежнего телефона перенесён.' : '',
        ]
          .filter(Boolean)
          .join(' '),
      );
    } catch (e) {
      notify('Не открылось', e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ListSection
      header="Перенос на другой телефон"
      footer="Файл зашифрован вашим паролем (AES-256): серверы, пароли и ключи, заметки, группы и команды. Отправьте его себе и откройте на новом телефоне. При импорте уже добавленные серверы пропускаются.">
      <ListRow
        icon={{ ios: 'square.and.arrow.up.fill', android: 'upload', web: 'upload' }}
        iconColor="#0A84FF"
        title="Экспортировать в файл"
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
            placeholder="Пароль для файла (от 8 символов)"
            secureTextEntry
          />
          <Input value={pw2} onChangeText={setPw2} placeholder="Ещё раз" secureTextEntry />
          <View style={styles.switchRow}>
            <ListRow
              icon={{ ios: 'key.fill', android: 'key', web: 'key' }}
              iconColor="#FF9500"
              title="С ключом этого телефона"
              subtitle="чтобы входить по нему и с нового телефона"
              right={<Switch value={withKey} onValueChange={setWithKey} />}
            />
          </View>
          <Button title={busy ? 'Шифрую…' : 'Создать файл'} disabled={busy} onPress={doExport} />
        </View>
      )}
      <ListRow
        icon={{ ios: 'square.and.arrow.down.fill', android: 'download', web: 'download' }}
        iconColor="#34C759"
        title="Импортировать из файла"
        onPress={busy ? undefined : choose}
        right={busy && mode === 'import' ? <ActivityIndicator /> : undefined}
        chevron
      />
      {mode === 'import' && file && (
        <View style={styles.pad}>
          <Input value={pw} onChangeText={setPw} placeholder="Пароль от файла" secureTextEntry />
          <Button
            title={busy ? 'Расшифровываю…' : 'Импортировать'}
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
