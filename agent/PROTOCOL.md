# smagent — протокол агента servermetric

Агент — один статический бинарник на Go, без открытых портов: `/usr/local/bin/smagent` на Linux и
FreeBSD, `%ProgramData%\smagent\smagent.exe` на Windows (с 0.3.2).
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
- Секреты (токены, пароли каналов) передаются тем же base64(JSON), но через stdin: вместо аргумента стоит `-`,
  берётся последняя строка ввода. Аргументы попали бы в журнал sudo.
- Конфиг: `/etc/smagent/` (`alerts.json`, `push.json`, `channels.json`), состояние: `/var/lib/smagent/` (`events.json`, `cpu.json`).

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

### `smagent push phone <token> <id> <base64 имя>` (root, с 0.4.2)

Как телефон называет этот сервер и его id в приложении. Имя стоит в заголовке пуша вместо hostname (`🔴 Прод: Контейнер упал`), id приходит в `data.serverId`. Такому телефону на Android уходит `channelId`: `alerts`, без звука `quiet`.

Данные пуша: `serverHostname, serverId, ruleId` (для правила на много объектов `правило|объект`), `metric, target, state, ts`. У событий (`alerts events`) с 0.4.2 есть `metric, target, host, title, titleEn`.

### `smagent push wake <token> <минуты|off>` (root, с 0.4.7)

Тихий пуш раз в 15–1440 минут: ничего не показывает, iOS будит закрытое приложение, и оно обновляет виджеты. Телефон должен быть добавлен через `push add`. В данных только `wake: true` и `serverId`; через relay приходят ещё `contentAvailable: true`, `priority: normal`, `ttl` (секунды) без `title` и `body`.

### `smagent push relay <url> <secret> <token>` и `push relay off <token>` (root, с 0.5.0)

Relay только для одного телефона: один сервер может быть в приложениях людей с разными аккаунтами. Телефон сначала добавляется через `push add`; вместе с ним удаляется и его relay. Без токена команда, как раньше, задаёт общий relay для остальных телефонов.
`push test [token]` с токеном шлёт проверку только на этот телефон.

### `smagent push live <token> <on|off>` (root, с 0.5.0)

Live Activity на iPhone. Пока включено и задан relay, демон раз в минуту (и сразу при начале или конце алерта) шлёт на `<relay без /relay>/live/report`:
`{ phones: { "<token>": "<id сервера>" }, cpu, ram, disk, alerts: [ { ru, en } ] }`, проценты, `-1` — неизвестно. Во время тишины (`push mute`) `alerts` пустой.
Ответ `{ off: ["<token>"] }` — этим телефонам больше не нужно, агент выключает сам. Телефон должен быть добавлен через `push add` и `push phone`.

### `smagent push channel ...` (root, с 0.4.1)
Дополнительные каналы алертов: A-chat, Telegram, ntfy, почта, вебхук. Тишина (`push mute`) действует и на них, тихие часы — нет.
- `list` → `{ "channels": [ { id, kind, name, enabled, level, …, hasToken, hasPass, hasSecret, hasUrl, state: { okAt, failAt, error, skipped, skippedAt, skippedTitle } } ] }`.
  `skipped*` (с 0.4.3) — сколько алертов не отправлено из-за `level: critical` и какой был последним.
  Сами токены, пароли и адреса вебхуков не возвращаются.
