/**
 * The app catalog: core templates from docker-run.ts plus many more, grouped
 * by category and searchable. Anything else comes from Docker Hub search.
 */
import { BASE_TEMPLATES, genPassword, LOCAL_DB, P, T, V, type Template } from './docker-run';
import { tr } from './i18n';

export type Category =
  'db' | 'web' | 'monitor' | 'dev' | 'ai' | 'files' | 'media' | 'net' | 'tools';

export const CATEGORIES: { id: Category; label: string }[] = [
  { id: 'db', label: tr('Базы данных и очереди', 'Databases and queues') },
  { id: 'web', label: tr('Сайты и CMS', 'Websites and CMS') },
  { id: 'monitor', label: tr('Мониторинг и логи', 'Monitoring and logs') },
  { id: 'dev', label: tr('Разработка и автоматизация', 'Development and automation') },
  { id: 'ai', label: tr('Нейросети', 'AI') },
  { id: 'files', label: tr('Файлы и облако', 'Files and cloud') },
  { id: 'media', label: tr('Медиа и умный дом', 'Media and smart home') },
  { id: 'net', label: tr('Сеть, VPN и DNS', 'Network, VPN and DNS') },
  { id: 'tools', label: tr('Утилиты и безопасность', 'Utilities and security') },
];

const CATEGORY_OF: Record<string, Category> = {
  nginx: 'web',
  postgres: 'db',
  mysql: 'db',
  mariadb: 'db',
  redis: 'db',
  mongo: 'db',
  'uptime-kuma': 'monitor',
  portainer: 'monitor',
  n8n: 'dev',
  gitea: 'dev',
  vaultwarden: 'tools',
  minio: 'files',
  'wg-easy': 'net',
  nextcloud: 'files',
  grafana: 'monitor',
};

const ADMIN_LOCAL = tr(
  'Панель открыта только для самого сервера — зайдите через туннель (экран «Туннель») или дайте ей домен с HTTPS («Сайт для контейнера»).',
  'The panel is open only to the server itself — use a tunnel (Tunnel screen) or give it a domain with HTTPS (“Site for a container”).',
);

const HOST_GW = '--add-host host.docker.internal:host-gateway';

/** 32 random bytes as base64 (Laravel APP_KEY and the like). */
function key32() {
  const chars = genPassword(32);
  let bin = '';
  for (let i = 0; i < 32; i++) bin += String.fromCharCode(chars.charCodeAt(i) & 0xff);
  return btoa(bin);
}

