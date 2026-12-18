import type { SymbolViewProps } from 'expo-symbols';

import { tr } from './i18n';

/** Sections of a server's tools. */
export type ToolSection = 'watch' | 'system' | 'apps' | 'data' | 'net' | 'tools';

export const TOOL_SECTIONS: { id: ToolSection; title: () => string }[] = [
  { id: 'watch', title: () => tr('Наблюдение', 'Monitoring') },
  { id: 'system', title: () => tr('Система', 'System') },
  { id: 'apps', title: () => tr('Приложения', 'Apps') },
  { id: 'data', title: () => tr('Файлы и данные', 'Files & data') },
  { id: 'net', title: () => tr('Сеть и безопасность', 'Network & security') },
  { id: 'tools', title: () => tr('Инструменты', 'Tools') },
];

export type Tool = {
  /** Route under /server/[id]/ (and the capability name). */
  path: string;
  section: ToolSection;
  /** Needs the smagent agent on the server. */
  agent?: boolean;
  title: string;
  hint: string;
  color: string;
  icon: SymbolViewProps['name'];
};

/** Every tool of the server screen, in their default order within sections. */
export const ALL_TOOLS: Tool[] = [
  {
    path: 'terminal',
    section: 'tools',
    title: tr('Терминал', 'Terminal'),
    hint: tr('Интерактивная консоль SSH', 'Interactive SSH console'),
    color: '#1C1C1E',
    icon: { ios: 'apple.terminal.fill', android: 'terminal', web: 'terminal' },
  },
  {
    path: 'files',
    section: 'data',
    title: tr('Файлы и конфиги', 'Files & configs'),
    hint: tr(
      'Папки, скачать, загрузить, правка конфигов',
      'Folders, download, upload, edit configs',
    ),
    color: '#007AFF',
    icon: { ios: 'folder.fill', android: 'folder', web: 'folder' },
  },
  {
    path: 'syslog',
    section: 'watch',
    title: tr('Логи сервера', 'Server logs'),
    hint: tr('Журнал системы, входы, ядро', 'System journal, logins, kernel'),
    color: '#34C759',
    icon: { ios: 'doc.text.magnifyingglass', android: 'article', web: 'article' },
  },
  {
    path: 'docker',
    section: 'apps',
    agent: true,
    title: 'Docker',
    hint: tr('Контейнеры и логи', 'Containers and logs'),
    color: '#0A84FF',
    icon: { ios: 'shippingbox.fill', android: 'inventory_2', web: 'inventory_2' },
  },
  {
    path: 'processes',
    section: 'system',
    title: tr('Процессы', 'Processes'),
    hint: tr('Кто грузит CPU и память', 'What uses CPU and memory'),
    color: '#FF2D55',
    icon: { ios: 'cpu.fill', android: 'memory', web: 'memory' },
  },
  {
    path: 'services',
    section: 'system',
    agent: true,
    title: tr('Сервисы', 'Services'),
    hint: 'systemd',
    color: '#8E8E93',
    icon: { ios: 'gearshape.2.fill', android: 'settings', web: 'settings' },
  },
  {
    path: 'updates',
    section: 'system',
    title: tr('Обновления', 'Updates'),
    hint: tr('Пакеты, обновления безопасности', 'Packages, security updates'),
    color: '#007AFF',
    icon: { ios: 'arrow.down.app.fill', android: 'system_update_alt', web: 'system_update_alt' },
  },
  {
    path: 'schedule',
    section: 'system',
    title: tr('Расписание', 'Schedule'),
    hint: tr('Cron и таймеры systemd', 'Cron and systemd timers'),
    color: '#5856D6',
    icon: { ios: 'calendar.badge.clock', android: 'event_repeat', web: 'event_repeat' },
  },
  {
    path: 'disk',
    section: 'system',
    title: tr('Диск', 'Disk'),
    hint: tr('Что занимает место, очистка', 'Disk usage, cleanup'),
    color: '#FF9500',
    icon: { ios: 'internaldrive.fill', android: 'storage', web: 'storage' },
  },
  {
    path: 'swap',
    section: 'system',
    agent: true,
    title: 'Swap',
    hint: tr('Файл подкачки, swappiness', 'Swap file, swappiness'),
    color: '#AF52DE',
    icon: { ios: 'memorychip.fill', android: 'memory', web: 'memory' },
  },
  {
    path: 'users',
    section: 'system',
    title: tr('Пользователи', 'Users'),
    hint: tr('Учётные записи, sudo, ключи', 'Accounts, sudo, keys'),
    color: '#AF52DE',
    icon: { ios: 'person.2.fill', android: 'group', web: 'group' },
  },
  {
    path: 'report',
    section: 'watch',
    agent: true,
    title: tr('История и отчёт', 'History & report'),
    hint: tr('Графики за месяц, аптайм, пики', 'Monthly charts, uptime, peaks'),
    color: '#30B0C7',
    icon: { ios: 'chart.xyaxis.line', android: 'monitoring', web: 'monitoring' },
  },
  {
    path: 'alerts',
    section: 'watch',
    agent: true,
    title: tr('Алерты', 'Alerts'),
    hint: tr('Правила, push, A-chat, Telegram', 'Rules, push, A-chat, Telegram'),
    color: '#FF3B30',
    icon: { ios: 'bell.badge.fill', android: 'notifications', web: 'notifications' },
  },
  {
    path: 'traffic',
    section: 'watch',
    title: tr('Трафик', 'Traffic'),
    hint: tr('Скорость сети, соединения', 'Network speed, connections'),
    color: '#5AC8FA',
    icon: { ios: 'arrow.up.arrow.down', android: 'swap_vert', web: 'swap_vert' },
  },
  {
    path: 'sites',
    section: 'watch',
    title: tr('Сайты', 'Sites'),
    hint: tr('Открываются ли, раз в минуту', 'Are they up, checked every minute'),
    color: '#34C759',
    icon: { ios: 'globe', android: 'public', web: 'public' },
  },
  {
    path: 'logins',
    section: 'watch',
    title: tr('Кто заходил', 'Logins'),
    hint: tr('Сессии, входы, попытки взлома', 'Sessions, logins, break-in attempts'),
    color: '#5856D6',
    icon: { ios: 'person.badge.key.fill', android: 'manage_accounts', web: 'manage_accounts' },
  },
  {
    path: 'k8s',
    section: 'apps',
    title: 'Kubernetes',
    hint: tr('Поды, деплойменты, Helm, k3s', 'Pods, deployments, Helm, k3s'),
    color: '#326CE5',
    icon: { ios: 'helm', android: 'sailing', web: 'sailing' },
  },
  {
    path: 'apps',
    section: 'apps',
    title: tr('Проекты', 'Projects'),
    hint: tr(
      'Node, Python, Go из папки — на своих портах',
      'Node, Python, Go from a folder — on their own ports',
    ),
    color: '#AF52DE',
    icon: { ios: 'shippingbox.fill', android: 'deployed_code', web: 'deployed_code' },
  },
  {
    path: 'langs',
    section: 'apps',
    title: tr('Языки и версии', 'Languages'),
    hint: tr(
      'Node, Python, Go, Rust, Java, .NET, PHP: версии и основная',
      'Node, Python, Go, Rust, Java, .NET, PHP: versions and the main one',
    ),
    color: '#FF2D55',
    icon: { ios: 'chevron.left.forwardslash.chevron.right', android: 'code', web: 'code' },
  },
  {
    path: 'runtimes',
    section: 'apps',
    title: tr('Среды запуска', 'Runtimes'),
    hint: tr(
      'Coolify, CapRover, Dokku, PM2, Supervisor, Proxmox, LXD, Laravel, Django…',
      'Coolify, CapRover, Dokku, PM2, Supervisor, Proxmox, LXD, Laravel, Django…',
    ),
    color: '#2B037A',
    icon: { ios: 'gearshape.2.fill', android: 'settings', web: 'settings' },
  },
  {
    path: 'webserver',
    section: 'apps',
    title: tr('Веб-сервер', 'Web server'),
    hint: tr(
      'nginx, Apache, Caddy: сайты, конфиг, ошибки',
      'nginx, Apache, Caddy: sites, config, errors',
    ),
    color: '#34C759',
    icon: { ios: 'server.rack', android: 'dns', web: 'dns' },
  },
  {
    path: 'wp',
    section: 'apps',
    title: 'WordPress',
    hint: tr('Обновления, плагины, безопасность, бэкапы', 'Updates, plugins, security, backups'),
    color: '#21759B',
    icon: { ios: 'w.circle.fill', android: 'language', web: 'language' },
  },
  {
    path: 'panel',
    section: 'apps',
    title: tr('Панель хостинга', 'Hosting panel'),
    hint: tr(
      'ISPmanager, Hestia, FASTPANEL, cPanel, Plesk…',
      'ISPmanager, Hestia, FASTPANEL, cPanel, Plesk…',
    ),
    color: '#FF6C2C',
    icon: { ios: 'square.grid.3x3.fill', android: 'dashboard', web: 'dashboard' },
  },
  {
    path: 'databases',
    section: 'data',
    title: tr('Базы данных', 'Databases'),
    hint: 'PostgreSQL, MySQL, Redis',
    color: '#FF9500',
    icon: { ios: 'cylinder.split.1x2.fill', android: 'database', web: 'database' },
  },
  {
    path: 'git',
    section: 'data',
    title: 'GitHub / GitLab',
    hint: tr('Вход, репозитории, pull, CI', 'Login, repositories, pull, CI'),
    color: '#24292F',
    icon: { ios: 'arrow.triangle.branch', android: 'fork_right', web: 'fork_right' },
  },
  {
    path: 'ports',
    section: 'net',
    title: tr('Карта портов', 'Port map'),
    hint: tr('Кто слушает порты, домены, доступ снаружи', 'Who listens, domains, outside access'),
    color: '#0A84FF',
    icon: { ios: 'point.3.connected.trianglepath.dotted', android: 'hub', web: 'hub' },
  },
  {
    path: 'network',
    section: 'net',
    agent: true,
    title: tr('Порты и файрвол', 'Ports & firewall'),
    hint: tr('Открытые порты, правила ufw', 'Open ports, ufw rules'),
    color: '#FF9500',
    icon: { ios: 'network.badge.shield.half.filled', android: 'shield', web: 'shield' },
  },
  {
    path: 'domains',
    section: 'net',
    title: tr('Домены', 'Domains'),
    hint: tr('DNS и срок регистрации', 'DNS and registration expiry'),
    color: '#5856D6',
    icon: { ios: 'network', android: 'language', web: 'language' },
  },
  {
    path: 'ssl',
    section: 'net',
    title: tr('SSL-сертификаты', 'SSL certificates'),
    hint: tr('Срок действия, автопродление', 'Expiry, auto-renewal'),
    color: '#30B0C7',
    icon: { ios: 'lock.fill', android: 'lock', web: 'lock' },
  },
  {
    path: 'tunnel',
    section: 'net',
    title: tr('Туннель', 'Tunnel'),
    hint: tr('Открыть веб-панель без публичного порта', 'Open a web panel without a public port'),
    color: '#5856D6',
    icon: { ios: 'arrow.left.arrow.right.circle.fill', android: 'swap_horiz', web: 'swap_horiz' },
  },
  {
    path: 'security',
    section: 'net',
    title: tr('Безопасность', 'Security'),
    hint: tr('Аудит SSH, обновлений, учётных записей', 'Audit of SSH, updates, accounts'),
    color: '#34C759',
    icon: { ios: 'checkmark.shield.fill', android: 'verified_user', web: 'verified_user' },
  },
  {
    path: 'snippets',
    section: 'tools',
    title: tr('Команды', 'Commands'),
    hint: tr('Сохранённые команды, запуск на серверах', 'Saved commands, run on servers'),
    color: '#34C759',
    icon: { ios: 'terminal.fill', android: 'terminal', web: 'terminal' },
  },
  {
    path: 'notes',
    section: 'tools',
    title: tr('Группа, метки, заметки', 'Group, tags, notes'),
    hint: tr('Провайдер, тариф, день оплаты', 'Provider, plan, billing day'),
    color: '#FFCC00',
    icon: { ios: 'note.text', android: 'sticky_note_2', web: 'sticky_note_2' },
  },
];

