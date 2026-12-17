# smagent — протокол агента ServerMonitor

Агент — один статический бинарник на Go (`/usr/local/bin/smagent`), без открытых портов.
Приложение вызывает его **через то же SSH-соединение** (`exec`), никаких отдельных подключений.

## Общие правила

- Каждая команда печатает в stdout **ровно один JSON-объект** и завершается:
  - успех: `{"ok":true,"data":<...>}`, код выхода 0;
  - ошибка: `{"ok":false,"error":"<текст для человека, по-русски>","code":"<CODE>"}`, код выхода 1.
  Коды: `NOT_ROOT`, `NOT_SUPPORTED`, `NOT_FOUND`, `BAD_ARGS`, `FAILED`.
- Команды, меняющие систему (docker action, firewall *, swap create/remove/swappiness, service action,
  alerts set, push add/remove), требуют root. Приложение само добавляет `sudo`, если пользователь не root.
  Агент проверяет euid и возвращает `NOT_ROOT`.
- Чтение (`metrics`, `info`, `docker ps`, `ports`, ...) работает и без root там, где это возможно
  (например, `ports` без root покажет порты без имён процессов).
- Аргументы со сложным содержимым передаются как base64(JSON) — так не нужно экранировать кавычки.
- Конфиг: `/etc/smagent/` (`alerts.json`, `push.json`), состояние: `/var/lib/smagent/` (`events.json`, `cpu.json`).

## Команды

### `smagent version`
`data: { "version": "0.1.0", "commit": "abc123" }`

### `smagent info`
```json
{ "hostname": "vps", "os": "Ubuntu 24.04.1 LTS", "kernel": "6.8.0-45-generic", "arch": "amd64",
  "isRoot": false, "docker": true, "firewall": "ufw" | "none", "systemd": true,
  "daemonRunning": true, "agentVersion": "0.1.0" }
```

### `smagent metrics`
Та же форма, что `Metrics` в приложении, плюс `swap`:
```json
{ "hostname": "vps", "platform": "Linux 6.8.0", "uptime": 123456.7,
  "cpu": { "usage": 12.5, "cores": 4, "model": "AMD EPYC" },
  "load": [0.1, 0.2, 0.3],
  "memory": { "total": 8589934592, "used": 2147483648 },
  "swap": { "total": 2147483648, "used": 0 },
  "disk": { "total": 85899345920, "used": 33714345984 },
  "timestamp": 1734430000000 }
```
`cpu.usage`: если демон пишет `/var/lib/smagent/cpu.json` (свежее 30 с) — берём оттуда,
иначе меряем два сэмпла `/proc/stat` с паузой 300 мс. `memory.used = MemTotal - MemAvailable`. `disk` — для `/`.

### Docker
- `smagent docker ps` → `[{ "id": "abc123def456", "name": "web", "image": "nginx:1.27", "state": "running",
  "status": "Up 3 hours", "ports": "0.0.0.0:80->80/tcp", "createdAt": "2024-12-01 10:00:00 +0000 UTC" }]`
  Без Docker — `NOT_SUPPORTED`.
- `smagent docker action <start|stop|restart|pause|unpause|rm> <id>` → `{}`
- `smagent docker logs <id> [--tail N] [--since 15m|2h|1d|<unix>] [--timestamps]` (по умолчанию 200 строк, максимум 10000) → `{ "logs": "..." }` (stdout+stderr; `--timestamps` добавляет время docker в начало строки, с 0.2.2)

### Порты
- `smagent ports` → `[{ "proto": "tcp", "address": "0.0.0.0", "port": 22, "process": "sshd", "pid": 812 }]`
  Только слушающие сокеты, данные из `ss -tulpnH` (fallback — `/proc/net/{tcp,tcp6,udp,udp6}`).

### Файрвол (ufw)
- `smagent firewall status` →
  `{ "backend": "ufw" | "none", "active": true, "defaultIncoming": "deny", "defaultOutgoing": "allow",
     "rules": [{ "num": 1, "to": "22/tcp", "action": "ALLOW IN", "from": "Anywhere", "v6": false }] }`
- `smagent firewall allow <port>[/tcp|/udp] [--from <ip/cidr>]` → `{}`
- `smagent firewall deny <port>[/tcp|/udp] [--from <ip/cidr>]` → `{}`
- `smagent firewall delete <num>` → `{}`
- `smagent firewall enable` → перед включением **обязательно** разрешает текущий порт SSH
  (берём из `$SSH_CONNECTION`, иначе 22), чтобы не отрезать себе доступ. `{ "sshPortAllowed": 22 }`
