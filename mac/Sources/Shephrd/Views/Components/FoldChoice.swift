import SwiftUI

// Which folds of one chat the reader opened or closed. Pure SwiftUI, shared with the iPhone (ReasoningFold.swift).

/// A chat's folds by id, kept by the chat and not by the rows: a row is thrown away and built again (the Mac's thread
/// moves it from its eager tail to the lazy stack, the lazy stack drops it off screen), and with it any `@State`, so a
/// block you had opened folded shut while you read it.
@MainActor @Observable
final class ChatFolds {
    private var choices: [String: Bool] = [:]
    /// The reader opened a fold, called just before it grows.
    @ObservationIgnored var onOpen: () -> Void = {}

    func choice(_ id: String) -> Bool? { choices[id] }

    func set(_ id: String, open: Bool) { choices[id] = open }
}

private struct ChatFoldsKey: EnvironmentKey { static let defaultValue: ChatFolds? = nil }

extension EnvironmentValues {
    /// The folds of the chat a view is in; nil outside one (a sheet, a snapshot, the iPhone).
    var chatFolds: ChatFolds? {
        get { self[ChatFoldsKey.self] }
        set { self[ChatFoldsKey.self] = newValue }
    }
}

/// One fold's open state: what the reader chose, else the fold's default of the moment. The choice itself is stored, not a
/// flip of the default: the default changes by itself (a run ends, reasoning is whole), and a stored flip then opened the
/// block you had closed. Kept in the chat's `ChatFolds` under `id` when there is one, else in the view.
struct FoldChoice: DynamicProperty {
    @Environment(\.chatFolds) private var folds
    @State private var local: Bool?

    init() {}

    @MainActor func isOpen(_ id: String?, default fallback: Bool = false) -> Bool {
        Self.open(choice: id.flatMap { folds?.choice($0) } ?? local, default: fallback)
    }

    @MainActor func set(_ id: String?, open: Bool) {
        if open { folds?.onOpen() }
        if let id, let folds { folds.set(id, open: open) } else { local = open }
    }

    static func open(choice: Bool?, default fallback: Bool) -> Bool { choice ?? fallback }
}
