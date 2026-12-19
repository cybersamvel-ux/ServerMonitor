import * as Haptics from 'expo-haptics';
import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { JailForm } from '@/components/jail-form';
import { Screen } from '@/components/screen';
import { ScreenSkeleton } from '@/components/skeleton';
import { ThemedText } from '@/components/themed-text';
import { Card, confirmAction, ErrorText, notify } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import {
  jailTitle,
  parseRules,
  PRESETS,
  resetRule,
  RULES_COMMAND,
  ruleSummary,
  saveRule,
  turnOffJail,
  turnOnJail,
  type Offer,
} from '@/lib/fail2ban-rules';
import { tr } from '@/lib/i18n';
import { usePrivacy } from '@/lib/privacy';
import { useBusyState } from '@/lib/refresh-tracker';
import { enableFail2ban } from '@/lib/security';
import { getServer, type Server } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { onServerChanged, serverChanged } from '@/lib/site-events';

const haptic = () => {
  if (Platform.OS !== 'web')
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
};

export default function Fail2banScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const privacy = usePrivacy();
  const q = useShellQuery(id, RULES_COMMAND, parseRules, { root: true });
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');
  const [editing, setEditing] = useState<string | null>(null);
  const refresh = q.refresh;
  useEffect(() => onServerChanged('trusted', (sid) => sid === id && refresh()), [id, refresh]);

  const d = q.data;
  const jail = d?.jails.find((j) => j.name === editing);

  const act = async (key: string, work: (s: Server) => Promise<void>) => {
    const server = getServer(id);
    if (!server || busy) return;
    setBusy(key);
    try {
      await work(server);
      haptic();
    } catch (e) {
      notify(
        tr('Не получилось', "Didn't work"),
        privacy.text(e instanceof Error ? e.message : String(e)),
      );
    } finally {
      setBusy(null);
      serverChanged('trusted', id);
    }
  };

  /** From the form: errors go to it, success closes it. */
  const inForm = (work: (s: Server) => Promise<void>) => async () => {
    const server = getServer(id);
    if (!server) return;
    await work(server);
    haptic();
    setEditing(null);
    serverChanged('trusted', id);
  };

  const turnOn = async (o: Offer) => {
    const p = PRESETS[o.name];
    const sure = await confirmAction(
      tr(`Включить «${p.title}»?`, `Turn on “${p.title}”?`),
      [
        `${p.hint}.`,
        p.web
          ? tr(
              'Если сайт работает через Cloudflare или другой прокси, в журнале могут быть адреса прокси, и бан закроет сайт всем посетителям. Тогда не включайте.',
              'If the site is behind Cloudflare or another proxy, the log may hold the proxy’s addresses and a ban would close the site to everyone. Don’t turn it on then.',
            )
          : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
      tr('Включить', 'Turn on'),
      false,
    );
    // Longer and longer bans, if that is how SSH is protected here.
    const increment = !!d?.jails.some((j) => j.increment);
    if (sure) await act(o.name, (s) => turnOnJail(s, o, increment));
  };

  return (
    <Screen refreshing={q.loading && !!d} onRefresh={refresh}>
      <ErrorText error={q.error && privacy.text(q.error.message)} />
      {!d && q.loading && <ScreenSkeleton sections={[2, 3]} />}

      {d && (!d.installed || !d.active) && (
        <Card>
          <ThemedText style={styles.title}>
            {d.installed
              ? tr('fail2ban выключен', 'fail2ban is off')
              : tr('fail2ban не установлен', 'fail2ban is not installed')}
          </ThemedText>
          <ThemedText type="small" themeColor="textSecondary">
            {d.installed
              ? tr(
                  'Сейчас он никого не блокирует. Правила начнут действовать, когда вы его включите.',
                  'It bans nobody now. The rules take effect once you turn it on.',
                )
              : tr(
                  'Он блокирует адреса, с которых подбирают пароль. Ваш текущий адрес попадёт в исключения, установка занимает до минуты.',
                  'It bans addresses that guess passwords. Your current address is excluded, installing takes up to a minute.',
                )}
          </ThemedText>
          <Button
            title={d.installed ? tr('Включить', 'Turn on') : tr('Установить', 'Install')}
            loading={busy === 'install'}
            disabled={!!busy}
            onPress={() => void act('install', enableFail2ban)}
          />
        </Card>
      )}

      {d?.error && (
        <Card>
          <ThemedText style={[styles.title, { color: theme.danger }]}>
            {tr('В настройках fail2ban ошибка', 'fail2ban has a configuration error')}
          </ThemedText>
          <ThemedText type="small" themeColor="textSecondary" selectable>
            {privacy.text(d.error)}
          </ThemedText>
        </Card>
      )}

      {d && d.jails.length > 0 && (
        <ListSection
          header={tr('Что защищено', 'Protected')}
          footer={tr(
            'Нажмите, чтобы изменить, сколько ошибок прощать и на сколько банить.',
            'Tap to change how many failures are forgiven and how long a ban lasts.',
          )}>
          {d.jails.map((j) => (
            <ListRow
              key={j.name}
              icon={{ ios: 'lock.shield.fill', android: 'security', web: 'security' }}
              iconColor={j.running ? '#34C759' : '#8E8E93'}
              title={jailTitle(j.name)}
              subtitle={[
                ruleSummary(j),
                d.active && !j.running ? tr('Не запущена', 'Not running') : '',
                j.total
                  ? tr(
                      `Забанено сейчас ${j.banned}, всего ${j.total}`,
                      `Banned now ${j.banned}, in total ${j.total}`,
                    )
                  : '',
              ]
                .filter(Boolean)
                .join('\n')}
              onPress={busy ? undefined : () => setEditing(j.name)}
              chevron
            />
          ))}
        </ListSection>
      )}

      {d?.active && d.offers.length > 0 && (
        <ListSection
          header={tr('Можно включить', 'Can be turned on')}
          footer={tr(
            'Здесь только то, чьи журналы есть на этом сервере. Caddy и сайты внутри Docker пишут журнал иначе, готовых правил для них нет.',
            'Only what has its log on this server. Caddy and sites inside Docker log differently, there are no ready-made rules for them.',
          )}>
          {d.offers.map((o) => (
            <ListRow
              key={o.name}
              icon={{ ios: 'shield', android: 'shield', web: 'shield' }}
              iconColor="#8E8E93"
              title={jailTitle(o.name)}
              subtitle={PRESETS[o.name]?.hint}
              right={
                busy === o.name ? (
                  <ActivityIndicator />
                ) : (
                  <Pressable
                    hitSlop={10}
                    disabled={!!busy}
                    accessibilityRole="button"
                    onPress={() => void turnOn(o)}>
                    <ThemedText
                      style={[styles.link, { color: theme.accent, opacity: busy ? 0.5 : 1 }]}>
                      {tr('Включить', 'Turn on')}
                    </ThemedText>
                  </Pressable>
                )
              }
            />
          ))}
        </ListSection>
      )}

      {d?.installed && (
        <ListSection>
          <ListRow
            key="trusted"
            icon={{ ios: 'hand.raised.fill', android: 'back_hand', web: 'back_hand' }}
            iconColor="#30B0C7"
            title={tr('Исключения из бана', 'Ban exceptions')}
            subtitle={tr('Адреса, которые нельзя заблокировать', 'Addresses that are never banned')}
            onPress={() => router.push(`/server/${id}/trusted`)}
            chevron
          />
          <ListRow
            key="blocked"
            icon={{ ios: 'nosign', android: 'block', web: 'block' }}
            iconColor="#FF3B30"
            title={tr('Заблокированные', 'Blocked')}
            subtitle={tr('Кто забанен сейчас, разблокировка', 'Who is banned now, unblocking')}
            onPress={() => router.push(`/server/${id}/blocked`)}
            chevron
          />
        </ListSection>
      )}

      {jail && (
        <JailForm
          jail={jail}
          onSave={(r) => inForm((s) => saveRule(s, jail.name, r))()}
          onReset={jail.ours ? inForm((s) => resetRule(s, jail.name)) : undefined}
          onTurnOff={jail.name === 'sshd' ? undefined : inForm((s) => turnOffJail(s, jail.name))}
          onClose={() => setEditing(null)}
        />
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  title: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  link: { fontSize: 15, lineHeight: 20, fontWeight: '500' },
});
