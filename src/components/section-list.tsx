import { Stack } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Alert, ScrollView, StyleSheet } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { PanelForm } from '@/components/panel-form';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { Fonts } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { showSheet } from '@/lib/action-sheet';
import { tr } from '@/lib/i18n';
import type { ItemAction, LoginResult, PanelItem, PanelSection } from '@/lib/panel-adapters';
import { getServer } from '@/lib/servers';
import { useBusyState } from '@/lib/refresh-tracker';

const TONE = { ok: '#34C759', warn: '#FF9500', bad: '#FF3B30' } as const;

/**
 * One section of a hosting panel or a runtime (sites, processes, containers…):
 * its list, adding, item actions, and text views such as logs.
 */
export function SectionList({
  id,
  sec,
  onLogin,
}: {
  id: string;
  sec: PanelSection | undefined;
  /** Opens a login result (a page through the tunnel); panels only. */
  onLogin?: (r: LoginResult) => void;
}) {
  const theme = useTheme();
  const [viewing, setViewing] = useState<{ title: string; text: string } | null>(null);
  const [items, setItems] = useState<PanelItem[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [adding, setAdding] = useState(false);
  const [pending, setPending] = useState<{ item: PanelItem; action: ItemAction } | null>(null);
  const [busy, setBusy] = useBusyState(false, `SectionList.busy:${sec?.key ?? ''}`);

  /** Fetches the list; state changes only once the panel answers. */
  const fetchItems = useCallback(() => {
    const s = getServer(id);
    if (!s || !sec) return;
    sec
      .load(s)
      .then((x) => {
        setItems(x);
        setError(null);
      })
      .catch(setError)
      .finally(() => setLoading(false));
  }, [id, sec]);

  useEffect(fetchItems, [fetchItems]);

  const load = () => {
    setLoading(true);
    fetchItems();
  };

  const done = (title: string, msg?: string | void) => {
    if (msg) Alert.alert(title, msg);
    load();
  };

  const run = async (title: string, fn: () => Promise<string | void>) => {
    setBusy(true);
    try {
      done(title, (await fn()) || tr('Готово.', 'Done.'));
      setAdding(false);
      setPending(null);
    } catch (e) {
      Alert.alert(
        tr('Команда завершилась ошибкой', 'The command failed'),
        e instanceof Error ? e.message : String(e),
      );
    } finally {
      setBusy(false);
    }
  };

  const doAction = (item: PanelItem, action: ItemAction, values: Record<string, string> = {}) => {
    const s = getServer(id);
    if (!s) return;
    if (action.view) {
      setBusy(true);
      action
        .view(s)
        .then((text) =>
          setViewing({
            title: `${item.title.trim()} · ${action.label}`,
            // Terminal colours (PM2, artisan) would show up as garbage.
            text: text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''),
          }),
        )
        .catch((e) =>
          Alert.alert(
            tr('Не удалось получить', 'Couldn’t fetch it'),
            e instanceof Error ? e.message : String(e),
          ),
        )
        .finally(() => setBusy(false));
      return;
    }
    if (action.login && onLogin) {
      setBusy(true);
      action
        .login(s)
        .then(onLogin)
        .catch((e) =>
          Alert.alert(
            tr('Не удалось войти', 'Couldn’t log in'),
            e instanceof Error ? e.message : String(e),
          ),
        )
        .finally(() => setBusy(false));
      return;
    }
    if (action.run) void run(action.label, () => action.run!(s, values));
  };

  const start = (item: PanelItem, action: ItemAction) => {
    if (action.fields?.length) return setPending({ item, action });
    if (!action.confirm) return doAction(item, action);
    Alert.alert(`${action.label}: ${item.title.trim()}`, action.confirm, [
      { text: tr('Отмена', 'Cancel'), style: 'cancel' },
      {
        text: action.label,
        style: action.destructive ? 'destructive' : 'default',
        onPress: () => doAction(item, action),
      },
    ]);
  };

  if (!sec) return <Screen>{null}</Screen>;

  return (
    <Screen refreshing={loading && !!items} onRefresh={load}>
      <Stack.Screen options={{ title: sec.title }} />
      <ErrorText error={error} />
      {loading && !items && <ScreenSkeleton sections={[5]} />}

      {viewing && (
        <ListSection header={viewing.title}>
          <ScrollView horizontal style={styles.view}>
            <ThemedText selectable style={[styles.mono, { fontFamily: Fonts.mono }]}>
              {viewing.text.split('\n').slice(-400).join('\n')}
            </ThemedText>
          </ScrollView>
          <ListRow
            icon={{ ios: 'xmark.circle.fill', android: 'close', web: 'close' }}
            iconColor={theme.textSecondary}
            title={tr('Закрыть', 'Close')}
            onPress={() => setViewing(null)}
          />
        </ListSection>
      )}

      {pending && (
        <ListSection header={`${pending.action.label}: ${pending.item.title.trim()}`}>
          <PanelForm
            fields={pending.action.fields ?? []}
            submit={pending.action.label}
            busy={busy}
            onSubmit={(v) => doAction(pending.item, pending.action, v)}
            onCancel={() => setPending(null)}
          />
        </ListSection>
      )}

      {sec.add &&
        (adding ? (
          <ListSection header={sec.add.label}>
            <PanelForm
              fields={sec.add.fields}
              submit={sec.add.label}
              busy={busy}
              onSubmit={(v) => {
                const s = getServer(id);
                if (s) void run(sec.add!.label, () => sec.add!.run(s, v));
              }}
              onCancel={() => setAdding(false)}
            />
          </ListSection>
        ) : (
          <ListSection>
            <ListRow
              icon={{ ios: 'plus.circle.fill', android: 'add_circle', web: 'add_circle' }}
              iconColor={theme.accent}
              title={sec.add.label}
              onPress={() => {
                const s = getServer(id);
                if (!sec.add!.fields.length) {
                  if (s) void run(sec.add!.label, () => sec.add!.run(s, {}));
                } else setAdding(true);
              }}
            />
          </ListSection>
        ))}

      {items && (
        <ListSection header={`${sec.title} · ${items.length}`} footer={sec.footer}>
          {items.length ? (
            items.map((it) => (
              <ListRow
                key={it.id}
                icon={sec.icon as never}
                iconColor={it.tone ? TONE[it.tone] : sec.color}
                title={it.title}
                subtitle={it.subtitle}
                chevron={!!it.actions?.length}
                onPress={
                  it.actions?.length && !busy
                    ? () =>
                        showSheet(
                          it.title.trim(),
                          it.subtitle,
                          it.actions!.map((a) => ({
                            text: a.label,
                            destructive: a.destructive,
                            run: () => start(it, a),
                          })),
                        )
                    : undefined
                }
              />
            ))
          ) : (
            <ThemedText style={[styles.empty, { color: theme.textSecondary }]}>
              {tr('Пусто', 'Empty')}
            </ThemedText>
          )}
        </ListSection>
      )}
      {busy && <ActivityIndicator />}
    </Screen>
  );
}

const styles = StyleSheet.create({
  loader: { marginTop: 40 },
  empty: { padding: 14, fontSize: 14 },
  view: { maxHeight: 520, paddingHorizontal: 14, paddingVertical: 10 },
  mono: { fontSize: 11, lineHeight: 15 },
});
