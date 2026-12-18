import { useState } from 'react';
import { StyleSheet, Switch, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { SegmentedControl } from '@/components/segmented-control';
import { ServerPicker } from '@/components/server-scope';
import { askText } from '@/components/text-prompt';
import { ThemedText } from '@/components/themed-text';
import { Chip, Field, notify } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import type { BotChat, BotMember } from '@/lib/channels';
import { tr } from '@/lib/i18n';
import type { Server } from '@/lib/servers';

/** Who may talk to the bot: what each person may do and which servers they see. */
export function BotPeople({
  members,
  onChange,
  control,
  chat,
  chats,
  servers,
  searching,
  canSearch,
  onSearch,
}: {
  members: BotMember[];
  onChange: (next: BotMember[]) => void;
  /** The bot may change things at all. */
  control: boolean;
  /** The connected chat: in a private one its owner needs no entry here. */
  chat: string;
  chats: BotChat[];
  servers: Server[];
  searching: boolean;
  canSearch: boolean;
  onSearch: () => void;
}) {
  const theme = useTheme();
  const [open, setOpen] = useState<number | null>(null);
  const [picking, setPicking] = useState<number | null>(null);
  const group = chat.trim().startsWith('-') || chat.trim().startsWith('@');
  const found = chats.filter(
    (c) =>
      (c.type === 'private' || c.type === 'person') &&
      c.id !== chat.trim() &&
      !members.some((m) => String(m.id) === c.id),
  );
  const patch = (id: number, p: Partial<BotMember>) =>
    onChange(members.map((m) => (m.id === id ? { ...m, ...p } : m)));
  const add = (id: number, name?: string) => {
    onChange([...members, { id, name, role: 'read' }]);
    setOpen(id);
  };

  const byNumber = async () => {
    const raw = await askText({
      title: tr('Номер человека', "The person's number"),
      message: tr(
        'Бот присылает его на команду /id в личном чате.',
        'The bot sends it in reply to /id in a private chat.',
      ),
    });
    const id = Number(raw?.trim());
    if (!raw?.trim()) return;
    if (!Number.isSafeInteger(id) || id <= 0) {
      notify(
        tr('Это не номер человека', "That's not a person's number"),
        tr('Нужны только цифры.', 'Digits only.'),
      );
      return;
    }
    if (!members.some((m) => m.id === id)) add(id);
  };

  const summary = (m: BotMember) =>
    [
      m.role === 'control' && control ? tr('управляет', 'controls') : tr('смотрит', 'views'),
      servers.length > 1
        ? m.servers
          ? tr(`серверов: ${m.servers.length}`, `servers: ${m.servers.length}`)
          : tr('все серверы', 'all servers')
        : '',
      m.alerts ? tr('получает алерты', 'gets alerts') : '',
    ]
      .filter(Boolean)
      .join(' · ');

  const picked = members.find((m) => m.id === picking);
  return (
    <>
      <ListSection
        header={tr('Кому что можно', 'Who may do what')}
        footer={
          group
            ? members.length
              ? tr(
                  'В группе управляют только люди из списка с правом «Управляет», остальные смотрят. Каждый из списка может писать боту и лично.',
                  'In the group only people listed with “Controls” may change things, others just view. Everyone listed can also write to the bot privately.',
                )
              : tr(
                  'Пока список пуст, в группе управляют её администраторы, остальные смотрят.',
                  "While the list is empty, the group's admins control, others view.",
                )
            : tr(
                'Вы в своём чате можете всё, что разрешено выше. Добавьте других людей, чтобы бот отвечал и им. Посторонним он не показывает ничего.',
                'In your own chat you may do everything allowed above. Add people for the bot to answer them too. Strangers see nothing.',
              )
        }>
        {members.map((m) => (
          <View key={m.id}>
            <ListRow
              icon={{ ios: 'person.fill', android: 'person', web: 'person' }}
              iconColor={m.role === 'control' && control ? '#FF9500' : theme.accent}
              title={m.name || String(m.id)}
              subtitle={summary(m)}
              chevron
              onPress={() => setOpen(open === m.id ? null : m.id)}
            />
            {open === m.id && (
              <View style={styles.editor}>
                <SegmentedControl
                  value={m.role}
                  onChange={(role) => patch(m.id, { role })}
                  options={[
                    { value: 'read', label: tr('Смотрит', 'Views') },
                    { value: 'control', label: tr('Управляет', 'Controls') },
                  ]}
                />
                {m.role === 'control' && !control && (
                  <ThemedText type="small" themeColor="textSecondary">
                    {tr(
                      'Заработает, когда выше выбрано «Управлять».',
                      'Works once “Control” is chosen above.',
                    )}
                  </ThemedText>
                )}
                <View style={styles.row}>
                  <ThemedText style={styles.flex}>
                    {tr('Присылать алерты лично', 'Send alerts privately')}
                  </ThemedText>
                  <Switch
                    value={!!m.alerts}
                    onValueChange={(alerts) => patch(m.id, { alerts: alerts || undefined })}
                  />
                </View>
                {servers.length > 1 && (
                  <Field label={tr('Какие серверы видит', 'Servers they see')}>
                    <View style={styles.chips}>
                      <Chip
                        label={tr('Все', 'All')}
                        active={!m.servers}
                        onPress={() => patch(m.id, { servers: undefined })}
                      />
                      <Chip
                        label={
                          m.servers
                            ? tr(`Выбрано: ${m.servers.length}`, `Chosen: ${m.servers.length}`)
                            : tr('Выбрать', 'Choose')
                        }
                        active={!!m.servers}
                        onPress={() => setPicking(m.id)}
                      />
                    </View>
                  </Field>
                )}
                <Button
                  title={tr('Убрать доступ', 'Remove access')}
                  variant="secondary"
                  onPress={() => onChange(members.filter((x) => x.id !== m.id))}
                />
              </View>
            )}
          </View>
        ))}
        <View style={styles.editor}>
          {found.length > 0 && (
            <Field
              label={tr('Писали боту — нажмите, чтобы добавить', 'Wrote to the bot: tap to add')}>
              <View style={styles.chips}>
                {found.slice(0, 20).map((c) => (
                  <Chip
                    key={c.id}
                    label={`+ ${c.name || c.id}`}
                    tone="accent"
                    onPress={() => add(Number(c.id), c.name)}
                  />
                ))}
              </View>
            </Field>
          )}
          <View style={styles.chips}>
            <Chip
              label={searching ? tr('Ищу…', 'Searching…') : tr('Найти людей', 'Find people')}
              tone="accent"
              disabled={!canSearch}
              onPress={onSearch}
            />
            <Chip label={tr('По номеру', 'By number')} onPress={() => void byNumber()} />
          </View>
          <ThemedText type="small" themeColor="textSecondary">
            {tr(
              'Человек пишет боту /start и появляется здесь.',
              'The person sends /start to the bot and shows up here.',
            )}
          </ThemedText>
        </View>
      </ListSection>
      <ServerPicker
        visible={picking != null}
        servers={servers}
        picked={new Set(picked?.servers ?? [])}
        onClose={(next) => {
          // Nothing chosen isn't "all servers": the old choice stays.
          if (next?.size && picking != null) patch(picking, { servers: [...next] });
          setPicking(null);
        }}
      />
    </>
  );
}

const styles = StyleSheet.create({
  editor: { paddingHorizontal: Spacing.three, paddingVertical: Spacing.two, gap: Spacing.two },
  row: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  flex: { flex: 1 },
});
