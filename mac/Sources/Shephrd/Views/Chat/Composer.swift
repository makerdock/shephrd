import AppKit
import SwiftUI
import UniformTypeIdentifiers

/// Message box with a mic and a send button. Typing `@` lists `mentionables`; picking one makes the next send go to
/// that agent's pane (a Worker, or another Project's agent) instead of the chat's own agent.
struct Composer: View {
    var placeholder: String
    var hint: String
    var mentionables: [Mentionable]
    /// While a prompt card without free text is open: the box only says "Answer the question above".
    var disabled = false
    /// Picking a mention writes `@name` into the text instead of retargeting the send (the Workspace agent reads it).
    var mentionInsertsText = false
    /// Text to put in the box (a suggestion chip); `onPrefillUsed` clears it in the store.
    var prefill: String? = nil
    var onPrefillUsed: (() -> Void)? = nil
    /// A bar above the box ("Replying to …").
    var accessory: AnyView? = nil
    var onSend: (String, Mentionable?) -> Void
    var onMic: (() -> Void)?
    /// Set to take images (dropped, pasted with ⌘V, or picked with the paperclip): each is uploaded to this Workspace (Store/Uploads.swift) and its stored path goes into
    /// the text on its own line, which is how the agent reads it and how the chat draws it inline. A large paste goes the
    /// same way, as a text file (PasteOffload.swift).
    var uploadWorkspaceId: String? = nil
    /// The chat's pane id. Set with `uploadWorkspaceId` to take large pastes: one only ever goes into the chat it was
    /// pasted in, and waits for it (`PasteUploads`) while this composer is gone or shows another chat.
    var pasteChat: String? = nil
    /// The side panel's composer (`ChatStyle.compact`): a smaller box and send button, the hint line only while uploading,
    /// and the mention list as wide as the box.
    var compact = false
    /// Set (the side panel): keyboard focus comes only from this request turning true (it is set back to false once
    /// taken) or a click into the box, never on appear by itself or from `AppStore.composerFocusToken`, so it can't take
    /// focus from the main chat's composer. It also leaves `AppStore.composerFocused` (the main composer's mirror)
    /// alone. Nil: the main composer, as it has always been.
    var focusRequest: Binding<Bool>? = nil
    /// Whether the server is on another machine; nil reads the store's (`AppStore.isRemote`). Set by tests.
    var serverIsRemote: Bool? = nil

    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var renderingSnapshot
    @State private var text = ""
    @State private var target: Mentionable?
    @State private var highlighted = 0
    @FocusState private var focused: Bool
    @State private var dropTargeted = false
    /// Dropped images still uploading.
    @State private var uploading = 0
    /// This composer, as the holder of the pastes in it (`PasteUploads`).
    @State private var composerId = UUID()
    /// Files on this Mac named in the text, uploading or failed, while the server is remote (LocalFiles.swift).
    @State private var localUploads: [LocalUpload] = []

    /// The `@word` being typed at the end of the text, if any.
    private var mentionQuery: String? {
        guard let last = text.split(separator: " ", omittingEmptySubsequences: false).last, last.hasPrefix("@") else { return nil }
        return String(last.dropFirst())
    }

    private var matches: [Mentionable] {
        guard let q = mentionQuery?.lowercased() else { return [] }
        let list = q.isEmpty ? mentionables : mentionables.filter {
            $0.label.lowercased().contains(q) || $0.detail.lowercased().contains(q)
        }
        return Array(list.prefix(8))
    }