- `smagent firewall disable` → `{}`

### Swap
- `smagent swap status` → `{ "total": 0, "used": 0, "swappiness": 60,
   "devices": [{ "path": "/swapfile", "type": "file", "size": 2147483648, "used": 0 }] }`
- `smagent swap create <sizeMB>` — создаёт `/swapfile` (fallocate, иначе dd), chmod 600, mkswap, swapon,
  строка в `/etc/fstab`. Если `/swapfile` уже есть — `FAILED`. → `{}`
- `smagent swap remove` — swapoff `/swapfile`, удаляет файл и строку из fstab. → `{}`
- `smagent swap swappiness <0-100>` — `sysctl vm.swappiness=N` + `/etc/sysctl.d/99-smagent.conf`. → `{}`

### Сервисы systemd
- `smagent services` → `[{ "name": "nginx.service", "active": "active", "sub": "running", "description": "..." }]`
  (только `type=service`, `--all` не нужен: загруженные юниты)
- `smagent service action <start|stop|restart> <name>` → `{}`

### Алерты
Правило:
```json
{ "id": "r1", "name": "CPU > 90%", "enabled": true,
  "metric": "cpu" | "memory" | "disk" | "swap" | "load1" | "service_down"
          | "container_down" | "container_unhealthy" | "container_cpu" | "container_memory",
  "op": ">" | "<", "threshold": 90, "forSeconds": 120, "target": "web" }
```
- `cpu/memory/disk/swap` — проценты, `load1` — абсолютное значение.
- С 0.2.4: `net_in` / `net_out` — скорость в Мбит/с на учитываемом интерфейсе (среднее за интервал демона),
  `net_usage` — % от скорости порта (`capacity` в настройках трафика), `traffic_quota` — % месячного лимита.
  Без демона, без скорости порта или без лимита правило пропускается.
- С 0.2.5: `ssl_days` (op `<`) — дней до конца ближайшего TLS-сертификата: `/etc/letsencrypt/live/*/cert.pem`,
  файлы из `ssl_certificate` (nginx) и `SSLCertificateFile` (Apache), хранилище Caddy. Самоподписанные не учитываются,
  скан кэшируется на час, без сертификатов правило пропускается. Правило по умолчанию `default-ssl`: `< 14`.
  С 0.2.6 также: файлы сертификатов в томах запущенных Docker-контейнеров и сертификаты, которые сервер
  отдаёт на 127.0.0.1:443/8443 (без SNI и по доменам из сертификатов, `server_name`, меток Traefik `Host(...)`,
  `VIRTUAL_HOST`/`LETSENCRYPT_HOST`), — до 40 TLS-рукопожатий за скан.
- `service_down` — сервис `target` не active.
- Контейнерные правила: `target` — имя/id контейнера или `*` (каждый контейнер отдельно,
  событие несёт поле `subject` с именем контейнера):
  - у правила с `*` может быть `"exclude": ["имя", ...]` — эти контейнеры оно пропускает
    (у них свои правила или алерты для них выключены);
  - `container_down` — контейнер упал (с 0.2.3 и для имени, и для `*`; до этого для имени —
    любой не running): restarting, dead, OOMKilled, exited с кодом ≠ 0/130/143, или running, но
    RestartCount вырос на 3+ за 15 минут (падает по кругу). Не тревога: успешно завершённая
    разовая задача, остановка вручную (`docker stop`) и контейнеры с меткой
    `monitor.oneshot=true` (или `smagent.oneshot=true`). Для имени тревога и если контейнер не найден.
    Данные берутся из `docker inspect`;
  - `container_unhealthy` — healthcheck в состоянии unhealthy;
  - `container_cpu` / `container_memory` — проценты по `docker stats`: CPU как доля всего сервера
    (100% = все ядра), память от лимита контейнера, а без лимита — от RAM сервера.

Пока пользователь не сохранил свои правила (`alerts.json` нет), действуют правила по умолчанию:
CPU > 90% 5 мин, RAM > 90% 5 мин, диск > 90%, любой контейнер упал, любой контейнер нездоров 1 мин.

