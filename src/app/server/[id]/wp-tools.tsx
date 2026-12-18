import { Stack, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { confirmAction, Input, notify } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { tr } from '@/lib/i18n';
import { getServer } from '@/lib/servers';
import { maintenance, MAINT_TITLES, searchReplace, type MaintenanceAction } from '@/lib/wp';
import { useBusyState } from '@/lib/refresh-tracker';

const ACTIONS: {
  a: MaintenanceAction;
  icon: { ios: string; android: string; web: string };
  color: string;
  hint: () => string;
}[] = [
  {
    a: 'cache',
    icon: { ios: 'trash.circle.fill', android: 'delete_sweep', web: 'delete_sweep' },
    color: '#FF9500',
    hint: () => tr('Redis / Memcached, если подключены', 'Redis / Memcached, if used'),
  },
  {
    a: 'transients',
    icon: { ios: 'clock.arrow.circlepath', android: 'history', web: 'history' },
    color: '#5856D6',
    hint: () => tr('Временные данные плагинов в базе', 'Temporary plugin data in the database'),
  },
  {
    a: 'cron',
    icon: { ios: 'timer', android: 'timer', web: 'timer' },
    color: '#0A84FF',
    hint: () => tr('Выполнить просроченные задачи', 'Run overdue tasks'),
  },
  {
    a: 'rewrite',
    icon: { ios: 'link', android: 'link', web: 'link' },
    color: '#34C759',
    hint: () => tr('Если страницы отдают 404', 'If pages return 404'),
  },
  {
    a: 'debug-on',
    icon: { ios: 'ladybug.fill', android: 'bug_report', web: 'bug_report' },
    color: '#8E8E93',
    hint: () => tr('Ошибки пишутся в wp-content/debug.log', 'Errors go to wp-content/debug.log'),
  },
  {
    a: 'debug-off',
    icon: { ios: 'ladybug', android: 'bug_report', web: 'bug_report' },
    color: '#8E8E93',
    hint: () => tr('Для рабочего сайта', 'For a live site'),
  },
];

/** Cache, transients, maintenance mode, cron, debug, domain search-replace. */
export default function WpToolsScreen() {
  const { id, path, maint } = useLocalSearchParams<{ id: string; path: string; maint?: string }>();
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');
  const [maintOn, setMaintOn] = useState(maint === '1');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [count, setCount] = useState<number | null>(null);

  const run = async (a: MaintenanceAction) => {
    const s = getServer(id);
    if (!s) return;
    setBusy(a);
    try {
      await maintenance(s, path, a);
      if (a === 'maint-on') setMaintOn(true);
      if (a === 'maint-off') setMaintOn(false);
      notify(MAINT_TITLES[a](), tr('Готово', 'Done'));
    } catch (e) {
      notify(tr('Не получилось', 'Failed'), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const dry = async () => {
    const s = getServer(id);
    if (!s) return;
    setBusy('dry');
    try {
      setCount(await searchReplace(s, path, from.trim(), to.trim(), true));
    } catch (e) {
      notify(tr('Не получилось', 'Failed'), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const replace = async () => {
    const s = getServer(id);
    if (!s) return;
    if (
      !(await confirmAction(
        tr('Заменить в базе?', 'Replace in the database?'),
        tr(
          `«${from.trim()}» → «${to.trim()}», изменений: ${count}. Перед заменой база сохранится в бэкапы.`,
          `"${from.trim()}" → "${to.trim()}", changes: ${count}. The database is backed up first.`,
        ),
        tr('Заменить', 'Replace'),
      ))
    )
      return;
    setBusy('replace');
    try {
      await searchReplace(s, path, from.trim(), to.trim(), false);
      notify(tr('Заменено', 'Replaced'), tr(`Изменений: ${count}`, `Changes: ${count}`));
      setCount(null);
    } catch (e) {
      notify(tr('Не получилось', 'Failed'), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Screen>
      <Stack.Screen options={{ title: tr('Обслуживание', 'Maintenance') }} />
      <ListSection
        header={tr('Режим обслуживания', 'Maintenance mode')}
        footer={tr(
          'Посетители видят «Сайт на обслуживании», админка тоже закрыта, пока режим включён.',
          'Visitors see "Briefly unavailable for scheduled maintenance"; the dashboard is closed too while it is on.',
        )}>
        <ListRow
          icon={{ ios: 'hammer.fill', android: 'construction', web: 'construction' }}
          iconColor={maintOn ? '#FF3B30' : '#8E8E93'}
          title={maintOn ? tr('Включён — выключить', 'On — turn off') : tr('Включить', 'Turn on')}
          onPress={busy ? undefined : () => run(maintOn ? 'maint-off' : 'maint-on')}
          right={busy === 'maint-on' || busy === 'maint-off' ? <ActivityIndicator /> : undefined}
        />
      </ListSection>

      <ListSection header={tr('Действия', 'Actions')}>
        {ACTIONS.map((x) => (
          <ListRow
            key={x.a}
            icon={x.icon as never}
            iconColor={x.color}
            title={MAINT_TITLES[x.a]()}
            subtitle={x.hint()}
            onPress={busy ? undefined : () => run(x.a)}
            right={busy === x.a ? <ActivityIndicator /> : undefined}
          />
        ))}
      </ListSection>

      <ListSection
        header={tr('Поиск и замена', 'Search and replace')}
        footer={tr(
          'Для переезда на другой домен: старый адрес → новый, во всех таблицах (с учётом сериализованных данных, guid не трогаем). Сначала считаем, сколько будет замен.',
          'For moving to another domain: old address → new, in every table (serialized data handled, guid untouched). It counts the changes first.',
        )}>
        <View style={styles.form}>
          <Input
            value={from}
            onChangeText={(t) => {
              setFrom(t);
              setCount(null);
            }}
            placeholder={tr('Что: https://old.example.com', 'Find: https://old.example.com')}
          />
          <Input
            value={to}
            onChangeText={(t) => {
              setTo(t);
              setCount(null);
            }}
            placeholder={tr(
              'На что: https://new.example.com',
              'Replace with: https://new.example.com',
            )}
          />
          {count !== null && (
            <ThemedText type="small" themeColor="textSecondary">
              {tr(`Будет изменений: ${count}`, `Changes to make: ${count}`)}
            </ThemedText>
          )}
          <View style={styles.buttons}>
            <Button
              title={tr('Посчитать', 'Count')}
              variant="secondary"
              loading={busy === 'dry'}
              disabled={!from.trim() || !!busy}
              onPress={dry}
            />
            <Button
              title={tr('Заменить', 'Replace')}
              variant="danger"
              loading={busy === 'replace'}
              disabled={!count || !!busy}
              onPress={replace}
            />
          </View>
        </View>
      </ListSection>
    </Screen>
  );
}

const styles = StyleSheet.create({
  form: { padding: Spacing.three, gap: Spacing.two },
  buttons: { flexDirection: 'row', gap: Spacing.two, justifyContent: 'flex-end' },
});
