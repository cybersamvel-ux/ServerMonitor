import { useLocalSearchParams } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { StyleSheet, Switch, View } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Chip, Field, Input, notify } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { reminderDay, syncPayReminder } from '@/lib/pay-reminder';
import {
  allTags,
  getServer,
  updateServer,
  useServer,
  useServers,
  type ServerNotes,
} from '@/lib/servers';

const SUGGESTED = ['прод', 'тест', 'личное'];

/** Groups and notes: provider, plan, billing day, who is responsible. */
export default function NotesScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const server = useServer(id);
  const { servers } = useServers();
  const [n, setN] = useState<ServerNotes>(() => server?.notes ?? {});
  const [newTag, setNewTag] = useState('');
  const tags = server?.tags ?? [];
  const known = [...new Set([...allTags(servers), ...SUGGESTED])].filter((t) => !tags.includes(t));

  // Notes are saved as you type (debounced), like the Notes app.
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    const t = setTimeout(() => updateServer(id, { notes: n }), 400);
    return () => clearTimeout(t);
  }, [id, n]);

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
    updateServer(id, { notes: next });
    const s = getServer(id);
    if (s && !(await syncPayReminder(s)))
      notify('Нет разрешения', 'Разрешите уведомления для приложения в настройках телефона.');
  };

  if (!server) return null;

  return (
    <Screen>
      <ListSection
        header="Группы"
        footer="По группам фильтруются серверы на главном экране; «Выбрать все» в отфильтрованном списке — массовые действия для всей группы.">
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
            placeholder="Новая группа, например «клиент Альфа»"
            autoCapitalize="sentences"
            onSubmitEditing={() => addTag(newTag)}
            returnKeyType="done"
          />
        </View>
      </ListSection>

      <ListSection header="Заметки">
        <View style={styles.pad}>
          {field('provider', 'Провайдер', 'Hetzner, Timeweb, Selectel…')}
          {field('plan', 'Тариф', 'CX22, 2 vCPU / 4 ГБ')}
          {field('price', 'Стоимость', '5 € в месяц')}
          {field('owner', 'Кто отвечает', 'Имя, контакт')}
          <Field label="Заметка">
            <Input
              value={n.text ?? ''}
              onChangeText={(v) => setN((c) => ({ ...c, text: v || undefined }))}
              placeholder="Что здесь работает, доступы к панели провайдера (без паролей)…"
              multiline
              autoCapitalize="sentences"
              style={styles.multi}
            />
          </Field>
        </View>
      </ListSection>

      <ListSection
        header="Оплата"
        footer={
          n.payDay
            ? n.payReminder
              ? `Напомню ${reminderDay(n.payDay)}-го числа каждого месяца в 10:00.`
              : 'Включите напоминание, чтобы не пропустить оплату.'
            : 'Укажите число месяца, когда списывается оплата.'
        }>
        <View style={styles.pad}>
          <Field label="День оплаты">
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
            title="Напоминать накануне"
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
        Заметки хранятся только на этом телефоне и попадают в файл экспорта.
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