- `smagent alerts get` → `{ "rules": [Rule], "default"?: true }` (`default` — это правила по умолчанию)
- `smagent alerts defaults` → `{ "rules": [Rule] }` — правила по умолчанию
- `smagent alerts set <base64(JSON {"rules":[...]})>` → `{}` (валидация, запись `/etc/smagent/alerts.json`)
- `smagent alerts events [--since <unixMs>]` → `[{ "id": "e1", "ruleId": "r1", "ruleName": "CPU > 90%",
   "state": "firing" | "resolved", "value": 93.1, "ts": 1734430000000, "message": "CPU 93% > 90% уже 2 мин",
   "subject"?: "web" }]` (храним последние 200 событий)
- `smagent alerts events clear` (root, с 0.2.2) — очищает историю событий. → `{}`
- `smagent alerts check` → `{ "firing": [Event] }` — текущие сработавшие правила (по состоянию демона;
  если демон не запущен — оценка «сейчас», без учёта forSeconds).

### Трафик (с 0.2.4)

Демон каждые 15 с прибавляет счётчики интерфейса из `/proc/net/dev` к итогам в `/var/lib/smagent/traffic.json`
(перезагрузка ничего не теряет), ведёт суммы по дням (62 дня) и по расчётным периодам.

- `smagent traffic status` (root) → `{config, iface, ifaces, counting, periodStart, periodEnd, rx, tx, used,
  quotaBytes, prevStart, prevUsed, days:[{date,rx,tx}], rateRx, rateTx, since}`.
- `smagent traffic set quota=<ГБ> resetDay=<1-28> count=<both|in|out> iface=<имя|auto> capacity=<Мбит/с>` (root),
  любые из параметров; хранится в `/etc/smagent/traffic.json`. ГБ — 10^9 байт, как считают хостеры.
- `smagent traffic reset` (root) — обнулить счётчик текущего периода.

### Push
- `smagent push add <ExponentPushToken[...]>` / `smagent push remove <token>` → `{}` (`/etc/smagent/push.json`)
- `smagent push test` → отправляет тестовое уведомление на все токены → `{ "sent": 1 }`
- С 0.2.7: `smagent push mute <секунды>` → `{ "muteUntil": 1797520000 }` — режим обслуживания: до этого времени
  push не отправляются (события пишутся как обычно); `0` выключает. До 30 суток.
- С 0.2.7: `smagent push quiet <token> <ЧЧ:ММ-ЧЧ:ММ|off> [часовой пояс]` → `{}` — тихие часы телефона
  (пояс — IANA, например `Europe/Moscow`, или смещение в минутах `+180`). В тихие часы алерт приходит без звука
  (iOS `interruptionLevel: passive`), кроме срабатываний `disk`, `memory`, `container_down`, `service_down`.
- С 0.2.7: `smagent push status [token]` → `{ "muteUntil": 0, "quiet": { "start": 1380, "end": 480, "tz": "…" } }`
- С 0.3.0: `smagent push repeat <минуты>` → `{}` — пока алерт не решён, повторять пуш каждые N минут (5–1440, 0 — выкл; не больше 24 повторов, во время обслуживания не шлёт). `push status` отдаёт `repeatMin`.
- С 0.3.0: `smagent push digest <token> off | day ЧЧ:ММ [пояс] | week ЧЧ:ММ <mon..sun> [пояс]` → `{}` — сводка тихим пушем раз в день/неделю: алерты за период, CPU/RAM/диск/нагрузка, контейнеры, прогноз диска, трафик, аптайм. `push digest <token> now` → `{ "title", "body" }` — прислать сейчас. `push status <token>` отдаёт `digest: { every, at, weekday, tz }`.
- С 0.3.0: в данных пуша есть `metric` и `target` (контейнер или сервис), а `categoryId` — набор кнопок, которые регистрирует приложение: `alert` (заглушить), `container` (перезапустить контейнер), `service` (перезапустить сервис); у «решено» кнопок нет.
- С 0.3.0: метрика `host_down`, `target` = `адрес:порт` — TCP-соединение с другим сервером каждые 15 с (две попытки по 5 с); так один сервер следит за доступностью другого снаружи.

### Сайты (с 0.2.8)

