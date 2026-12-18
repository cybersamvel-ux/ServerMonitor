import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';

import { ChannelForm } from '@/components/channel-form';
import { Screen } from '@/components/screen';
import { ScreenSkeleton } from '@/components/skeleton';
import { ErrorText, notify } from '@/components/ui';
import { useAgentQuery } from '@/lib/agent';
import {
  CHANNELS_ARGS,
  findBotChats,
  formOf,
  KIND_LABEL,
  newChannelId,
  saveChannel,
  testChannel,
  type Channel,
  type ChannelForm as Form,
  type ChannelKind,
} from '@/lib/channels';
import { tr } from '@/lib/i18n';
import { getServer, type Server } from '@/lib/servers';

const NO_SERVERS: Server[] = [];

/** Adds or edits a bot or channel of this server only; loads the saved one when editing. */
export default function ChannelEditScreen() {
  const { id, kind, channel } = useLocalSearchParams<{
    id: string;
    kind: ChannelKind;
    channel?: string;
  }>();
  const q = useAgentQuery<{ channels: Channel[] }>(channel ? id : undefined, CHANNELS_ARGS, {
    root: true,
  });
  const saved = q.data?.channels.find((c) => c.id === channel);
  const [channelId] = useState(() => channel ?? newChannelId());

  const server = () => {
    const s = getServer(id);
    if (!s) throw new Error(tr('Сервер удалён', 'The server is gone'));
    return s;
  };
  const save = async (f: Form) => {
    const s = server();
    await saveChannel(s, f, channelId);
    if (f.enabled)
      await testChannel(s, channelId).catch((e: unknown) => {
        // Stay here: the settings most likely need a fix.
        const why = e instanceof Error ? e.message : String(e);
        throw new Error(
          tr(`Сохранено, но проверка не прошла. ${why}`, `Saved, but the test failed. ${why}`),
        );
      });
    notify(
      KIND_LABEL[kind],
      f.enabled
        ? tr('Сохранено. Проверочное сообщение отправлено.', 'Saved. A test message was sent.')
        : tr('Сохранено, канал выключен.', 'Saved, the channel is off.'),
    );
    router.back();
  };

  return (
    <Screen>
      <Stack.Screen options={{ title: KIND_LABEL[kind] }} />
      {channel && !saved ? (
        q.error || q.data ? (
          <ErrorText error={q.error ?? tr('Канал уже удалён.', 'The channel is gone.')} />
        ) : (
          <ScreenSkeleton sections={[4]} />
        )
      ) : (
        <ChannelForm
          key={saved?.id ?? 'new'}
          initial={formOf(kind, saved)}
          saved={saved}
          servers={NO_SERVERS}
          lookup={async (f) => findBotChats(server(), f, saved?.id)}
          onSave={save}
        />
      )}
    </Screen>
  );
}
