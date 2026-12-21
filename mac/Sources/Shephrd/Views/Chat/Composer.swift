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
    /// The skills the `/` list offers, in place of the store's (snapshots and tests). Nil: the Workspace's, read from the server.
    var slashSkills: ComposerSkills? = nil

    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var renderingSnapshot
    @State private var text = ""
    @State private var target: Mentionable?
    @State private var highlighted = 0
    /// The row the `/` list has highlighted (an index into `slashResult.items`).
    @State private var slashHighlighted = 0
    /// The user moved that highlight with the arrow keys, so Return picks the row. Without it Return sends as typed.
    @State private var slashMoved = false
    /// The `/query` Esc closed the list for; typing on, or a different query, opens it again.
    @State private var slashClosedFor: String?
    @FocusState private var focused: Bool
    @State private var dropTargeted = false
    /// Dropped images still uploading.
    @State private var uploading = 0
    /// This composer, as the holder of the pastes in it (`PasteUploads`).
    @State private var composerId = UUID()
    /// Images and files attached, shown above the box (ComposerAttachments.swift).
    @State private var attachments = AttachmentList()
    /// The draft key `text` and `attachments` belong to now; edits are saved only while it is the current `draftKey`.
    @State private var loadedKey: String?

    /// Where this box's unsent text and attachments are kept (`AppStore.drafts`): the chat it shows, and apart from it
    /// the side panel's box on the same chat. Nil for a box with no chat.
    private var draftKey: String? { draftKey(pasteChat) }

    /// The Workspace whose canvases this box can attach: only the Workspace agent's own chat (the server resolves chips for it).
    private var chipWorkspace: String? { pasteChat.flatMap(AppStore.workspaceId(ofAgentPane:)) }
    private func draftKey(_ chat: String?) -> String? { chat.map { compact ? SideChatState.draftKey($0) : $0 } }

    /// The `@word` being typed at the end of the text, if any.
    private var mentionQuery: String? {
        guard let last = text.split(separator: " ", omittingEmptySubsequences: false).last, last.hasPrefix("@") else { return nil }
        return String(last.dropFirst())
    }

    /// The `/query` being typed (a `/` at the start of the text or after whitespace), while the list is open: not while
    /// the box is disabled, an `@mention` is being typed, or Esc closed this query. Nil without a Workspace to ask.
    private var slashQuery: String? {
        guard !disabled, uploadWorkspaceId != nil || slashSkills != nil, mentionQuery == nil,
              let q = SlashSuggest.query(in: text), q != slashClosedFor else { return nil }
        return q
    }

    private var slashResult: SlashResult {
        guard let q = slashQuery else { return SlashResult(commands: [], skills: [], hidden: 0) }
        return SlashSuggest.results(for: q, in: slashSkills ?? store.composerSkills(for: uploadWorkspaceId))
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
            if let accessory { accessory.motionTransition(Motion.item) }
            if !pasteErrors.isEmpty { failedPasteBar.motionTransition(Motion.item) }
            if let ws = chipWorkspace, !store.composerChips[ws, default: []].isEmpty || !(store.canvases[ws] ?? []).isEmpty {
                CanvasChipStrip(workspaceId: ws, chips: store.composerChips[ws] ?? [])
                    .padding(.horizontal, compact ? 6 : 10)
            }
            if !attachments.isEmpty {
                AttachmentStrip(items: attachments.items, onRemove: { attachments.remove($0) }, onRetry: retryAttachment, onPreview: preview)
                    .padding(.horizontal, compact ? 6 : 10)
                    .motionTransition(Motion.item)
            }
            ZStack(alignment: .bottomLeading) {
                box
                    // An overlay, so the list floating above the box adds nothing to the composer's own height.
                    .overlay(alignment: .topLeading) {
                        let slash = slashResult
                        if !slash.isEmpty {
                            SlashList(result: slash, highlighted: min(slashHighlighted, slash.items.count - 1), compact: compact, onPick: pickSlash)
                                .alignmentGuide(.top) { $0[.bottom] + 10 }
                                .transition(SlashList.transition)
                        }
                    }
                    .zIndex(1)
                if !matches.isEmpty {
                    mentionList.offset(y: -(Self.boxHeight(compact) + 10)).zIndex(1)
                        .motionTransition(Motion.overlay)
                }
            }
            // An empty hint keeps no line (Aqua redesign: the side chat's hint was removed at the user's request, and the
            // box must not hold empty space for it); an upload still says so here.
            if (!compact && !hint.isEmpty) || uploading > 0 || pasting > 0 || attachments.uploading > 0 {
                Text(uploadingLabel ?? hint)
                    .font(Theme.font(compact ? 11.5 : 12)).foregroundStyle(Theme.text).padding(.leading, compact ? 16 : 20)
                    .contentTransition(.opacity)
                    .motion(Motion.quick, value: uploadingLabel)
            }
        }
        // Aqua redesign: the attachment strip, the reply bar, the failed-paste bar and the mention list enter and leave
        // through `Motion`; the box growing a line is the text field's own layout and is left alone.
        .motion(value: attachments.isEmpty)
        .motion(value: accessory != nil)
        .motion(value: pasteErrors.isEmpty)
        .motion(Motion.quick, value: matches.isEmpty)
        .motion(Motion.quick, value: slashResult.isEmpty)
    }

    /// The box and what follows its large pastes (apart from `body`, which is too long a chain to type-check with it).
    private var pasteAware: some View {
        stack
        .onAppear {
            loadDraft()
            takePastes()
        }
        .onChange(of: text) { saveDraft(for: draftKey) }
        .onChange(of: attachments) { saveDraft(for: draftKey) }
        .onChange(of: pasteChat) { old, _ in
            leavePastes(of: old)
            saveDraft(for: draftKey(old))
            loadDraft()
            takePastes()
        }
        .onChange(of: readyPastes) { takePastes() }
        .onChange(of: pasteChat.map { pastes.orphans(of: $0) } ?? []) { takePastes() }
        // A toast per failure; the bar above the box stays until Retry or Discard.
        .onChange(of: pasteErrors) { old, new in
            if new.count > old.count, let why = new.last { store.toast = "Couldn't attach the paste: \(why)" }
        }
        .onDisappear {
            leavePastes(of: pasteChat)
            saveDraft(for: draftKey)
            if let k = draftKey { store.drafts.flush(k) }
        }
        .onChange(of: text) { uploadLocalFiles() }
    }

    /// How many queued images wait for this box (`AppStore.queueSideChatImage`).
    private var queuedCount: Int { draftKey.flatMap { store.sideChat.pending[$0]?.count } ?? 0 }

    /// `pasteAware` that takes queued images (a separate step: `pasteAware`'s chain is as long as the compiler takes).
    private var queueAware: some View {
        pasteAware
            .onAppear { takeQueued() }
            .onChange(of: pasteChat) { takeQueued() }
            .onChange(of: queuedCount) { takeQueued() }
    }

    var body: some View {
        queueAware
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

    // MARK: - Drafts (ComposerDrafts.swift)

    /// Keeps the box's text and attachments for the chat `key` (only while they are that chat's).
    private func saveDraft(for key: String?) {
        guard let key, !renderingSnapshot, loadedKey == key else { return }
        store.drafts.set(text, for: key)
        store.composerAttachments[key] = attachments.isEmpty ? nil : attachments
    }

    /// Puts the shown chat's draft in the box. An upload that was running when the box was rebuilt can't report back, so
    /// its image shows as failed, with Retry.
    private func loadDraft() {
        guard let key = draftKey, !renderingSnapshot else { return }
        let wasLoaded = loadedKey == key
        loadedKey = key
        // Another chat's box: a highlight moved in the last one is not a choice here, even when both end in the same `/query`.
        if !wasLoaded {
            slashHighlighted = 0
            slashMoved = false
        }
        let saved = store.drafts.text(key)
        if let shown = Self.draftToShow(saved: saved, current: text, sameChat: loadedKey == key && wasLoaded, editing: focused) { text = shown }
        var list = store.composerAttachments[key] ?? AttachmentList()
        for item in list.items where item.isUploading { list.markFailed(item.id, "Interrupted") }
        if attachments != list { attachments = list }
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
        if attachments.uploading > 0 {
            return "Uploading \(attachments.uploading == 1 ? "an attachment" : "\(attachments.uploading) attachments")…"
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
            .buttonStyle(.plain).font(Theme.font(12, .medium)).foregroundStyle(Theme.textStrong).underline()
            Button("Discard") {
                if let pasteChat { pastes.discardFailed(owner: composerId, chat: pasteChat) }
            }
            .buttonStyle(.plain).font(Theme.font(12, .medium)).foregroundStyle(Theme.text)
        }
        .padding(.horizontal, compact ? 16 : 20)
    }

    // MARK: - Attachments (ComposerAttachments.swift)

    private var remote: Bool { serverIsRemote ?? store.isRemote }

    /// A path in the text that names a file on this Mac becomes an attachment and leaves the text: any image or text file
    /// or PDF for a server on another machine (it can't read this disk), only images for a server on this Mac.
    private func uploadLocalFiles() {
        guard !renderingSnapshot, let ws = uploadWorkspaceId else { return }
        for found in LocalFiles.find(in: text) {
            let isImage = AttachmentList.isImage(path: found.path)
            guard remote || isImage else { continue }
            guard !attachments.isFull else {
                store.toast = "At most \(AttachmentList.maxCount) attachments"
                return
            }
            text = LocalFiles.removing(found.raw, from: text)
            addAttachment(AttachmentList.make(file: URL(fileURLWithPath: found.path)), workspaceId: ws)
        }
    }

    /// The images `AppStore.queueSideChatImage` left for this box (the side panel's only): they join the attachments, upload and
    /// can be removed like any other.
    private func takeQueued() {
        guard compact, !renderingSnapshot, let key = draftKey, loadedKey == key, let ws = uploadWorkspaceId,
              let queued = store.sideChat.pending[key], !queued.isEmpty else { return }
        store.sideChat.pending[key] = nil
        for a in queued { addAttachment(a, workspaceId: ws) }
    }

    private func addAttachment(_ a: ComposerAttachment?, workspaceId: String) {
        guard let a else {
            store.toast = "Couldn't attach the file"
            return
        }
        guard attachments.add(a) else {
            if a.ownsFile { try? FileManager.default.removeItem(at: a.file) }
            store.toast = "At most \(AttachmentList.maxCount) attachments"
            return
        }
        startUpload(a.id, workspaceId: workspaceId)
    }

    private func retryAttachment(_ id: UUID) {
        guard let ws = uploadWorkspaceId, attachments.retry(id) else { return }
        startUpload(id, workspaceId: ws)
    }

    /// Uploads one; its server path is kept for the send.
    private func startUpload(_ id: UUID, workspaceId: String) {
        guard let item = attachments.items.first(where: { $0.id == id }) else { return }
        let file = item.file.path, name = item.name
        Task {
            let payload = await Task.detached { LocalFiles.payload(file) }.value
            var serverPath: String?, why = ""
            switch payload {
            case .failure(let error): why = error.message
            case .success(let (data, type)):
                do { serverPath = try await store.api.upload(workspaceId: workspaceId, data: data, contentType: type).path }
                catch { why = error.localizedDescription }
            }
            if let serverPath { attachments.markReady(id, path: serverPath) } else {
                attachments.markFailed(id, why)
                store.toast = "Couldn't upload \(name): \(why)"
            }
        }
    }

    /// Opens the viewer on an image attachment, with the other images next to it.
    private func preview(_ a: ComposerAttachment) {
        let images = attachments.items.filter(\.isImage)
        let items = images.map { ChatMedia(src: $0.file.path, alt: $0.name, kind: .image) }
        guard let i = images.firstIndex(where: { $0.id == a.id }) else { return }
        store.mediaViewer = ChatMediaViewerState(items: items, index: i)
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

    /// The box's height with one line of text (Aqua redesign: the mocks' `.field`, 54 pt, 46 in the side chat). It is a
    /// capsule at that height; grown to more lines it keeps the same corner radius.
    static func boxHeight(_ compact: Bool) -> CGFloat { compact ? 46 : 54 }

    /// The pill's border, on the pill's own edge, inside its frame (what `strokeBorder` draws): 1.5 pt, 2 pt while the box has focus. Drawn straight into the box's layer, whose edge its
    /// outer edge touches, the stroke came out with hard-edged straight ticks at the left and right ends (the box looked clipped,
    /// focused or not). Rasterized on its own (`drawingGroup`) in a layer that reaches `bleed` pt past the pill, it is the plain
    /// ring. The overlay takes no room, so the box keeps its size.
    private static func border(radius: CGFloat, color: Color, width: CGFloat) -> some View {
        let bleed: CGFloat = 4
        return RoundedRectangle(cornerRadius: radius + bleed)
            .inset(by: bleed + width / 2)
            .stroke(color, lineWidth: width)
            .padding(-bleed)
            .drawingGroup()
            .allowsHitTesting(false)
    }

    private var box: some View {
        let radius = Self.boxHeight(compact) / 2
        return HStack(spacing: 8) {
            if let target {
                HStack(spacing: 4) {
                    Text("@\(target.label)").font(Theme.font(12, .medium)).foregroundStyle(Theme.onInk).lineLimit(1)
                    Button { self.target = nil } label: {
                        Image(systemName: "xmark").font(.system(size: 8, weight: .bold)).foregroundStyle(Theme.onInk.opacity(0.7))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Clear the mention")
                }
                .padding(.horizontal, 9).padding(.vertical, 4)
                .background(Capsule().fill(Theme.ink))
                .frame(maxWidth: 220)
                .motionTransition(Motion.item)
            }
            TextField("", text: $text, prompt: Text(target == nil ? placeholder : "Message \(target!.label)…").foregroundStyle(Theme.text), axis: .vertical)
                .textFieldStyle(.plain)
                .font(Theme.font(compact ? 14 : 15))
                .foregroundStyle(Theme.textStrong)
                // Grows with its content up to 8 lines, then scrolls inside.
                .lineLimit(compact ? 1...6 : 1...8)
                .focused($focused)
                // The pill's own border shows the focus; the field draws no ring of its own.
                .focusEffectDisabled()
                .disabled(disabled)
                .background(pasteCatcher.equatable())
                .onSubmit(submit)
                // Return sends (`onSubmit`); ⇧Return and ⌥Return insert a newline at the cursor instead.
                .onKeyPress(.return, phases: .down) { press in
                    guard Composer.returnAction(press.modifiers) == .newline else { return .ignored }
                    return Composer.insertNewline(in: NSApp.keyWindow?.firstResponder as? NSTextView) ? .handled : .ignored
                }
                .onKeyPress(.upArrow) { moveHighlight(-1) }
                .onKeyPress(.downArrow) { moveHighlight(1) }
                .onKeyPress(.tab) { pickHighlighted() }
                .onKeyPress(.escape) { closeSlash() }
                .onChange(of: mentionQuery) { highlighted = 0 }
                .onChange(of: slashQuery) {
                    slashHighlighted = 0
                    slashMoved = false
                    if slashQuery != nil, slashSkills == nil { store.touchComposerSkills(uploadWorkspaceId) }
                }
                .onChange(of: text) { if SlashSuggest.query(in: text) == nil { slashClosedFor = nil } }
            if let ws = uploadWorkspaceId, !disabled {
                Button { chooseFiles(workspaceId: ws) } label: {
                    Image(systemName: "paperclip").font(.system(size: 13)).foregroundStyle(Theme.text)
                        .frame(width: compact ? 28 : 30, height: compact ? 28 : 30)
                        .contentShape(Circle())
                }
                .buttonStyle(ComposerIconButtonStyle())
                .help("Attach images or files (you can also drop or paste them)")
                .accessibilityLabel("Attach files")
            }
            if let onMic {
                Button(action: onMic) {
                    Image(systemName: "mic").font(.system(size: 13)).foregroundStyle(Theme.text)
                        .frame(width: compact ? 28 : 30, height: compact ? 28 : 30)
                        .contentShape(Circle())
                }
                .buttonStyle(ComposerIconButtonStyle())
                .accessibilityLabel("Voice mode")
                .help("Voice mode: the agent interviews you, one question at a time")
            }
            Button(action: submit) {
                Image(systemName: "arrow.up").font(.system(size: compact ? 13 : 15, weight: .semibold))
            }
            // Aqua redesign: an ink circle with a paper arrow; while the box is disabled it is the mocks' dim circle
            // (`.field:has(input:disabled) .send`), in place of the old 0.4 opacity.
            .buttonStyle(SendButtonStyle(size: compact ? 32 : 38, disabled: disabled))
            .disabled(disabled)
            .accessibilityLabel("Send")
            // One ⌘Return in the window: the main composer's (the side panel's sends with Return, `onSubmit`).
            .keyboardShortcut(compact ? nil : KeyboardShortcut(.return, modifiers: .command))
        }
        .padding(.leading, compact ? 16 : 20)
        .padding(.trailing, compact ? 7 : 8)
        .padding(.vertical, compact ? 7 : 8)
        .frame(minHeight: Self.boxHeight(compact))
        // Aqua redesign: paper with a 1.5 pt border and no shadow: ink; while the box has focus it is the accent and 2 pt, so
        // the cue is not hue alone (in dark both are light). Inside the frame, so nothing moves. A hairline while disabled.
        .background(RoundedRectangle(cornerRadius: radius).fill(Theme.page))
        .overlay(Self.border(radius: radius, color: disabled ? Theme.line : (focused ? Theme.accent : Theme.ink), width: focused && !disabled ? 2 : 1.5))
        .contentShape(RoundedRectangle(cornerRadius: radius))
        .onTapGesture { focused = true }
        .overlay {
            if dropTargeted {
                RoundedRectangle(cornerRadius: radius).fill(Theme.ink1)
                    .overlay(RoundedRectangle(cornerRadius: radius).strokeBorder(Theme.ink, style: StrokeStyle(lineWidth: 2, dash: [5, 4])))
                    .allowsHitTesting(false)
                    .transition(.opacity)
            }
        }
        .motion(Motion.quick, value: dropTargeted)
        .motion(Motion.quick, value: disabled)
        .motion(Motion.quick, value: target)
        .onDrop(of: uploadWorkspaceId == nil || disabled ? [] : DroppedImages.types, isTargeted: $dropTargeted) { providers in
            guard let ws = uploadWorkspaceId else { return false }
            drop(providers, workspaceId: ws)
            return true
        }
    }

    /// Dropped files and images become attachments, in order.
    private func drop(_ providers: [NSItemProvider], workspaceId: String) {
        let batch = Array(providers.prefix(DroppedImages.maxCount))
        uploading += batch.count
        Task {
            for p in batch {
                defer { uploading -= 1 }
                if let url = await DroppedImages.fileURL(p), LocalFiles.isRegularFile(url.path) {
                    addAttachment(AttachmentList.make(file: url), workspaceId: workspaceId)
                } else if let (data, type) = await DroppedImages.load(p) {
                    addAttachment(AttachmentList.make(data: data, contentType: type), workspaceId: workspaceId)
                } else {
                    store.toast = "Only images and files can be attached"
                }
            }
            focused = true
        }
    }

    /// Pasted images become attachments, in order.
    private func attach(_ images: [(Data, String)], workspaceId: String) {
        for (data, type) in images.prefix(DroppedImages.maxCount) {
            addAttachment(AttachmentList.make(data: data, contentType: type), workspaceId: workspaceId)
        }
        focused = true
    }

    /// The paperclip: pick files to attach.
    private func chooseFiles(workspaceId: String) {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        panel.allowsMultipleSelection = true
        panel.prompt = "Attach"
        guard panel.runModal() == .OK else { return }
        for url in panel.urls.prefix(DroppedImages.maxCount) { addAttachment(AttachmentList.make(file: url), workspaceId: workspaceId) }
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
                    .padding(.horizontal, 12).padding(.vertical, 8)
                    .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(i == highlighted ? Theme.raised : .clear))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(6)
        .frame(width: compact ? nil : 440)
        .frame(maxWidth: compact ? .infinity : nil)
        .background(RoundedRectangle(cornerRadius: Theme.radiusCard).fill(Theme.sheet))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusCard).strokeBorder(Theme.line))
        // A floating list keeps a soft shadow (as the mocks' palette does); cards in the page have none.
        .shadow(color: Color(hex: 0x000000, opacity: 0.18), radius: 18, y: 8)
        .motion(Motion.quick, value: highlighted)
        .alignmentGuide(.bottom) { d in d[.bottom] }
    }

    enum ReturnAction { case send, newline }

    /// What Return does with these modifiers held: ⇧ or ⌥ inserts a newline, anything else sends (the rule is
    /// `ShortcutCatalog.returnSends`, shared with the phone's composer).
    static func returnAction(_ modifiers: EventModifiers) -> ReturnAction {
        ShortcutCatalog.returnSends(modifiers) ? .send : .newline
    }

    /// ⇧Return / ⌥Return: one "\n" at the selection, through the field editor's own insertion path (so the text view
    /// lays itself out once and reports the edit to the binding), not a `sendAction` round trip. False without a text view.
    @discardableResult
    static func insertNewline(in textView: NSTextView?) -> Bool {
        guard let textView else { return false }
        textView.insertText("\n", replacementRange: textView.selectedRange())
        return true
    }

    /// The text to put in the box from the chat's saved draft, or nil to leave it alone. The box is never written to
    /// while it is the same chat's and being edited (the store only echoes what the box last gave it), and an equal text is
    /// not re-set.
    static func draftToShow(saved: String, current: String, sameChat: Bool, editing: Bool) -> String? {
        guard saved != current, !(sameChat && editing) else { return nil }
        return saved
    }

    private func moveHighlight(_ delta: Int) -> KeyPress.Result {
        let rows = slashResult.items.count
        if rows > 0 {
            slashHighlighted = (min(slashHighlighted, rows - 1) + delta + rows) % rows
            slashMoved = true
            return .handled
        }
        guard !matches.isEmpty else { return .ignored }
        highlighted = (highlighted + delta + matches.count) % matches.count
        return .handled
    }

    private func pickHighlighted() -> KeyPress.Result {
        let slash = slashResult.items
        if !slash.isEmpty {
            pickSlash(slash[min(slashHighlighted, slash.count - 1)])
            return .handled
        }
        guard !matches.isEmpty else { return .ignored }
        pick(matches[min(highlighted, matches.count - 1)])
        return .handled
    }

    /// `/name ` in place of the `/query` being typed. It goes through `text`, so the draft saves it like any edit.
    private func pickSlash(_ item: SlashItem) {
        text = SlashSuggest.insert(item.name, into: text)
        slashClosedFor = nil
        focused = true
    }

    /// Esc: close the `/` list for this query. Ignored (so the window's own Esc still works) while it is not open.
    private func closeSlash() -> KeyPress.Result {
        guard let q = slashQuery, !slashResult.isEmpty else { return .ignored }
        slashClosedFor = q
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
        // Return picks the skill the user moved the highlight to, unless the name is already typed out in full: then it
        // sends (Return-to-send). A match the user did not move to sends as typed too (`SlashSuggest.returnPick`).
        if let item = SlashSuggest.returnPick(slashResult, query: slashQuery ?? "", highlighted: slashHighlighted, moved: slashMoved) {
            pickSlash(item)
            return
        }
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
        guard uploading == 0 else {
            store.toast = "Still uploading. Send again in a moment."
            return
        }
        if let why = attachments.blocker {
            store.toast = why
            return
        }
        // The last look: a path the typing check missed (a very long text, an edit it didn't see) never goes out as this
        // Mac's path on a remote server.
        if remote, !renderingSnapshot, uploadWorkspaceId != nil, !LocalFiles.find(in: t).isEmpty {
            uploadLocalFiles()
            store.toast = attachments.isFull ? "At most \(AttachmentList.maxCount) attachments" : "Still uploading. Send again in a moment."
            return
        }
        let message = attachments.message(t)
        guard !message.isEmpty else { return }
        if let ws = chipWorkspace, target == nil {
            store.stagedChips = store.composerChips[ws] ?? []
            store.composerChips[ws] = nil
        }
        onSend(message, target)
        store.stagedChips = []
        attachments.clear()
        if let pasteChat { pastes.sent(owner: composerId, chat: pasteChat) }
        text = ""
        target = nil
        // Keep typing after a send (the send button can take focus away).
        focused = true
    }
}

