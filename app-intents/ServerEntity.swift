import AppIntents
internal import ExpoAppIntents
import Foundation

/// A server from the app's list. The app publishes the catalog (kind "server")
/// with the last known health in metadata: "sev" (ok/warn/critical/offline/unknown)
/// and "text" (what is wrong).
struct ServerEntity: AppEntity {
  static let typeDisplayRepresentation: TypeDisplayRepresentation = "Сервер"
  static let defaultQuery = ServerQuery()

  var id: String
  var name: String
  var host: String
  var sev: String
  var text: String
  var synonyms: [String]

  var displayRepresentation: DisplayRepresentation {
    DisplayRepresentation(title: "\(name)", subtitle: "\(host)")
  }

  init(record: AppIntentEntityRecord) {
    id = record.id
    name = record.title
    host = record.subtitle ?? ""
    sev = record.metadata["sev"] ?? "unknown"
    text = record.metadata["text"] ?? ""
    synonyms = record.synonyms
  }
}

struct ServerQuery: EntityStringQuery {
  func entities(for identifiers: [String]) async throws -> [ServerEntity] {
    try await AppIntentEntityStore.shared
      .entities(ofKind: "server", matching: identifiers)
      .map(ServerEntity.init(record:))
  }

  func suggestedEntities() async throws -> [ServerEntity] {
    try await AppIntentEntityStore.shared.entities(ofKind: "server")
      .map(ServerEntity.init(record:))
  }

  func entities(matching string: String) async throws -> [ServerEntity] {
    let search = string.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !search.isEmpty else { return [] }
    return try await suggestedEntities().filter { server in
      ([server.name, server.host] + server.synonyms).contains { term in
        term.range(of: search, options: [.caseInsensitive, .diacriticInsensitive]) != nil
      }
    }
  }
}

/// Dialog language follows the device, like the app's "System" setting.
func smIsRussian() -> Bool {
  let lang = Locale.preferredLanguages.first ?? "en"
  return ["ru", "uk", "be", "kk", "ky", "uz", "tg", "hy", "az", "ka"].contains {
    lang.hasPrefix($0)
  }
}

func smTr(_ ru: String, _ en: String) -> String {
  smIsRussian() ? ru : en
}
