import { SymbolView } from 'expo-symbols';
import { Alert, Pressable, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { useTheme } from '@/hooks/use-theme';
import { tr } from '@/lib/i18n';
import { updateSettings, useSettings } from '@/lib/settings';
import { ALL_TOOLS, DEFAULT_FAVORITES, TOOL_SECTIONS, type ToolSection } from '@/lib/tools';

const MAX_FAVORITES = 12;

/** Server screen layout, the same for every server: favourites, hidden tools, section order. */
export default function DashboardLayoutScreen() {
  const theme = useTheme();
  const s = useSettings();
  const favorites = s.dashFavorites.filter((p) => ALL_TOOLS.some((t) => t.path === p));
  const order = [
    ...s.dashSectionOrder.filter((id) => TOOL_SECTIONS.some((x) => x.id === id)),
    ...TOOL_SECTIONS.map((x) => x.id).filter((id) => !s.dashSectionOrder.includes(id)),
  ] as ToolSection[];

  const move = <T,>(list: T[], i: number, d: number) => {
    const j = i + d;
    if (j < 0 || j >= list.length) return list;
    const next = [...list];
    [next[i], next[j]] = [next[j], next[i]];
    return next;
  };

  const toggleFav = (path: string) => {
    if (favorites.includes(path))
      updateSettings({ dashFavorites: favorites.filter((p) => p !== path) });
    else if (favorites.length >= MAX_FAVORITES)
      Alert.alert(
        tr('Избранное заполнено', 'Favourites are full'),
        tr(`Не больше ${MAX_FAVORITES} плиток.`, `At most ${MAX_FAVORITES} tiles.`),
      );
    else
      updateSettings({
        dashFavorites: [...favorites, path],
        dashHidden: s.dashHidden.filter((p) => p !== path),
      });
  };
  const toggleHidden = (path: string) =>
    updateSettings({
      dashHidden: s.dashHidden.includes(path)
        ? s.dashHidden.filter((p) => p !== path)
        : [...s.dashHidden, path],
      dashFavorites: favorites.filter((p) => p !== path),
    });

  const iconBtn = (
    name: 'star' | 'eye' | 'up' | 'down',
    on: boolean,
    onPress: () => void,
    label: string,
    disabled = false,
  ) => {
    const sym = {
      star: on ? 'star.fill' : 'star',
      eye: on ? 'eye.slash' : 'eye',
      up: 'chevron.up',
      down: 'chevron.down',
    }[name];
    const md = {
      star: on ? 'star' : 'star_outline',
      eye: on ? 'visibility_off' : 'visibility',
      up: 'expand_less',
      down: 'expand_more',
    }[name];
    return (
      <Pressable
        onPress={onPress}
        disabled={disabled}
        hitSlop={6}
        accessibilityRole="button"
        accessibilityLabel={label}
        style={({ pressed }) => [styles.btn, (pressed || disabled) && { opacity: 0.35 }]}>
        <SymbolView
          name={{ ios: sym as never, android: md as never, web: md as never }}
          size={18}
          tintColor={
            name === 'star' && on ? '#FFCC00' : name === 'eye' && on ? theme.danger : theme.accent
          }
        />
      </Pressable>
    );
  };

  return (
    <Screen skeleton={false}>
      <ListSection
        header={tr('Избранное', 'Favourites')}
        footer={tr(
          'Крупные плитки вверху экрана сервера. Если инструмента нет на сервере (например, Docker), плитка не показывается.',
          'Big tiles at the top of the server screen. A tool the server doesn’t have (e.g. Docker) is not shown.',
        )}>
        {favorites.map((p, i) => {
          const t = ALL_TOOLS.find((x) => x.path === p)!;
          return (
            <ListRow
              key={p}
              icon={t.icon}
              iconColor={t.color}
              title={t.title}
              right={
                <View style={styles.btns}>
                  {iconBtn(
                    'up',
                    false,
                    () => updateSettings({ dashFavorites: move(favorites, i, -1) }),
                    tr('Выше', 'Up'),
                    i === 0,
                  )}
                  {iconBtn(
                    'down',
                    false,
                    () => updateSettings({ dashFavorites: move(favorites, i, 1) }),
                    tr('Ниже', 'Down'),
                    i === favorites.length - 1,
                  )}
                  {iconBtn(
                    'star',
                    true,
                    () => toggleFav(p),
                    tr('Убрать из избранного', 'Remove from favourites'),
                  )}
                </View>
              }
            />
          );
        })}
        {!favorites.length && (
          <ThemedText themeColor="textSecondary" style={styles.empty}>
            {tr(
              'Нажмите ☆ у инструмента ниже, чтобы добавить его сюда.',
              'Tap ☆ on a tool below to add it here.',
            )}
          </ThemedText>
        )}
      </ListSection>

      <ListSection
        header={tr('Порядок разделов', 'Section order')}
        footer={tr(
          'Разделы на экране сервера можно сворачивать нажатием на заголовок.',
          'Tap a section header on the server screen to fold it.',
        )}>
        {order.map((id, i) => (
          <ListRow
            key={id}
            icon={{ ios: 'rectangle.stack', android: 'view_agenda', web: 'view_agenda' }}
            iconColor="#8E8E93"
            title={TOOL_SECTIONS.find((x) => x.id === id)!.title()}
            right={
              <View style={styles.btns}>
                {iconBtn(
                  'up',
                  false,
                  () => updateSettings({ dashSectionOrder: move(order, i, -1) }),
                  tr('Выше', 'Up'),
                  i === 0,
                )}
                {iconBtn(
                  'down',
                  false,
                  () => updateSettings({ dashSectionOrder: move(order, i, 1) }),
                  tr('Ниже', 'Down'),
                  i === order.length - 1,
                )}
              </View>
            }
          />
        ))}
      </ListSection>

      {order.map((id) => (
        <ListSection
          key={id}
          header={TOOL_SECTIONS.find((x) => x.id === id)!.title()}
          footer={
            id === order[order.length - 1]
              ? tr(
                  '☆ — в избранное, 👁 — скрыть с экрана сервера. Скрытые инструменты всё равно находятся поиском.',
                  '☆ adds to favourites, 👁 hides from the server screen. Hidden tools can still be found by search.',
                )
              : undefined
          }>
          {ALL_TOOLS.filter((t) => t.section === id).map((t) => {
            const hidden = s.dashHidden.includes(t.path);
            return (
              <ListRow
                key={t.path}
                icon={t.icon}
                iconColor={hidden ? '#8E8E93' : t.color}
                title={t.title}
                titleColor={hidden ? theme.textSecondary : undefined}
                subtitle={hidden ? tr('Скрыт', 'Hidden') : undefined}
                right={
                  <View style={styles.btns}>
                    {iconBtn(
                      'star',
                      favorites.includes(t.path),
                      () => toggleFav(t.path),
                      tr('Избранное', 'Favourite'),
                    )}
                    {iconBtn(
                      'eye',
                      hidden,
                      () => toggleHidden(t.path),
                      hidden ? tr('Показать', 'Show') : tr('Скрыть', 'Hide'),
                    )}
                  </View>
                }
              />
            );
          })}
        </ListSection>
      ))}

      <Button
        title={tr('Сбросить как было', 'Reset to default')}
        variant="secondary"
        onPress={() =>
          updateSettings({
            dashFavorites: DEFAULT_FAVORITES,
            dashHidden: [],
            dashSectionOrder: [],
            dashCollapsed: [],
          })
        }
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  btns: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  btn: { width: 34, height: 34, alignItems: 'center', justifyContent: 'center' },
  empty: { padding: 16, fontSize: 14 },
});
