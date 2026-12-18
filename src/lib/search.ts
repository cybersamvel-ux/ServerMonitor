import type { SymbolViewProps } from 'expo-symbols';

import { tr } from './i18n';
import type { Server } from './servers';
import type { Snippet } from './snippets';
import { ALL_TOOLS } from './tools';

/** One thing the global search can open. */
export type SearchItem = {
  id: string;
  kind: 'server' | 'tool' | 'setting' | 'screen' | 'command';
  title: string;
  subtitle?: string;
  icon: SymbolViewProps['name'];
  color: string;
  /** expo-router href */
  href: string;
  /** Extra words it is found by (not shown). */
  words?: string;
};

const ic = (ios: string, md: string) => ({ ios, android: md, web: md }) as SymbolViewProps['name'];

/** Settings sections: `section` is the anchor the settings screen scrolls to. */
export function settingItems(): SearchItem[] {
  const s = (
    section: string,
    title: string,
    words: string,
    icon: SymbolViewProps['name'],
    color: string,
  ) => ({
    id: `set:${section}`,
    kind: 'setting' as const,
    title,
    subtitle: tr('Настройки', 'Settings'),
    icon,
    color,
    href: `/settings?section=${section}`,
    words,
  });
  return [
    s(
      'appearance',
      tr('Оформление', 'Appearance'),
      'тема тёмная светлая dark light theme',
      ic('paintbrush.fill', 'palette'),
      '#AF52DE',
    ),
    s(
      'refresh',
      tr('Обновление данных', 'Data refresh'),
      'интервал частота опрос refresh interval polling',
      ic('arrow.clockwise', 'refresh'),
      '#0A84FF',
    ),
    s(
      'notifications',
      tr('Уведомления', 'Notifications'),
      'push алерты оповещения фон background alerts',
      ic('bell.badge.fill', 'notifications'),
      '#FF3B30',
    ),
    s(
      'sync',
      tr('Синхронизация', 'Sync'),
      'icloud облако устройства sync cloud devices',
      ic('icloud.fill', 'cloud'),
      '#5AC8FA',
    ),
    s(
      'transfer',
      tr('Перенос на другое устройство', 'Move to another device'),
      'экспорт импорт qr перенос export import transfer',
      ic('qrcode', 'qr_code'),
      '#34C759',
    ),
    s(
      'quiet',
      tr('Тихие часы', 'Quiet hours'),
      'ночь не беспокоить night do not disturb',
      ic('moon.fill', 'bedtime'),
      '#5856D6',
    ),
    s(
      'reminders',
      tr('Напоминания', 'Reminders'),
      'оплата счёт billing reminder',
      ic('calendar', 'event'),
      '#FF9500',
    ),
    s(
      'digest',
      tr('Сводка', 'Digest'),
      'отчёт ежедневный еженедельный report daily weekly',
      ic('doc.text.fill', 'article'),
      '#30B0C7',
    ),
    s(
      'security',
      tr('Безопасность', 'Security'),
      'код-пароль pin face id touch id блокировка lock passcode',
      ic('lock.fill', 'lock'),
      '#34C759',
    ),
    s(
      'agent',
      tr('Агент smagent', 'smagent agent'),
      'обновление агента auto update agent',
      ic('cpu', 'memory'),
      '#8E8E93',
    ),
    s(
      'privacy',
      tr('Конфиденциальность', 'Privacy'),
      'скрыть адреса ip скриншоты hide addresses',
      ic('eye.slash.fill', 'visibility_off'),
      '#8E8E93',
    ),
    s(
      'connections',
      tr('Подключения', 'Connections'),
      'ssh таймаут timeout keepalive',
      ic('network', 'lan'),
      '#0A84FF',
    ),
    s(
      'phonekey',
      tr('SSH-ключ этого телефона', "This phone's SSH key"),
      'ключ ed25519 key',
      ic('key.fill', 'key'),
      '#FFCC00',
    ),
    s(
      'about',
      tr('О приложении', 'About'),
      'версия version подписка',
      ic('info.circle.fill', 'info'),
      '#8E8E93',
    ),
  ];
}

export function screenItems(): SearchItem[] {
  const x = (
    id: string,
    title: string,
    href: string,
    words: string,
    icon: SymbolViewProps['name'],
    color: string,
  ) => ({
    id: `scr:${id}`,
    kind: 'screen' as const,
    title,
    href,
    words,
    icon,
    color,
  });
  return [
    x(
      'add',
      tr('Добавить сервер', 'Add server'),
      '/add-server',
      'новый new create',
      ic('plus.circle.fill', 'add_circle'),
      '#34C759',
    ),
    x(
      'import',
      tr('Импорт серверов', 'Import servers'),
      '/import-servers',
      'массово csv список bulk ssh config',
      ic('square.and.arrow.down.on.square.fill', 'upload'),
      '#0A84FF',
    ),
    x(
      'fleet',
      tr('Массовые операции', 'Bulk operations'),
      '/fleet',
      'ip адреса домены dns службы nginx apache php mysql перезапуск restart domains services',
      ic('square.stack.3d.up.fill', 'layers'),
      '#5856D6',
    ),
    x(
      'alerts',
      tr('Алерты и боты', 'Alerts and bots'),
      '/alerts',
      'a-chat ачат telegram телеграм бот bot канал почта ntfy webhook уведомления тишина доступность',
      ic('bell.fill', 'notifications'),
      '#1A62F2',
    ),
    x(
      'alerts-rules',
      tr('Правила алертов для многих серверов', 'Alert rules for many servers'),
      '/alerts-rules',
      'cpu диск память порог массово bulk threshold',
      ic('slider.horizontal.3', 'tune'),
      '#FF9500',
    ),
    x(
      'groups',
      tr('Группы серверов', 'Server groups'),
      '/groups',
      'папки folders',
      ic('folder.fill', 'folder'),
      '#FF9500',
    ),
    x(
      'commands',
      tr('Команды', 'Commands'),
      '/snippets',
      'сниппеты скрипты snippets scripts',
      ic('terminal.fill', 'terminal'),
      '#34C759',
    ),
    x(
      'log',
      tr('Журнал действий', 'Activity log'),
      '/action-log',
      'история history',
      ic('list.bullet.rectangle', 'list'),
      '#8E8E93',
    ),
    x(
      'compare',
      tr('Сравнить серверы', 'Compare servers'),
      '/compare',
      'неделя график week chart',
      ic('chart.xyaxis.line', 'monitoring'),
      '#0A84FF',
    ),
    x(
      'reorder',
      tr('Порядок серверов', 'Server order'),
      '/reorder',
      'сортировка sort',
      ic('arrow.up.arrow.down', 'swap_vert'),
      '#8E8E93',
    ),
    x(
      'layout',
      tr('Настроить экран сервера', 'Customise the server screen'),
      '/dashboard-layout',
      'избранное плитки скрыть favourites tiles',
      ic('slider.horizontal.3', 'tune'),
      '#8E8E93',
    ),
    x(
      'settings',
      tr('Настройки', 'Settings'),
      '/settings',
      'settings',
      ic('gearshape.fill', 'settings'),
      '#8E8E93',
    ),
  ];
}

