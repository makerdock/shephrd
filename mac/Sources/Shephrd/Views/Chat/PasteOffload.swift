import AppKit
import SwiftUI

/// Paste offloading (Composer.swift): a large paste never reaches the text field. It is uploaded as a `text/plain` file
/// (`POST /workspaces/:id/uploads`) and only its path goes into the message, like a dropped image. An AppKit text field
/// typesets the whole pasted string on the main thread to size itself, which hangs the app on a big paste, and a file
/// reference reads better than a wall of text.
enum PasteOffload {
    /// At least this many characters, or this many lines, before a paste is offloaded to a file.
    static let minChars = 1500
    static let minLines = 30

    /// Whether this pasted text should become a file reference instead of going into the box. Never walks more than
    /// `minChars` characters, so a huge paste is as cheap to judge as a small one.
    static func shouldOffload(_ text: String) -> Bool {
        if text.index(text.startIndex, offsetBy: minChars, limitedBy: text.endIndex) != nil { return true }
        // `isNewline` also counts "\r\n" (one Character). A trailing newline ends the last line; it doesn't start another.
        let breaks = text.reduce(0) { $0 + ($1.isNewline ? 1 : 0) }
        let lines = text.last?.isNewline == true ? breaks : breaks + 1
        return lines >= minLines
    }

    /// ⌘V, ⇧⌘V and ⌥⇧⌘V (macOS's "Paste and Match Style"). ⌥⌘V and anything with ⌃ are not pastes.
    static func isPasteKey(_ event: NSEvent) -> Bool {
        guard event.type == .keyDown else { return false }
        let flags = event.modifierFlags
        guard flags.contains(.command), !flags.contains(.control) else { return false }
        if flags.contains(.option) && !flags.contains(.shift) { return false }
        // `charactersIgnoringModifiers` keeps ⇧ (a "V"), and on a non-Latin layout only `characters` is the Latin letter.
        return event.charactersIgnoringModifiers?.lowercased() == "v" || event.characters?.lowercased() == "v"
    }

    /// The pasteboard's text when it is large enough to offload, else nil (a small or absent text pastes as usual).
    static func textToOffload(on pasteboard: NSPasteboard) -> String? {
        guard let text = pasteboard.string(forType: .string), shouldOffload(text) else { return nil }
        return text
    }

    /// `text` with `path` on its own line at the end, and the next line started so what is typed next doesn't join the
    /// path. Everything already in the box is kept as it is, including what was typed during the upload.
    static func adding(path: String, to text: String) -> String {
        let separator = text.isEmpty || text.last?.isNewline == true ? "" : "\n"
        return text + separator + path + "\n"
    }

    /// `text` without `path`'s line, or nil when that line isn't there any more (you deleted or edited it).
    static func removing(path: String, from text: String) -> String? {
        var lines = text.components(separatedBy: "\n")
        guard let i = lines.lastIndex(of: path) else { return nil }
        lines.remove(at: i)
        // It ended the text: the empty line started after it goes too.
        if lines[i...].allSatisfy(\.isEmpty) { lines.removeSubrange(i...) }
        return lines.joined(separator: "\n")
    }

    /// `paneId` is an agent in a cloud box, which can't read a file on the server's Mac. A cloud Project's Workers run in
    /// boxes of their own and a local Project's never do (docs/API.md `spawn_worker`), so its Session decides for both.
    @MainActor
    static func isCloud(paneId: String, in store: AppStore) -> Bool {
        store.workspaces.contains { w in
            w.orchestrators.contains { o in
                o.session?.cloud != nil && (o.leadPaneId == paneId || o.agents.contains { $0.paneId == paneId } || o.spawned.contains { $0.paneId == paneId })
            }
        }
    }
}

/// The large pastes of one store's chats, from ⌘V until they are sent. Outside the composer, because the composer goes
/// away (Workspace agent tab to a Session and back) or moves to another chat while a paste uploads or waits for a retry.
/// Each belongs to the chat it was pasted in, and to the composer holding it; one whose composer left the chat is taken
/// by the next composer showing that chat.
@MainActor
@Observable
final class PasteUploads {
    enum State: Equatable {
        case uploading
        case failed(String)
        /// Uploaded, not in any composer's text yet.
        case ready(String)
        /// Its path is in its composer's text.
        case inserted(String)
    }