    private var stack: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let accessory { accessory }
            if !pasteErrors.isEmpty { failedPasteBar }
            ForEach(localUploads.filter { $0.failure != nil }) { failedLocalBar($0) }
            ZStack(alignment: .bottomLeading) {
                box
                if !matches.isEmpty {
                    mentionList.offset(y: -64).zIndex(1)
                }
            }
            if !compact || uploading > 0 || pasting > 0 || localUploading > 0 {
                Text(uploadingLabel ?? hint)
                    .font(Theme.font(compact ? 11.5 : 12)).foregroundStyle(Theme.textFaint).padding(.leading, compact ? 12 : 16)
            }
        }
    }

    /// The box and what follows its large pastes (apart from `body`, which is too long a chain to type-check with it).
    private var pasteAware: some View {
        stack
        .onAppear { takePastes() }
        .onChange(of: pasteChat) { old, _ in
            leavePastes(of: old)
            takePastes()
        }
        .onChange(of: readyPastes) { takePastes() }
        .onChange(of: pasteChat.map { pastes.orphans(of: $0) } ?? []) { takePastes() }
        // A toast per failure; the bar above the box stays until Retry or Discard.
        .onChange(of: pasteErrors) { old, new in
            if new.count > old.count, let why = new.last { store.toast = "Couldn't attach the paste: \(why)" }
        }
        .onDisappear { leavePastes(of: pasteChat) }
        .onChange(of: text) { uploadLocalFiles() }
    }

    var body: some View {
        pasteAware
        .onAppear {
            usePrefill()
            if focusRequest == nil { takeFocus() } else { takeRequestedFocus() }
        }
        .onChange(of: prefill) { usePrefill() }
        .onChange(of: store.composerFocusToken) { if focusRequest == nil { takeFocus() } }
        .onChange(of: focusRequest?.wrappedValue) { takeRequestedFocus() }
        .onChange(of: focused) { if focusRequest == nil { store.composerFocused = focused } }
        .onDisappear { if focused && focusRequest == nil { store.composerFocused = false } }
    }

    // MARK: - Large pastes (PasteOffload.swift)

    private var pastes: PasteUploads { PasteUploads.of(store) }

    /// The pastes this composer holds for the chat it shows.
    private var heldPastes: [PasteUploads.Item] { pasteChat.map { pastes.held(by: composerId, in: $0) } ?? [] }
    /// Not in the text yet (and not failed).
    private var pasting: Int {
        heldPastes.filter { if case .ready = $0.state { return true } else { return $0.state == .uploading } }.count
    }
    private var pasteErrors: [String] { heldPastes.compactMap { if case .failed(let why) = $0.state { return why } else { return nil } } }
    /// Changes whenever a paste may be ready for the text: what `takeReady` would take.
    private var readyPastes: [UUID] {
        heldPastes.prefix { $0.state != .uploading }.compactMap { if case .ready = $0.state { return $0.id } else { return nil } }
    }

    private var pasteCatcher: PasteCatcher {
        let ws = disabled || renderingSnapshot || pasteChat == nil ? nil : uploadWorkspaceId
        return PasteCatcher(workspaceId: ws, store: ObjectIdentifier(store), chat: pasteChat) { pasted in
            guard let ws, let pasteChat else { return false }
            // An agent in a cloud box can't read a file on the server's Mac: its paste goes into the box as text.
            guard !PasteOffload.isCloud(paneId: target?.paneId ?? pasteChat, in: store) else { return false }
            pastes.add(pasted, chat: pasteChat, workspaceId: ws, owner: composerId, api: store.api)
            return true
        } onImages: { images in
            guard let ws else { return false }
            attach(images, workspaceId: ws)
            return true
        }
    }

    /// Takes over the chat's pastes that no composer holds, and puts finished ones into the text.
    private func takePastes() {
        guard let pasteChat, !renderingSnapshot else { return }
        pastes.adopt(pasteChat, by: composerId)
        for path in pastes.takeReady(owner: composerId, chat: pasteChat) {
            text = PasteOffload.adding(path: path, to: text)
        }
    }

    /// The pastes stay with the chat they were pasted in: their paths come out of the text, which is kept as it is.
    private func leavePastes(of chat: String?) {
        guard let chat, !renderingSnapshot, !pastes.held(by: composerId, in: chat).isEmpty else { return }
        let left = pastes.leave(chat, owner: composerId, text: text)
        if left != text { text = left }
    }

    private var uploadingLabel: String? {
        if uploading > 0 { return "Uploading \(uploading == 1 ? "image" : "\(uploading) images")…" }
        if localUploading > 0 {
            return "Uploading \(localUploading == 1 ? "a file" : "\(localUploading) files") from this Mac to \(store.serverName)…"
        }
        if pasting > 0 { return "Uploading \(pasting == 1 ? "paste" : "\(pasting) pastes") as a file…" }
        return nil
    }

    private var failedPasteBar: some View {
        let failed = pasteErrors
        return HStack(spacing: 10) {
            Image(systemName: "exclamationmark.triangle").font(.system(size: 11)).foregroundStyle(Theme.text)
            Text("Couldn't attach \(failed.count == 1 ? "the paste" : "\(failed.count) pastes"): \(failed.last ?? "")")
                .font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(2)
            Spacer(minLength: 8)
            Button("Retry") {
                if let pasteChat { pastes.retry(owner: composerId, chat: pasteChat, api: store.api) }
            }
            .buttonStyle(.plain).font(Theme.font(12, .medium)).foregroundStyle(Theme.accent)
            Button("Discard") {
                if let pasteChat { pastes.discardFailed(owner: composerId, chat: pasteChat) }
            }
            .buttonStyle(.plain).font(Theme.font(12, .medium)).foregroundStyle(Theme.textFaint)
        }
        .padding(.horizontal, compact ? 12 : 16)
    }

    // MARK: - Local files, for a remote server (LocalFiles.swift)

    private var remote: Bool { serverIsRemote ?? store.isRemote }
    private var localUploading: Int { localUploads.filter { $0.failure == nil }.count }

    /// New local paths in the text start uploading; failed ones whose path you deleted are let go.
    private func uploadLocalFiles() {
        guard remote, !renderingSnapshot, let ws = uploadWorkspaceId else { return }
        localUploads.removeAll { $0.failure != nil && !text.contains($0.found.raw) }
        for found in LocalFiles.find(in: text) where !localUploads.contains(where: { $0.found.raw == found.raw }) {
            let item = LocalUpload(found: found)
            localUploads.append(item)
            startLocalUpload(item.id, workspaceId: ws)
        }
    }

    /// Uploads one, then puts the server's path where the local one was.
    private func startLocalUpload(_ id: UUID, workspaceId: String) {
        guard let item = localUploads.first(where: { $0.id == id }) else { return }
        let path = item.found.path
        Task {
            let payload = await Task.detached { LocalFiles.payload(path) }.value
            /// The server's path, or why not.
            var serverPath: String?, why = ""
            switch payload {
            case .failure(let error): why = error.message
            case .success(let (data, type)):
                do { serverPath = try await store.api.upload(workspaceId: workspaceId, data: data, contentType: type).path }
                catch { why = error.localizedDescription }
            }
            guard let i = localUploads.firstIndex(where: { $0.id == id }) else { return }
            if let serverPath {
                let raw = localUploads[i].found.raw
                localUploads.remove(at: i)
                if let next = LocalFiles.replacing(raw, with: serverPath, in: text) { text = next }
            } else {
                localUploads[i].failure = why
                store.toast = "Couldn't upload \(localUploads[i].name): \(why)"
            }
        }
    }

    private func failedLocalBar(_ item: LocalUpload) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "exclamationmark.triangle").font(.system(size: 11)).foregroundStyle(Theme.text)
            Text("Couldn't upload \(item.name): \(item.failure ?? "")")
                .font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(2)
            Spacer(minLength: 8)
            Button("Retry") {
                guard let ws = uploadWorkspaceId, let i = localUploads.firstIndex(where: { $0.id == item.id }) else { return }
                localUploads[i].failure = nil
                startLocalUpload(item.id, workspaceId: ws)
            }
            .buttonStyle(.plain).font(Theme.font(12, .medium)).foregroundStyle(Theme.accent)
            Button("Remove") {
                localUploads.removeAll { $0.id == item.id }
                text = LocalFiles.removing(item.found.raw, from: text)
            }
            .buttonStyle(.plain).font(Theme.font(12, .medium)).foregroundStyle(Theme.textFaint)
        }
        .padding(.horizontal, compact ? 12 : 16)
    }

    /// The side panel's composer: take focus when asked (`focusRequest`), and mark the request done.
    private func takeRequestedFocus() {
        guard let focusRequest, focusRequest.wrappedValue else { return }
        focusRequest.wrappedValue = false
        takeFocus()
    }

    /// Take keyboard focus, unless something else is being typed into (`AppStore.isEditingElsewhere`). Waits for a
    /// closing sheet, popover or palette to finish its transition (0.15 s) and give up first responder.
    private func takeFocus() {
        guard !renderingSnapshot else { return }
        // The side panel's composer is only ever asked by your own action (a pick, opening the panel).
        let forced = focusRequest != nil || store.composerFocusForced
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
            guard !disabled, !store.isEditingElsewhere(ignoringFirstResponder: forced) else { return }
            focused = true
        }
    }

    private func usePrefill() {
        guard let prefill, !prefill.isEmpty else { return }
        text = prefill
        focused = true
        onPrefillUsed?()
    }

    private var box: some View {
        HStack(spacing: 10) {
            if let target {
                HStack(spacing: 4) {
                    Text("@\(target.label)").font(Theme.font(12, .medium)).foregroundStyle(Theme.accent).lineLimit(1)
                    Button { self.target = nil } label: {
                        Image(systemName: "xmark").font(.system(size: 8, weight: .bold)).foregroundStyle(Theme.text)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 7).padding(.vertical, 3)
                .background(Capsule().fill(Theme.accent.opacity(0.15)))
                .frame(maxWidth: 220)
            }
            TextField("", text: $text, prompt: Text(target == nil ? placeholder : "Message \(target!.label)…").foregroundStyle(Theme.textFaint), axis: .vertical)
                .textFieldStyle(.plain)
                .font(Theme.font(compact ? 13.5 : 14.5))
                .foregroundStyle(Theme.textStrong)
                // Grows with its content up to 8 lines, then scrolls inside.
                .lineLimit(compact ? 1...6 : 1...8)
                .focused($focused)
                .disabled(disabled)
                .background(pasteCatcher.equatable())
                .onSubmit(submit)
                // Return sends (`onSubmit`); ⇧Return and ⌥Return insert a newline at the cursor instead.
                .onKeyPress(.return, phases: .down) { press in
                    guard Composer.returnAction(press.modifiers) == .newline else { return .ignored }
                    NSApp.sendAction(#selector(NSTextView.insertNewlineIgnoringFieldEditor(_:)), to: nil, from: nil)
                    return .handled
                }
                .onKeyPress(.upArrow) { moveHighlight(-1) }
                .onKeyPress(.downArrow) { moveHighlight(1) }
                .onKeyPress(.tab) { pickHighlighted() }
                .onChange(of: mentionQuery) { highlighted = 0 }
            if let ws = uploadWorkspaceId, !disabled {
                Button { chooseImages(workspaceId: ws) } label: {
                    Image(systemName: "paperclip").font(.system(size: 12)).foregroundStyle(Theme.text)
                        .frame(width: 26, height: 26)
                        .background(Circle().fill(Theme.ink3))
                }
                .buttonStyle(.plain)
                .help("Attach images (you can also drop or paste them)")
                .accessibilityLabel("Attach images")
            }
            if let onMic {
                Button(action: onMic) {
                    Image(systemName: "mic").font(.system(size: 12)).foregroundStyle(Theme.text)
                        .frame(width: 26, height: 26)
                        .background(Circle().fill(Theme.ink3))
                }
                .buttonStyle(.plain)
                .help("Voice mode: the agent interviews you, one question at a time")
            }
            Button(action: submit) {
                Image(systemName: "arrow.up").font(.system(size: compact ? 12 : 13, weight: .semibold)).foregroundStyle(Theme.textStrong)
                    .frame(width: compact ? 28 : 34, height: compact ? 28 : 34)
                    .background(Circle().fill(Theme.page))
                    .overlay(Circle().strokeBorder(Theme.textStrong.opacity(0.85), lineWidth: 1.5))
            }
            .buttonStyle(.plain)
            .disabled(disabled)
            .opacity(disabled ? 0.4 : 1)
            // One ⌘Return in the window: the main composer's (the side panel's sends with Return, `onSubmit`).
            .keyboardShortcut(compact ? nil : KeyboardShortcut(.return, modifiers: .command))
        }
        .padding(.leading, compact ? 12 : 16)
        .padding(.trailing, compact ? 7 : 9)
        .padding(.vertical, compact ? 7 : 9)
        .background(RoundedRectangle(cornerRadius: Theme.radiusWindow).fill(Theme.raised.opacity(0.75)))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusWindow).strokeBorder(Theme.lineFaint))
        .shadow(color: .black.opacity(compact ? 0.25 : 0.35), radius: compact ? 8 : 12, y: compact ? 4 : 6)
        .contentShape(Rectangle())
        .onTapGesture { focused = true }
        .overlay {
            if dropTargeted {
                RoundedRectangle(cornerRadius: Theme.radiusWindow).strokeBorder(Theme.accent, style: StrokeStyle(lineWidth: 1.5, dash: [5, 4]))
            }
        }
        .onDrop(of: uploadWorkspaceId == nil || disabled ? [] : DroppedImages.types, isTargeted: $dropTargeted) { providers in
            guard let ws = uploadWorkspaceId else { return false }
            drop(providers, workspaceId: ws)
            return true
        }
    }

    /// Uploads dropped images in order and adds each stored path to the text on its own line.
    private func drop(_ providers: [NSItemProvider], workspaceId: String) {
        let batch = Array(providers.prefix(DroppedImages.maxCount))
        uploading += batch.count
        Task {
            for p in batch {
                defer { uploading -= 1 }
                guard let (data, type) = await DroppedImages.load(p) else {
                    store.toast = "Only images can be attached"
                    continue
                }
                await upload(data, type, workspaceId: workspaceId)
            }
            focused = true
        }
    }

    /// Pasted or picked images: uploaded in order, each path into the text like a dropped image's.
    private func attach(_ images: [(Data, String)], workspaceId: String) {
        let batch = Array(images.prefix(DroppedImages.maxCount))
        uploading += batch.count
        Task {
            for (data, type) in batch {
                defer { uploading -= 1 }
                await upload(data, type, workspaceId: workspaceId)
            }
            focused = true
        }
    }

    /// The paperclip: pick image files to attach.
    private func chooseImages(workspaceId: String) {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        panel.allowsMultipleSelection = true
        panel.allowedContentTypes = [.image]
        panel.prompt = "Attach"
        guard panel.runModal() == .OK else { return }
        let images = panel.urls.prefix(DroppedImages.maxCount).compactMap(DroppedImages.file)
        if images.count < min(panel.urls.count, DroppedImages.maxCount) { store.toast = "Only images can be attached" }
        attach(images, workspaceId: workspaceId)
    }

    /// One image to the server (Store/Uploads.swift); its stored path goes into the text on its own line.
    private func upload(_ data: Data, _ type: String, workspaceId: String) async {
        do {
            let img = try await store.api.upload(workspaceId: workspaceId, data: data, contentType: type)
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            text = trimmed.isEmpty ? img.path : trimmed + "\n" + img.path
        } catch {
            store.toast = "Couldn't attach the image: \(error.localizedDescription)"
        }
    }

    private var mentionList: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(matches.enumerated()), id: \.element.id) { i, m in
                Button { pick(m) } label: {
                    HStack(spacing: 10) {
                        Text("@").font(Theme.mono(12, .medium)).foregroundStyle(Theme.textFaint)
                        Text(m.label).font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1)
                        Spacer(minLength: 8)
                        Text(m.detail).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1)
                    }
                    .padding(.horizontal, 12).padding(.vertical, 7)
                    .background(RoundedRectangle(cornerRadius: Theme.radiusSm).fill(i == highlighted ? Theme.ink3 : .clear))
                }
                .buttonStyle(.plain)
            }
        }
        .padding(5)
        .frame(width: compact ? nil : 440)
        .frame(maxWidth: compact ? .infinity : nil)
        .background(RoundedRectangle(cornerRadius: Theme.radiusMd).fill(Theme.raised))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusMd).strokeBorder(Theme.line))
        .shadow(color: .black.opacity(0.4), radius: 16, y: 8)
        .alignmentGuide(.bottom) { d in d[.bottom] }
    }

    enum ReturnAction { case send, newline }

    /// What Return does with these modifiers held: ⇧ or ⌥ inserts a newline, anything else sends (the rule is
    /// `ShortcutCatalog.returnSends`, shared with the phone's composer).
    static func returnAction(_ modifiers: EventModifiers) -> ReturnAction {
        ShortcutCatalog.returnSends(modifiers) ? .send : .newline
    }

    private func moveHighlight(_ delta: Int) -> KeyPress.Result {
        guard !matches.isEmpty else { return .ignored }
        highlighted = (highlighted + delta + matches.count) % matches.count
        return .handled
    }

    private func pickHighlighted() -> KeyPress.Result {
        guard !matches.isEmpty else { return .ignored }
        pick(matches[min(highlighted, matches.count - 1)])
        return .handled
    }

    private func pick(_ m: Mentionable) {
        if mentionInsertsText {
            var words = text.split(separator: " ", omittingEmptySubsequences: false)
            if words.last?.hasPrefix("@") == true { words.removeLast() }
            text = (words + ["@\(m.label) "]).joined(separator: " ").trimmingCharacters(in: .init(charactersIn: " ")) + " "
            focused = true
            return
        }
        target = m
        // Drop the `@query` being typed; the target chip shows who it goes to.
        var words = text.split(separator: " ", omittingEmptySubsequences: false)
        if words.last?.hasPrefix("@") == true { words.removeLast() }
        text = words.joined(separator: " ")
        focused = true
    }

    private func submit() {
        if !matches.isEmpty {
            pick(matches[min(highlighted, matches.count - 1)])
            return
        }
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard pasting == 0 else {
            store.toast = "Your paste is still uploading. Send again in a moment."
            return
        }
        guard pasteErrors.isEmpty else {
            store.toast = "A paste didn't upload. Retry or discard it, then send."
            return
        }
        // A remote server can't read this Mac's files: never send a local path before its upload is in the text.
        guard uploading == 0, localUploading == 0 else {
            store.toast = "Still uploading. Send again in a moment."
            return
        }
        guard !localUploads.contains(where: { $0.failure != nil }) else {
            store.toast = "A file didn't upload to \(store.serverName). Retry or remove it, then send."
            return
        }
        // The last look: a path the typing check missed (a very long text, an edit it didn't see) still never goes out.
        if remote, !renderingSnapshot, uploadWorkspaceId != nil,
           LocalFiles.find(in: t).contains(where: { f in !localUploads.contains { $0.found.raw == f.raw } }) {
            uploadLocalFiles()
            store.toast = "Still uploading. Send again in a moment."
            return
        }
        guard !t.isEmpty else { return }
        onSend(t, target)
        if let pasteChat { pastes.sent(owner: composerId, chat: pasteChat) }
        text = ""
        target = nil
        // Keep typing after a send (the send button can take focus away).
        focused = true
    }
}
