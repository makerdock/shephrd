import Foundation

/// What was typed in each chat's message box and not sent, by chat id (a pane id on the Mac, `ChatTarget.key` on the
/// phone). The box's `@State` is lost whenever its view is rebuilt (a tab or Session switch, a collapsed panel), so the
/// box reads its text from here when it shows a chat and writes every edit back. Kept in `UserDefaults` too, written a
/// moment after the last edit, so a draft survives a relaunch; a send clears it. Foundation only: compiled into the
/// iPhone app and tested in the Mac's test target.
@MainActor
final class ComposerDrafts {
    static let shared = ComposerDrafts()
    static let prefix = "composer.draft."

    /// Nil: kept in memory only (demo mode, tests).
    private let defaults: UserDefaults?
    private let delay: Duration
    private var texts: [String: String] = [:]
    private var pending: [String: Task<Void, Never>] = [:]

    init(defaults: UserDefaults? = .standard, delay: Duration = .milliseconds(400)) {
        self.defaults = defaults
        self.delay = delay
    }

    /// The unsent text of this chat ("" when none).
    func text(_ chat: String) -> String {
        if let t = texts[chat] { return t }
        let stored = defaults?.string(forKey: Self.prefix + chat) ?? ""
        texts[chat] = stored
        return stored
    }

    /// Remembers an edit now and writes it to disk after `delay` of quiet; an empty text removes the draft at once.
    func set(_ text: String, for chat: String) {
        guard texts[chat] != text else { return }
        texts[chat] = text
        pending[chat]?.cancel()
        if text.isEmpty {
            pending[chat] = nil
            defaults?.removeObject(forKey: Self.prefix + chat)
            return
        }
        pending[chat] = Task { [weak self, delay] in
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled, let self else { return }
            self.flush(chat)
        }
    }

    /// Writes this chat's draft now.
    func flush(_ chat: String) {
        pending[chat]?.cancel()
        pending[chat] = nil
        guard let t = texts[chat], !t.isEmpty else { return }
        defaults?.set(t, forKey: Self.prefix + chat)
    }

    func clear(_ chat: String) { set("", for: chat) }
}
