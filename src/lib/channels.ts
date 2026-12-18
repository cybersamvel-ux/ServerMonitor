/**
 * Extra alert channels of a server's agent: A-chat, Telegram, ntfy, e-mail, webhook
 * (agent 0.4.1+). Tokens and passwords live only on the server; the app sends
 * them once and afterwards sees just that they are set.
 */
import { Platform } from 'react-native';

import { base64Encode, runAgent, runAgentPayload } from './agent';
import { isEn, tr } from './i18n';
import type { Server } from './servers';

export const CHANNELS_MIN_AGENT = '0.4.1';

export type ChannelKind = 'achat' | 'telegram' | 'ntfy' | 'email' | 'webhook';
export type MailSecurity = 'tls' | 'starttls' | 'none';

export type Channel = {
  id: string;
  kind: ChannelKind;
  name?: string;
  enabled: boolean;
  level: 'all' | 'critical';
  url?: string;
  chat?: string;
  thread?: number;
  topic?: string;
  host?: string;
  port?: number;
  security?: MailSecurity;
  user?: string;
  from?: string;
  to?: string;
  hasToken?: boolean;
  hasPass?: boolean;
  hasSecret?: boolean;
  hasUrl?: boolean;
  /** Last deliveries, unix seconds. */
  state?: { okAt?: number; failAt?: number; error?: string };
};

/** The edit form: every field as text; secrets are blank when already saved. */
export type ChannelForm = {
  kind: ChannelKind;
  name: string;
  enabled: boolean;
  level: 'all' | 'critical';
  url: string;
  token: string;
  chat: string;
  thread: string;
  topic: string;
  secret: string;
  host: string;
  port: string;
  security: MailSecurity;
  user: string;
  pass: string;
  from: string;
  to: string;
};

export const KIND_LABEL: Record<ChannelKind, string> = {
  achat: 'A-chat',
  telegram: 'Telegram',
  ntfy: 'ntfy',
  email: tr('Почта', 'E-mail'),
  webhook: tr('Вебхук', 'Webhook'),
};

export const MAIL_PORT: Record<MailSecurity, number> = { tls: 465, starttls: 587, none: 25 };

export function formOf(kind: ChannelKind, c?: Channel): ChannelForm {
  return {
    kind,
    name: c?.name ?? '',
    enabled: c?.enabled ?? true,
    level: c?.level ?? 'all',
    url: c?.url ?? '',
    token: '',
    chat: c?.chat ?? '',
    thread: c?.thread ? String(c.thread) : '',
    topic: c?.topic ?? '',
    secret: '',
    // For a webhook the agent reports its address's host here.
    host: kind === 'email' ? (c?.host ?? '') : '',
    port: c?.port ? String(c.port) : '',
    security: c?.security ?? 'tls',
    user: c?.user ?? '',
    pass: '',
    from: c?.from ?? '',
    to: c?.to ?? '',
  };
}

/** What still has to be filled in; null = the form can be saved (the agent checks fully). */
export function formProblem(f: ChannelForm, saved?: Channel): string | null {
  const url = f.url.trim();
  if (url && !/^https?:\/\/[^\s/]+/i.test(url))
    return tr('Адрес начинается с https://', 'The address starts with https://');
  switch (f.kind) {
    case 'achat':
    case 'telegram':
      if (!f.token.trim() && !saved?.hasToken)
        return tr('Вставьте токен бота', 'Paste the bot token');
      if (!f.chat.trim()) return tr('Выберите чат', 'Choose a chat');
      return null;
    case 'ntfy':
      return /^[\w-]{1,64}$/.test(f.topic.trim())
        ? null
        : tr('Тема — латиница, цифры, _ и -', 'The topic has letters, digits, _ and -');
    case 'email':
      if (!f.host.trim()) return tr('Укажите SMTP-сервер', 'Enter the SMTP server');
      if (!f.to.includes('@')) return tr('Укажите, кому отправлять', 'Enter the recipient');
      if (!f.from.includes('@') && !f.user.includes('@'))
        return tr('Укажите отправителя', 'Enter the sender');
      if (f.user.trim() && !f.pass && !saved?.hasPass)
        return tr('Введите пароль', 'Enter the password');
      return null;
    case 'webhook':
      return url || saved?.hasUrl ? null : tr('Вставьте адрес', 'Paste the address');
  }
}

