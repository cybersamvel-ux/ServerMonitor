import * as Clipboard from 'expo-clipboard';
import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';
import { router } from 'expo-router';
import { useMemo, useState } from 'react';
import { ActivityIndicator, Platform, ScrollView, StyleSheet, Switch, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { SegmentedControl } from '@/components/segmented-control';
import { ThemedText } from '@/components/themed-text';
import { Field, Input } from '@/components/ui';
import { MaxContentWidth, Spacing } from '@/constants/theme';
import { useHeaderInset } from '@/components/screen';
import { useTheme } from '@/hooks/use-theme';
import { switchManyToDeviceKey } from '@/lib/device-key';
import { pl, tr } from '@/lib/i18n';
import { installAgent } from '@/lib/agent';
import { parseServerList, withoutDuplicates } from '@/lib/import-servers';
import { saveSecret } from '@/lib/secrets';
import { addServer, getServer, useServers, type Server } from '@/lib/servers';
import { exec } from '@/lib/ssh/connection-manager';
import { eachLimited } from '@/lib/updates';

type Auth = 'password' | 'phone';
type Check = { state: 'wait' | 'ok' | 'fail'; message?: string };

const EXAMPLE = `192.0.2.10 root password
192.0.2.11 admin password
192.0.2.12:2222 user password`;

/** Many servers at once: pasted list, CSV or ~/.ssh/config; then a connection check. */
export default function ImportServersScreen() {
  const inset = useHeaderInset();
  const theme = useTheme();
  const { servers } = useServers();
  const [text, setText] = useState('');
  const [defaultUser, setDefaultUser] = useState('root');
  const [auth, setAuth] = useState<Auth>('password');
  const [password, setPassword] = useState('');
  const [group, setGroup] = useState('');
  const [toPhoneKey, setToPhoneKey] = useState(true);
  const [busy, setBusy] = useState(false);
  const [added, setAdded] = useState<Server[] | null>(null);
  const [checks, setChecks] = useState<Record<string, Check>>({});
  const [keyNote, setKeyNote] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);
  const [agentNote, setAgentNote] = useState<string | null>(null);

  const parsed = useMemo(
    () => parseServerList(text, defaultUser.trim() || 'root'),
    [text, defaultUser],
  );
  const { fresh, dup } = useMemo(() => withoutDuplicates(parsed.rows, servers), [parsed, servers]);
  const missingPw = auth === 'password' && !password ? fresh.filter((r) => !r.password).length : 0;

  const pickFile = async () => {
    const res = await DocumentPicker.getDocumentAsync({
      copyToCacheDirectory: true,
      multiple: false,
    });
    if (res.canceled || !res.assets?.[0]) return;
    setText(await new File(res.assets[0].uri).text());
  };

  const runImport = async () => {
    setBusy(true);
    const list: Server[] = [];
    for (const r of fresh) {
      const pw = r.password || password || undefined;
      const s = addServer({
        name: r.name,
        host: r.host,
        port: r.port,
        username: r.username,
        authType: auth === 'phone' ? 'key' : 'password',
        group: group.trim() || r.group,
        tags: r.tags,
      });
      await saveSecret(
        s.id,
        auth === 'phone' ? { deviceKey: true, password: pw } : { password: pw },
      );
      list.push(s);
    }
    setAdded(list);
    setChecks(Object.fromEntries(list.map((s) => [s.id, { state: 'wait' } as Check])));
    const ok: Server[] = [];
    await eachLimited(
      list,
      async (s) => {
        try {
          await exec(getServer(s.id) ?? s, 'true');
          ok.push(s);
          setChecks((c) => ({ ...c, [s.id]: { state: 'ok' } }));
        } catch (e) {
          setChecks((c) => ({
            ...c,
            [s.id]: { state: 'fail', message: e instanceof Error ? e.message : String(e) },
          }));
        }
      },
      4,
    );
    if (auth === 'password' && toPhoneKey && ok.length) {
      setKeyNote(tr('Перевожу на ключ телефона…', 'Switching to the phone key…'));
      const res = await switchManyToDeviceKey(ok.map((s) => getServer(s.id) ?? s));
      const bad = res.filter((r) => !r.ok).length;
      setKeyNote(
        bad
          ? tr(
              `Ключ телефона: ${res.length - bad} готово, ${bad} — остался вход по паролю`,
              `Phone key: ${res.length - bad} done, ${bad} still use the password`,
            )
          : tr(
              'Все проверенные серверы входят по ключу телефона',
              'All checked servers now use the phone key',
            ),
      );
    }
    setBusy(false);
  };

  const okIds = Object.entries(checks)
    .filter(([, c]) => c.state === 'ok')
    .map(([id]) => id);
  const installAgents = async () => {
    setInstalling(true);
    let good = 0;
    await eachLimited(
      okIds,
      async (id) => {
        const s = getServer(id);
        if (!s) return;
        try {
          await installAgent(s);
          good++;
        } catch {
          // shown by the count below
        }
      },
      4,
    );
    setInstalling(false);
    setAgentNote(
      tr(
        `Агент установлен: ${good} из ${okIds.length}`,
        `Agent installed: ${good} of ${okIds.length}`,
      ),
    );
  };

  if (added) {
    const done = Object.values(checks).filter((c) => c.state !== 'wait').length;
    const failed = Object.values(checks).filter((c) => c.state === 'fail').length;
    return (
      <ScrollView
        style={{ backgroundColor: theme.background }}
        contentContainerStyle={[styles.content, inset.padTop ? { paddingTop: inset.padTop } : null]}
        {...inset.scrollProps}>
        <ListSection
          header={tr(`Добавлено: ${added.length}`, `Added: ${added.length}`)}
          footer={
            busy
              ? tr(
                  `Проверяю подключение: ${done} из ${added.length}`,
                  `Checking: ${done} of ${added.length}`,
                )
              : failed
                ? tr(
                    'Серверы без связи остались в списке: откройте их и поправьте адрес или пароль.',
                    'Servers that failed stay in the list: open them to fix the address or password.',
                  )
                : tr('Все серверы на связи.', 'All servers are reachable.')
          }>
          {added.map((s) => {
            const c = checks[s.id];
            return (
              <ListRow
                key={s.id}
                icon={
                  c?.state === 'ok'
                    ? { ios: 'checkmark.circle.fill', android: 'check_circle', web: 'check_circle' }
                    : c?.state === 'fail'
                      ? { ios: 'xmark.octagon.fill', android: 'error', web: 'error' }
                      : { ios: 'clock', android: 'schedule', web: 'schedule' }
                }
                iconColor={
                  c?.state === 'ok'
                    ? theme.success
                    : c?.state === 'fail'
                      ? theme.danger
                      : theme.textSecondary
                }
                title={s.name}
                subtitle={c?.state === 'fail' ? c.message : `${s.username}@${s.host}:${s.port}`}
                right={c?.state === 'wait' ? <ActivityIndicator /> : undefined}
                chevron
                onPress={() => router.push(`/server/${s.id}`)}
              />
            );
          })}
        </ListSection>
        {keyNote && <ThemedText style={{ color: theme.textSecondary }}>{keyNote}</ThemedText>}
        {!busy && okIds.length > 0 && (
          <Button
            title={
              agentNote ??
              tr(
                `Установить агент на ${okIds.length} ${pl(okIds.length, 'сервер', 'сервера', 'серверов', 'server', 'servers')}`,
                `Install the agent on ${okIds.length} ${pl(okIds.length, 'сервер', 'сервера', 'серверов', 'server', 'servers')}`,
              )
            }
            variant="secondary"
            loading={installing}
            disabled={installing || agentNote != null}
            onPress={installAgents}
          />
        )}
        <Button
          title={tr('Готово', 'Done')}
          disabled={busy}
          onPress={() => router.dismissTo('/')}
        />
      </ScrollView>
    );
  }

  return (
    <ScrollView
      style={{ backgroundColor: theme.background }}
      contentContainerStyle={[styles.content, inset.padTop ? { paddingTop: inset.padTop } : null]}
      {...inset.scrollProps}
      keyboardShouldPersistTaps="handled">
      <ThemedText style={{ color: theme.textSecondary }}>
        {tr(
          'По серверу в строке: IP, логин, пароль. Порт — через двоеточие после IP.',
          'One server per line: IP, login, password. Add a port after the IP with a colon.',
        )}
      </ThemedText>
      <Input
        multiline
        value={text}
        onChangeText={setText}
        placeholder={EXAMPLE}
        style={[
          styles.text,
          { fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }) },
        ]}
        textAlignVertical="top"
      />
      <View style={styles.row}>
        <View style={styles.flex}>
          <Button
            title={tr('Из буфера', 'Paste')}
            variant="secondary"
            onPress={async () => setText(await Clipboard.getStringAsync())}
          />
        </View>
        <View style={styles.flex}>
          <Button title={tr('Из файла', 'From file')} variant="secondary" onPress={pickFile} />
        </View>
      </View>

      <Field label={tr('Логин по умолчанию', 'Default login')}>
        <Input value={defaultUser} onChangeText={setDefaultUser} placeholder="root" />
      </Field>
      <Field label={tr('Вход', 'Login')}>
        <SegmentedControl
          value={auth}
          onChange={setAuth}
          options={[
            { value: 'password', label: tr('Пароль', 'Password') },
            { value: 'phone', label: tr('Ключ телефона', 'Phone key') },
          ]}
        />
      </Field>
      <Field
        label={
          auth === 'password'
            ? tr('Пароль по умолчанию', 'Default password')
            : tr('Пароль для sudo', 'Password for sudo')
        }
        hint={tr('Для строк, где пароль не указан.', 'For lines without a password.')}>
        <Input value={password} onChangeText={setPassword} secureTextEntry placeholder="••••••" />
      </Field>
      {auth === 'password' && (
        <View style={styles.switchRow}>
          <ThemedText style={styles.flex}>
            {tr(
              'После проверки перевести на ключ телефона',
              'Switch to the phone key after the check',
            )}
          </ThemedText>
          <Switch value={toPhoneKey} onValueChange={setToPhoneKey} />
        </View>
      )}
      <Field label={tr('Группа (необязательно)', 'Group (optional)')}>
        <Input
          value={group}
          onChangeText={setGroup}
          placeholder={tr('Например, Клиент', 'For example, Client')}
        />
      </Field>

      {(fresh.length > 0 || parsed.errors.length > 0 || dup.length > 0) && (
        <ListSection
          header={tr(`Будет добавлено: ${fresh.length}`, `To add: ${fresh.length}`)}
          footer={[
            dup.length
              ? tr(`Уже в приложении: ${dup.length}`, `Already in the app: ${dup.length}`)
              : '',
            parsed.errors.length
              ? tr(
                  `Не понял строки: ${parsed.errors.map((e) => e.line).join(', ')}`,
                  `Couldn’t read lines: ${parsed.errors.map((e) => e.line).join(', ')}`,
                )
              : '',
            missingPw
              ? tr(
                  `Без пароля: ${missingPw} — укажите общий`,
                  `No password: ${missingPw} — set a shared one`,
                )
              : '',
          ]
            .filter(Boolean)
            .join('\n')}>
          {fresh.slice(0, 50).map((r) => (
            <ListRow
              key={`${r.line}-${r.host}`}
              icon={{ ios: 'server.rack', android: 'dns', web: 'dns' }}
              iconColor="#0A84FF"
              title={r.name}
              subtitle={[
                `${r.username}@${r.host}:${r.port}`,
                r.password
                  ? tr('пароль из списка', 'password from the list')
                  : password
                    ? tr('общий пароль', 'shared password')
                    : auth === 'password'
                      ? tr('нет пароля', 'no password')
                      : '',
                group.trim() || r.group,
              ]
                .filter(Boolean)
                .join(' · ')}
            />
          ))}
        </ListSection>
      )}
      <Button
        title={tr(`Добавить и проверить (${fresh.length})`, `Add and check (${fresh.length})`)}
        disabled={!fresh.length || missingPw > 0 || busy}
        loading={busy}
        onPress={runImport}
      />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: {
    padding: Spacing.three,
    gap: Spacing.three,
    paddingBottom: 60,
    width: '100%',
    maxWidth: MaxContentWidth,
    alignSelf: 'center',
  },
  text: { minHeight: 160, fontSize: 13 },
  row: { flexDirection: 'row', gap: Spacing.two },
  flex: { flex: 1 },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
});
