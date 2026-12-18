import { Stack } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, ScrollView, StyleSheet } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { BulkResults, PanelBulkAdd, type BulkRow } from '@/components/panel-bulk';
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
import { getServer, type Server } from '@/lib/servers';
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
  const [bulkAdding, setBulkAdding] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);
  const [results, setResults] = useState<BulkRow[]>([]);
  const [picked, setPicked] = useState<Set<string> | null>(null);

  /** Runs `fn` for each entry one after another (panels lock their own config). */
  const runMany = async <T,>(
    list: T[],
    name: (x: T) => string,
    fn: (s: Server, x: T) => Promise<string | void>,
  ) => {
    const s = getServer(id);
    if (!s || !list.length) return;
    setBusy(true);
    setResults([]);
    const out: BulkRow[] = [];
    for (const x of list) {
      setProgress(tr(`${out.length} из ${list.length}…`, `${out.length} of ${list.length}…`));
      try {
        const msg = await fn(s, x);
        out.push({
          line: name(x),
          ok: true,
          message: (msg || tr('готово', 'done')).split('\n')[0],
        });
      } catch (e) {
        out.push({
          line: name(x),
          ok: false,
          message: (e instanceof Error ? e.message : String(e)).split('\n').slice(-2).join(' '),
        });
      }
      setResults([...out]);
    }
    setProgress(null);
    setBusy(false);
    load();
  };

  /** Actions every chosen item has, by label: plain runs only (no form, login or view). */
  const chosen = items?.filter((it) => picked?.has(it.id)) ?? [];
  const commonActions = chosen.length
    ? (chosen[0].actions ?? []).filter(
        (a) =>
          a.run &&
          !a.fields?.length &&
          chosen.every((it) =>
            it.actions?.some((b) => b.label === a.label && b.run && !b.fields?.length),
          ),
      )
    : [];
  const runOnChosen = (label: string, destructive?: boolean) => {
    const list = chosen;
    Alert.alert(
      `${label}: ${list.length}`,
      list
        .map((it) => it.title.trim())
        .slice(0, 12)
        .join('\n') + (list.length > 12 ? `\n… ${list.length - 12}` : ''),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        {
          text: label,
          style: destructive ? 'destructive' : 'default',
          onPress: () => {
            setPicked(null);
            void runMany(
              list,
              (it) => it.title.trim(),
              (srv, it) => it.actions!.find((a) => a.label === label)!.run!(srv, {}),
            );
          },
        },
      ],
    );
  };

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
          !bulkAdding && (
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
              {sec.add.fields.length > 0 && (
                <ListRow
                  icon={{
                    ios: 'list.bullet.rectangle',
                    android: 'playlist_add',
                    web: 'playlist_add',
                  }}
                  iconColor={theme.accent}
                  title={tr('Добавить списком', 'Add from a list')}
                  subtitle={tr('Много сразу, по одному в строке', 'Many at once, one per line')}
                  onPress={() => {
                    setResults([]);
                    setBulkAdding(true);
                  }}
                />
              )}
            </ListSection>
          )
        ))}

      {sec.add && bulkAdding && (
        <PanelBulkAdd
          fields={sec.add.fields}
          label={sec.add.label}
          busy={busy}
          progress={progress}
          results={results}
          onCancel={() => {
            setBulkAdding(false);
            setResults([]);
          }}
          onSubmit={(rows) =>
            runMany(
              rows,
              (r) => r.line,
              (srv, r) => sec.add!.run(srv, r.values),
            )
          }
        />
      )}

      {!bulkAdding && results.length > 0 && <BulkResults rows={results} />}
      {!bulkAdding && progress && (
        <ThemedText style={[styles.empty, { color: theme.textSecondary }]}>{progress}</ThemedText>
      )}

      {items && (
        <ListSection
          header={
            picked
              ? tr(
                  `Выбрано: ${picked.size} из ${items.length}`,
                  `Chosen: ${picked.size} of ${items.length}`,
                )
              : `${sec.title} · ${items.length}`
          }
          headerRight={
            items.length > 1 &&
            items.some((it) => it.actions?.some((a) => a.run && !a.fields?.length)) ? (
              <Pressable
                hitSlop={8}
                disabled={busy}
                onPress={() =>
                  setPicked((cur) =>
                    !cur
                      ? new Set()
                      : cur.size < items.length
                        ? new Set(items.map((it) => it.id))
                        : null,
                  )
                }>
                <ThemedText style={{ color: theme.accent, fontSize: 13 }}>
                  {!picked
                    ? tr('Выбрать', 'Select')
                    : picked.size < items.length
                      ? tr('Выбрать все', 'Select all')
                      : tr('Готово', 'Done')}
                </ThemedText>
              </Pressable>
            ) : undefined
          }
          footer={sec.footer}>
          {items.length ? (
            items.map((it) => (
              <ListRow
                key={it.id}
                icon={
                  picked
                    ? picked.has(it.id)
                      ? {
                          ios: 'checkmark.circle.fill',
                          android: 'check_circle',
                          web: 'check_circle',
                        }
                      : {
                          ios: 'circle',
                          android: 'radio_button_unchecked',
                          web: 'radio_button_unchecked',
                        }
                    : (sec.icon as never)
                }
                iconColor={
                  picked
                    ? picked.has(it.id)
                      ? theme.accent
                      : theme.textSecondary
                    : it.tone
                      ? TONE[it.tone]
                      : sec.color
                }
                title={it.title}
                subtitle={it.subtitle}
                chevron={!picked && !!it.actions?.length}
                onPress={
                  picked
                    ? () =>
                        setPicked((cur) => {
                          const n = new Set(cur);
                          if (n.has(it.id)) n.delete(it.id);
                          else n.add(it.id);
                          return n;
                        })
                    : it.actions?.length && !busy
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
      {picked && (
        <ListSection
          header={tr('С выбранными', 'With the chosen')}
          footer={
            chosen.length && !commonActions.length
              ? tr('У выбранных нет общего действия.', 'The chosen have no action in common.')
              : undefined
          }>
          {commonActions.map((a) => (
            <ListRow
              key={a.label}
              icon={
                a.destructive
                  ? { ios: 'trash', android: 'delete', web: 'delete' }
                  : { ios: 'bolt.fill', android: 'bolt', web: 'bolt' }
              }
              iconColor={a.destructive ? theme.danger : theme.accent}
              title={`${a.label} (${chosen.length})`}
              titleColor={a.destructive ? theme.danger : undefined}
              onPress={busy ? undefined : () => runOnChosen(a.label, a.destructive)}
            />
          ))}
          <ListRow
            icon={{ ios: 'xmark.circle.fill', android: 'close', web: 'close' }}
            iconColor={theme.textSecondary}
            title={tr('Отменить выбор', 'Cancel selection')}
            onPress={() => setPicked(null)}
          />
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
