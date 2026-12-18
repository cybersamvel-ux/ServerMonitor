import * as Clipboard from 'expo-clipboard';
import { Stack, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { confirmAction, ErrorText, Input, notify } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { Spacing } from '@/constants/theme';
import { tr } from '@/lib/i18n';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import {
  addAdmin,
  detailsCommand,
  parseDetails,
  resetPassword,
  validEmail,
  validLogin,
  type WpUser,
} from '@/lib/wp';
import { useBusyState } from '@/lib/refresh-tracker';

/** Shows a generated password once, with a copy button. */
function showPassword(login: string, pass: string) {
  Alert.alert(
    tr(`Пароль для ${login}`, `Password for ${login}`),
    `${pass}\n\n${tr('Он показывается один раз — сохраните его.', 'It is shown only once — save it.')}`,
    [
      { text: tr('Скопировать', 'Copy'), onPress: () => void Clipboard.setStringAsync(pass) },
      { text: 'OK' },
    ],
  );
}

/** Users of a site: roles, new password, a new administrator. */
export default function WpUsersScreen() {
  const { id, path } = useLocalSearchParams<{ id: string; path: string }>();
  const q = useShellQuery(id, path ? detailsCommand(path) : null, (r) => parseDetails(r.stdout), {
    root: true,
  });
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');
  const [adding, setAdding] = useState(false);
  const [login, setLogin] = useState('');
  const [email, setEmail] = useState('');

  const reset = async (u: WpUser) => {
    const s = getServer(id);
    if (!s) return;
    if (
      !(await confirmAction(
        tr(`Новый пароль для ${u.login}?`, `New password for ${u.login}?`),
        tr(
          'Старый перестанет работать, сессии пользователя закроются.',
          'The old one stops working and the user is logged out.',
        ),
        tr('Сменить', 'Change'),
        false,
      ))
    )
      return;
    setBusy(String(u.id));
    try {
      showPassword(u.login, await resetPassword(s, path, u));
    } catch (e) {
      notify(tr('Не получилось', 'Failed'), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const add = async () => {
    const s = getServer(id);
    if (!s) return;
    setBusy('add');
    try {
      const pass = await addAdmin(s, path, login.trim(), email.trim());
      setAdding(false);
      showPassword(login.trim(), pass);
      setLogin('');
      setEmail('');
      q.refresh();
    } catch (e) {
      notify(tr('Не получилось', 'Failed'), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const users = [...(q.data?.users ?? [])].sort(
    (a, b) =>
      Number(b.roles.includes('administrator')) - Number(a.roles.includes('administrator')) ||
      a.login.localeCompare(b.login),
  );

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <Stack.Screen options={{ title: tr('Пользователи', 'Users') }} />
      {q.loading && !q.data && <ScreenSkeleton sections={[4]} />}
      <ErrorText error={q.error} />
      {q.data && (
        <ListSection
          header={`${users.length}`}
          footer={tr(
            'Нажмите на пользователя, чтобы задать новый пароль.',
            'Tap a user to set a new password.',
          )}>
          {users.slice(0, 200).map((u) => (
            <ListRow
              key={u.id}
              icon={
                u.roles.includes('administrator')
                  ? {
                      ios: 'person.badge.key.fill',
                      android: 'admin_panel_settings',
                      web: 'admin_panel_settings',
                    }
                  : { ios: 'person.fill', android: 'person', web: 'person' }
              }
              iconColor={u.roles.includes('administrator') ? '#FF9500' : '#8E8E93'}
              title={u.login}
              subtitle={[u.roles, u.email, u.registered.slice(0, 10)].filter(Boolean).join(' · ')}
              onPress={busy ? undefined : () => reset(u)}
              right={busy === String(u.id) ? <ActivityIndicator /> : undefined}
            />
          ))}
        </ListSection>
      )}

      {q.data &&
        (adding ? (
          <ListSection header={tr('Новый администратор', 'New administrator')}>
            <View style={styles.form}>
              <Input value={login} onChangeText={setLogin} placeholder={tr('Логин', 'Login')} />
              <Input
                value={email}
                onChangeText={setEmail}
                placeholder="Email"
                keyboardType="email-address"
              />
              <View style={styles.buttons}>
                <Button
                  title={tr('Отмена', 'Cancel')}
                  variant="secondary"
                  onPress={() => setAdding(false)}
                />
                <Button
                  title={tr('Создать', 'Create')}
                  loading={busy === 'add'}
                  disabled={!validLogin(login.trim()) || !validEmail(email.trim())}
                  onPress={add}
                />
              </View>
            </View>
          </ListSection>
        ) : (
          <Button
            title={tr('Добавить администратора', 'Add an administrator')}
            variant="secondary"
            onPress={() => setAdding(true)}
          />
        ))}
    </Screen>
  );
}

const styles = StyleSheet.create({
  form: { padding: Spacing.three, gap: Spacing.two },
  buttons: { flexDirection: 'row', gap: Spacing.two, justifyContent: 'flex-end' },
});
