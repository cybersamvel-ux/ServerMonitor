import SwiftUI

@main
struct ServerMonitorWatchApp: App {
  @StateObject private var store = WatchStore.shared

  var body: some Scene {
    WindowGroup {
      NavigationStack {
        ServerListView()
      }
      .environmentObject(store)
    }
  }
}
