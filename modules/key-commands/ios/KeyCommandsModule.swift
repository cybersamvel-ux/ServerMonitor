import ExpoModulesCore
import UIKit

/// Hardware keyboard shortcuts (iPad with a keyboard, iPhone/iPad apps on a Mac).
/// The commands hang on the root view controller, which is in every screen's
/// responder chain (modals pass to the presenting controller), so they work
/// everywhere, also while a text field is focused. Holding ⌘ on iPad lists them.
public class KeyCommandsModule: Module {
  static weak var shared: KeyCommandsModule?
  static var installed: [UIKeyCommand] = []
  static weak var owner: UIViewController?

  public func definition() -> ModuleDefinition {
    Name("KeyCommands")

    Events("onKeyCommand")

    OnCreate {
      KeyCommandsModule.shared = self
    }

    /// items: [{ id, title, input, modifiers: ["cmd","shift","alt","ctrl"] }]
    Function("setCommands") { (items: [[String: Any]]) in
      DispatchQueue.main.async {
        KeyCommandsModule.install(items)
      }
    }
  }

  func emit(_ id: String) {
    sendEvent("onKeyCommand", ["id": id])
  }

  static func rootController() -> UIViewController? {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    let windows = scenes.flatMap { $0.windows }
    return (windows.first { $0.isKeyWindow } ?? windows.first)?.rootViewController
  }

  static func key(_ input: String) -> String {
    switch input {
    case "escape": return UIKeyCommand.inputEscape
    case "up": return UIKeyCommand.inputUpArrow
    case "down": return UIKeyCommand.inputDownArrow
    case "left": return UIKeyCommand.inputLeftArrow
    case "right": return UIKeyCommand.inputRightArrow
    case "tab": return "\t"
    case "enter": return "\r"
    default: return input
    }
  }

  static func install(_ items: [[String: Any]]) {
    guard let root = rootController() else { return }
    if let old = owner {
      installed.forEach { old.removeKeyCommand($0) }
    }
    installed = items.compactMap { item in
      guard let id = item["id"] as? String, let input = item["input"] as? String else {
        return nil
      }
      var flags: UIKeyModifierFlags = []
      for m in (item["modifiers"] as? [String]) ?? [] {
        switch m {
        case "cmd": flags.insert(.command)
        case "shift": flags.insert(.shift)
        case "alt": flags.insert(.alternate)
        case "ctrl": flags.insert(.control)
        default: break
        }
      }
      let title = (item["title"] as? String) ?? id
      let cmd = UIKeyCommand(
        title: title,
        action: #selector(UIViewController.smHandleKeyCommand(_:)),
        input: key(input),
        modifierFlags: flags,
        propertyList: id
      )
      cmd.discoverabilityTitle = title
      if #available(iOS 15.0, *) {
        cmd.wantsPriorityOverSystemBehavior = true
      }
      root.addKeyCommand(cmd)
      return cmd
    }
    owner = root
  }
}

extension UIViewController {
  @objc func smHandleKeyCommand(_ sender: UIKeyCommand) {
    if let id = sender.propertyList as? String {
      KeyCommandsModule.shared?.emit(id)
    }
  }
}
