import AppIntents

struct ServerMonitorShortcuts: AppShortcutsProvider {
  static var appShortcuts: [AppShortcut] {
    AppShortcut(
      intent: ServerStatusIntent(),
      phrases: [
        "Статус серверов в \(.applicationName)",
        "Как серверы в \(.applicationName)",
        "Server status in \(.applicationName)",
        "Check my servers in \(.applicationName)",
      ],
      shortTitle: "Статус серверов",
      systemImageName: "server.rack"
    )
    AppShortcut(
      intent: OpenServerIntent(),
      phrases: [
        "Открой \(\.$server) в \(.applicationName)",
        "Open \(\.$server) in \(.applicationName)",
      ],
      shortTitle: "Открыть сервер",
      systemImageName: "arrow.up.forward.app"
    )
    AppShortcut(
      intent: RestartContainerIntent(),
      phrases: [
        "Перезапусти контейнер на \(\.$server) в \(.applicationName)",
        "Restart a container on \(\.$server) in \(.applicationName)",
      ],
      shortTitle: "Перезапуск контейнера",
      systemImageName: "arrow.clockwise"
    )
    AppShortcut(
      intent: RestartServiceIntent(),
      phrases: [
        "Перезапусти сервис на \(\.$server) в \(.applicationName)",
        "Restart a service on \(\.$server) in \(.applicationName)",
      ],
      shortTitle: "Перезапуск сервиса",
      systemImageName: "gearshape.arrow.triangle.2.circlepath"
    )
  }
}
