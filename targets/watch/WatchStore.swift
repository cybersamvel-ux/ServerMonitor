import Foundation
import WatchConnectivity

/// What the phone sends (see src/lib/watch-data.ts): servers, problems first,
/// with texts already in the app's language.
struct WatchSnapshot: Codable {
  struct Row: Codable, Identifiable, Hashable {
    let id: String
    let name: String
    let host: String
    let sev: String
    let text: String
    let alerts: [String]
  }
  struct Labels: Codable {
    let title: String
    let allGood: String
    let problems: String
    let empty: String
    let updated: String
    let refresh: String
    let alerts: String
    let noAlerts: String
    let phoneAway: String
    let state: [String: String]
  }
  let rows: [Row]
  let problems: Int
  let updatedAt: Double
  let labels: Labels
}

final class WatchStore: NSObject, ObservableObject, WCSessionDelegate {
  static let shared = WatchStore()

  @Published private(set) var snapshot: WatchSnapshot?
  @Published private(set) var refreshing = false
  @Published private(set) var phoneReachable = false

  private let key = "snapshot.v1"

  override init() {
    super.init()
    if let data = UserDefaults.standard.data(forKey: key) {
      snapshot = try? JSONDecoder().decode(WatchSnapshot.self, from: data)
    }
    if WCSession.isSupported() {
      WCSession.default.delegate = self
      WCSession.default.activate()
    }
  }

  private func apply(_ context: [String: Any]) {
    guard let json = context["snapshot"] as? String, let data = json.data(using: .utf8),
      let snap = try? JSONDecoder().decode(WatchSnapshot.self, from: data)
    else { return }
    UserDefaults.standard.set(data, forKey: key)
    DispatchQueue.main.async {
      self.snapshot = snap
      self.refreshing = false
    }
  }

  /// Asks the phone app for fresh data (works when the phone is reachable).
  func requestRefresh() {
    let s = WCSession.default
    guard s.activationState == .activated, s.isReachable else {
      DispatchQueue.main.async { self.phoneReachable = false }
      return
    }
    refreshing = true
    s.sendMessage(
      ["refresh": true],
      replyHandler: { _ in },
      errorHandler: { _ in DispatchQueue.main.async { self.refreshing = false } })
    // The answer comes as a new application context; stop the spinner anyway.
    DispatchQueue.main.asyncAfter(deadline: .now() + 15) { self.refreshing = false }
  }

  func session(
    _ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?
  ) {
    apply(session.receivedApplicationContext)
    DispatchQueue.main.async { self.phoneReachable = session.isReachable }
  }

  func session(_ session: WCSession, didReceiveApplicationContext context: [String: Any]) {
    apply(context)
  }

  func sessionReachabilityDidChange(_ session: WCSession) {
    DispatchQueue.main.async { self.phoneReachable = session.isReachable }
  }
}