- `set <base64(JSON)|->` — создать или изменить. Пустой секрет у существующего `id` остаётся прежним, пока не изменён адрес сервера.
  `kind`: `achat` (token, chat, thread? — бот A-chat, https://a-chat.app/bots/api/), `telegram` (token, chat, thread?, url? — свой Bot API), `ntfy` (url?, topic, token?),
  `email` (host, port, security `tls|starttls|none`, user, pass, from, to), `webhook` (url, secret?).
  `level`: `all` или `critical` (диск, память, упавший контейнер, сервис, сервер или сайт, состояние дисков).
- `remove <id>`, `test <id>` — удалить, отправить проверку.
- `chats <base64({kind, token, url?, id?})|->` → `{ bot, webhook, chats: [ { id, name, type, thread?, topic? } ] }` — имя бота и чаты, где его
  недавно видели (у A-chat — с темами групп). `webhook: true` — обновления бота уходят на вебхук, чаты так не найти.

Вебхук получает POST с JSON `{ text, title, body, host, state: firing|resolved|info|test, ruleId, metric, target, critical, ts, server, lasted }` (`server` и `lasted`, секунды, — с 0.4.3);
с `secret` — заголовок `X-servermetric-Signature: sha256=<HMAC-SHA256 тела>`. Slack и Discord узнаются по адресу и получают свой формат.
Бот (`achat`, `telegram`), дополнительные поля `set`:

- `bot`: нет — только алерты, `read` — команды просмотра и тишина, `control` — ещё логи, перезапуск и перезагрузка.
- `members`: `[{ id, name, role: read|control, servers: [ключи], alerts }]` — люди с личным доступом. Пустой список: в группе управляют её администраторы. Непустой: только люди с `control`. `servers` пусто = видит все.
- `peers`: `[{ k, n }]` — серверы, у которых этот же бот, и `self` — ключ этого. Каждый агент читает одни и те же сообщения, отвечает тот, чей ключ в кнопке; прочитанное подтверждается не раньше чем через 90 с.
- `rev`: другое значение перезапускает чтение бота. `digest`: `{ every: day|week, at: минуты, weekday: 0–6, tz }`, есть у всех каналов.

`bot <id>` → `{ bot, name, webhook, error, inline, run: { started, at, error }, chats }`; `unhook <id>` снимает вебхук.
Команды чата: /menu /status /servers /all /alerts /history /docker /services /sites /traffic /report /mute /unmute /restart /logs /reboot /id. Чужим бот сообщает только номер их чата.
С 0.4.3: в личном чате `/start` включает клавиатуру под полем ввода; inline-режим (владелец включает его у @achatbot или @BotFather командой /setinline) предлагает состояние, проблемы, контейнеры и т. д. тем, у кого есть доступ: владельцу личного чата, людям из `members`, администраторам подключённой группы. Из таких сообщений можно только смотреть.
Числовой алерт (процессор, память, трафик…) считается решённым, когда значение в норме 60 с подряд.
Состояние: `bot-chats.json`, `bot-runs.json`, `bot-reboot.json`.

Неотправленное лежит в `channels-outbox.json` и повторяется через 30 с, 1, 2, затем каждые 5 минут, до часа.

### Docker
- `smagent docker ps` (с 0.4.1 поле `crashed`: упал из-за ошибки, а не остановлен или закончил работу) → `[{ "id": "abc123def456", "name": "web", "image": "nginx:1.27", "state": "running",
  "status": "Up 3 hours", "ports": "0.0.0.0:80->80/tcp", "createdAt": "2024-12-01 10:00:00 +0000 UTC" }]`
  Без Docker — `NOT_SUPPORTED`.
- `smagent docker action <start|stop|restart|pause|unpause|rm> <id>` → `{}`
- `smagent docker logs <id> [--tail N] [--since 15m|2h|1d|<unix>] [--timestamps]` (по умолчанию 200 строк, максимум 10000) → `{ "logs": "..." }` (stdout+stderr; `--timestamps` добавляет время docker в начало строки, с 0.2.2)
- `smagent docker run <base64 JSON>` (с 0.3.2, root) — создать и запустить контейнер через Docker Engine API (unix-сокет, `DOCKER_HOST=unix://…` учитывается). Образ должен быть уже скачан (`docker pull` делает приложение — так работают входы в реестры). JSON: `{ "image", "name", "ports": [{ "host", "container", "proto": "tcp|udp", "ip" }], "env": ["K=V"], "volumes": [{ "source", "target", "ro" }], "network", "restart": "no|always|unless-stopped|on-failure", "cpus": "1.5", "memory": "512m", "cmd": [...], "extra": [флаги docker run словами] }`. Из `extra` понимаются `--cap-add/--cap-drop/--sysctl/--add-host/-w/-u/--entrypoint/-h/-l/--device/--shm-size/--privileged/--read-only/--init`; другой флаг → `NOT_SUPPORTED` (приложение тогда запускает через CLI). Через 3 с проверяется состояние → `{ "id", "state", "ok", "log"? }`; если контейнер сразу упал, он удаляется, а в `log` — последние 30 строк его вывода. На Windows → `NOT_SUPPORTED`.
- `smagent docker recreate <container> <base64 JSON>` (с 0.3.2, root) — пересоздать с новыми настройками: старый переименовывается в `<имя>-sm-old` и останавливается, новый создаётся под прежним именем (или `name` из JSON) и запускается; если новый не поднялся — он удаляется, старый получает имя обратно и запускается (`"restored": true`). Успех → старый удаляется. Именованные тома и папки не трогаются.