- `smagent sites list` → `{ "sites": [{ "id", "url", "keyword"?, "name", "result"?: { "ok", "status"?, "ms", "error"?, "checkedAt", "since", "history"? } }] }` — `name` = хост + путь; `history` — время ответа каждой проверки за 24 ч (до 1440), `-1` = ошибка; `since` — с какого момента (мс) сайт в текущем состоянии.
- `smagent sites set <base64({"sites":[{"id","url","keyword"?}]})>` (root) — до 50 сайтов, только http/https. Пишет `/etc/smagent/sites.json`; демон подхватывает изменения сразу.
- `smagent sites check <base64({"url","keyword"?})>` — одна проверка сейчас, ничего не сохраняет.
- Демон проверяет каждый сайт раз в минуту (таймаут 10 с, до 5 перенаправлений, при ошибке повтор через 3 с). Рабочий = код < 400 и `keyword` (без учёта регистра) есть в первых 2 МБ страницы. Результаты — `/var/lib/smagent/sites.json`.
- Метрика алертов `site_down`: `target` = `"*"` (каждый сайт, `exclude` — имена) или имя сайта. Правило по умолчанию `default-site-down` (`*`, 120 с). Событие несёт `subject` = имя сайта.

### Входы по SSH (с 0.2.9)

- Метрика `login_new`: демон раз в 30 с читает успешные входы sshd (journald `_COMM=sshd`/`sshd-session`, иначе `/var/log/auth.log` или `/var/log/secure`) и пишет событие со `state: "info"`, если адреса ещё не было. `threshold`: `0` — сравнивать IP, `1` — подсеть /24 (IPv6 — /64). `exclude`: отпечатки ключей `SHA256:…` (входы ими не тревожат — так приложение исключает свой ключ) и адреса / CIDR.
- Первый запуск и перерыв дольше часа — только запоминание (за 30 дней), без событий. Адреса, не встречавшиеся 180 дней, забываются. Состояние — `/var/lib/smagent/logins.json`.
- Событие: `ruleName` = имя правила, `subject` = `user@ip`, `message` вида «Вход sam с нового адреса 203.0.113.8, по ключу «sam@laptop»». Push без «решено».
- Правило по умолчанию `default-login-new` выключено (включается из приложения вместе с исключением ключа телефона).
- `smagent logins status` → `{ "known": N, "updated": unix }`; `smagent logins forget` (root) — забыть все адреса (следующий запуск снова молча учится).

### Обновления безопасности (с 0.2.9)

- Метрика `security_updates`: демон раз в 6 ч смотрит ожидающие обновления безопасности (`apt list --upgradable` с источником `*-security`, `dnf -C updateinfo list --security`), сам списки не обновляет и ничего не ставит. Для каждого пакета помнит, когда его увидел впервые (`security-updates.json`).
- `threshold` — дни (1–365). Событие `firing`, когда хотя бы одно обновление ждёт дольше `threshold` дней; `resolved`, когда таких не осталось. Повторно не шлёт, пока не решится.
- Правило по умолчанию `default-security-updates`: 7 дней, включено.
- `smagent secupdates status` → `{ "checked": unix, "firing": bool, "packages": [{ "name", "firstSeen" }] }`.

### Диск и бэкапы (с 0.2.9)

- `smagent disk history` → `{"points":[{"ts":unix,"used":байт,"total":байт}],"daysLeft":N}` — использование `/`, демон пишет раз в час (30 дней, `disk-history.json`). `daysLeft` — линейный прогноз по последним 7 дням, `-1`, если данных меньше суток или диск не растёт (меньше 50 МБ в день).
- `smagent disk health` → `{"problems":[...],"checked":[...]}` — RAID (`/proc/mdstat`, `[U_]`), `zpool status -x`, `smartctl -H` по `smartctl --scan`. Кэш 30 минут.
- `smagent backups status` (root) → `{"now":unix,"backups":[{"id","name","target","enabled","hours","last":unix|0,"detail"}]}` по правилам `backup_age`.
- Метрики алертов: `inodes` (% занятых inode на `/`, правило `default-inodes` > 90), `disk_days` (дней до заполнения, `default-disk-days` < 7), `disk_health` (без порога, `default-disk-health`), `backup_age` (часы с последнего бэкапа, порог 1–8760; `target` = `file:/путь` — самое новое mtime файла или записи в папке, или `unit:имя.service` — последний успешный запуск; результат по сервису запоминается в `backups.json`, переживает перезагрузку).

