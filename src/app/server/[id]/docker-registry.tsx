import { Stack, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { Chip, confirmAction, ErrorText, Input, notify } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { Spacing } from '@/constants/theme';
import {
  loginsCommand,
  parseLogins,
  REGISTRIES,
  registryLogin,
  registryLogout,
} from '@/lib/docker-run';
import { tr } from '@/lib/i18n';
import { getServer } from '@/lib/servers';
import { useServerPlatform } from '@/lib/platform';
import { useShellQuery } from '@/lib/shell-query';
import { useBusyState } from '@/lib/refresh-tracker';

const parse = (r: { stdout: string }) => parseLogins(r.stdout);

/**
 * Docker Hub and other registries: `docker login` on the server (as root),
 * so private images pull. The password goes over stdin and stays only in
 * Docker's config on the server; the app doesn't keep it.
 */
export default function DockerRegistryScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const platform = useServerPlatform(id);
  const q = useShellQuery(id, loginsCommand(platform), parse, { root: true });
  const [registry, setRegistry] = useState('docker.io');
  const [user, setUser] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');

  const login = async () => {
    const s = id ? getServer(id) : undefined;
    if (!s) return;
    setBusy('login');
    try {
      await registryLogin(s, registry, user, password);
      setPassword('');
      q.refresh();
      notify(tr('Готово', 'Done'), tr(`Вход в ${registry} выполнен`, `Logged in to ${registry}`));
    } catch (e) {
      notify(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const logout = async (reg: string) => {
    const s = id ? getServer(id) : undefined;
    if (!s) return;
    if (
      !(await confirmAction(
        tr('Выйти?', 'Log out?'),
        tr(
          `Сервер забудет логин для ${reg}. Приватные образы оттуда перестанут скачиваться.`,
          `The server forgets the login for ${reg}. Private images from there will stop pulling.`,
        ),
        tr('Выйти', 'Log out'),
      ))
    )
      return;
    setBusy(reg);
    try {
      await registryLogout(s, reg);
      q.refresh();
    } catch (e) {
      notify(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const label = (h: string) => REGISTRIES.find((r) => r.host === h)?.label ?? h;

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <Stack.Screen options={{ title: tr('Реестры образов', 'Image registries') }} />
      <ErrorText error={q.error} />
      {q.loading && !q.data && <ScreenSkeleton sections={[3]} />}
      {q.data && (
        <ListSection
          header={tr('Вход выполнен', 'Logged in')}
          footer={
            q.data.length
              ? undefined
              : tr(
                  'Нет входов — публичные образы скачиваются и так. Docker Hub без входа ограничивает число скачиваний.',
                  'No logins — public images pull anyway. Docker Hub limits anonymous pulls.',
                )
          }>
          {q.data.length === 0 ? (
            <ListRow
              icon={{
                ios: 'person.crop.circle.badge.questionmark',
                android: 'person_off',
                web: 'person_off',
              }}
              iconColor="#8E8E93"
              title={tr('Никуда', 'Nowhere')}
            />
          ) : (
            q.data.map((h) => (
              <ListRow
                key={h}
                icon={{ ios: 'checkmark.seal.fill', android: 'verified', web: 'verified' }}
                iconColor="#34C759"
                title={label(h)}
                subtitle={h}
                right={
                  busy === h ? (
                    <ActivityIndicator />
                  ) : (
                    <Chip label={tr('Выйти', 'Log out')} tone="danger" onPress={() => logout(h)} />
                  )
                }
              />
            ))
          )}
        </ListSection>
      )}

      <ListSection
        header={tr('Войти', 'Log in')}
        footer={tr(
          'Вместо пароля лучше токен: Docker Hub — Account settings → Personal access tokens (только чтение), GitHub — токен с read:packages. Пароль идёт на сервер через stdin и хранится только в настройках Docker на сервере.',
          'Use a token instead of a password: Docker Hub — Account settings → Personal access tokens (read-only), GitHub — a token with read:packages. The password goes to the server over stdin and is kept only in Docker’s config there.',
        )}>
        <View style={styles.pad}>
          <View style={styles.wrap}>
            {REGISTRIES.map((r) => (
              <Chip
                key={r.host}
                label={r.label}
                active={registry === r.host}
                onPress={() => setRegistry(r.host)}
              />
            ))}
          </View>
          <Input
            value={registry}
            onChangeText={(v) => setRegistry(v.trim())}
            placeholder={tr(
              'Адрес реестра, напр. registry.example.com',
              'Registry, e.g. registry.example.com',
            )}
          />
          <Input
            value={user}
            onChangeText={setUser}
            placeholder={tr('Логин', 'Username')}
            textContentType="username"
          />
          <Input
            value={password}
            onChangeText={setPassword}
            placeholder={tr('Пароль или токен', 'Password or token')}
            secureTextEntry
            textContentType="password"
          />
          <Button
            title={tr('Войти', 'Log in')}
            loading={busy === 'login'}
            disabled={!!busy || !user.trim() || !password}
            onPress={login}
          />
        </View>
      </ListSection>
    </Screen>
  );
}

const styles = StyleSheet.create({
  pad: { padding: Spacing.three, gap: Spacing.two },
  wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
});