/// The composer's send button (Aqua redesign): an ink circle with a paper arrow that grows a little on hover and
/// settles on press; the mocks' dim circle while the box is disabled.
struct SendButtonStyle: ButtonStyle {
    var size: CGFloat
    var disabled = false

    func makeBody(configuration: Configuration) -> some View { Styled(configuration: configuration, size: size, disabled: disabled) }

    private struct Styled: View {
        var configuration: Configuration
        var size: CGFloat
        var disabled: Bool
        @State private var hover = false

        var body: some View {
            configuration.label
                .foregroundStyle(Theme.onInk)
                .frame(width: size, height: size)
                .background(Circle().fill(disabled ? Theme.iconFaint : Theme.ink))
                .contentShape(Circle())
                .scaleEffect(disabled ? 1 : (configuration.isPressed ? 0.94 : (hover ? 1.08 : 1)))
                .onHover { hover = $0 }
                .motion(Motion.quick, value: hover)
                .motion(Motion.quick, value: configuration.isPressed)
                .motion(Motion.quick, value: disabled)
        }
    }
}

/// The paperclip and the mic inside the composer: a quiet glyph with a round hover ground.
struct ComposerIconButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View { Styled(configuration: configuration) }

    private struct Styled: View {
        var configuration: Configuration
        @State private var hover = false

        var body: some View {
            configuration.label
                .background(Circle().fill(configuration.isPressed ? Theme.ink4 : (hover ? Theme.ink2 : .clear)))
                .onHover { hover = $0 }
                .motion(Motion.quick, value: hover)
        }
    }
}
