import { Stack, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { PanelForm } from '@/components/panel-form';
import { openPanelPage } from '@/components/panel-open';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { showSheet } from '@/lib/action-sheet';
import { tr } from '@/lib/i18n';
import { ADAPTERS, type ItemAction, type PanelItem } from '@/lib/panel-adapters';
import { PANELS_COMMAND, parsePanels, type PanelId } from '@/lib/panels';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';

const parse = (r: { stdout: string }) => parsePanels(r.stdout);
const TONE = { ok: '#34C759', warn: '#FF9500', bad: '#FF3B30' } as const;

/** One section of a hosting panel (sites, databases, mail…): its list, adding, item actions. */
export default function PanelListScreen() {
  const { id, panel, section } = useLocalSearchParams<{
    id: string;
    panel: PanelId;
    section: string;
  }>();
  const theme = useTheme();
  const sec = ADAPTERS[panel]?.sections.find((s) => s.key === section);
  const panels = useShellQuery(id, PANELS_COMMAND, parse, { root: true });
  const [items, setItems] = useState<PanelItem[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [adding, setAdding] = useState(false);
  const [pending, setPending] = useState<{ item: PanelItem; action: ItemAction } | null>(null);
  const [busy, setBusy] = useState(false);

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
        tr('Панель ответила ошибкой', 'The panel returned an error'),
        e instanceof Error ? e.message : String(e),
      );
    } finally {
      setBusy(false);
    }
  };

  const doAction = (item: PanelItem, action: ItemAction, values: Record<string, string> = {}) => {
    const s = getServer(id);
    if (!s) return;
    if (action.login) {
      const p = panels.data?.find((x) => x.id === panel);
      if (!p) return;
      setBusy(true);
      action
        .login(s)
        .then((r) => openPanelPage(id, p, r))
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
      {loading && !items && <ActivityIndicator style={styles.loader} />}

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
              onPress={() => setAdding(true)}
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
});
