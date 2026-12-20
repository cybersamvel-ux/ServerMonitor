# smagent — агент servermetric

Маленький статический бинарник на Go для Linux (любые дистрибутивы, x86/ARM, Raspberry Pi),
FreeBSD и Windows Server. Приложение servermetric вызывает его через уже открытое SSH-соединение
(`smagent <команда>`) и получает один JSON-объект в stdout. Открытых портов нет. Демон
(`smagent daemon`: systemd, OpenRC, runit, SysV, FreeBSD rc.d или служба Windows) каждые 15 с
считает CPU, проверяет правила алертов и шлёт push (Expo или Firebase).

Контракт команд и форматов — [PROTOCOL.md](PROTOCOL.md).

## Установка на сервер

```sh
curl -fsSL https://github.com/cybersamvel-ux/servermetric/releases/latest/download/install.sh | sudo sh
```

- другой репозиторий: `SMAGENT_REPO=owner/repo`, конкретная версия: `SMAGENT_VERSION=agent-v0.1.0`
  (через `env`: `... | sudo env SMAGENT_VERSION=agent-v0.1.0 sh`);
- удаление: `curl -fsSL .../install.sh | sudo sh -s -- --uninstall`;
- Windows (PowerShell от администратора): скачайте `install.ps1` из релиза и запустите
  `powershell -ExecutionPolicy Bypass -File install.ps1` (`-Uninstall` — удаление).

Обычно ставить вручную не нужно: приложение само проверяет подпись релиза и ставит агент.

## Сборка и тесты

Go 1.22+, из зависимостей только `golang.org/x/sys` (Windows и FreeBSD).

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
git tag agent-v0.1.0 && git push origin agent-v0.1.0
```

GitHub Actions (`.github/workflows/agent-release.yml`) прогонит тесты, соберёт бинарники для
Linux (amd64, arm64, armv7, armv6, 386), FreeBSD (amd64, arm64) и Windows (amd64, arm64), подпишет
`SHA256SUMS` ключом из секрета `SMAGENT_SIGNING_KEY` (без него релиз не выйдет) и выложит всё вместе
с `install.sh` и `install.ps1`.
