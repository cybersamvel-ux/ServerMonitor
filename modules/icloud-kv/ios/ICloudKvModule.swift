import ExpoModulesCore

/// iCloud key-value store (NSUbiquitousKeyValueStore): small values shared by
/// all the user's devices signed in to the same Apple ID. The app keeps one
/// encrypted blob there; this module only moves strings.
public class ICloudKvModule: Module {
  private var observer: NSObjectProtocol?

  public func definition() -> ModuleDefinition {
    Name("ICloudKv")

    Events("onChange")

    /// Signed in to iCloud (and iCloud Drive / KV storage allowed for the app).
    Function("isAvailable") { () -> Bool in
      FileManager.default.ubiquityIdentityToken != nil
    }

    Function("get") { (key: String) -> String? in
      NSUbiquitousKeyValueStore.default.string(forKey: key)
    }

    Function("set") { (key: String, value: String) in
      let store = NSUbiquitousKeyValueStore.default
      store.set(value, forKey: key)
      _ = store.synchronize()
    }

    Function("remove") { (key: String) in
      let store = NSUbiquitousKeyValueStore.default
      store.removeObject(forKey: key)
      _ = store.synchronize()
    }

    Function("synchronize") { () -> Bool in
      NSUbiquitousKeyValueStore.default.synchronize()
    }

    OnStartObserving {
      let store = NSUbiquitousKeyValueStore.default
      self.observer = NotificationCenter.default.addObserver(
        forName: NSUbiquitousKeyValueStore.didChangeExternallyNotification,
        object: store,
        queue: .main
      ) { [weak self] note in
        let keys = note.userInfo?[NSUbiquitousKeyValueStoreChangedKeysKey] as? [String] ?? []
        self?.sendEvent("onChange", ["keys": keys])
      }
      _ = store.synchronize()
    }

    OnStopObserving {
      if let observer = self.observer {
        NotificationCenter.default.removeObserver(observer)
      }
      self.observer = nil
    }
  }
}