const norm = (s: string) => s.toLowerCase().replace(/ё/g, 'е');

/** How well `item` matches every word of the query (0 = not at all). */
function score(item: { title: string; subtitle?: string; words?: string }, words: string[]) {
  const title = norm(item.title);
  const all = norm(`${item.title} ${item.subtitle ?? ''} ${item.words ?? ''}`);
  let total = 0;
  for (const w of words) {
    if (title.startsWith(w)) total += 3;
    else if (title.split(/[\s/·,-]+/).some((p) => p.startsWith(w))) total += 2;
    else if (all.includes(w)) total += 1;
    else return 0;
  }
  return total;
}

/**
 * Searches servers, each server's tools ("docker test" → Docker on Test), settings,
 * screens and saved commands. `recent` puts recently opened servers first.
 */
export function searchAll(
  query: string,
  data: { servers: Server[]; snippets: Snippet[]; recent: string[] },
): SearchItem[] {
  const words = norm(query).split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const rank = (id: string) => {
    const i = data.recent.indexOf(id);
    return i < 0 ? 0 : 0.5 - i * 0.01;
  };
  const out: { item: SearchItem; score: number }[] = [];
  const push = (item: SearchItem, sc: number) => sc > 0 && out.push({ item, score: sc });

  for (const s of data.servers) {
    const serverText = {
      title: s.name,
      words: `${s.host} ${s.username} ${s.group ?? ''} ${(s.tags ?? []).join(' ')}`,
    };
    push(
      {
        id: `srv:${s.id}`,
        kind: 'server',
        title: s.name,
        subtitle: [s.group, s.host].filter(Boolean).join(' · '),
        icon: ic('server.rack', 'dns'),
        color: '#0A84FF',
        href: `/server/${s.id}`,
        words: serverText.words,
      },
      score(serverText, words) + 1 + rank(s.id),
    );
    // A tool on a server: some words name the server, the rest the tool.
    for (const t of ALL_TOOLS) {
      const toolText = { title: t.title, words: `${t.path} ${t.hint}` };
      const sw = words.filter((w) => score(serverText, [w]) > 0);
      const tw = words.filter((w) => !sw.includes(w));
      if (!sw.length || !tw.length) continue;
      const sc = score(toolText, tw);
      if (sc)
        push(
          {
            id: `tool:${s.id}:${t.path}`,
            kind: 'tool',
            title: `${t.title} · ${s.name}`,
            subtitle: t.hint,
            icon: t.icon,
            color: t.color,
            href: t.path === 'snippets' ? `/snippets?servers=${s.id}` : `/server/${s.id}/${t.path}`,
          },
          sc + score(serverText, sw) + rank(s.id),
        );
    }
  }
  // A tool without a server name: on the most recent server (or the only one).
  const first =
    data.recent.map((id) => data.servers.find((s) => s.id === id)).find(Boolean) ??
    (data.servers.length === 1 ? data.servers[0] : undefined);
  if (first)
    for (const t of ALL_TOOLS) {
      const sc = score({ title: t.title, words: `${t.path} ${t.hint}` }, words);
      if (sc)
        push(
          {
            id: `tool:${first.id}:${t.path}`,
            kind: 'tool',
            title: `${t.title} · ${first.name}`,
            subtitle: t.hint,
            icon: t.icon,
            color: t.color,
            href:
              t.path === 'snippets'
                ? `/snippets?servers=${first.id}`
                : `/server/${first.id}/${t.path}`,
          },
          sc,
        );
    }
  for (const it of [...settingItems(), ...screenItems()]) push(it, score(it, words));
  for (const c of data.snippets)
    push(
      {
        id: `cmd:${c.id}`,
        kind: 'command',
        title: c.name,
        subtitle: c.command,
        icon: ic('chevron.left.forwardslash.chevron.right', 'code'),
        color: '#34C759',
        href: '/snippets',
      },
      score({ title: c.name, words: c.command }, words),
    );

  const seen = new Set<string>();
  return out
    .sort((a, b) => b.score - a.score)
    .map((x) => x.item)
    .filter((it) => !seen.has(it.id) && !!seen.add(it.id))
    .slice(0, 40);
}
