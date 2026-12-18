import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { Button } from '@/components/button';
import { ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { confirmAction, ErrorText, Input, notify } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { tr } from '@/lib/i18n';
import {
  configGetCommand,
  deleteResource,
  kubeSelection,
  parseConfigData,
  setConfigValue,
  type ConfigItem,
} from '@/lib/k8s';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { useBusyState } from '@/lib/refresh-tracker';

/** Keys of a ConfigMap or Secret; secret values stay hidden until tapped. */
export default function KubeConfigItemScreen() {
  const { id, kind, ns, name } = useLocalSearchParams<{
    id: string;
    kind: ConfigItem['kind'];
    ns: string;
    name: string;
  }>();
  const theme = useTheme();
  const { context } = kubeSelection(id);
  const secret = kind === 'Secret';
  const q = useShellQuery(
    id,
    configGetCommand(context, kind, ns, name),
    (r) => parseConfigData(kind, r.stdout),
    {
      root: true,
    },
  );
  const [shown, setShown] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<{ key: string; value: string; isNew: boolean } | null>(
    null,
  );
  const [saving, setSaving] = useBusyState(false, 'saving');

  const save = async () => {
    const s = getServer(id);
    if (!s || !editing) return;
    const key = editing.key.trim();
    if (
      !(await confirmAction(
        tr('Сохранить?', 'Save?'),
        tr(
          `${kind} ${ns}/${name}: ключ «${key}» будет ${editing.isNew ? 'добавлен' : 'изменён'}. Поды, которые читают его при старте, увидят новое значение только после перезапуска.`,
          `${kind} ${ns}/${name}: key "${key}" will be ${editing.isNew ? 'added' : 'changed'}. Pods that read it at start see the new value only after a restart.`,
        ),
        tr('Сохранить', 'Save'),
        false,
      ))
    )
      return;
    setSaving(true);
    try {
      await setConfigValue(s, context, kind, ns, name, key, editing.value);
      setEditing(null);
      q.refresh();
    } catch (e) {
      notify(tr('Не сохранилось', 'Not saved'), e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    const s = getServer(id);
    if (!s) return;
    if (
      !(await confirmAction(
        tr(`Удалить ${kind}?`, `Delete the ${kind}?`),
        `${ns}/${name}`,
        tr('Удалить', 'Delete'),
      ))
    )
      return;
    try {
      await deleteResource(s, context, secret ? 'secret' : 'configmap', ns, name);
      router.back();
    } catch (e) {
      notify(tr('Не удалось', 'Failed'), e instanceof Error ? e.message : String(e));
    }
  };

  const entries = Object.entries(q.data ?? {}).sort(([a], [b]) => a.localeCompare(b));

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <Stack.Screen options={{ title: name }} />
      {q.loading && !q.data && <ScreenSkeleton sections={[4]} icon={false} />}
      <ErrorText error={q.error} />

      {editing && (
        <ListSection header={editing.isNew ? tr('Новый ключ', 'New key') : editing.key}>
          <View style={styles.editor}>
            {editing.isNew && (
              <Input
                value={editing.key}
                onChangeText={(t) => setEditing({ ...editing, key: t })}
                placeholder={tr('Ключ, например API_URL', 'Key, e.g. API_URL')}
              />
            )}
            <Input
              value={editing.value}
              onChangeText={(t) => setEditing({ ...editing, value: t })}
              placeholder={tr('Значение', 'Value')}
              multiline
              style={styles.valueInput}
            />
            <View style={styles.buttons}>
              <Button
                title={tr('Отмена', 'Cancel')}
                variant="secondary"
                onPress={() => setEditing(null)}
              />
              <Button
                title={tr('Сохранить', 'Save')}
                loading={saving}
                disabled={!/^[-._a-zA-Z0-9]+$/.test(editing.key.trim())}
                onPress={save}
              />
            </View>
          </View>
        </ListSection>
      )}

      {q.data && (
        <ListSection
          header={tr(`Ключи · ${entries.length}`, `Keys · ${entries.length}`)}
          footer={
            secret
              ? tr(
                  'Значения скрыты — нажмите, чтобы показать. Долгое нажатие — изменить.',
                  'Values are hidden: tap to show. Long press to edit.',
                )
              : tr('Долгое нажатие — изменить.', 'Long press to edit.')
          }>
          {entries.map(([k, v]) => {
            const visible = !secret || shown.has(k);
            return (
              <Pressable
                key={k}
                style={styles.entry}
                onPress={() =>
                  setShown((s) => {
                    const n = new Set(s);
                    if (n.has(k)) n.delete(k);
                    else n.add(k);
                    return n;
                  })
                }
                onLongPress={() => setEditing({ key: k, value: v, isNew: false })}>
                <ThemedText type="smallBold">{k}</ThemedText>
                <Text
                  selectable={visible}
                  numberOfLines={visible ? 30 : 1}
                  style={[styles.value, { color: visible ? theme.text : theme.textSecondary }]}>
                  {visible ? v || tr('(пусто)', '(empty)') : '••••••••'}
                </Text>
              </Pressable>
            );
          })}
        </ListSection>
      )}

      {q.data && !editing && (
        <View style={styles.buttons}>
          <Button
            title={tr('Добавить ключ', 'Add a key')}
            variant="secondary"
            onPress={() => setEditing({ key: '', value: '', isNew: true })}
          />
          <Button title={tr('Удалить', 'Delete')} variant="danger" onPress={remove} />
        </View>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  editor: { padding: Spacing.three, gap: Spacing.two },
  valueInput: { minHeight: 90, textAlignVertical: 'top', fontFamily: 'Menlo', fontSize: 13 },
  buttons: {
    flexDirection: 'row',
    gap: Spacing.two,
    justifyContent: 'flex-end',
    marginTop: Spacing.two,
  },
  entry: { paddingHorizontal: Spacing.three, paddingVertical: Spacing.two + 2, gap: 2 },
  value: { fontFamily: 'Menlo', fontSize: 12, lineHeight: 16 },
});
