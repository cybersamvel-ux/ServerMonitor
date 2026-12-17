import AppIntents
internal import ExpoAppIntents
import Foundation

/// «Статус серверов»: answered right away from the last state the app saw,
/// without opening the app.
struct ServerStatusIntent: AppIntent {
  static let title: LocalizedStringResource = "Статус серверов"
  static let description = IntentDescription("Какие серверы в порядке, а какие — нет.")

  @Parameter(title: "Сервер")
  var server: ServerEntity?

  @MainActor
  func perform() async throws -> some IntentResult & ProvidesDialog {
    if let server {
      let fresh = try await ServerQuery().entities(for: [server.id]).first ?? server
      return .result(dialog: "\(Self.line(fresh))")
    }
    let all = try await ServerQuery().suggestedEntities()
    if all.isEmpty {
      return .result(dialog: "\(smTr("Серверов пока нет.", "No servers yet."))")
    }
    let bad = all.filter { ["offline", "critical", "warn"].contains($0.sev) }
    if bad.isEmpty {
      return .result(
        dialog: "\(smTr("Все серверы в порядке: \(all.count).", "All \(all.count) servers are fine."))"
      )
    }
    let head = smTr(
      "Проблемы на \(bad.count) из \(all.count):",
      "\(bad.count) of \(all.count) need attention:")
    let lines = bad.prefix(5).map(Self.line).joined(separator: "\n")
    return .result(dialog: "\(head)\n\(lines)")
  }

  static func line(_ s: ServerEntity) -> String {
    let state: String
    switch s.sev {
    case "offline": state = smTr("нет связи", "offline")
    case "critical": state = smTr("критично", "critical")
    case "warn": state = smTr("высокая нагрузка", "high load")
    case "ok": state = smTr("в порядке", "fine")
    default: state = smTr("не проверен", "not checked")
    }
    let detail = s.text.isEmpty || s.sev == "offline" ? "" : " (\(s.text))"
    return "\(s.name) — \(state)\(detail)"
  }
}

/// «Открой сервер X»: opens its screen in the app.
struct OpenServerIntent: AppIntent {
  static let title: LocalizedStringResource = "Открыть сервер"
  static let openAppWhenRun: Bool = true

  @Parameter(title: "Сервер")
  var server: ServerEntity

  @MainActor
  func perform() async throws -> some IntentResult {
    await AppIntentDispatcher.shared.dispatch(
      name: "openServer", params: ["serverId": .string(server.id)])
    return .result()
  }
}

/// «Перезапусти контейнер X на сервере Y»: the app opens and asks to confirm.
struct RestartContainerIntent: AppIntent {
  static let title: LocalizedStringResource = "Перезапустить контейнер"
  static let openAppWhenRun: Bool = true

  @Parameter(title: "Сервер")
  var server: ServerEntity

  @Parameter(title: "Контейнер")
  var container: String

  @MainActor
  func perform() async throws -> some IntentResult & ProvidesDialog {
    let name = container.trimmingCharacters(in: .whitespacesAndNewlines)
    await AppIntentDispatcher.shared.dispatch(
      name: "restartContainer",
      params: ["serverId": .string(server.id), "container": .string(name)])
    return .result(
      dialog: "\(smTr("Подтвердите перезапуск в приложении.", "Confirm the restart in the app."))")
  }
}

/// «Перезапусти сервис X на сервере Y».
struct RestartServiceIntent: AppIntent {
  static let title: LocalizedStringResource = "Перезапустить сервис"
  static let openAppWhenRun: Bool = true

  @Parameter(title: "Сервер")
  var server: ServerEntity

  @Parameter(title: "Сервис")
  var service: String

  @MainActor
  func perform() async throws -> some IntentResult & ProvidesDialog {
    let name = service.trimmingCharacters(in: .whitespacesAndNewlines)
    await AppIntentDispatcher.shared.dispatch(
      name: "restartService",
      params: ["serverId": .string(server.id), "service": .string(name)])
    return .result(
      dialog: "\(smTr("Подтвердите перезапуск в приложении.", "Confirm the restart in the app."))")
  }
}