    struct Item: Identifiable {
        let id = UUID()
        let chat: String
        let workspaceId: String
        /// The composer holding it; nil when that composer left the chat.
        var owner: UUID?
        /// Kept until it is uploaded, so a failed one can be retried (the pasteboard may have moved on).
        var text: String
        var state: State = .uploading
    }

    private(set) var items: [Item] = []

    @ObservationIgnored private static let all = NSMapTable<AppStore, PasteUploads>(
        keyOptions: [.weakMemory, .objectPointerPersonality], valueOptions: .strongMemory)

    /// The store's pastes; they live as long as the store.
    static func of(_ store: AppStore) -> PasteUploads {
        if let known = all.object(forKey: store) { return known }
        let made = PasteUploads()
        all.setObject(made, forKey: store)
        return made
    }

    func held(by owner: UUID, in chat: String) -> [Item] { items.filter { $0.chat == chat && $0.owner == owner } }

    /// Pastes of `chat` that no composer holds.
    func orphans(of chat: String) -> [UUID] { items.filter { $0.chat == chat && $0.owner == nil }.map(\.id) }

    func adopt(_ chat: String, by owner: UUID) {
        for i in items.indices where items[i].chat == chat && items[i].owner == nil { items[i].owner = owner }
    }

    func add(_ text: String, chat: String, workspaceId: String, owner: UUID, api: APIClient) {
        let item = Item(chat: chat, workspaceId: workspaceId, owner: owner, text: text)
        items.append(item)
        upload(item, api: api)
    }

    func retry(owner: UUID, chat: String, api: APIClient) {
        for item in held(by: owner, in: chat) {
            guard case .failed = item.state else { continue }
            update(item.id) { $0.state = .uploading }
            upload(item, api: api)
        }
    }

    func discardFailed(owner: UUID, chat: String) {
        items.removeAll { if $0.owner == owner, $0.chat == chat, case .failed = $0.state { return true } else { return false } }
    }

    /// The paths that can go into this composer's text now, in the order pasted: nothing passes one still uploading.
    func takeReady(owner: UUID, chat: String) -> [String] {
        var paths: [String] = []
        for item in held(by: owner, in: chat) {
            if item.state == .uploading { break }
            guard case .ready(let path) = item.state else { continue }
            update(item.id) { $0.state = .inserted(path) }
            paths.append(path)
        }
        return paths
    }

    /// This composer sent its text: the pastes in it are done.
    func sent(owner: UUID, chat: String) {
        items.removeAll { if $0.owner == owner, $0.chat == chat, case .inserted = $0.state { return true } else { return false } }
    }

    /// This composer leaves `chat`. Paths it put in `text` come out of it and wait for the chat to be shown again (one
    /// whose line is gone was removed by you). Returns the text that stays.
    func leave(_ chat: String, owner: UUID, text: String) -> String {
        var text = text
        for item in held(by: owner, in: chat) {
            if case .inserted(let path) = item.state {
                guard let without = PasteOffload.removing(path: path, from: text) else {
                    items.removeAll { $0.id == item.id }
                    continue
                }
                text = without
                update(item.id) { $0.state = .ready(path) }
            }
            update(item.id) { $0.owner = nil }
        }
        return text
    }

    private func upload(_ item: Item, api: APIClient) {
        Task {
            do {
                let file = try await api.upload(workspaceId: item.workspaceId, data: Data(item.text.utf8), contentType: "text/plain")
                update(item.id) { $0.state = .ready(file.path); $0.text = "" }
            } catch {
                update(item.id) { $0.state = .failed(error.localizedDescription) }
            }
        }
    }

    private func update(_ id: UUID, _ change: (inout Item) -> Void) {
        guard let i = items.firstIndex(where: { $0.id == id }) else { return }
        change(&items[i])
    }
}

