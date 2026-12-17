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
   - локально (нужен Android SDK с платформой **API 37** + телефон с USB-отладкой или эмулятор): `npm run android`
   - или готовый APK: `cd android && ./gradlew assembleDebug` → `android/app/build/outputs/apk/debug/app-debug.apk`
   - или в облаке: `npx eas-cli@latest build --profile development --platform android`
2. Запустить dev-сервер: `npm start` (телефон и ПК в одной Wi‑Fi сети), открыть приложение и
   отсканировать QR / выбрать сервер из списка. Если сеть не пускает — `npm run start:tunnel`.

### iPhone — сборка dev client на Mac

Все нативные модули уже установлены, поэтому dev client достаточно собрать один раз —
дальше разработка идёт только в JS (быстрый перезапуск через dev-сервер).

Нужно на Mac: Xcode (+ Command Line Tools), Node.js LTS, CocoaPods (`brew install cocoapods`),
iPhone по кабелю с включённым «Режимом разработчика» (Настройки → Конфиденциальность и безопасность).
Rust не нужен — SSH-модуль поставляется собранным.

```bash
git clone https://github.com/cybersamvel-ux/ServerMonitor.git && cd ServerMonitor
npm ci
npx expo run:ios --device        # prebuild + pod install + сборка и установка на iPhone
```

- При первом запуске Xcode попросит выбрать Team для подписи (Signing & Capabilities у таргета).
- **Push и бесплатный Apple ID:** приложение запрашивает entitlement `aps-environment`, а с
  бесплатной Personal Team push недоступен — подпись упадёт. Варианты: платный Apple Developer
  аккаунт, либо на время удалить capability Push Notifications в Xcode (фоновая проверка алертов
  и локальные уведомления продолжат работать).
- Приложение с бесплатной подписью живёт 7 дней, потом пересобрать той же командой.
- RevenueCat закреплён на **11.x**: версия 12 ставится на iOS только через Swift Package Manager,
  а проект собирается через CocoaPods. Не обновлять до 12, пока не переведём iOS на SPM.

После установки dev client Mac больше не нужен: на Windows запускайте `npm start`, открывайте
приложение на iPhone и подключайтесь к dev-серверу (одна Wi‑Fi сеть или `npm run start:tunnel`).

Без Mac — облачная сборка EAS (нужен Apple Developer аккаунт):
`npx eas-cli@latest build --profile development --platform ios`, устройство регистрируется
командой `npx eas-cli@latest device:create`.

### Когда нужно пересобирать dev client

Только при изменении нативной части: новый нативный пакет, плагин или правка `app.json`
(разрешения, plugins). Изменения в `src/` подхватываются сразу без пересборки.

Предустановленные модули «на вырост»: Face ID (`expo-local-authentication`), выбор файлов
(`expo-document-picker`, `expo-file-system`), терминал (`react-native-webview`), графики
(`react-native-svg`, `@shopify/react-native-skia`), QR (`expo-camera`), `expo-sharing`,
`expo-network`, `expo-keep-awake`, `expo-screen-orientation`, OTA (`expo-updates`).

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
