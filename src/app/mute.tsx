import { useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { muteLabel } from '@/components/maintenance';
import { Screen } from '@/components/screen';
import { ScopeSection, useServerScope } from '@/components/server-scope';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { pl, tr } from '@/lib/i18n';
import {
  MAX_MUTE_MS,
  nextMorning,
  readMaintenance,
  setMaintenanceMany,
  untilText,
  useNow,
} from '@/lib/maintenance';
import { allServers, isMuted, ordered, useServers, type Server } from '@/lib/servers';

const ALL = 'all';

/** Mute: which servers are silent now, one tap to bring their alerts back, and for how long to silence others. */
export default function MuteScreen() {
  const { ids } = useLocalSearchParams<{ ids?: string }>();
  const [chosen] = useState(() => (ids ? ids.split(',') : null));
  const theme = useTheme();
  const now = useNow();
  const { servers: all } = useServers();
  const scope = useServerScope(chosen);
  const single = chosen?.length === 1 ? all.find((s) => s.id === chosen[0]) : undefined;
  const real = ordered(all).filter((s) => s.host !== 'demo');
  const targets = single ? [single] : scope.servers;
  const muted = (single ? [single] : real).filter((s) => isMuted(s, now));
  // A server id or ALL while alerts come back, "for:…" while they are being silenced.
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  // Mute may have been set by a bot's button or another phone: the servers know.
  const ask = () =>
    Promise.all(
      allServers()
        .filter((s) => s.host !== 'demo' && (!single || s.id === single.id))
        .map(readMaintenance),
    );
  const [firstAsk] = useState(() => ask);
  useEffect(() => {
    void firstAsk();
  }, [firstAsk]);

  const apply = async (key: string, list: Server[], until: number | null) => {
    if (busy || !list.length) return;
    setBusy(key);
    setError(null);
    const res = await setMaintenanceMany(list, until);
    const bad = res.filter((r) => r.error).map((r) => `${r.server.name}: ${r.error}`);
    setError(bad.length ? bad.join('\n') : null);
    setBusy(null);
  };

  const morning = nextMorning(now);
  const choices = [
    { key: 'for:30', title: tr('На 30 минут', 'For 30 minutes'), ms: 30 * 60_000 },
    { key: 'for:120', title: tr('На 2 часа', 'For 2 hours'), ms: 2 * 3600_000 },
    {
      key: 'for:morning',
      title: tr('До утра', 'Until morning'),
      subtitle: untilText(morning, now),
      ms: null,
    },
    {
      key: 'for:ever',
      title: tr('Пока не включу', 'Until I turn it off'),
      subtitle: tr('но не дольше 30 дней', 'but no longer than 30 days'),
      ms: MAX_MUTE_MS,
    },
  ];
  const n = targets.length;

  return (
    <Screen
      refreshing={loading}
      onRefresh={() => {
        setLoading(true);
        void ask().finally(() => setLoading(false));
      }}>
      <ErrorText error={error} />
      {muted.length > 0 && (
        <ListSection
          header={tr('Сейчас в тишине', 'Muted now')}
          headerRight={
            muted.length > 1 ? (
              <Pressable hitSlop={8} disabled={!!busy} onPress={() => void apply(ALL, muted, null)}>
                {busy === ALL ? (
                  <ActivityIndicator size="small" />
                ) : (
                  <ThemedText style={{ color: theme.accent, fontSize: 13 }}>
                    {tr('Включить все', 'Turn all on')}
                  </ThemedText>
                )}
              </Pressable>
            ) : undefined
          }>
          {muted.map((s) => (
            <ListRow
              key={s.id}
              icon={{
                ios: 'bell.slash.fill',
                android: 'notifications_off',
                web: 'notifications_off',
              }}
              iconColor="#FF9500"
              title={s.name}
              subtitle={muteLabel(s, now) ?? undefined}
              right={
                busy === s.id || busy === ALL ? (
                  <ActivityIndicator />
                ) : (
                  <ThemedText style={{ color: theme.accent, fontWeight: '600' }}>
                    {tr('Включить', 'Turn on')}
                  </ThemedText>
                )
              }
              onPress={busy ? undefined : () => void apply(s.id, [s], null)}
            />
          ))}
        </ListSection>
      )}

      {!single && (
        <ScopeSection
          scope={scope}
          header={tr('Какие серверы заглушить', 'Which servers to mute')}
        />
      )}

      <ListSection
        header={
          single
            ? tr(`Заглушить ${single.name}`, `Mute ${single.name}`)
            : tr(
                `Заглушить ${n} ${pl(n, 'сервер', 'сервера', 'серверов', 'server', 'servers')}`,
                `Mute ${n} ${pl(n, 'сервер', 'сервера', 'серверов', 'server', 'servers')}`,
              )
        }
        footer={tr(
          'Алерты не придут ни на телефон, ни в боты и каналы, но запишутся в историю. Когда время выйдет, уведомления включатся сами.',
          'Alerts reach neither the phone nor bots and channels, but are kept in the history. When the time is up, notifications come back by themselves.',
        )}>
        {choices.map((c) => (
          <ListRow
            key={c.key}
            icon={{ ios: 'moon.fill', android: 'bedtime', web: 'bedtime' }}
            iconColor={n ? '#5856D6' : '#8E8E93'}
            title={c.title}
            subtitle={c.subtitle}
            right={busy === c.key ? <ActivityIndicator /> : undefined}
            onPress={
              busy || !n
                ? undefined
                : () => void apply(c.key, targets, c.ms ? Date.now() + c.ms : nextMorning())
            }
          />
        ))}
      </ListSection>
    </Screen>
  );
}