### Демон
`smagent daemon` (systemd unit `smagent.service`, `Restart=always`):
каждые 15 с — сэмпл CPU (пишет `cpu.json`), оценка правил с учётом `forSeconds`, на переходах
firing/resolved — запись события и POST на `https://exp.host/--/api/v2/push/send`
(`[{to, title, body, data:{serverHostname, ruleId}, sound:"default"}]`) для всех токенов.

## Установка

```sh
curl -fsSL https://github.com/<owner>/<repo>/releases/latest/download/install.sh | sudo sh
```
`install.sh`: определяет arch (`x86_64→amd64`, `aarch64→arm64`), качает
`smagent-linux-<arch>` из последнего релиза (`SMAGENT_REPO` переопределяет репозиторий,
`SMAGENT_VERSION` — тег), ставит в `/usr/local/bin`, создаёт и включает `smagent.service`.
Последняя строка вывода — результат `smagent version` (JSON). `install.sh --uninstall` — удаление.

Релизы собирает GitHub Actions по тегу `agent-v*`.

### История метрик (с 0.3.1)

- Демон раз в 5 минут пишет точку в `/var/lib/smagent/history/ГГГГ-ММ-ДД.jsonl` (UTC), хранит 31 день.
- `smagent history <часы 1..744> [--summary]` → `{ "now", "step": 300, "summary": {…}, "points": [[ts, cpu, cpuMax, mem, disk, load, rx, tx], …] }` — точки усреднены до ≤300 (cpuMax и load — максимум), `rx`/`tx` — байт/с.
  `summary`: `from`, `to`, `covered` (с), `uptimePct`, `downtimes: [{from, to}]` (разрывы дольше 12 мин, включая молчание до текущего момента), `cpuAvg`, `cpuPeak: {v, ts}`, `memAvg`, `memPeak`, `loadPeak`, `diskFrom`, `diskTo`, `rxBytes`, `txBytes`, `boots`. С `--summary` точек нет.

### Firebase (с 0.3.2)

Телефон может зарегистрировать вместо Expo-токена токен Firebase с префиксом `fcm:` (`push add fcm:<токен>`). Такие пуши агент отправляет одним из двух способов:

- `smagent push relay <https://…> <секрет>` | `off` — через свой сервер (бэкенд). Агент не хранит ключей Firebase. Запрос: `POST <url>`, `Authorization: Bearer <секрет>`, тело `{"messages":[{to, title, body, data, sound, interruptionLevel, categoryId}]}`; ответ 2xx `{"sent": n, "dead": ["fcm:…"]}` (мёртвые токены агент удалит).
- `smagent push fcm <base64(service-account.json)>` | `off` — напрямую в FCM HTTP v1 по ключу сервисного аккаунта Firebase. Ключ лежит в `push-transport.json` (права 600).

Если заданы оба, используется relay. `push status` показывает `fcmProject` и `relay` (хост), но не ключ и не секрет. Expo-токены продолжают работать как раньше.

### Язык (с 0.3.2)

- Тексты ошибок (`error`) и человекочитаемые поля ответов CLI — на языке из переменной окружения `SMAGENT_LANG`: значение, начинающееся с `en`, — английский, иначе русский. Приложение с английским интерфейсом вызывает `SMAGENT_LANG=en smagent …` (через sudo — `sudo env SMAGENT_LANG=en smagent …`: `sudo SMAGENT_LANG=en …` без SETENV в sudoers отклоняется). Коды (`code`) не меняются.
  С `SMAGENT_LANG=en` поле `error` результатов `sites list` / `sites check`, `problems` в `disk health` и `detail` в `backups status` тоже английские.
- Событие (`alerts events`, `alerts check`) содержит `message` (русский) и `messageEn` (английский). У событий, записанных агентом до 0.3.2, `messageEn` нет — показывайте `message`.
  Аналогично в состоянии: `siteResult.errorEn`, `disk health` → `problemsEn`. `ruleName` — имя правила как его сохранил пользователь (стандартные правила — по-русски, приложение показывает для них свой текст).
- `smagent push lang <token> <ru|en>` → `{}` (root) — язык пушей этого телефона (`push.json` → `lang`). Заголовки («решено» / «resolved», «всё ещё» / «still»), текст события (`messageEn` для `en`), сводка и `push test` — на языке телефона; у нетронутых стандартных правил в заголовке английское имя. Без настройки — русский. `push status <token>` отдаёт `lang`. `push digest <token> now` — на языке телефона, если он задан, иначе по `SMAGENT_LANG`.