/// Behind the composer's text field: takes a large paste before the field sees it. SwiftUI's `TextField` has no paste
/// hook, and once the text is in the field the slow typeset has already happened, so this watches key-downs.
///
/// Equatable without the closure (a new one every render): a re-render that changes nothing here doesn't update the view,
/// so it adds nothing to a layout pass. The key is everything the closure reads that isn't the composer's own `@State`.
struct PasteCatcher: NSViewRepresentable, Equatable {
    /// The Workspace a paste uploads to; nil lets every paste through (a composer that can't upload, or is disabled).
    var workspaceId: String?
    /// The store it uploads through (another one after a server switch).
    var store: ObjectIdentifier
    /// The chat it goes to.
    var chat: String?
    /// Takes a large paste; false lets it through to the field.
    var onPaste: (String) -> Bool
    /// Takes pasted images (`DroppedImages.onPasteboard`); false lets the paste through.
    var onImages: (([(Data, String)]) -> Bool)? = nil

    static func == (a: PasteCatcher, b: PasteCatcher) -> Bool { a.workspaceId == b.workspaceId && a.store == b.store && a.chat == b.chat }

    func makeNSView(context: Context) -> PasteCatcherView { PasteCatcherView() }

    // Whenever the key changes, so the view never acts on an old workspace, chat, store or disabled state.
    func updateNSView(_ view: PasteCatcherView, context: Context) {
        view.onPaste = workspaceId == nil ? nil : onPaste
        view.onImages = workspaceId == nil ? nil : onImages
    }

    static func dismantleNSView(_ view: PasteCatcherView, coordinator: ()) {
        view.onPaste = nil
        view.onImages = nil
        view.stopWatching()
    }
}

/// The monitor sees every window's key events, so `handle` takes one only when it went to this view's own window and
/// that window's first responder is the text editor this view sits behind. Both are read from AppKit at the moment of
/// the key press, so with several windows or composers exactly one can match.
final class PasteCatcherView: NSView {
    var onPaste: ((String) -> Bool)?
    /// Pasted images (a screenshot, image files copied in Finder): uploaded like dropped ones. Without this a ⌘V of an
    /// image did nothing at all, as the text field takes only text.
    var onImages: (([(Data, String)]) -> Bool)?
    /// A private pasteboard in tests, so they never touch the user's clipboard.
    var pasteboard = NSPasteboard.general
    private var monitor: Any?
    /// Whether the last large paste was taken, so its key repeats are treated the same.
    private var tookLast = false
    var isWatching: Bool { monitor != nil }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    // One monitor while in a window, none outside one.
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        guard window != nil else { return stopWatching() }
        guard monitor == nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self else { return event }
            return self.handle(event)
        }
    }

    func stopWatching() {
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
    }

    deinit {
        if let monitor { NSEvent.removeMonitor(monitor) }
    }

    /// Nil when the event was an image paste or a large paste into this composer (swallowed), else the event.
    func handle(_ event: NSEvent) -> NSEvent? {
        guard onPaste != nil || onImages != nil, PasteOffload.isPasteKey(event),
              let window, event.window === window, editorIsFocused(in: window) else { return event }
        let images = onImages == nil ? [] : DroppedImages.onPasteboard(pasteboard)
        let text = images.isEmpty && onPaste != nil ? PasteOffload.textToOffload(on: pasteboard) : nil
        guard !images.isEmpty || text != nil else { return event }
        // Holding ⌘V down pastes once.
        if event.isARepeat { return tookLast ? nil : event }
        if let text, let onPaste { tookLast = onPaste(text) } else if let onImages { tookLast = onImages(images) }
        return tookLast ? nil : event
    }

    /// The window's first responder is the text editor drawn over this view. Checked by place, not by SwiftUI's
    /// `@FocusState`, which reaches a view only on its next render.
    private func editorIsFocused(in window: NSWindow) -> Bool {
        guard let editor = window.firstResponder as? NSTextView, editor.window === window else { return false }
        let shown = convert(editor.visibleRect, from: editor)
        return bounds.insetBy(dx: -4, dy: -4).contains(NSPoint(x: shown.midX, y: shown.midY))
    }
}