/** Favourite tiles on a fresh install. */
export const DEFAULT_FAVORITES = ['terminal', 'files', 'syslog', 'docker'];

export type DashLayout = {
  favorites: string[];
  hidden: string[];
  sectionOrder: string[];
  collapsed: string[];
};

export type DashSection = { id: ToolSection; title: string; tools: Tool[]; collapsed: boolean };

/**
 * What the server screen shows: favourite tiles (in the user's order) and the other tools
 * by section, without hidden ones. `available` is the tools this server has. A search
 * shows every matching tool, hidden or favourite, in one list.
 */
export function dashboardLayout(available: Tool[], layout: DashLayout, query = '') {
  const q = query.trim().toLowerCase();
  if (q) {
    const hits = available.filter((t) =>
      `${t.title} ${t.hint} ${t.path}`.toLowerCase().includes(q),
    );
    return { favorites: [] as Tool[], sections: [] as DashSection[], results: hits };
  }
  const byPath = new Map(available.map((t) => [t.path, t]));
  const favorites = layout.favorites
    .map((p) => byPath.get(p))
    .filter((t): t is Tool => !!t && !layout.hidden.includes(t.path));
  const fav = new Set(favorites.map((t) => t.path));
  const order = [
    ...layout.sectionOrder.filter((id) => TOOL_SECTIONS.some((s) => s.id === id)),
    ...TOOL_SECTIONS.map((s) => s.id).filter((id) => !layout.sectionOrder.includes(id)),
  ] as ToolSection[];
  const sections = order
    .map((id) => ({
      id,
      title: TOOL_SECTIONS.find((s) => s.id === id)!.title(),
      tools: available.filter(
        (t) => t.section === id && !fav.has(t.path) && !layout.hidden.includes(t.path),
      ),
      collapsed: layout.collapsed.includes(id),
    }))
    .filter((s) => s.tools.length);
  return { favorites, sections, results: null as Tool[] | null };
}
