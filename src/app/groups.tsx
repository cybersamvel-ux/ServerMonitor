import { SymbolView } from 'expo-symbols';
import { Alert, Pressable, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { askText } from '@/components/text-prompt';
import { SegmentedControl } from '@/components/segmented-control';
import { useTheme } from '@/hooks/use-theme';
import { showSheet } from '@/lib/action-sheet';
import {
  createGroup,
  deleteGroup,
  GROUP_COLORS,
  groupColor,
  groupNames,
  moveGroup,
  renameGroup,
  setGroupColor,
  setHomeView,
  useGroupsState,
  type HomeView,
} from '@/lib/groups';
import { pl, tr } from '@/lib/i18n';
import { useServers } from '@/lib/servers';

/** Group folders: create, rename, colour, order, delete; and how the home list is split. */
export default function GroupsScreen() {
  const theme = useTheme();
  const { servers } = useServers();
  const gs = useGroupsState();
  const names = groupNames(servers, gs);

  const add = async () => {
    const name = await askText({
      title: tr('Новая группа', 'New group'),
      message: tr('Например «Прод», «Клиенты», «Домашние»', 'E.g. "Production", "Clients", "Home"'),
    });
    if (name) createGroup(name, GROUP_COLORS[names.length % GROUP_COLORS.length]);
  };

  const menu = (g: string, i: number) =>
    showSheet(g, undefined, [
      {
        text: tr('Переименовать', 'Rename'),
        run: async () => {
          const name = await askText({ title: tr('Название группы', 'Group name'), value: g });
          if (name) renameGroup(g, name);
        },
      },
      ...(i > 0 ? [{ text: tr('Выше', 'Move up'), run: () => moveGroup(g, -1) }] : []),
      ...(i < names.length - 1
        ? [{ text: tr('Ниже', 'Move down'), run: () => moveGroup(g, 1) }]
        : []),
      {
        text: tr('Удалить группу', 'Delete group'),
        destructive: true,
        run: () =>
          Alert.alert(
            tr(`Удалить группу «${g}»?`, `Delete group "${g}"?`),
            tr('Серверы останутся, просто без группы.', 'The servers stay, just without a group.'),
            [
              { text: tr('Отмена', 'Cancel'), style: 'cancel' },
              {
                text: tr('Удалить', 'Delete'),
                style: 'destructive',
                onPress: () => deleteGroup(g),
              },
            ],
          ),
      },
    ]);

  return (
    <Screen skeleton={false}>
      <ListSection
        header={tr('Главный экран', 'Home screen')}
        footer={tr(
          'Группы — папки: у сервера одна группа. Метки — ярлыки: их может быть несколько, сервер с двумя метками виден в обеих секциях.',
          'Groups are folders: one per server. Tags are labels: a server can have several and shows under each.',
        )}>
        <View style={styles.pad}>
          <SegmentedControl<HomeView>
            value={gs.view}
            onChange={setHomeView}
            options={[
              { value: 'groups', label: tr('Группы', 'Groups') },
              { value: 'tags', label: tr('Метки', 'Tags') },
              { value: 'list', label: tr('Списком', 'List') },
            ]}
          />
        </View>
      </ListSection>

      <ListSection
        header={tr('Группы', 'Groups')}
        footer={
          names.length
            ? tr(
                'Нажмите на группу, чтобы переименовать, передвинуть или удалить. Серверы в группу добавляются в их настройках («Группа и заметки») или массово: «Выбрать несколько» → «Группа».',
                'Tap a group to rename, move or delete it. Add servers in their settings ("Group and notes") or in bulk: "Select multiple" → "Group".',
              )
            : tr(
                'Групп пока нет. Например: «Прод», «Тест», «Клиент Альфа».',
                'No groups yet. For example: "Production", "Staging", "Client Alpha".',
              )
        }>
        {names.map((g, i) => {
          const count = servers.filter((s) => s.group === g).length;
          const color = groupColor(g, gs);
          return (
            <ListRow
              key={g}
              icon={{ ios: 'folder.fill', android: 'folder', web: 'folder' }}
              iconColor={color}
              title={g}
              subtitle={
                count
                  ? `${count} ${pl(count, 'сервер', 'сервера', 'серверов', 'server', 'servers')}`
                  : tr('Пустая', 'Empty')
              }
              onPress={() => menu(g, i)}
              extra={
                <View style={styles.colors}>
                  {GROUP_COLORS.map((c) => (
                    <Pressable
                      key={c}
                      onPress={() => setGroupColor(g, c)}
                      hitSlop={4}
                      accessibilityLabel={c}
                      style={[
                        styles.swatch,
                        { backgroundColor: c },
                        c === color && { borderColor: theme.text },
                      ]}>
                      {c === color && (
                        <SymbolView
                          name={{ ios: 'checkmark', android: 'check', web: 'check' }}
                          size={10}
                          weight="bold"
                          tintColor="#fff"
                        />
                      )}
                    </Pressable>
                  ))}
                </View>
              }
            />
          );
        })}
      </ListSection>

      <Button title={tr('Новая группа', 'New group')} onPress={add} />
    </Screen>
  );
}

const styles = StyleSheet.create({
  pad: { padding: 12 },
  colors: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 8 },
  swatch: {
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 2,
    borderColor: 'transparent',
    alignItems: 'center',
    justifyContent: 'center',
  },
});
