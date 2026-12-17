# ServerMonitor

Мобильное приложение (Expo SDK 58) для мониторинга и управления Linux-серверами по SSH.

- Подключение по SSH прямо с телефона (пароль или ключ, секреты в SecureStore).
- **Одно SSH-соединение на сервер** — общий пул, все экраны и фоновые проверки ходят через него.
- Дашборд: CPU, RAM, диск, swap, load, аптайм.
- Агент `smagent` (Go, папка [agent/](agent/)) ставится на сервер из GitHub Releases кнопкой в приложении и даёт:
  Docker (старт/стоп/рестарт/логи), порты и файрвол ufw, swap, сервисы systemd, правила алертов и push.
- Алерты: демон агента проверяет правила каждые 15 с и шлёт Expo push; телефон дополнительно
  проверяет события в фоне (expo-background-task, раз в 15+ минут).
- Демо-сервер (хост `demo`) — чтобы посмотреть всё без настоящего сервера.

## Запуск на телефоне (dev client)

Expo Go больше не подходит: SSH, клавиатура и push — нативные модули. Нужна своя сборка с `expo-dev-client`.

### Android

1. Собрать и поставить dev client — один раз и после добавления нативных модулей:
   - локально (нужен Android SDK + телефон с USB-отладкой или эмулятор): `npm run android`
   - или готовый APK: `cd android && ./gradlew assembleDebug` → `android/app/build/outputs/apk/debug/app-debug.apk`
   - или в облаке: `npx eas-cli@latest build --profile development --platform android`
2. Запустить dev-сервер: `npm start` (телефон и ПК в одной Wi‑Fi сети), открыть приложение и
   отсканировать QR / выбрать сервер из списка. Если сеть не пускает — `npm run start:tunnel`.

### iPhone

Локальная сборка для iOS требует Mac с Xcode. С Windows — только облачная сборка EAS и
Apple Developer аккаунт: `npx eas-cli@latest build --profile development --platform ios`
(устройство нужно зарегистрировать: `npx eas-cli@latest device:create`).

### Push-уведомления от агента

Нужен EAS-проект: `npx eas-cli@latest init` — он пропишет `extra.eas.projectId` в app.json.
После пересборки в экране «Алерты» кнопка «Push от сервера» зарегистрирует токен на сервере.

## Агент

См. [agent/README.md](agent/README.md) и протокол [agent/PROTOCOL.md](agent/PROTOCOL.md).
Релиз: `git tag agent-v0.1.0 && git push --tags` — GitHub Actions соберёт бинарники и `install.sh`.

## Команды

```bash
npm start              # dev-сервер для dev client
npm run android        # собрать и запустить на Android
npx expo lint          # линт
npx tsc --noEmit       # типы
```
