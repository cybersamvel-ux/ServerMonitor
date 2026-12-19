import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';

import { BotDelete, BotManage } from '@/components/bot-manage';
import { ChannelForm } from '@/components/channel-form';
import { BulkResults, type BulkRow } from '@/components/panel-bulk';
import { Screen } from '@/components/screen';
import { ScopeSection, useServerScope } from '@/components/server-scope';
import { ScreenSkeleton } from '@/components/skeleton';
import { ErrorText, notify } from '@/components/ui';
import {
  formOf,
  KIND_LABEL,
  newChannelId,
  testChannel,
  type ChannelForm as Form,
  type ChannelKind,
} from '@/lib/channels';
import {
  findGlobalChats,
  loadGlobalForm,
  pushGlobalChannels,
  saveGlobalChannel,
  useGlobalChannels,
} from '@/lib/global-channels';
import { tr } from '@/lib/i18n';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A bot or channel shared by many servers: its state, token, chat, people and servers. */
export default function BotScreen() {
  const { id, kind } = useLocalSearchParams<{ id?: string; kind: ChannelKind }>();
  const [form, setForm] = useState<Form | 'gone' | null>(() => (id ? null : formOf(kind)));
  const channel = useGlobalChannels().channels.find((c) => c.id === id);
  useEffect(() => {
    if (!id) return;
    let alive = true;
    loadGlobalForm(id).then((f) => alive && setForm(f ?? 'gone'));
    return () => {
      alive = false;
    };
  }, [id]);
  return (
    <Screen>
      <Stack.Screen options={{ title: KIND_LABEL[kind] }} />
      {form === 'gone' ? (
        <ErrorText error={tr('Этого бота уже нет.', 'This bot is gone.')} />
      ) : !form ? (
        <ScreenSkeleton sections={[3, 4]} />
      ) : (
        <Editor id={id} form={form} scopeIds={channel?.servers ?? null} />
      )}
    </Screen>
  );
}

function Editor({ id, form, scopeIds }: { id?: string; form: Form; scopeIds: string[] | null }) {
  const scope = useServerScope(scopeIds);
  const [channelId] = useState(() => id ?? newChannelId());
  const [rows, setRows] = useState<BulkRow[]>([]);

  const save = async (f: Form) => {
    const { servers } = scope;
    if (!servers.length)
      throw new Error(tr('Выберите хотя бы один сервер.', 'Choose at least one server.'));
    setRows([]);
    await saveGlobalChannel(channelId, f, scope.ids);
    const bad = new Set<string>();
    const failed: BulkRow[] = [];
    await pushGlobalChannels({
      channel: channelId,
      force: true,
      onRow: (r) => {
        if (!r.error) return;
        bad.add(r.server.id);
        failed.push({ line: r.server.name, ok: false, message: r.error });
        setRows([...failed]);
      },
    });
    const good = servers.filter((s) => !bad.has(s.id));
    if (!good.length)
      throw new Error(
        tr(
          'Сохранено в приложении, но ни один сервер настройку не принял. Отправлю снова, когда они будут готовы.',
          'Saved in the app, but no server took the settings. They are sent again once the servers are ready.',
        ),
      );
    // One message is enough to know the token and the chat are right.
    if (f.enabled)
      await testChannel(good[0], channelId).catch((e: unknown) => {
        throw new Error(
          tr(
            `Сохранено, но проверка не прошла. ${errText(e)}`,
            `Saved, but the test failed. ${errText(e)}`,
          ),
        );
      });
    if (failed.length) {
      notify(
        KIND_LABEL[f.kind],
        tr(
          `Работает на ${good.length} из ${servers.length}. Остальным отправлю позже.`,
          `Works on ${good.length} of ${servers.length}. The rest get it later.`,
        ),
      );
      return;
    }
    notify(
      KIND_LABEL[f.kind],
      f.enabled
        ? tr('Готово. Проверочное сообщение отправлено.', 'Done. A test message was sent.')
        : tr('Сохранено, сейчас выключен.', 'Saved, switched off for now.'),
    );
    router.back();
  };

  return (
    <>
      {id && <BotManage id={id} />}
      <ChannelForm
        initial={form}
        servers={scope.servers}
        lookup={(f) => findGlobalChats(f, scope.servers)}
        onSave={save}>
        <ScopeSection
          scope={scope}
          header={tr('Для каких серверов', 'For which servers')}
          footer={
            scope.ids
              ? tr(
                  'Только выбранные. Новые серверы сюда сами не попадут.',
                  "Only the chosen ones. New servers aren't added by themselves.",
                )
              : tr(
                  'Новые серверы подключатся сами. Отдельный сервер можно выключить на его экране «Алерты».',
                  'New servers join by themselves. A single server can be switched off on its Alerts screen.',
                )
          }
        />
      </ChannelForm>
      {rows.length > 0 && <BulkResults rows={rows} />}
      {id && <BotDelete id={id} />}
    </>
  );
}
