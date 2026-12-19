import * as Haptics from 'expo-haptics';
import { useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ScreenSkeleton } from '@/components/skeleton';
import { ThemedText } from '@/components/themed-text';
import { Card, confirmAction, ErrorText, Input, notify } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { MY_ADDRESS_COMMAND, parseMyAddress } from '@/lib/blocked';
import { parseStatus, statusCommand, validIp } from '@/lib/fail2ban';
import { pl, tr } from '@/lib/i18n';
import { inSubnet } from '@/lib/ip';
import { agoText, loginsCommand, parseLogins } from '@/lib/logins';
import { useNow } from '@/lib/maintenance';
import { usePlatformReady } from '@/lib/platform-ready';
import { usePrivacy } from '@/lib/privacy';
import { useBusyState } from '@/lib/refresh-tracker';
import { enableFail2ban } from '@/lib/security';
import { getServer, type Server } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { serverChanged } from '@/lib/site-events';
import { suggestTrusted, trustIp, untrustIp, type Suggestion } from '@/lib/trusted';

export default function TrustedScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const privacy = usePrivacy();
  const now = useNow(30_000);
  const { platform, ready } = usePlatformReady(id);
  const q = useShellQuery(id, ready ? statusCommand(platform) : null, parseStatus, { root: true });
  const me =
    useShellQuery(id, MY_ADDRESS_COMMAND, (r) => ({ ip: parseMyAddress(r.stdout) })).data?.ip ?? '';
  const logins = useShellQuery(
    id,
    ready ? loginsCommand(platform) : null,
    (r) => parseLogins(r.stdout),
    { root: true },
  );
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');
  const [input, setInput] = useState('');

  const f = q.data;
  const list = f?.installed ? f.whitelist : [];
  const suggestions = f?.installed ? suggestTrusted(list, logins.data?.logins ?? [], me) : [];
  const typed = input.trim();
  const invalid = typed !== '' && /[.:]/.test(typed) && !validIp(typed);

  const act = async (key: string, work: (s: Server) => Promise<void>) => {
    const server = getServer(id);
    if (!server || busy) return false;
    setBusy(key);
    try {
      await work(server);
      if (Platform.OS !== 'web')
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      return true;
    } catch (e) {
      notify(
        tr('Не получилось', "Didn't work"),
        privacy.text(e instanceof Error ? e.message : String(e)),
      );
      return false;
    } finally {
      setBusy(null);
      q.refresh();
      serverChanged('blocked', id); // a ban may have been lifted
      serverChanged('trusted', id);
    }
  };

  const addTyped = async () => {
    if (await act('typed', (s) => trustIp(s, typed))) setInput('');
  };

  const remove = async (ip: string) => {
    const mine = !!me && inSubnet(me, ip);
    const sure = await confirmAction(
      tr(`Убрать ${privacy.host(ip)} из исключений?`, `Remove ${privacy.host(ip)}?`),
      mine
        ? tr(
            'С этого адреса сейчас подключены вы. После нескольких неверных паролей fail2ban заблокирует и вас.',
            'You are connected from this address. After a few wrong passwords fail2ban will ban you too.',
          )
        : tr(
            'После нескольких неверных паролей fail2ban сможет заблокировать этот адрес.',
            'After a few wrong passwords fail2ban will be able to ban this address.',
          ),
      tr('Убрать', 'Remove'),
    );
    if (sure) await act(ip, (s) => untrustIp(s, ip));
  };

  const about = (s: Suggestion) =>
    [
      s.me ? tr('вы сейчас', 'you, right now') : '',
      s.users.length
        ? tr(
            `${s.users.join(', ')}: ${s.count} ${pl(s.count, 'вход', 'входа', 'входов', '', '')} за неделю`,
            `${s.users.join(', ')}: ${s.count} ${s.count === 1 ? 'login' : 'logins'} this week`,
          )
        : '',
      s.last ? agoText(s.last, now) : '',
    ]
      .filter(Boolean)
      .join(', ');

  const link = (key: string, title: string, color: string, onPress: () => void) =>
    busy === key ? (
      <ActivityIndicator />
    ) : (
      <Pressable hitSlop={10} disabled={!!busy} accessibilityRole="button" onPress={onPress}>
        <ThemedText style={[styles.link, { color, opacity: busy ? 0.5 : 1 }]}>{title}</ThemedText>
      </Pressable>
    );

  return (
    <Screen
      refreshing={q.loading && !!f}
      onRefresh={() => {
        q.refresh();
        logins.refresh();
      }}>
      <ErrorText error={q.error && privacy.text(q.error.message)} />
      {!f && !q.error && <ScreenSkeleton sections={[3, 3]} />}

      {f && !f.installed && (
        <Card>
          <ThemedText style={styles.title}>
            {tr('fail2ban не установлен', 'fail2ban is not installed')}
          </ThemedText>
          <ThemedText type="small" themeColor="textSecondary">
            {tr(
              'Он блокирует адреса, с которых подбирают пароль, а исключения нужны, чтобы не заблокировать своих. Ваш текущий адрес добавится сам, установка занимает до минуты.',
              'It bans addresses that guess passwords; exceptions keep your own people from being banned. Your current address is added automatically, installing takes up to a minute.',
            )}
          </ThemedText>
          <Button
            title={tr('Установить и включить', 'Install and turn on')}
            loading={busy === 'install'}
            disabled={!!busy}
            onPress={() => void act('install', enableFail2ban)}
          />
        </Card>
      )}

      {f?.installed && (
        <>
          {!f.active && (
            <Card>
              <ThemedText style={styles.title}>
                {tr('fail2ban выключен', 'fail2ban is off')}
              </ThemedText>
              <ThemedText type="small" themeColor="textSecondary">
                {tr(
                  'Сейчас он никого не блокирует. Исключения начнут действовать, когда вы его включите.',
                  'It bans nobody now. The exceptions take effect once you turn it on.',
                )}
              </ThemedText>
              <Button
                title={tr('Включить', 'Turn on')}
                loading={busy === 'install'}
                disabled={!!busy}
                onPress={() => void act('install', enableFail2ban)}
              />
            </Card>
          )}

          <ListSection
            header={tr('Никогда не банить', 'Never ban')}
            footer={tr(
              'fail2ban не заблокирует эти адреса, даже если с них много раз ввели неверный пароль.',
              'fail2ban won’t ban these addresses, however many wrong passwords come from them.',
            )}>
            {list.length ? (
              list.map((ip) => (
                <ListRow
                  key={ip}
                  icon={{
                    ios: 'checkmark.shield.fill',
                    android: 'verified_user',
                    web: 'verified_user',
                  }}
                  iconColor="#34C759"
                  title={privacy.host(ip)}
                  subtitle={me && inSubnet(me, ip) ? tr('вы сейчас', 'you, right now') : undefined}
                  right={link(ip, tr('Убрать', 'Remove'), theme.danger, () => void remove(ip))}
                />
              ))
            ) : (
              <ThemedText key="none" type="small" themeColor="textSecondary" style={styles.empty}>
                {tr('Пока никого', 'Nobody yet')}
              </ThemedText>
            )}
          </ListSection>

          {suggestions.length > 0 && (
            <ListSection
              header={tr('Кого можно добавить', 'Worth adding')}
              footer={tr(
                'Отсюда входили на сервер за последнюю неделю. Добавляйте только знакомые адреса.',
                'These have logged in to the server over the last week. Add only the ones you know.',
              )}>
              {suggestions.slice(0, 20).map((s) => (
                <ListRow
                  key={s.ip}
                  icon={{ ios: 'person.fill', android: 'person', web: 'person' }}
                  iconColor={s.me ? '#0A84FF' : '#8E8E93'}
                  title={privacy.host(s.ip)}
                  subtitle={about(s)}
                  right={link(
                    s.ip,
                    tr('Добавить', 'Add'),
                    theme.accent,
                    () => void act(s.ip, (x) => trustIp(x, s.ip)),
                  )}
                />
              ))}
            </ListSection>
          )}

          <View style={styles.form}>
            <Input
              value={input}
              onChangeText={setInput}
              placeholder={tr('Другой IP или подсеть', 'Another IP or subnet')}
              keyboardType="numbers-and-punctuation"
              autoCapitalize="none"
              autoCorrect={false}
            />
            {invalid && (
              <ThemedText type="small" themeColor="textSecondary">
                {tr(
                  'Например, 203.0.113.5 или 203.0.113.0/24',
                  'E.g. 203.0.113.5 or 203.0.113.0/24',
                )}
              </ThemedText>
            )}
            <Button
              title={tr('Добавить в исключения', 'Add an exception')}
              loading={busy === 'typed'}
              disabled={!!busy || !validIp(typed) || list.includes(typed)}
              onPress={() => void addTyped()}
            />
          </View>
        </>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  title: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  link: { fontSize: 15, lineHeight: 20, fontWeight: '500' },
  empty: { padding: 16 },
  form: { gap: 10 },
});