const MORE: Template[] = [
  // ---- databases and queues
  {
    id: 'adminer',
    name: 'Adminer',
    desc: tr('Веб-панель для любых баз данных', 'Web UI for any database'),
    icon: { ios: 'tablecells', android: 'table_chart', web: 'table_chart' },
    color: '#34567C',
    category: 'db',
    note: ADMIN_LOCAL,
    tags: 'sql admin',
    spec: () =>
      T({ image: 'adminer', name: 'adminer', ports: [P('8083', '8080', true)], extra: HOST_GW }),
  },
  {
    id: 'pgadmin',
    name: 'pgAdmin',
    desc: tr('Панель для PostgreSQL', 'PostgreSQL admin panel'),
    icon: { ios: 'cylinder.split.1x2', android: 'storage', web: 'storage' },
    color: '#326690',
    category: 'db',
    note: `${ADMIN_LOCAL} ${tr('Вход: admin@example.com и пароль из переменной.', 'Login: admin@example.com and the password from the variable.')}`,
    tags: 'postgres',
    spec: () =>
      T({
        image: 'dpage/pgadmin4',
        name: 'pgadmin',
        ports: [P('5050', '80', true)],
        env: [
          { key: 'PGADMIN_DEFAULT_EMAIL', value: 'admin@example.com' },
          { key: 'PGADMIN_DEFAULT_PASSWORD', value: genPassword() },
        ],
        volumes: [V('pgadmin', '/var/lib/pgadmin')],
        extra: HOST_GW,
      }),
  },
  {
    id: 'phpmyadmin',
    name: 'phpMyAdmin',
    desc: tr('Панель для MySQL и MariaDB', 'MySQL and MariaDB admin panel'),
    icon: { ios: 'cylinder', android: 'storage', web: 'storage' },
    color: '#6C78AF',
    category: 'db',
    note: ADMIN_LOCAL,
    tags: 'mysql mariadb pma',
    spec: () =>
      T({
        image: 'phpmyadmin',
        name: 'phpmyadmin',
        ports: [P('8084', '80', true)],
        env: [{ key: 'PMA_ARBITRARY', value: '1' }],
        extra: HOST_GW,
      }),
  },
  {
    id: 'rabbitmq',
    name: 'RabbitMQ',
    desc: tr('Очередь сообщений с панелью', 'Message broker with a UI'),
    icon: { ios: 'tray.2.fill', android: 'inbox', web: 'inbox' },
    color: '#FF6600',
    category: 'db',
    note: LOCAL_DB,
    tags: 'amqp queue',
    spec: () =>
      T({
        image: 'rabbitmq:4-management',
        name: 'rabbitmq',
        ports: [P('5672', '5672', true), P('15672', '15672', true)],
        env: [
          { key: 'RABBITMQ_DEFAULT_USER', value: 'admin' },
          { key: 'RABBITMQ_DEFAULT_PASS', value: genPassword() },
        ],
        volumes: [V('rabbitmq', '/var/lib/rabbitmq')],
      }),
  },
  {
    id: 'valkey',
    name: 'Valkey',
    desc: tr('Открытая замена Redis', 'Open-source Redis replacement'),
    icon: { ios: 'bolt.horizontal.fill', android: 'bolt', web: 'bolt' },
    color: '#6983FF',
    category: 'db',
    note: LOCAL_DB,
    tags: 'redis cache',
    spec: () =>
      T({
        image: 'valkey/valkey:8-alpine',
        name: 'valkey',
        ports: [P('6380', '6379', true)],
        volumes: [V('valkey', '/data')],
        command: `valkey-server --appendonly yes --requirepass ${genPassword()}`,
      }),
  },
  {
    id: 'clickhouse',
    name: 'ClickHouse',
    desc: tr('Аналитическая база данных', 'Analytics database'),
    icon: { ios: 'chart.bar.fill', android: 'bar_chart', web: 'bar_chart' },
    color: '#E0B400',
    category: 'db',
    note: LOCAL_DB,
    spec: () =>
      T({
        image: 'clickhouse/clickhouse-server',
        name: 'clickhouse',
        ports: [P('8123', '8123', true), P('9000', '9000', true)],
        env: [{ key: 'CLICKHOUSE_PASSWORD', value: genPassword() }],
        volumes: [V('clickhouse', '/var/lib/clickhouse')],
        extra: '--ulimit nofile=262144:262144',
      }),
  },
  {
    id: 'meilisearch',
    name: 'Meilisearch',
    desc: tr('Быстрый поиск для сайтов и приложений', 'Fast search for sites and apps'),
    icon: { ios: 'magnifyingglass.circle.fill', android: 'search', web: 'search' },
    color: '#FF5CAA',
    category: 'db',
    note: LOCAL_DB,
    tags: 'search',
    spec: () =>
      T({
        image: 'getmeili/meilisearch',
        name: 'meilisearch',
        ports: [P('7700', '7700', true)],
        env: [{ key: 'MEILI_MASTER_KEY', value: genPassword(32) }],
        volumes: [V('meili', '/meili_data')],
      }),
  },
  // ---- websites and CMS
  {
    id: 'wordpress',
    name: 'WordPress',
    desc: tr('Сайт или блог (нужна база MySQL/MariaDB)', 'Website or blog (needs MySQL/MariaDB)'),
    icon: { ios: 'w.circle.fill', android: 'article', web: 'article' },
    color: '#21759B',
    category: 'web',
    note: tr(
      'Нужна база: запустите шаблон MariaDB и впишите сюда её пароль (адрес host.docker.internal:3306 уже указан). Создайте в ней базу wordpress (экран «Базы данных»).',
      'Needs a database: start the MariaDB template and put its password here (the address host.docker.internal:3306 is set). Create a wordpress database in it (Databases screen).',
    ),
    open: 'http://{host}:{port}',
    tags: 'wp cms blog',
    spec: () =>
      T({
        image: 'wordpress',
        name: 'wordpress',
        ports: [P('8085', '80')],
        env: [
          { key: 'WORDPRESS_DB_HOST', value: 'host.docker.internal:3306' },
          { key: 'WORDPRESS_DB_USER', value: 'root' },
          { key: 'WORDPRESS_DB_PASSWORD', value: '' },
          { key: 'WORDPRESS_DB_NAME', value: 'wordpress' },
        ],
        volumes: [V('wordpress', '/var/www/html')],
        extra: HOST_GW,
      }),
  },
  {
    id: 'ghost',
    name: 'Ghost',
    desc: tr('Блог и рассылки', 'Blog and newsletters'),
    icon: { ios: 'text.book.closed.fill', android: 'menu_book', web: 'menu_book' },
    color: '#15171A',
    category: 'web',
    note: tr(
      'Поменяйте url на адрес сайта (домен или http://IP:2368).',
      'Change url to the site address (a domain or http://IP:2368).',
    ),
    open: 'http://{host}:{port}',
    tags: 'blog cms',
    spec: () =>
      T({
        image: 'ghost:5-alpine',
        name: 'ghost',
        ports: [P('2368', '2368')],
        env: [
          { key: 'url', value: 'http://localhost:2368' },
          { key: 'database__client', value: 'sqlite3' },
          { key: 'database__connection__filename', value: '/var/lib/ghost/content/data/ghost.db' },
        ],
        volumes: [V('ghost', '/var/lib/ghost/content')],
      }),
  },
  {
    id: 'httpd',
    name: 'Apache httpd',
    desc: tr('Веб-сервер для статики из /srv/httpd', 'Static web server from /srv/httpd'),
    icon: { ios: 'globe.americas.fill', android: 'public', web: 'public' },
    color: '#D22128',
    category: 'web',
    open: 'http://{host}:{port}',
    tags: 'apache static',
    spec: () =>
      T({
        image: 'httpd:2.4-alpine',
        name: 'httpd',
        ports: [P('8086', '80')],
        volumes: [V('/srv/httpd', '/usr/local/apache2/htdocs', true)],
      }),
  },
  // ---- monitoring and logs
  {
    id: 'dozzle',
    name: 'Dozzle',
    desc: tr('Логи всех контейнеров в браузере', 'Logs of all containers in a browser'),
    icon: { ios: 'doc.text.magnifyingglass', android: 'plagiarism', web: 'plagiarism' },
    color: '#E5A000',
    category: 'monitor',
    note: ADMIN_LOCAL,
    tags: 'logs',
    spec: () =>
      T({
        image: 'amir20/dozzle',
        name: 'dozzle',
        ports: [P('8088', '8080', true)],
        volumes: [V('/var/run/docker.sock', '/var/run/docker.sock', true)],
      }),
  },
  {
    id: 'netdata',
    name: 'Netdata',
    desc: tr('Подробные метрики сервера в реальном времени', 'Detailed real-time server metrics'),
    icon: { ios: 'waveform.path.ecg', android: 'monitor_heart', web: 'monitor_heart' },
    color: '#00AB44',
    category: 'monitor',
    note: tr(
      'Работает в сети хоста, панель на порту 19999 — закройте его файрволом и заходите через туннель.',
      'Runs in the host network, UI on port 19999 — close it in the firewall and use a tunnel.',
    ),
    open: 'http://{host}:19999',
    spec: () =>
      T({
        image: 'netdata/netdata',
        name: 'netdata',
        network: 'host',
        volumes: [
          V('netdataconfig', '/etc/netdata'),
          V('netdatalib', '/var/lib/netdata'),
          V('netdatacache', '/var/cache/netdata'),
          V('/proc', '/host/proc', true),
          V('/sys', '/host/sys', true),
          V('/etc/os-release', '/host/etc/os-release', true),
          V('/var/run/docker.sock', '/var/run/docker.sock', true),
        ],
        extra:
          '--pid host --cap-add SYS_PTRACE --cap-add SYS_ADMIN --security-opt apparmor=unconfined',
      }),
  },
  {
    id: 'prometheus',
    name: 'Prometheus',
    desc: tr('Сбор метрик', 'Metrics collection'),
    icon: { ios: 'flame.fill', android: 'local_fire_department', web: 'local_fire_department' },
    color: '#E6522C',
    category: 'monitor',
    note: ADMIN_LOCAL,
    spec: () =>
      T({
        image: 'prom/prometheus',
        name: 'prometheus',
        ports: [P('9090', '9090', true)],
        volumes: [V('prometheus', '/prometheus')],
      }),
  },
  {
    id: 'beszel',
    name: 'Beszel',
    desc: tr('Лёгкий мониторинг нескольких серверов', 'Lightweight multi-server monitoring'),
    icon: { ios: 'gauge.with.dots.needle.67percent', android: 'speed', web: 'speed' },
    color: '#3B82F6',
    category: 'monitor',
    open: 'http://{host}:{port}',
    spec: () =>
      T({
        image: 'henrygd/beszel',
        name: 'beszel',
        ports: [P('8090', '8090')],
        volumes: [V('beszel', '/beszel_data')],
      }),
  },
  // ---- development and automation
  {
    id: 'code-server',
    name: 'code-server',
    desc: tr('VS Code в браузере', 'VS Code in a browser'),
    icon: { ios: 'chevron.left.forwardslash.chevron.right', android: 'code', web: 'code' },
    color: '#007ACC',
    category: 'dev',
    note: `${ADMIN_LOCAL} ${tr('Пароль — в переменной PASSWORD.', 'The password is in PASSWORD.')}`,
    tags: 'vscode ide editor',
    spec: () =>
      T({
        image: 'codercom/code-server',
        name: 'code-server',
        ports: [P('8443', '8080', true)],
        env: [{ key: 'PASSWORD', value: genPassword() }],
        volumes: [V('code-server', '/home/coder')],
      }),
  },
  {
    id: 'node-red',
    name: 'Node-RED',
    desc: tr('Автоматизации блоками', 'Flow-based automations'),
    icon: {
      ios: 'point.3.connected.trianglepath.dotted',
      android: 'account_tree',
      web: 'account_tree',
    },
    color: '#8F0000',
    category: 'dev',
    note: ADMIN_LOCAL,
    tags: 'iot automation',
    spec: () =>
      T({
        image: 'nodered/node-red',
        name: 'node-red',
        ports: [P('1880', '1880', true)],
        volumes: [V('node_red_data', '/data')],
      }),
  },
  {
    id: 'forgejo',
    name: 'Forgejo',
    desc: tr('Git-хостинг (форк Gitea)', 'Git hosting (Gitea fork)'),
    icon: { ios: 'arrow.triangle.merge', android: 'merge', web: 'merge' },
    color: '#FB923C',
    category: 'dev',
    open: 'http://{host}:{port}',
    tags: 'git',
    spec: () =>
      T({
        image: 'codeberg.org/forgejo/forgejo:11',
        name: 'forgejo',
        ports: [P('3010', '3000'), P('2223', '22')],
        volumes: [V('forgejo', '/data')],
      }),
  },
  {
    id: 'registry',
    name: tr('Свой Docker Registry', 'Private Docker registry'),
    desc: tr('Хранилище образов на этом сервере', 'Image storage on this server'),
    icon: { ios: 'shippingbox.and.arrow.backward.fill', android: 'inventory', web: 'inventory' },
    color: '#2496ED',
    category: 'dev',
    note: tr(
      'Порт только для сервера: пушьте как localhost:5000/образ. Для доступа извне нужен домен с HTTPS и пароль.',
      'Server-only port: push as localhost:5000/image. Access from outside needs a domain with HTTPS and a password.',
    ),
    spec: () =>
      T({
        image: 'registry:3',
        name: 'registry',
        ports: [P('5000', '5000', true)],
        volumes: [V('registry', '/var/lib/registry')],
      }),
  },
  // ---- AI
  {
    id: 'ollama',
    name: 'Ollama',
    desc: tr('Локальные нейросети (LLM)', 'Local LLMs'),
    icon: { ios: 'brain.head.profile', android: 'psychology', web: 'psychology' },
    color: '#3A3A3C',
    category: 'ai',
    note: tr(
      'API на порту 11434 только для сервера. Модель скачивается командой в контейнере: ollama pull llama3.2. Нужно много памяти.',
      'API on port 11434, server only. Download a model with a command in the container: ollama pull llama3.2. Needs plenty of RAM.',
    ),
    tags: 'llm',
    spec: () =>
      T({
        image: 'ollama/ollama',
        name: 'ollama',
        ports: [P('11434', '11434', true)],
        volumes: [V('ollama', '/root/.ollama')],
      }),
  },
  {
    id: 'open-webui',
    name: 'Open WebUI',
    desc: tr('Чат с нейросетями (Ollama и API)', 'Chat UI for LLMs (Ollama and APIs)'),
    icon: { ios: 'bubble.left.and.text.bubble.right.fill', android: 'forum', web: 'forum' },
    color: '#111827',
    category: 'ai',
    open: 'http://{host}:{port}',
    tags: 'llm chat gpt ollama',
    spec: () =>
      T({
        image: 'ghcr.io/open-webui/open-webui:main',
        name: 'open-webui',
        ports: [P('3011', '8080')],
        env: [{ key: 'OLLAMA_BASE_URL', value: 'http://host.docker.internal:11434' }],
        volumes: [V('open-webui', '/app/backend/data')],
        extra: HOST_GW,
      }),
  },
  // ---- files
  {
    id: 'syncthing',
    name: 'Syncthing',
    desc: tr('Синхронизация папок между устройствами', 'Folder sync between devices'),
    icon: { ios: 'arrow.triangle.2.circlepath', android: 'sync', web: 'sync' },
    color: '#0891D1',
    category: 'files',
    note: ADMIN_LOCAL,
    spec: () =>
      T({
        image: 'syncthing/syncthing',
        name: 'syncthing',
        ports: [
          P('8384', '8384', true),
          P('22000', '22000'),
          P('22000', '22000', false, 'udp'),
          P('21027', '21027', false, 'udp'),
        ],
        volumes: [V('syncthing', '/var/syncthing')],
      }),
  },
  {
    id: 'filebrowser',
    name: 'File Browser',
    desc: tr('Файлы из /srv в браузере', 'Files from /srv in a browser'),
    icon: { ios: 'folder.fill', android: 'folder', web: 'folder' },
    color: '#40A9FF',
    category: 'files',
    note: `${ADMIN_LOCAL} ${tr('Пароль admin — в логах контейнера при первом запуске.', 'The admin password is in the container log on first start.')}`,
    spec: () =>
      T({
        image: 'filebrowser/filebrowser',
        name: 'filebrowser',
        ports: [P('8087', '80', true)],
        volumes: [V('/srv', '/srv'), V('filebrowser', '/database')],
      }),
  },
  {
    id: 'stirling-pdf',
    name: 'Stirling PDF',
    desc: tr('Инструменты для PDF', 'PDF tools'),
    icon: { ios: 'doc.richtext.fill', android: 'picture_as_pdf', web: 'picture_as_pdf' },
    color: '#B91C1C',
    category: 'files',
    open: 'http://{host}:{port}',
    tags: 'pdf',
    spec: () =>
      T({ image: 'stirlingtools/stirling-pdf', name: 'stirling-pdf', ports: [P('8089', '8080')] }),
  },
  // ---- media and home
  {
    id: 'jellyfin',
    name: 'Jellyfin',
    desc: tr('Медиасервер: фильмы и музыка', 'Media server: movies and music'),
    icon: { ios: 'play.tv.fill', android: 'live_tv', web: 'live_tv' },
    color: '#AA5CC3',
    category: 'media',
    note: tr('Положите медиа в /srv/media на сервере.', 'Put media into /srv/media on the server.'),
    open: 'http://{host}:{port}',
    tags: 'movies music plex',
    spec: () =>
      T({
        image: 'jellyfin/jellyfin',
        name: 'jellyfin',
        ports: [P('8096', '8096')],
        volumes: [
          V('jellyfin-config', '/config'),
          V('jellyfin-cache', '/cache'),
          V('/srv/media', '/media', true),
        ],
      }),
  },
  {
    id: 'home-assistant',
    name: 'Home Assistant',
    desc: tr('Умный дом', 'Smart home'),
    icon: { ios: 'house.fill', android: 'home', web: 'home' },
    color: '#18BCF2',
    category: 'media',
    note: tr('Работает в сети хоста, порт 8123.', 'Runs in the host network, port 8123.'),
    open: 'http://{host}:8123',
    tags: 'hass smart home iot',
    spec: () =>
      T({
        image: 'ghcr.io/home-assistant/home-assistant:stable',
        name: 'homeassistant',
        network: 'host',
        volumes: [V('/srv/homeassistant', '/config'), V('/etc/localtime', '/etc/localtime', true)],
      }),
  },
  {
    id: 'qbittorrent',
    name: 'qBittorrent',
    desc: tr('Торрент-клиент с веб-панелью', 'Torrent client with a web UI'),
    icon: { ios: 'arrow.down.circle.fill', android: 'download', web: 'download' },
    color: '#2F67BA',
    category: 'media',
    note: `${ADMIN_LOCAL} ${tr('Временный пароль admin — в логах контейнера.', 'The temporary admin password is in the container log.')}`,
    tags: 'torrent',
    spec: () =>
      T({
        image: 'lscr.io/linuxserver/qbittorrent',
        name: 'qbittorrent',
        ports: [P('8092', '8080', true), P('6881', '6881'), P('6881', '6881', false, 'udp')],
        env: [{ key: 'WEBUI_PORT', value: '8080' }],
        volumes: [V('qbittorrent-config', '/config'), V('/srv/downloads', '/downloads')],
      }),
  },
  // ---- network
  {
    id: 'adguard',
    name: 'AdGuard Home',
    desc: tr('DNS с блокировкой рекламы', 'Ad-blocking DNS'),
    icon: { ios: 'shield.lefthalf.filled', android: 'shield', web: 'shield' },
    color: '#68BC71',
    category: 'net',
    note: tr(
      'Порт 53 часто занят systemd-resolved — проверка портов это покажет. Мастер настройки — на порту 3003.',
      'Port 53 is often taken by systemd-resolved — the port check shows it. The setup wizard is on port 3003.',
    ),
    open: 'http://{host}:3003',
    tags: 'dns adblock',
    spec: () =>
      T({
        image: 'adguard/adguardhome',
        name: 'adguardhome',
        ports: [P('53', '53'), P('53', '53', false, 'udp'), P('3003', '3000'), P('8093', '80')],
        volumes: [
          V('adguard-work', '/opt/adguardhome/work'),
          V('adguard-conf', '/opt/adguardhome/conf'),
        ],
      }),
  },
  {
    id: 'pihole',
    name: 'Pi-hole',
    desc: tr('DNS с блокировкой рекламы', 'Ad-blocking DNS'),
    icon: { ios: 'circle.hexagongrid.fill', android: 'hive', web: 'hive' },
    color: '#96060C',
    category: 'net',
    note: tr(
      'Порт 53 часто занят systemd-resolved. Пароль панели — в переменной.',
      'Port 53 is often taken by systemd-resolved. The panel password is in the variable.',
    ),
    open: 'http://{host}:8094/admin',
    tags: 'dns adblock',
    spec: () =>
      T({
        image: 'pihole/pihole',
        name: 'pihole',
        ports: [P('53', '53'), P('53', '53', false, 'udp'), P('8094', '80')],
        env: [{ key: 'FTLCONF_webserver_api_password', value: genPassword() }],
        volumes: [V('pihole', '/etc/pihole')],
      }),
  },
  {
    id: 'speedtest-tracker',
    name: 'Speedtest Tracker',
    desc: tr('Регулярные замеры скорости интернета', 'Scheduled internet speed tests'),
    icon: { ios: 'speedometer', android: 'network_check', web: 'network_check' },
    color: '#F59E0B',
    category: 'net',
    open: 'http://{host}:{port}',
    spec: () =>
      T({
        image: 'lscr.io/linuxserver/speedtest-tracker',
        name: 'speedtest-tracker',
        ports: [P('8095', '80')],
        env: [
          { key: 'APP_KEY', value: `base64:${key32()}` },
          { key: 'DB_CONNECTION', value: 'sqlite' },
        ],
        volumes: [V('speedtest', '/config')],
      }),
  },
  // ---- utilities
  {
    id: 'it-tools',
    name: 'IT-Tools',
    desc: tr('Набор утилит для разработчиков', 'Developer utilities'),
    icon: { ios: 'wrench.and.screwdriver.fill', android: 'build', web: 'build' },
    color: '#18A058',
    category: 'tools',
    open: 'http://{host}:{port}',
    spec: () => T({ image: 'corentinth/it-tools', name: 'it-tools', ports: [P('8091', '80')] }),
  },
  {
    id: 'excalidraw',
    name: 'Excalidraw',
    desc: tr('Доска для схем', 'Whiteboard for diagrams'),
    icon: { ios: 'scribble.variable', android: 'draw', web: 'draw' },
    color: '#6965DB',
    category: 'tools',
    open: 'http://{host}:{port}',
    spec: () => T({ image: 'excalidraw/excalidraw', name: 'excalidraw', ports: [P('8097', '80')] }),
  },
  {
    id: 'mailpit',
    name: 'Mailpit',
    desc: tr('Тестовая почта для разработки', 'Test mailbox for development'),
    icon: { ios: 'envelope.fill', android: 'mail', web: 'mail' },
    color: '#0EA5E9',
    category: 'tools',
    note: ADMIN_LOCAL,
    tags: 'smtp mail',
    spec: () =>
      T({
        image: 'axllent/mailpit',
        name: 'mailpit',
        ports: [P('8025', '8025', true), P('1025', '1025', true)],
      }),
  },
];

/** Every template, each with its category. */
export const TEMPLATES: (Template & { category: Category })[] = [...BASE_TEMPLATES, ...MORE].map(
  (t) => ({ ...t, category: (t.category as Category) ?? CATEGORY_OF[t.id] ?? 'tools' }),
);

/** Templates matching a search (name, description, id, tags, image). */
export function findTemplates(q: string) {
  const s = q.trim().toLowerCase();
  if (!s) return TEMPLATES;
  return TEMPLATES.filter((t) =>
    `${t.name} ${t.desc} ${t.id} ${t.tags ?? ''}`.toLowerCase().includes(s),
  );
}
