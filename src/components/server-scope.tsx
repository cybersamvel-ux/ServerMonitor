import { SymbolView } from 'expo-symbols';
import { useMemo, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, View } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { ThemedText } from '@/components/themed-text';
import { Input } from '@/components/ui';
import { ALL_ORIENTATIONS, MaxContentWidth, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { groupColor, groupNames, useGroupsState } from '@/lib/groups';
import { tr } from '@/lib/i18n';
import { ordered, useServers, type Server } from '@/lib/servers';

const check = { ios: 'checkmark', android: 'check', web: 'check' } as const;

type Scope = { kind: 'all' } | { kind: 'group'; name: string } | { kind: 'pick' };

/**
 * Which servers an operation is for: all, one group, or a hand-made choice
 * (`initial` = ids chosen before, null = all).
 */
export function useServerScope(initial: string[] | null = null) {
  const { servers: all } = useServers();
  const real = useMemo(() => ordered(all).filter((s) => s.host !== 'demo'), [all]);
  const [scope, setScope] = useState<Scope>(initial ? { kind: 'pick' } : { kind: 'all' });
  const [picked, setPicked] = useState<Set<string>>(() => new Set(initial ?? []));
  const servers =
    scope.kind === 'all'
      ? real
      : scope.kind === 'group'
        ? real.filter((s) => s.group === scope.name)
        : real.filter((s) => picked.has(s.id));
  return {
    real,
    scope,
    setScope,
    picked,
    setPicked,
    servers,
    /** Ids to store; null = all, with the ones added later. */
    ids: scope.kind === 'all' ? null : servers.map((s) => s.id),
  };
}

export function ScopeSection({
  scope: s,
  header,
  footer,
}: {
  scope: ReturnType<typeof useServerScope>;
  header: string;
  footer?: string;
}) {
  const theme = useTheme();
  const groups = useGroupsState();
  const [picking, setPicking] = useState(false);
  const { real, scope, setScope, picked, setPicked } = s;
  const names = groupNames(real, groups).filter((g) => real.some((x) => x.group === g));
  const tick = (on: boolean) =>
    on ? (
      <SymbolView name={check} size={16} weight="semibold" tintColor={theme.accent} />
    ) : undefined;
  return (
    <>
      <ListSection header={header} footer={footer}>
        <ListRow
          icon={{ ios: 'square.stack.3d.up.fill', android: 'layers', web: 'layers' }}
          iconColor="#5856D6"
          title={tr('Все серверы', 'All servers')}
          subtitle={`${real.length}`}
          right={tick(scope.kind === 'all')}
          onPress={() => setScope({ kind: 'all' })}
        />
        {names.map((g) => (
          <ListRow
            key={g}
            icon={{ ios: 'folder.fill', android: 'folder', web: 'folder' }}
            iconColor={groupColor(g, groups)}
            title={g}
            subtitle={`${real.filter((x) => x.group === g).length}`}
            right={tick(scope.kind === 'group' && scope.name === g)}
            onPress={() => setScope({ kind: 'group', name: g })}
          />
        ))}
        <ListRow
          icon={{ ios: 'checklist', android: 'checklist', web: 'checklist' }}
          iconColor="#34C759"
          title={tr('Выбрать вручную', 'Choose by hand')}
          subtitle={
            scope.kind === 'pick'
              ? tr(`Выбрано: ${picked.size}`, `Chosen: ${picked.size}`)
              : undefined
          }
          right={tick(scope.kind === 'pick')}
          chevron
          onPress={() => setPicking(true)}
        />
      </ListSection>
      <ServerPicker
        visible={picking}
        servers={real}
        picked={picked}
        onClose={(next) => {
          setPicking(false);
          if (next) {
            setPicked(next);
            setScope({ kind: 'pick' });
          }
        }}
      />
    </>
  );
}

/** Sheet with every server and a checkbox each. */
export function ServerPicker({
  visible,
  servers,
  picked,
  onClose,
}: {
  visible: boolean;
  servers: Server[];
  picked: Set<string>;
  onClose: (next: Set<string> | null) => void;
}) {
  const theme = useTheme();
  const [sel, setSel] = useState<Set<string>>(picked);
  const [q, setQ] = useState('');
  const query = q.trim().toLowerCase();
  const shown = query
    ? servers.filter((s) =>
        `${s.name} ${s.host} ${s.group ?? ''} ${(s.tags ?? []).join(' ')}`
          .toLowerCase()
          .includes(query),
      )
    : servers;
  const toggle = (id: string) =>
    setSel((cur) => {
      const n = new Set(cur);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const allShown = shown.length > 0 && shown.every((s) => sel.has(s.id));
  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      supportedOrientations={ALL_ORIENTATIONS}
      onShow={() => setSel(new Set(picked))}
      onRequestClose={() => onClose(null)}>
      <View style={[styles.sheet, { backgroundColor: theme.background }]}>
        <View style={styles.sheetBar}>
          <Pressable onPress={() => onClose(null)} hitSlop={10}>
            <ThemedText style={{ color: theme.accent }}>{tr('Отмена', 'Cancel')}</ThemedText>
          </Pressable>
          <ThemedText style={styles.sheetTitle}>
            {tr(`Выбрано: ${sel.size}`, `Chosen: ${sel.size}`)}
          </ThemedText>
          <Pressable onPress={() => onClose(sel)} hitSlop={10}>
            <ThemedText style={{ color: theme.accent, fontWeight: '600' }}>
              {tr('Готово', 'Done')}
            </ThemedText>
          </Pressable>
        </View>
        <ScrollView contentContainerStyle={styles.sheetContent} keyboardShouldPersistTaps="handled">
          <Input value={q} onChangeText={setQ} placeholder={tr('Поиск', 'Search')} />
          <ListSection
            headerRight={
              <Pressable
                hitSlop={8}
                onPress={() =>
                  setSel((cur) => {
                    const n = new Set(cur);
                    shown.forEach((s) => (allShown ? n.delete(s.id) : n.add(s.id)));
                    return n;
                  })
                }>
                <ThemedText style={{ color: theme.accent, fontSize: 13 }}>
                  {allShown ? tr('Снять все', 'Clear all') : tr('Выбрать все', 'Select all')}
                </ThemedText>
              </Pressable>
            }
            header={tr('Серверы', 'Servers')}>
            {shown.map((s) => (
              <ListRow
                key={s.id}
                icon={
                  sel.has(s.id)
                    ? { ios: 'checkmark.circle.fill', android: 'check_circle', web: 'check_circle' }
                    : {
                        ios: 'circle',
                        android: 'radio_button_unchecked',
                        web: 'radio_button_unchecked',
                      }
                }
                iconColor={sel.has(s.id) ? theme.accent : theme.textSecondary}
                title={s.name}
                subtitle={[s.group, s.host].filter(Boolean).join(' · ')}
                onPress={() => toggle(s.id)}
              />
            ))}
          </ListSection>
        </ScrollView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  sheet: { flex: 1 },
  sheetBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  sheetTitle: { fontWeight: '600' },
  sheetContent: {
    padding: Spacing.three,
    gap: Spacing.three,
    paddingBottom: 40,
    width: '100%',
    maxWidth: MaxContentWidth,
    alignSelf: 'center',
  },
});
