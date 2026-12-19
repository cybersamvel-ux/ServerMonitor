/**
 * Extra alert channels of a server's agent: A-chat, Telegram, ntfy, e-mail, webhook
 * (agent 0.4.1+). Tokens and passwords live only on the server; the app sends
 * them once and afterwards sees just that they are set.
 */
import { Platform } from 'react-native';

import { base64Encode, runAgent, runAgentPayload } from './agent';
import { isEn, tr } from './i18n';
import type { Server } from './servers';
import { DIGEST_DEFAULT, type DigestSettings } from './settings';
import { timeZone } from './time-zone';

export const CHANNELS_MIN_AGENT = '0.4.1';

export type ChannelKind = 'achat' | 'telegram' | 'ntfy' | 'email' | 'webhook';
export type MailSecurity = 'tls' | 'starttls' | 'none';

/** What the chat may do with the server: nothing, look, or also restart things. */
export type BotAccess = 'off' | 'read' | 'control';

/** A person with access of their own, besides the connected chat. */
export type BotMember = {
  id: number;
  name?: string;
  role: 'read' | 'control';
  /** Servers they see; none = all. Ids in the app, short keys on the agent. */
  servers?: string[];
  /** Also gets the alerts in their private chat with the bot. */
  alerts?: boolean;
};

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
  bot?: 'read' | 'control';
  members?: BotMember[];
  rev?: number;
  digest?: { every: 'day' | 'week'; at: number; weekday?: number; tz?: string };
  /** Last deliveries, unix seconds. */
  state?: {
    okAt?: number;
    failAt?: number;
    error?: string;
    /** Agent 0.4.3+: alerts kept back by the “critical only” level. */
    skipped?: number;
    skippedTitle?: string;
  };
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
  bot: BotAccess;
  members: BotMember[];
  digest: DigestSettings;
  /** Changed to restart the bot. */
  rev?: number;
};

export const isBotKind = (kind: ChannelKind): kind is BotKind =>
  kind === 'achat' || kind === 'telegram';

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const pad = (n: number) => String(n).padStart(2, '0');

function digestForm(d: Channel['digest']): DigestSettings {
  if (!d) return DIGEST_DEFAULT;
  return {
    every: d.every,
    at: `${pad(Math.floor(d.at / 60))}:${pad(d.at % 60)}`,
    weekday: WEEKDAYS[d.weekday ?? 1] ?? 'mon',
  };
}

function digestPayload(d: DigestSettings) {
  if (d.every === 'off') return undefined;
  const [h, m] = d.at.split(':').map(Number);
  return {
    every: d.every,
    at: h * 60 + m,
    weekday: Math.max(0, WEEKDAYS.indexOf(d.weekday)),
    tz: timeZone(),
  };
}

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
    // A new bot answers questions right away; changing things is a choice.
    bot: c ? (c.bot ?? 'off') : 'read',
    members: c?.members ?? [],
    digest: digestForm(c?.digest),
    rev: c?.rev,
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
    digest: digestPayload(f.digest),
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
        ...(f.bot === 'off'
          ? {}
          : { bot: f.bot, members: f.members.length ? f.members : undefined, rev: f.rev }),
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

/** What “critical only” keeps back: the usual answer to “the test came, the alerts don't”. */
export function keptBack(c?: Pick<Channel, 'state'>) {
  const s = c?.state;
  if (s?.skipped && s.skippedTitle)
    return tr(
      `Пропущено алертов: ${s.skipped}. Последний: ${s.skippedTitle}`,
      `Alerts kept back: ${s.skipped}. The last one: ${s.skippedTitle}`,
    );
  return tr(
    'Сейчас не приходят процессор, нагрузка, трафик, SSL, бэкапы, обновления и входы.',
    "CPU, load, traffic, SSL, backups, updates and logins don't arrive now.",
  );
}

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

/** What the bot lets people do, in one line; '' = alerts only. */
export function botSummary(f: Pick<ChannelForm, 'kind' | 'bot' | 'members'>) {
  if (!isBotKind(f.kind) || f.bot === 'off') return '';
  const people = f.members.length;
  return [
    f.bot === 'control' ? tr('управление', 'control') : tr('просмотр', 'view only'),
    people ? tr(`людей: ${people}`, `people: ${people}`) : '',
  ]
    .filter(Boolean)
    .join(', ');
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

/** State of a saved bot as one server sees it. */
export type BotStatus = {
  bot?: string;
  name?: string;
  /** The messenger refused the token, or the server can't reach it. */
  error?: string;
  webhook?: boolean;
  /** The owner switched inline mode on (agent 0.4.3+). */
  inline?: boolean;
  chats: BotChat[];
  /** When this server's agent last read the bot's messages, unix seconds. */
  run?: { started: number; at: number; error?: string };
  /** The run is recent: the agent is reading the bot right now. */
  reading?: boolean;
};

export async function botStatus(server: Server, id: string): Promise<BotStatus> {
  const s = await runAgent<BotStatus>(server, ['push', 'channel', 'bot', id], { root: true });
  // The agent notes its reading once a minute.
  return { ...s, reading: !!s.run && Date.now() / 1000 - s.run.at < 180 };
}

/** Removes the bot's webhook, which keeps the agent from reading messages. */
export function botUnhook(server: Server, id: string) {
  return runAgent(server, ['push', 'channel', 'unhook', id], { root: true });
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
