import { router } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { confirmAction, ErrorText, notify } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { botStatus, botUnhook, isBotKind, type BotStatus } from '@/lib/channels';
import { forEachServer, type PerServer } from '@/lib/fleet-ops';
import {
  deleteGlobalChannel,
  pushedTo,
  restartGlobalBot,
  targetsOf,
  useGlobalChannels,
  type Pushed,
} from '@/lib/global-channels';
import { tr } from '@/lib/i18n';
import { useServers } from '@/lib/servers';

type Job = 'check' | 'restart' | 'unhook' | 'delete';
type Health = { ok: boolean; text: string };

/** How the bot is doing on one server: what was sent there, and what the agent says. */
function healthOf(
  p: Pushed | undefined,
  s: PerServer<BotStatus> | undefined,
  commands: boolean,
): Health {
  const bad = (text: string) => ({ ok: false, text });
  if (!p) return bad(tr('ещё не отправлено', 'not sent yet'));
  if (p.error) return bad(p.error);
  if (!s) return { ok: true, text: tr('настроен', 'set up') };
  if (s.error || s.data?.error) return bad(s.error ?? s.data!.error!);
  if (!commands) return { ok: true, text: tr('токен работает', 'the token works') };
  if (s.data?.webhook) return bad(tr('сообщения уходят в вебхук', 'messages go to a webhook'));
  if (s.data?.run?.error) return bad(s.data.run.error);
  if (!s.data?.reading) return bad(tr('пока не читает сообщения', "isn't reading messages yet"));
  return { ok: true, text: tr('работает', 'working') };
}

/** State of a saved shared bot on every server; restart, webhook, deletion. */
export function BotManage({ id }: { id: string }) {
  const theme = useTheme();
  const { servers: all } = useServers();
  const global = useGlobalChannels();
  const [busy, setBusy] = useState<Job | null>(null);
  const [states, setStates] = useState<Record<string, PerServer<BotStatus>>>({});
  const [error, setError] = useState<unknown>(null);
  const channel = global.channels.find((c) => c.id === id);
  if (!channel) return null;
  const targets = targetsOf(channel, all);
  const isBot = isBotKind(channel.form.kind);
  const commands = isBot && channel.form.bot !== 'off';
  const answers = Object.values(states);
  const name = answers.find((r) => r.data?.bot)?.data?.bot;
  const hooked = answers.find((r) => r.data?.webhook)?.server;

  const run = async (job: Job, fn: () => Promise<unknown>) => {
    setBusy(job);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };

  const check = async () => {
    setStates({});
    const ready = targets.filter((s) => {
      const p = pushedTo(global.pushed, id, s.id);
      return p && !p.old;
    });
    await forEachServer(
      ready,
      (s) => botStatus(s, id),
      (r) => setStates((x) => ({ ...x, [r.server.id]: r })),
    );
  };
  const restart = async () => {
    await restartGlobalBot(id);
    notify(
      tr('Бот перезапускается', 'The bot is restarting'),
      tr('Через несколько секунд он снова ответит.', 'It answers again in a few seconds.'),
    );
  };
  const unhook = async () => {
    if (!hooked) return;
    await botUnhook(hooked, id);
    await check();
  };
  const remove = async () => {
    const yes = await confirmAction(
      tr('Удалить?', 'Delete?'),
      tr(
        'Алерты перестанут туда приходить со всех серверов, токен удалится с телефона и серверов. Сам бот в мессенджере останется.',
        'Alerts from all servers stop going there; the token is removed from the phone and the servers. The bot itself stays in the messenger.',
      ),
      tr('Удалить', 'Delete'),
    );
    if (!yes) return;
    await run('delete', async () => {
      await deleteGlobalChannel(id);
      router.back();
    });
  };

  const right = (job: Job) => (busy === job ? <ActivityIndicator /> : undefined);
  return (
    <>
      <ListSection
        header={name ? `@${name}` : tr('Состояние', 'State')}
        footer={tr(
          'Сообщения отправляют и читают сами серверы: телефон может быть выключен.',
          'The servers themselves send and read messages: the phone may be off.',
        )}>
        {targets.map((s) => {
          const h = healthOf(pushedTo(global.pushed, id, s.id), states[s.id], commands);
          return (
            <ListRow
              key={s.id}
              icon={{ ios: 'server.rack', android: 'dns', web: 'dns' }}
              iconColor={h.ok ? '#34C759' : '#FF9500'}
              title={s.name}
              subtitle={h.text}
            />
          );
        })}
        {isBot && (
          <ListRow
            icon={{ ios: 'stethoscope', android: 'troubleshoot', web: 'troubleshoot' }}
            iconColor="#0A84FF"
            title={tr('Проверить, работает ли', 'Check that it works')}
            titleColor={theme.accent}
            right={right('check')}
            onPress={busy ? undefined : () => void run('check', check)}
          />
        )}
        {commands && (
          <ListRow
            icon={{ ios: 'arrow.clockwise', android: 'restart_alt', web: 'restart_alt' }}
            iconColor="#FF9500"
            title={tr('Перезапустить бота', 'Restart the bot')}
            titleColor={theme.accent}
            right={right('restart')}
            onPress={busy ? undefined : () => void run('restart', restart)}
          />
        )}
        {commands && hooked && (
          <ListRow
            icon={{ ios: 'link', android: 'link_off', web: 'link_off' }}
            iconColor="#AF52DE"
            title={tr('Отключить вебхук', 'Remove the webhook')}
            titleColor={theme.accent}
            subtitle={tr(
              'С ним бот не отвечает на команды. Программа, которая его использует, перестанет получать сообщения.',
              'With it the bot ignores commands. The program using it stops receiving messages.',
            )}
            right={right('unhook')}
            onPress={busy ? undefined : () => void run('unhook', unhook)}
          />
        )}
        <ListRow
          icon={{ ios: 'trash.fill', android: 'delete', web: 'delete' }}
          iconColor={theme.danger}
          title={tr('Удалить', 'Delete')}
          titleColor={theme.danger}
          right={right('delete')}
          onPress={busy ? undefined : () => void remove()}
        />
      </ListSection>
      <ErrorText error={error} />
    </>
  );
}
