import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ScreenSkeleton } from '@/components/skeleton';
import { ThemedText } from '@/components/themed-text';
import { Card, ErrorText, Input } from '@/components/ui';
import { useBlocked } from '@/hooks/use-blocked';
import { useTheme } from '@/hooks/use-theme';
import type { Blocked } from '@/lib/blocked';
import { tr } from '@/lib/i18n';
import { agoText } from '@/lib/logins';
import { useNow } from '@/lib/maintenance';
import { usePrivacy } from '@/lib/privacy';
import { durationText } from '@/lib/sites';

/** Rows shown before «show more»; fail2ban may hold thousands. */
const STEP = 20;

const GROUPS: { by: Blocked['by']; header: string; footer: string }[] = [
  {
    by: 'app',
    header: tr('Заблокированы вами', 'Blocked by you'),
    footer: tr(
      'С этих адресов не открывается ничего, пока вы не снимете блокировку.',
      'Nothing opens from these addresses until you lift the block.',
    ),
  },
  {
    by: 'firewall',
    header: tr('Правила файрвола', 'Firewall rules'),
    footer: tr(
      'Заблокированы правилами ufw, firewalld или iptables на самом сервере.',
      'Blocked by ufw, firewalld or iptables rules on the server itself.',
    ),
  },
  {
    by: 'fail2ban',
    header: 'fail2ban',
    footer: tr(
      'Заблокированы автоматически за подбор пароля. Срок закончится сам.',
      'Blocked automatically for guessing passwords. These expire on their own.',
    ),
  },
];

export default function BlockedScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const privacy = usePrivacy();
  const now = useNow(30_000);
  const b = useBlocked(id);
  const [find, setFind] = useState('');
  const [shown, setShown] = useState<Record<string, number>>({});

  const all = b.data?.list ?? [];
  const needle = find.trim().toLowerCase();
  const list = needle ? all.filter((x) => x.ip.toLowerCase().includes(needle)) : all;

  const about = (x: Blocked) => {
    const since = x.at ? agoText(x.at, now) : '';
    if (x.by !== 'fail2ban') return since || undefined;
    const left = x.until
      ? x.until > now
        ? tr(`ещё ${durationText(x.until - now)}`, `${durationText(x.until - now)} left`)
        : tr('срок заканчивается', 'about to expire')
      : '';
    return [x.jail !== 'sshd' ? x.jail : '', since, left].filter(Boolean).join(', ') || undefined;
  };

  return (
    <Screen refreshing={b.loading && !!b.data} onRefresh={b.refresh}>
      <ErrorText error={b.error && privacy.text(b.error.message)} />
      {!b.data && b.loading && <ScreenSkeleton sections={[5]} />}

      {b.data?.off && (
        <Card>
          <ThemedText style={[styles.title, { color: theme.danger }]}>
            {tr('Блокировка сейчас не действует', 'Blocking is not in force')}
          </ThemedText>
          <ThemedText type="small" themeColor="textSecondary">
            {tr(
              'Правила на сервере кто-то сбросил, например при перенастройке файрвола. Список адресов сохранился.',
              'Something has cleared the rules on the server, for example a firewall setup. The list of addresses is kept.',
            )}
          </ThemedText>
          <Button
            title={tr('Включить снова', 'Turn on again')}
            loading={b.busy === 'reapply'}
            disabled={!!b.busy}
            onPress={() => void b.reapply()}
          />
        </Card>
      )}

      {b.data && !all.length && (
        <Card style={styles.empty}>
          <ThemedText style={styles.title}>
            {tr('Никто не заблокирован', 'Nobody is blocked')}
          </ThemedText>
          <ThemedText type="small" themeColor="textSecondary" style={styles.center}>
            {tr(
              'Чтобы заблокировать адрес, нажмите на него на экране «Кто заходил».',
              'To block an address, tap it on the Logins screen.',
            )}
          </ThemedText>
        </Card>
      )}

      {all.length > 10 && (
        <Input
          value={find}
          onChangeText={setFind}
          placeholder={tr('Найти адрес', 'Find an address')}
          autoCapitalize="none"
          autoCorrect={false}
          clearButtonMode="while-editing"
        />
      )}
      {needle !== '' && all.length > 0 && !list.length && (
        <ThemedText type="small" themeColor="textSecondary" style={styles.center}>
          {tr('Такого адреса в списке нет', 'No such address in the list')}
        </ThemedText>
      )}

      {GROUPS.map((g) => {
        const rows = list.filter((x) => x.by === g.by);
        if (!rows.length) return null;
        const n = shown[g.by] ?? STEP;
        return (
          <ListSection
            key={g.by}
            header={`${g.header} · ${rows.length}`}
            headerRight={
              g.by === 'app' && rows.length > 1 && !needle ? (
                b.busy === 'all' ? (
                  <ActivityIndicator size="small" />
                ) : (
                  <Pressable
                    hitSlop={8}
                    disabled={!!b.busy}
                    onPress={() =>
                      void b.unblock(
                        rows.map((x) => x.ip),
                        'all',
                      )
                    }>
                    <ThemedText style={[styles.link, { color: theme.accent }]}>
                      {tr('Снять все', 'Unblock all')}
                    </ThemedText>
                  </Pressable>
                )
              ) : undefined
            }
            footer={g.footer}>
            {rows.slice(0, n).map((x) => (
              <ListRow
                key={x.ip}
                icon={{ ios: 'nosign', android: 'block', web: 'block' }}
                iconColor={g.by === 'app' ? '#FF3B30' : '#8E8E93'}
                title={privacy.host(x.ip)}
                subtitle={about(x)}
                right={
                  b.busy === x.ip ? (
                    <ActivityIndicator />
                  ) : (
                    <Pressable
                      hitSlop={10}
                      disabled={!!b.busy}
                      accessibilityRole="button"
                      onPress={() => void b.unblock([x.ip])}
                      style={({ pressed }) => ({ opacity: pressed || b.busy ? 0.5 : 1 })}>
                      <ThemedText style={[styles.unblock, { color: theme.accent }]}>
                        {tr('Разблокировать', 'Unblock')}
                      </ThemedText>
                    </Pressable>
                  )
                }
              />
            ))}
            {rows.length > n && (
              <Pressable
                key="more"
                style={styles.more}
                onPress={() => setShown((s) => ({ ...s, [g.by]: n + 100 }))}>
                <ThemedText style={[styles.unblock, { color: theme.accent }]}>
                  {tr(`Показать ещё, всего ${rows.length}`, `Show more of ${rows.length}`)}
                </ThemedText>
              </Pressable>
            )}
          </ListSection>
        );
      })}
      {b.platform?.family !== 'windows' && (
        <ListSection>
          <ListRow
            icon={{ ios: 'hand.raised.fill', android: 'back_hand', web: 'back_hand' }}
            iconColor="#30B0C7"
            title={tr('Исключения из бана', 'Ban exceptions')}
            subtitle={tr('Кого fail2ban не заблокирует', 'Who fail2ban never bans')}
            onPress={() => router.push(`/server/${id}/trusted`)}
            chevron
          />
        </ListSection>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  title: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  empty: { alignItems: 'center', paddingVertical: 24 },
  center: { textAlign: 'center' },
  link: { fontSize: 13, lineHeight: 18 },
  unblock: { fontSize: 15, lineHeight: 20, fontWeight: '500' },
  more: { minHeight: 48, alignItems: 'center', justifyContent: 'center' },
});
