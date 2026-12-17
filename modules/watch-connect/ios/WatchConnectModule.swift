import ExpoModulesCore
import WatchConnectivity

/// Phone side of the Apple Watch app: sends the latest server snapshot as the
/// session's application context (the watch always gets the newest one, even
/// if it was off), and passes the watch's "refresh, please" up to JS.
public class WatchConnectModule: Module {
  private let link = WatchLink()

  public func definition() -> ModuleDefinition {
    Name("WatchConnect")

    Events("onRefreshRequest")

    OnCreate {
      self.link.onRefresh = { [weak self] in
        self?.sendEvent("onRefreshRequest", [:])
      }
      self.link.activate()
    }

    /// A watch is paired and our watch app is installed on it.
    Function("isWatchAppInstalled") { () -> Bool in
      guard WCSession.isSupported() else { return false }
      let s = WCSession.default
      return s.activationState == .activated && s.isPaired && s.isWatchAppInstalled
    }

    /// Replaces the snapshot the watch shows (JSON string).
    Function("updateSnapshot") { (json: String) -> Bool in
      self.link.send(json)
    }
  }
}

final class WatchLink: NSObject, WCSessionDelegate {
  var onRefresh: (() -> Void)?
  private var pending: String?

  func activate() {
    guard WCSession.isSupported() else { return }
    WCSession.default.delegate = self
    WCSession.default.activate()
  }

  @discardableResult
  func send(_ json: String) -> Bool {
    guard WCSession.isSupported() else { return false }
    let s = WCSession.default
    guard s.activationState == .activated else {
      pending = json
      return false
    }
    guard s.isPaired, s.isWatchAppInstalled else { return false }
    do {
      try s.updateApplicationContext(["snapshot": json, "sentAt": Date().timeIntervalSince1970])
      return true
    } catch {
      return false
    }
  }

  func session(
    _ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?
  ) {
    if state == .activated, let json = pending {
      pending = nil
      send(json)
    }
  }

  func sessionDidBecomeInactive(_ session: WCSession) {}

  func sessionDidDeactivate(_ session: WCSession) {
    // Switched to another watch: reactivate for it.
    WCSession.default.activate()
  }

  func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
    if message["refresh"] != nil { DispatchQueue.main.async { self.onRefresh?() } }
  }

  func session(
    _ session: WCSession, didReceiveMessage message: [String: Any],
    replyHandler: @escaping ([String: Any]) -> Void
  ) {
    if message["refresh"] != nil { DispatchQueue.main.async { self.onRefresh?() } }
    replyHandler(["ok": true])
  }
}
