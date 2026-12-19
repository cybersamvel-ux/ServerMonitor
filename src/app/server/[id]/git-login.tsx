import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Linking, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Chip, Input, notify } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import {
  DEFAULT_HOST,
  FORGE_NAME,
  forgeLogin,
  TOKEN_SCOPES,
  tokenUrl,
  validHost,
  type Forge,
} from '@/lib/git-forge';
import { tr } from '@/lib/i18n';
import { getServer } from '@/lib/servers';
import { useBusyState } from '@/lib/refresh-tracker';

/** Token login for gh / glab on the server. */
export default function GitLoginScreen() {
  const {
    id,
    forge: f,
    host: h,
  } = useLocalSearchParams<{ id: string; forge?: string; host?: string }>();
  const [forge, setForge] = useState<Forge>(f === 'gitlab' ? 'gitlab' : 'github');
  const [host, setHost] = useState(h || DEFAULT_HOST[forge]);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useBusyState(false, 'busy');

  const pick = (x: Forge) => {
    if (x === forge) return;
    setForge(x);
    setHost(DEFAULT_HOST[x]);
  };

  const login = async () => {
    const s = id ? getServer(id) : undefined;
    if (!s) return;
    setBusy(true);
    try {
      await forgeLogin(s, forge, host, token);
      setToken('');
      notify(
        tr('Готово', 'Done'),
        tr(`Вход в ${FORGE_NAME[forge]} выполнен`, `Logged in to ${FORGE_NAME[forge]}`),
      );
      router.back();
    } catch (e) {
      notify(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen>
      <Stack.Screen options={{ title: tr('Вход', 'Log in') }} />
      <ListSection
        footer={tr(
          `Нужен токен с правами ${TOKEN_SCOPES[forge]}. Он уходит на сервер через stdin и хранится только там, в настройках ${forge === 'github' ? 'gh' : 'glab и git'} пользователя root. Приложение его не сохраняет.`,
          `A token with ${TOKEN_SCOPES[forge]} scopes is needed. It goes to the server over stdin and is kept only there, in root’s ${forge === 'github' ? 'gh' : 'glab and git'} settings. The app does not keep it.`,
        )}>
        <View style={styles.pad}>
          <View style={styles.row}>
            {(['github', 'gitlab'] as Forge[]).map((x) => (
              <Chip key={x} label={FORGE_NAME[x]} active={forge === x} onPress={() => pick(x)} />
            ))}
          </View>
          <Input
            value={host}
            onChangeText={(v) =>
              setHost(
                v
                  .trim()
                  .toLowerCase()
                  .replace(/^https?:\/\//, '')
                  .replace(/\/.*$/, ''),
              )
            }
            autoCapitalize="none"
            autoCorrect={false}
            placeholder={tr(
              `Адрес: ${DEFAULT_HOST[forge]} или свой сервер`,
              `Host: ${DEFAULT_HOST[forge]} or a self-hosted one`,
            )}
          />
          <Chip
            label={tr('Создать токен в браузере', 'Create a token in the browser')}
            disabled={!validHost(host)}
            onPress={() => Linking.openURL(tokenUrl(forge, host)).catch(() => {})}
          />
          <Input
            value={token}
            onChangeText={setToken}
            placeholder={forge === 'github' ? 'ghp_… / github_pat_…' : 'glpat-…'}
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
          />
          <ThemedText type="small" themeColor="textSecondary">
            {tr(
              'Для своего сервера GitHub Enterprise или GitLab укажите его адрес без https://.',
              'For a self-hosted GitHub Enterprise or GitLab enter its address without https://.',
            )}
          </ThemedText>
          <Button
            title={tr('Войти', 'Log in')}
            loading={busy}
            disabled={busy || !token.trim() || !validHost(host)}
            onPress={login}
          />
        </View>
      </ListSection>
    </Screen>
  );
}

const styles = StyleSheet.create({
  pad: { padding: Spacing.three, gap: Spacing.two },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
});
