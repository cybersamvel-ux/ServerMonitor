# smagent — агент ServerMonitor

Маленький статический бинарник на Go для Linux-серверов. Приложение ServerMonitor вызывает его
через уже открытое SSH-соединение (`smagent <команда>`) и получает один JSON-объект в stdout.
Открытых портов нет. Демон (`smagent daemon`, systemd-юнит `smagent.service`) каждые 15 с
считает CPU, проверяет правила алертов и шлёт push через Expo.

Контракт команд и форматов — [PROTOCOL.md](PROTOCOL.md).

## Установка на сервер

```sh
curl -fsSL https://github.com/cybersamvel-ux/ServerMonitor/releases/latest/download/install.sh | sudo sh
```

- другой репозиторий: `SMAGENT_REPO=owner/repo`, конкретная версия: `SMAGENT_VERSION=agent-v0.1.0`
  (через `env`: `... | sudo env SMAGENT_VERSION=agent-v0.1.0 sh`);
- удаление: `curl -fsSL .../install.sh | sudo sh -s -- --uninstall`.

## Сборка и тесты

Только стандартная библиотека Go (1.22+).

```sh
cd agent
go vet ./...
go test ./...
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath \
  -ldflags "-s -w -X main.version=0.1.0 -X main.commit=$(git rev-parse --short HEAD)" \
  -o smagent-linux-amd64 .
```

## Релиз

```sh
git tag agent-v0.1.0 && git push --tags
```

GitHub Actions (`.github/workflows/agent-release.yml`) прогонит тесты, соберёт
`smagent-linux-amd64` и `smagent-linux-arm64` и выложит их вместе с `install.sh` в релиз (latest).
