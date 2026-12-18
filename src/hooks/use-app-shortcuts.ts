import * as QuickActions from 'expo-quick-actions';
import { router, usePathname, type Href } from 'expo-router';
import { useEffect, useRef } from 'react';
import { Platform } from 'react-native';

import { KeyCommands, type KeyCommand } from '../../modules/key-commands';
import { tr } from '@/lib/i18n';
import { noteRecentServer, useRecentServers } from '@/lib/recent';
import { useServers } from '@/lib/servers';

/** Server id of the screen in front, if it is one of a server's screens. */
function serverOf(path: string) {
  return /^\/server\/([^/]+)/.exec(path)?.[1];
}

function go(href: string) {
  router.push(href as Href);
}

/**
 * App-wide shortcuts: hardware keyboard (iPad, Mac; web too) and the actions on a
 * long press of the app icon (search, add a server, the last servers, a terminal).
 */
export function useAppShortcuts() {
  const path = usePathname();
  const { servers } = useServers();
  const recent = useRecentServers();
  const current = serverOf(path);

  useEffect(() => {
    if (current) noteRecentServer(current);
  }, [current]);

  // What the keys do depends on the screen in front: kept in a ref for the listener.
  const state = useRef({ path, current, servers });
  useEffect(() => {
    state.current = { path, current, servers };
  });

  useEffect(() => {
    const run = (id: string) => {
      const { current: cur, servers: list } = state.current;
      if (id === 'search') go('/search');
      else if (id === 'add') go('/add-server');
      else if (id === 'settings') go('/settings');
      else if (id === 'home') router.dismissTo('/');
      else if (id === 'back') router.canGoBack() && router.back();
      else if (id === 'terminal' && cur) go(`/server/${cur}/terminal`);
      else if (id === 'logs' && cur) go(`/server/${cur}/logs`);
      else if (id === 'files' && cur) go(`/server/${cur}/files`);
      else if (id.startsWith('srv')) {
        const s = list[Number(id.slice(3)) - 1];
        if (s) go(`/server/${s.id}`);
      }
    };
    const cmds: KeyCommand[] = [
      { id: 'search', title: tr('Поиск', 'Search'), input: 'k', modifiers: ['cmd'] },
      { id: 'search', title: tr('Поиск', 'Search'), input: 'f', modifiers: ['cmd', 'shift'] },
      { id: 'add', title: tr('Добавить сервер', 'Add server'), input: 'n', modifiers: ['cmd'] },
      { id: 'settings', title: tr('Настройки', 'Settings'), input: ',', modifiers: ['cmd'] },
      {
        id: 'home',
        title: tr('Все серверы', 'All servers'),
        input: 'h',
        modifiers: ['cmd', 'shift'],
      },
      { id: 'back', title: tr('Назад', 'Back'), input: '[', modifiers: ['cmd'] },
      { id: 'terminal', title: tr('Терминал', 'Terminal'), input: 't', modifiers: ['cmd'] },
      { id: 'logs', title: tr('Логи', 'Logs'), input: 'l', modifiers: ['cmd', 'shift'] },
      { id: 'files', title: tr('Файлы', 'Files'), input: 'o', modifiers: ['cmd', 'shift'] },
      ...Array.from({ length: 9 }, (_, i) => ({
        id: `srv${i + 1}`,
        title: `${tr('Сервер', 'Server')} ${i + 1}`,
        input: String(i + 1),
        modifiers: ['cmd'] as KeyCommand['modifiers'],
      })),
    ];
    if (KeyCommands) {
      KeyCommands.setCommands(cmds);
      const sub = KeyCommands.addListener('onKeyCommand', (e) => run(e.id));
      return () => sub.remove();
    }
    if (Platform.OS === 'web' && typeof document !== 'undefined') {
      const onKey = (e: KeyboardEvent) => {
        if (!(e.metaKey || e.ctrlKey)) return;
        const c = cmds.find(
          (k) =>
            k.input === e.key.toLowerCase() &&
            k.modifiers.includes('shift') === e.shiftKey &&
            !k.modifiers.includes('alt'),
        );
        if (!c) return;
        e.preventDefault();
        run(c.id);
      };
      document.addEventListener('keydown', onKey);
      return () => document.removeEventListener('keydown', onKey);
    }
  }, []);

  // Home screen quick actions: fixed ones plus the two servers opened last.
  useEffect(() => {
    if (Platform.OS === 'web') return;
    const last = recent
      .map((id) => servers.find((s) => s.id === id))
      .filter((s): s is NonNullable<typeof s> => !!s)
      .slice(0, 2);
    const items: QuickActions.Action[] = [
      {
        id: 'search',
        title: tr('Поиск', 'Search'),
        icon: Platform.OS === 'ios' ? 'symbol:magnifyingglass' : undefined,
        params: { href: '/search' },
      },
      ...last.map((s) => ({
        id: `srv:${s.id}`,
        title: s.name,
        subtitle: tr('Открыть сервер', 'Open server'),
        icon: Platform.OS === 'ios' ? 'symbol:server.rack' : undefined,
        params: { href: `/server/${s.id}` },
      })),
      ...(last[0]
        ? [
            {
              id: `term:${last[0].id}`,
              title: tr('Терминал', 'Terminal'),
              subtitle: last[0].name,
              icon: Platform.OS === 'ios' ? 'symbol:terminal' : undefined,
              params: { href: `/server/${last[0].id}/terminal` },
            },
          ]
        : [
            {
              id: 'add',
              title: tr('Добавить сервер', 'Add server'),
              icon: Platform.OS === 'ios' ? 'symbol:plus' : undefined,
              params: { href: '/add-server' },
            },
          ]),
    ].slice(0, 4);
    QuickActions.setItems(items).catch(() => {});
  }, [recent, servers]);

  useEffect(() => {
    const open = (a: QuickActions.Action | undefined) => {
      const href = a?.params?.href;
      if (typeof href === 'string') go(href);
    };
    // Launched from a quick action: wait for the first screen to mount.
    const first = QuickActions.initial;
    const t = first ? setTimeout(() => open(first), 400) : undefined;
    const sub = QuickActions.addListener(open);
    return () => {
      if (t) clearTimeout(t);
      sub.remove();
    };
  }, []);
}