/** JSON for `push channel set`: only this kind's fields. */
export function channelPayload(f: ChannelForm, id: string) {
  const t = (s: string) => s.trim() || undefined;
  const num = (s: string) => (/^\d+$/.test(s.trim()) ? Number(s.trim()) : undefined);
  const base = {
    id,
    kind: f.kind,
    name: t(f.name),
    enabled: f.enabled,
    level: f.level,
    lang: isEn ? 'en' : 'ru',
  };
  switch (f.kind) {
    case 'achat':
    case 'telegram':
      return {
        ...base,
        url: t(f.url),
        token: t(f.token),
        chat: t(f.chat),
        thread: num(f.thread),
      };
    case 'ntfy':
      return { ...base, url: t(f.url), topic: t(f.topic), token: t(f.token) };
    case 'email':
      return {
        ...base,
        host: t(f.host),
        port: num(f.port) ?? MAIL_PORT[f.security],
        security: f.security,
        user: t(f.user),
        pass: f.pass || undefined,
        from: t(f.from),
        to: t(f.to),
      };
    case 'webhook':
      return { ...base, url: t(f.url), secret: f.secret || undefined };
  }
}

export const newChannelId = () =>
  `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

/** Where the alerts go, in one line. */
export function channelTarget(c: Channel) {
  switch (c.kind) {
    case 'achat':
    case 'telegram':
      return tr(`чат ${c.chat ?? ''}`, `chat ${c.chat ?? ''}`);
    case 'ntfy':
      return `${(c.url ?? '').replace(/^https?:\/\//, '')}/${c.topic ?? ''}`;
    case 'email':
      return c.to ?? '';
    case 'webhook':
      return c.host ?? '';
  }
}

export const CHANNELS_ARGS = ['push', 'channel', 'list'];

const encode = (v: unknown) => base64Encode(JSON.stringify(v));

export function saveChannel(server: Server, f: ChannelForm, id: string) {
  return runAgentPayload<Channel>(
    server,
    ['push', 'channel', 'set'],
    encode(channelPayload(f, id)),
  );
}

/** Switches a saved channel on or off; its secrets stay as they are. */
export function setChannelEnabled(server: Server, c: Channel, enabled: boolean) {
  return saveChannel(server, { ...formOf(c.kind, c), enabled }, c.id);
}

export function removeChannel(server: Server, id: string) {
  return runAgent(server, ['push', 'channel', 'remove', id], { root: true });
}

export function testChannel(server: Server, id: string) {
  return runAgent(server, ['push', 'channel', 'test', id], { root: true });
}

export type BotKind = 'achat' | 'telegram';
export type BotChat = { id: string; name: string; type: string; thread?: number; topic?: string };
export type BotChats = {
  /** The bot's @name without @. */
  bot?: string;
  /** Its updates go to a webhook, so chats can't be found this way. */
  webhook?: boolean;
  chats: BotChat[];
};

/** Chats the bot was seen in lately; a blank token = the saved channel's one. */
export function findBotChats(server: Server, f: ChannelForm, id?: string) {
  return runAgentPayload<BotChats>(
    server,
    ['push', 'channel', 'chats'],
    encode({
      id,
      kind: f.kind,
      token: f.token.trim() || undefined,
      url: f.url.trim() || undefined,
    }),
  );
}

/** Opens the bot's chat, or the app's own picker of a group or channel to add it to. */
export function botLink(kind: BotKind, bot: string, where: 'chat' | 'group' | 'channel') {
  const name = encodeURIComponent(bot);
  const base = kind === 'achat' ? `https://a-chat.app/b/${name}` : `https://t.me/${name}`;
  const right = kind === 'achat' ? 'can_post_messages' : 'post_messages';
  if (where === 'group') return `${base}?startgroup=alerts`;
  if (where === 'channel') return `${base}?startchannel=alerts&admin=${right}`;
  return `${base}?start=alerts`;
}

/** Where a new bot is made. */
export const BOT_MAKER: Record<BotKind, { name: string; url: string }> = {
  achat: { name: '@achatbot', url: 'https://a-chat.app/b/achatbot' },
  telegram: { name: '@BotFather', url: 'https://t.me/BotFather' },
};

export const ACHAT_INSTALL =
  Platform.OS === 'ios' ? 'https://apps.apple.com/app/id6832158157' : 'https://a-chat.app/';
