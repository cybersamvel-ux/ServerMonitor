import { useLocalSearchParams } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { StyleSheet, Switch, View } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { askText } from '@/components/text-prompt';
import { Chip, Field, Input, notify } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { groupNames, setServersGroup, useGroupsState } from '@/lib/groups';
import { reminderDay, syncPayReminder } from '@/lib/pay-reminder';
import {
  allTags,
  getServer,
  updateServer,
  useServer,
  useServers,
  type ServerNotes,
} from '@/lib/servers';
import { isEn, tr } from '@/lib/i18n';

const SUGGESTED = isEn ? ['prod', 'test', 'personal'] : ['прод', 'тест', 'личное'];

/** Group, tags and notes: provider, plan, billing day, who is responsible. */
export default function NotesScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const server = useServer(id);
  const { servers } = useServers();
  const [n, setN] = useState<ServerNotes>(() => server?.notes ?? {});
  const [newTag, setNewTag] = useState('');
  const gs = useGroupsState();
  const groups = groupNames(servers, gs);
  const tags = server?.tags ?? [];
  const known = [...new Set([...allTags(servers), ...SUGGESTED])].filter((t) => !tags.includes(t));

  // Notes are saved as you type (debounced), like the Notes app; leaving the screen
  // saves what's still pending.
  const first = useRef(true);
  const pending = useRef<ServerNotes | null>(null);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    pending.current = n;
    const t = setTimeout(() => {
      pending.current = null;
      updateServer(id, { notes: n });
    }, 400);
    return () => clearTimeout(t);
  }, [id, n]);
  useEffect(
    () => () => {
      if (pending.current) updateServer(id, { notes: pending.current });
    },
    [id],
  );

  const setTags = (next: string[]) => updateServer(id, { tags: next.length ? next : undefined });
  const addTag = (raw: string) => {
    const t = raw.trim().slice(0, 30);
    if (t && !tags.includes(t)) setTags([...tags, t]);
    setNewTag('');
  };

  const field = (
    key: 'provider' | 'plan' | 'price' | 'owner',
    label: string,
    placeholder: string,
  ) => (
    <Field label={label}>
      <Input
        value={n[key] ?? ''}
        onChangeText={(v) => setN((c) => ({ ...c, [key]: v || undefined }))}
        placeholder={placeholder}
        autoCapitalize="sentences"
      />
    </Field>
  );

  const setPay = async (patch: Partial<ServerNotes>) => {
    const next = { ...n, ...patch };
    setN(next);
    pending.current = null;
    updateServer(id, { notes: next });
    const s = getServer(id);
    if (s && !(await syncPayReminder(s)))
      notify(
        tr('Нет разрешения', 'No permission'),
        tr(
          'Разрешите уведомления для приложения в настройках телефона.',
          'Allow notifications for the app in your phone settings.',
        ),
      );
  };

  if (!server) return null;

  return (
    <Screen>
      <ListSection
        header={tr('Группа', 'Group')}
        footer={tr(
          'Папка на главном экране: у сервера одна группа. Группы, их цвет и порядок — в «Вид списка» → «Управлять группами».',
          'A folder on the home screen, one per server. Groups, their colour and order: list view → Manage groups.',
        )}>
        <View style={styles.pad}>
          <View style={styles.chips}>
            <Chip
              label={tr('Без группы', 'None')}
              active={!server.group}
              onPress={() => setServersGroup([id], null)}
            />
            {groups.map((g) => (
              <Chip
                key={g}
                label={g}
                active={server.group === g}
                onPress={() => setServersGroup([id], g)}
              />
            ))}
            <Chip
              label={tr('+ Новая', '+ New')}
              tone="accent"
              onPress={async () => {
                const name = await askText({ title: tr('Новая группа', 'New group') });
                if (name) setServersGroup([id], name);
              }}
            />
          </View>
        </View>
      </ListSection>

      <ListSection
        header={tr('Метки', 'Tags')}
        footer={tr(
          'Ярлыки, их может быть несколько. По ним фильтруется главный экран, а в виде «По меткам» серверы разложены по секциям.',
          'Labels, a server can have several. They filter the home screen, and the "By tag" view splits servers by them.',
        )}>
        <View style={styles.pad}>
          <View style={styles.chips}>
            {tags.map((t) => (
              <Chip
                key={t}
                label={`${t}  ✕`}
                active
                onPress={() => setTags(tags.filter((x) => x !== t))}
              />
            ))}
            {known.map((t) => (
              <Chip key={t} label={`+ ${t}`} onPress={() => addTag(t)} />
            ))}
          </View>
          <Input
            value={newTag}
            onChangeText={setNewTag}
            placeholder={tr('Новая метка, например «клиент Альфа»', 'New tag, e.g. "client Alpha"')}
            autoCapitalize="sentences"
            onSubmitEditing={() => addTag(newTag)}
            returnKeyType="done"
          />
        </View>
      </ListSection>

      <ListSection header={tr('Заметки', 'Notes')}>
        <View style={styles.pad}>
          {field('provider', tr('Провайдер', 'Provider'), 'Hetzner, Timeweb, Selectel…')}
          {field('plan', tr('Тариф', 'Plan'), tr('CX22, 2 vCPU / 4 ГБ', 'CX22, 2 vCPU / 4 GB'))}
          {field('price', tr('Стоимость', 'Price'), tr('5 € в месяц', '€5 per month'))}
          {field('owner', tr('Кто отвечает', 'Owner'), tr('Имя, контакт', 'Name, contact'))}
          <Field label={tr('Заметка', 'Note')}>
            <Input
              value={n.text ?? ''}
              onChangeText={(v) => setN((c) => ({ ...c, text: v || undefined }))}
              placeholder={tr(
                'Что здесь работает, доступы к панели провайдера (без паролей)…',
                'What runs here, provider panel access (no passwords)…',
              )}
              multiline
              autoCapitalize="sentences"
              style={styles.multi}
            />
          </Field>
        </View>
      </ListSection>

      <ListSection
        header={tr('Оплата', 'Billing')}
        footer={
          n.payDay
            ? n.payReminder
              ? tr(
                  `Напомню ${reminderDay(n.payDay)}-го числа каждого месяца в 10:00.`,
                  `I'll remind you on day ${reminderDay(n.payDay)} of each month at 10:00.`,
                )
              : tr(
                  'Включите напоминание, чтобы не пропустить оплату.',
                  'Turn on the reminder so you never miss a payment.',
                )
            : tr(
                'Укажите число месяца, когда списывается оплата.',
                'Enter the day of the month when payment is charged.',
              )
        }>
        <View style={styles.pad}>
          <Field label={tr('День оплаты', 'Billing day')}>
            <Input
              value={n.payDay ? String(n.payDay) : ''}
              onChangeText={(v) => {
                const d = parseInt(v.replace(/\D/g, ''), 10);
                setPay({ payDay: d >= 1 && d <= 31 ? d : undefined });
              }}
              keyboardType="number-pad"
              placeholder="1–31"
              maxLength={2}
            />
          </Field>
        </View>
        {!!n.payDay && (
          <ListRow
            icon={{ ios: 'creditcard.fill', android: 'payments', web: 'payments' }}
            iconColor="#34C759"
            title={tr('Напоминать накануне', 'Remind the day before')}
            right={
              <Switch
                value={!!n.payReminder}
                onValueChange={(v) => setPay({ payReminder: v || undefined })}
              />
            }
          />
        )}
      </ListSection>

      <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
        {tr(
          'Заметки и группы хранятся в приложении, на сервер не отправляются. Они попадают в файл экспорта и, если включена синхронизация, — зашифрованными на ваши другие устройства.',
          'Notes and groups stay in the app and are never sent to the server. They go into the export file and, with sync on, encrypted to your other devices.',
        )}
      </ThemedText>
    </Screen>
  );
}

const styles = StyleSheet.create({
  pad: { padding: 12, gap: 12 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  multi: { minHeight: 90, textAlignVertical: 'top' },
  small: { fontSize: 12, lineHeight: 16, paddingHorizontal: 16 },
});
