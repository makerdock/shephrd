import UniformTypeIdentifiers
import PhotosUI
import SwiftUI

/// The Workspace agent's chat (a project page's "Chat" view): its transcript (live through `messages` events) and a composer that sends to it.
/// With `target`, a Session's own chat instead (the todo list's Session page): its Lead agent's transcript and a composer
/// that sends to it, or a closed one's transcript with `footer` (Reopen) in place of the composer. With `.idea`, an
/// idea's planning agent (IdeaPage.swift): `workspaceId` is then `ChatTarget.ideaUploads(id)`, so images upload to the ideas.
struct ChatView: View {
    @Environment(MobileStore.self) private var store
    let workspaceId: String
    /// Whose chat: the Workspace agent's when nil.
    var target: ChatTarget? = nil
    /// Who the chat is with (its empty state).
    var agentName = "Workspace agent"
    var placeholder = "Message the Workspace agent"
    /// Shown in place of the composer (a closed Session's Reopen bar).
    var footer: AnyView? = nil
    @State private var draft = ""
    @FocusState private var focused: Bool
    /// A hardware ⇧Return / ⌥Return just typed a newline: not a send (see the composer's `onKeyPress`).
    @State private var keyNewline = false
    /// Why the last send failed; its words are back in the field, and the composer shows this with Retry.
    @State private var sendFailure: String?
    /// The row the scroll position is kept on, so an older page loading above doesn't move what you're reading.
    @State private var scrollAnchor: String?
    /// Showing (about) the newest message. Off once you scroll up: the ↓ button shows and new messages stop pulling
    /// the transcript down.
    @State private var bottom = ScrollBottomState()
    /// Following the newest message (ScrollBottom.swift): off from your first scroll up, even mid-reply, until you scroll
    /// back to the end, tap ↓ or send.
    private var atBottom: Bool { bottom.following }
    /// How many messages there were when you scrolled up, for the ↓ button's count of new ones.
    @State private var countWhenLeft: Int?
    /// Images attached in the composer and their uploads (Attachments.swift).
    @State private var tray = AttachmentTray()
    @State private var picking: PHPickerFilter?
    @State private var picked: [PhotosPickerItem] = []
    @State private var camera = false
    @State private var pickingFiles = false
    /// Showing the newest message as the keyboard started to go away: it is brought back into view once it's gone.
    @State private var bottomWhenKeyboardHid = false
    /// The message a tapped reply quote scrolled to, tinted for a moment.
    @State private var highlighted: String?
    /// Whether this chat's page is the one on screen in the projects pager (`ProjectsView`). The pager keeps the pages
    /// beside the current one built, so swiping back to one didn't run `.task(id:)` again and its chat showed wherever it
    /// had been left: coming back to the page now lands on the newest message, like opening it.
    @Environment(\.chatPageIsCurrent) private var pageIsCurrent
    /// Bumped when the project's bar tile is tapped while its page is on screen (`ProjectsHome`): go to the newest message.
    @Environment(\.chatRetap) private var retap
    /// A large paste being uploaded as a file (PasteOffload.swift), or the last failed one for Retry / Keep as text.
    @State private var pasteUpload: PasteUpload?
    /// Pasted texts the user chose to keep in the field after an upload failure (never yanked out again).
    @State private var refusedPastes: Set<String> = []
    /// The newest row the transcript has already shown (Aqua motion): a row that becomes the newest after it fades in
    /// once (`FreshRow`). Nil until the chat has loaded, so opening a chat animates nothing.
    @State private var settledLast: String?
    /// What the Workspace agent has queued, in its sheet (AgentActivity.swift).
    @State private var showQueue = false

    private var chat: ChatTarget { target ?? .workspaceAgent(workspaceId) }
    private var key: String { chat.key }

    /// The `/query` in the field, while skills can be suggested: a Workspace agent's or a Session's chat (not an idea's or
    /// the Supervisor's, which have no Workspace skills) with a composer showing.
    private var slashQuery: String? {
        guard footer == nil, !ChatTarget.isIdeaKey(workspaceId), !chat.isSupervisor else { return nil }
        return SlashSuggest.query(in: draft)
    }

    private var slashResult: SlashResult {
        guard let q = slashQuery else { return SlashResult(commands: [], skills: [], hidden: 0) }
        return SlashSuggest.results(for: q, in: store.composerSkills(for: workspaceId), limit: 5)
    }

    /// A large paste uploads to `/api/workspaces/:id/uploads` (the idea routes take images only), and only where the
    /// agent can read the file: a cloud Session's pane runs in a box, not on the Mac (the Mac's `PasteOffload.isCloud`).
    private var canOffloadPastes: Bool {
        if ChatTarget.isIdeaKey(workspaceId) || chat.isSupervisor { return false }
        if case .session(let tabId) = chat,
           let o = store.workspace(workspaceId)?.orchestrators.first(where: { $0.id == tabId }),
           o.session?.cloud != nil { return false }
        return true
    }

    /// A user turn someone other than you wrote: Shephrd's notice (`ReportRow`) or another agent's message (`RelayBlock`).
    /// Not yours: no time under it, no Reply, and it fades in like the agent's.
    static func isOthers(_ m: ChatMessage) -> Bool { ReportRow.notice(for: m) != nil || m.relayed != nil }

    /// The receiver a relay in this chat names: this Session's short name ("this Session" when it isn't known).
    private var relayRecipient: String {
        guard case .session(let tabId) = chat, let o = store.workspace(workspaceId)?.orchestrators.first(where: { $0.id == tabId })
        else { return "this Session" }
        return o.session?.shortName ?? o.displayName
    }

    /// A cloud Session's link while its tab is not attached to its box (`SessionInfo.cloud.link`); nil otherwise.
    private var cloudLink: CloudLink? {
        guard case .session(let tabId) = chat else { return nil }
        return store.workspace(workspaceId)?.orchestrators.first { $0.id == tabId }?.session?.cloud?.link
    }

    /// The agent is mid-turn: the Workspace agent's status, or the Session's Lead.
    private var working: Bool {
        switch chat {
        case .workspaceAgent(let ws):
            let status = store.agents[ws]?.status
            return status == .working || status == .starting
        case .session(let tabId): return store.workspace(workspaceId)?.orchestrators.first { $0.id == tabId }?.status == .working
        case .closed: return false
        // An idea's planning agent has no status on the wire (`Idea` carries only its pane).
        case .idea: return false
        case .supervisor: return store.agents[Supervisor.id]?.status == .working
        }
    }

    /// The Workspace agent, in its own chat: its activity row has Stop and the queue (AgentActivity.swift).
    private var workspaceAgent: WorkspaceAgentState? {
        guard case .workspaceAgent(let ws) = chat else { return nil }
        return store.agents[ws]
    }

    /// The prompt this Session's Lead is waiting on (`Orchestrator.pendingPrompt`), unless just answered here.
    private var heldPrompt: PendingPrompt? {
        guard case .session(let tabId) = chat, let o = store.workspace(workspaceId)?.orchestrators.first(where: { $0.id == tabId }),
              let p = store.pendingPrompt(of: o), p.paneId == o.leadPaneId else { return nil }
        return p
    }

    /// The pane the server knows this agent's capabilities by: the Workspace agent's, or a live Session's lead.
    /// None for a closed Session or an idea's planning agent.
    private var toolsPane: String? {
        switch chat {
        case .workspaceAgent(let ws): return MobileStore.workspaceAgentPane(ws)
        case .session(let tabId): return store.workspace(workspaceId)?.orchestrators.first { $0.id == tabId }?.leadPaneId
        case .closed, .idea, .supervisor: return nil
        }
    }

    private var emptyText: String {
        switch chat {
        case .workspaceAgent: return "No messages yet. Say what you want done; the Workspace agent starts a Session for it."
        case .session: return "No messages yet. Write to \(agentName) below."
        case .closed: return "No transcript was kept for this Session."
        case .idea: return "No messages yet. Write to \(agentName) below."
        case .supervisor: return "No messages yet. Tell the Supervisor what you want done; it instructs the Workspace agents."
        }
    }

    var body: some View {
        let all = (store.chats[key] ?? []).filter(\.showsOnPhone)
        // Everything loaded: the chat loads from the server a page at a time (`MobileStore.loadChat` / `loadOlder`).
        let shown = all
        let pending = store.sending[key] ?? []
        // Your messages that end a group show a small time under them (ChatTime.swift).
        let timed = ChatTime.timed(shown) { Self.isOthers($0) }
        // Shephrd's own turns as chips, consecutive reports in one (SystemChips.swift, shared with the Mac).
        let entries = ChatEntry.build(shown)
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 18) {
                    if store.hasOlder(key) {
                        Button(store.loadingOlder.contains(key) ? "Loading…" : "Show earlier messages") {
                            Task { await store.loadOlder(chat) }
                        }
                        .font(.footnote.weight(.semibold)).tint(Theme.text2).frame(maxWidth: .infinity)
                    }
                    if store.chats[key] == nil {
                        ProgressView().frame(maxWidth: .infinity).padding(.top, 40)
                    } else if let link = cloudLink, all.isEmpty {
                        // A cloud Session whose tab lost its box: the last screen the server kept, marked by a small icon.
                        CloudLinkChatView(link: link, screen: store.terminals[key], emptyText: emptyText)
                    } else if let screen = store.terminals[key], all.isEmpty {
                        // A harness with no transcript Shephrd can read: its screen, as the Mac shows it.
                        Text(screen.split(separator: "\n", omittingEmptySubsequences: false).suffix(30).joined(separator: "\n"))
                            .font(.caption.monospaced()).foregroundStyle(Theme.text2).textSelection(.enabled)
                            .padding(12).frame(maxWidth: .infinity, alignment: .leading).card()
                    } else if all.isEmpty && pending.isEmpty {
                        Text(emptyText)
                            .font(.callout).foregroundStyle(Theme.text2).padding(.top, 40)
                    }
                    ForEach(entries) { entry in
                        switch entry {
                        case .chip(let c):
                            SystemChipRow(chip: c).id(c.id)
                        case .message(let m):
                            MessageView(message: m, workspaceId: target == nil ? workspaceId : nil, showsTime: timed.contains(m.id),
                                        relayTo: relayRecipient, sessions: store.workspace(workspaceId)?.orchestrators ?? []) { ref in showReplied(ref, proxy: proxy) }
                                // Aqua motion: a row fades in when it is inserted as the newest, never again (not per
                                // streamed token, not on scrolling back to it). Your own echo replaces its pending
                                // bubble, so it doesn't fade a second time.
                                .freshRow(settledLast != nil && m.id == entries.last?.id && m.id != settledLast
                                          && !(m.role == .user && !Self.isOthers(m)))
                                .replyable(!chat.isClosed && !Self.isOthers(m), text: m.text) {
                                    store.startReply(to: m, in: key, author: m.role == .user ? "You" : agentName)
                                    focused = true
                                }
                                .background(highlighted == m.id ? Theme.accentSoft : .clear,
                                            in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                                .id(m.id)
                        }
                    }
                    // Yours not back in the chat yet; one that never came back says so, with Retry and Dismiss.
                    ForEach(pending) { p in
                        VStack(alignment: .trailing, spacing: 6) {
                            UserBubble(text: p.shown, pending: true, replyTo: p.replyTo)
                            if p.failed {
                                PendingFailedRow(retry: { Task { await store.retry(p.id, in: chat) } },
                                                 dismiss: { store.dismissPending(p.id, in: chat) })
                                    .motionTransition(Motion.item)
                            }
                        }
                        .motion(value: p.failed)
                        .freshRow(true)
                        .id(p.id)
                    }
                    // A Session's AskUserQuestion or permission prompt, held by the plugin's hook: answer it here.
                    // Aqua: the card is the aqua "ask" block itself, with who is asking as its title; it fades in when
                    // the prompt arrives and out when it is answered.
                    if let prompt = heldPrompt {
                        PendingPromptCard(prompt: prompt,
                                          heading: prompt.kind == .permission ? "\(agentName) needs your permission" : "\(agentName) is asking you")
                            .motionTransition(Motion.item)
                            .id(prompt.id)
                    }
                    if working, let agent = workspaceAgent {
                        AgentActivityRow(workspaceId: workspaceId, state: agent) { showQueue = true }
                            .motionTransition(Motion.item)
                    } else if working {
                        HStack(spacing: 8) {
                            AppMarkTile(size: 20)
                            ProgressView().controlSize(.small)
                            Text("Working…").font(.footnote).foregroundStyle(Theme.text2)
                        }
                        .motionTransition(Motion.item)
                    }
                    Color.clear.frame(height: 1).id("bottom")
                        // Where the end of the transcript is, for the ↓ button (ScrollToBottom.swift).
                        .marksScrollBottom($bottom)
                }
                .scrollTargetLayout()
                .padding(.horizontal, Theme.Space.margin)
                .padding(.vertical, 10)
                // Only these two state changes animate the stack; a streaming reply changes neither.
                .motion(value: heldPrompt?.id)
                .motion(value: working)
            }
            .scrollPosition(id: $scrollAnchor)
            .measuresScrollViewport($bottom)
            // While following, a streaming reply growing the content keeps the end in view; scrolled up, nothing moves.
            .followsScrollBottom($bottom) { proxy.scrollTo("bottom", anchor: .bottom) }
            .background(Theme.bg)
            // Scrolled up: a round ↓ over the bottom of the transcript (above the composer) with the count of new
            // messages; tap it to go to the newest.
            .overlay(alignment: .bottomTrailing) {
                if !atBottom {
                    // New = arrived since you scrolled up and not your own (your message echoes back from the Mac).
                    JumpToBottomButton(newCount: countWhenLeft.map { n in shown.dropFirst(n).filter { $0.role != .user }.count } ?? 0) {
                        jumpToBottom(proxy, last: entries.last?.id)
                    }
                    .padding(.trailing, Theme.Space.margin).padding(.bottom, 12)
                }
            }
            .motion(value: atBottom)
            .onChange(of: atBottom) { _, now in countWhenLeft = now ? nil : shown.count }
            // After the body that inserted the newest row: it has started its fade-in, later rows are compared to it.
            .onChange(of: entries.last?.id) { _, now in if settledLast != nil { settledLast = now } }
            // Drag the transcript down to put the keyboard away, or tap it (buttons in it still work: the tap is
            // simultaneous, not exclusive).
            .scrollDismissesKeyboard(.interactively)
            .simultaneousGesture(TapGesture().onEnded { focused = false })
            // The keyboard takes the bottom of the transcript: keep the newest message in sight above the composer.
            .keepsVisible(focused ? "bottom" : nil, in: proxy, anchor: .bottom)
            // And when it goes away (after a send, or dragged down), the transcript grows back: re-anchor on the newest
            // message if you were at the bottom. Without this the scroll position stayed where the shorter, keyboard-up
            // view had it, past the rows the lazy stack had built, and the transcript showed blank until the ↓ button.
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
                bottomWhenKeyboardHid = atBottom
            }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardDidHideNotification)) { _ in
                if bottomWhenKeyboardHid { jumpToBottom(proxy, last: entries.last?.id) }
            }
            // A new message follows you down only when you're at the bottom (or it's your own); scrolled up, it's
            // counted on the ↓ button instead of pulling you away from what you're reading.
            .onChange(of: shown.last?.id) {
                // Your own only: a turn Shephrd wrote (a report, a compaction summary) is a `user` line too.
                if let last = shown.last, last.role == .user, ReportRow.notice(for: last) == nil { bottom.follow() }
                if atBottom {
                    // Following: no row to hold in place (`scrollPosition(id:)` keeps the row it holds where it is as
                    // the content grows, which pinned the chat part-way up mid-reply), so the end stays in view.
                    scrollAnchor = nil
                    proxy.scrollTo("bottom", anchor: .bottom)
                }
            }
            // The newest message growing (a streamed reply, its finished copy) while following: keep its end in view.
            // On iOS 18 `followsScrollBottom` already does this from the content height; iOS 17 has no scroll geometry.
            .onChange(of: shown.last?.text.count) {
                if atBottom && !bottom.userScrolling { proxy.scrollTo("bottom", anchor: .bottom) }
            }
            // Sending jumps to the end and follows again; your message's echo arriving moves nothing once you've
            // scrolled up since.
            .onChange(of: pending.count) { old, new in
                if new > old { bottom.follow() }
                if atBottom { proxy.scrollTo("bottom", anchor: .bottom) }
            }
            // Its page swiped back on screen: to the newest message (the same route as the ↓ button). Only on that
            // change, never while you're scrolling within the chat.
            .onChange(of: pageIsCurrent) { _, now in
                if now { jumpToBottom(proxy, last: entries.last?.id) }
            }
            // The project's tile tapped again in the bar: to the newest message, animated (the ↓ button's route).
            // Already following the end, there's nowhere to go, so a second tap does nothing.
            .onChange(of: retap) {
                if !atBottom { jumpToBottom(proxy, last: entries.last?.id) }
            }
            // Gone with text still in it: not "typing" any more for the home's ⌘-arrows.
            .onDisappear { store.setComposer(key, workspaceId: workspaceId, hasText: false) }
            .task(id: key) {
                // This chat's unsent text (kept across tab switches and relaunches, `ComposerDrafts`).
                draft = ComposerDrafts.shared.text(key)
                settledLast = nil
                bottom.follow()
                await store.loadChat(chat)
                // Open on the newest message. `proxy.scrollTo("bottom")` alone left a long transcript part-way up (the
                // lazy stack hadn't built its end); the ↓ button made that visible. Same route as the button.
                let last = ChatEntry.build((store.chats[key] ?? []).filter(\.showsOnPhone)).last?.id
                if let last { scrollAnchor = last }
                try? await Task.sleep(for: .milliseconds(200))
                proxy.scrollTo("bottom", anchor: .bottom)
                // At the end now: let go of that row, or the scroll position holds it in place as a reply streams in
                // (measured: 13 s into a reply the chat jumped 221pt up and stopped following).
                scrollAnchor = nil
                // Loaded: rows that arrive from now on fade in (`settledLast`).
                settledLast = ChatEntry.build((store.chats[key] ?? []).filter(\.showsOnPhone)).last?.id ?? ""
            }
        }
        .safeAreaInset(edge: .bottom) {
            if let footer { footer } else { composer }
        }
        .queuedInputsSheet(workspaceId: workspaceId, isPresented: $showQueue)
        // Agent tools (AgentTools.swift): this agent's MCP servers and skills, as a chip at the head of the chat.
        .safeAreaInset(edge: .top, spacing: 0) {
            if let pane = toolsPane {
                HStack {
                    AgentToolsChip(paneId: pane, workspaceId: workspaceId, agentName: agentName)
                    Spacer()
                }
                .padding(.horizontal, 16).padding(.vertical, 6)
            }
        }
        // "+" → Photo Library or Screenshots: multi-select up to what's left of five.
        .photosPicker(isPresented: Binding(get: { picking != nil }, set: { if !$0 { picking = nil } }), selection: $picked,
                      maxSelectionCount: max(1, tray.room), selectionBehavior: .ordered, matching: picking ?? .images, preferredItemEncoding: .compatible)
        .onChange(of: picked) { _, items in
            guard !items.isEmpty else { return }
            picked = []
            Task {
                var data: [Data] = []
                for item in items { if let d = await item.imageData() { data.append(d) } }
                tray.add(data, workspaceId: workspaceId, store: store)
            }
        }
        // "+" → Files: PDFs and text files, up to what's left of five; only where the agent can read them (`canOffloadPastes`).
        .fileImporter(isPresented: $pickingFiles, allowedContentTypes: [.pdf, .plainText], allowsMultipleSelection: true) { result in
            if case .success(let urls) = result { tray.addFiles(urls, workspaceId: workspaceId, store: store) }
        }
        .fullScreenCover(isPresented: $camera) {
            CameraPicker { data in
                camera = false
                if let data { tray.add([data], workspaceId: workspaceId, store: store) }
            }
            .ignoresSafeArea()
        }
        // The inbox's Reply: the Session's mention goes in front of whatever is already typed, ready to finish.
        .onChange(of: store.replySeed[workspaceId], initial: true) { _, seed in
            guard target == nil, seed != nil, let seed = store.takeReplySeed(workspaceId) else { return }
            if !draft.hasPrefix(seed) { draft = seed + draft }
            focused = true
        }
        // Title, live badge and the agent's status live on the project page (`ProjectPage`), which embeds this view.
    }

    /// The ↓ button. From far up, `ScrollViewProxy.scrollTo` didn't move at all (measured: the lazy stack hadn't built
    /// the rows near the end). The scroll position (`scrollAnchor`, over `scrollTargetLayout`) can go to any row by id,
    /// built or not: so go to the newest message that way, then settle on the bottom marker once it's built.
    private func jumpToBottom(_ proxy: ScrollViewProxy, last: String?) {
        bottom.follow()
        Task { @MainActor in
            if let last {
                // Cleared first: when the position already held this id (the chat opened on it), setting it again
                // was no change, so nothing scrolled.
                scrollAnchor = nil
                await Task.yield()
                withAnimation(.snappy) { scrollAnchor = last }
            } else {
                withAnimation(.snappy) { proxy.scrollTo("bottom", anchor: .bottom) }
            }
            try? await Task.sleep(for: .milliseconds(350))
            withAnimation(.snappy) { proxy.scrollTo("bottom", anchor: .bottom) }
            // At the end: let go of the row, so the reply streaming in is followed (see `.task(id:)`).
            scrollAnchor = nil
        }
    }

    /// A reply's quote was tapped: scroll to the original, reading earlier pages (up to five) when it isn't loaded.
    private func showReplied(_ ref: ReplyRef, proxy: ScrollViewProxy) {
        Task {
            var pages = 0
            while store.chats[key]?.contains(where: { $0.id == ref.id }) != true, store.hasOlder(key), pages < 5 {
                await store.loadOlder(chat)
                pages += 1
            }
            guard store.chats[key]?.contains(where: { $0.id == ref.id }) == true else { return }
            bottom.stopFollowing()
            withAnimation(.snappy) { proxy.scrollTo(ref.id, anchor: .center) }
            highlighted = ref.id
            try? await Task.sleep(for: .seconds(1.2))
            withAnimation(Motion.standard) { if highlighted == ref.id { highlighted = nil } }
        }
    }

    /// A 44pt capsule with "+" (attach images) and the send button inside it: send is grey and disabled while there is
    /// nothing to send or an image is still uploading, the accent once there's text or images. Attached images sit in a
    /// row above the field.
    ///
    /// Aqua redesign: the capsule has a 1.5pt ink border on the page (the mock's `.field`) and the send button is an ink
    /// circle. Nothing to send: the button is `surface3` with a `text3` arrow. Something typed but an attachment or a
    /// pasted text still uploading: a spinner in the grey button. A failed send: the border turns `destructive` under
    /// the "Not sent" line until you retry or dismiss it.
    private var composer: some View {
        let empty = draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && tray.isEmpty
        let blocked = empty || !tray.ready || pasteUpload?.uploading == true
        let waiting = !empty && blocked
        let replying = store.replyDrafts[key]
        return VStack(alignment: .leading, spacing: 6) {
            if let sendFailure {
                SendFailureRow(message: sendFailure, retry: blocked ? nil : submit) { self.sendFailure = nil }
                    .padding(.horizontal, 16).padding(.top, 6)
                    .motionTransition(Motion.panel(.bottom))
            }
            if let pasteUpload {
                PasteUploadRow(upload: pasteUpload,
                               retry: { retryPasteUpload() },
                               keep: { keepPaste() },
                               dismiss: { self.pasteUpload = nil })
                    .padding(.horizontal, 16).padding(.top, 6)
                    .motionTransition(Motion.panel(.bottom))
            }
            if let replying {
                PhoneReplyBar(draft: replying) { store.replyDrafts[key] = nil }
                    .padding(.horizontal, 16).padding(.top, 6)
                    .motionTransition(Motion.panel(.bottom))
            }
            let slash = slashResult
            if !slash.isEmpty {
                // Tap inserts `/name ` through the draft, so it is saved and sent like typed text.
                SlashSuggestionList(result: slash) { item in draft = SlashSuggest.insert(item.name, into: draft) }
                    .padding(.horizontal, 16).padding(.top, 6)
                    .motionTransition(Motion.panel(.bottom))
            }
            VStack(alignment: .leading, spacing: 0) {
                if !tray.isEmpty {
                    AttachmentStrip(tray: tray) { id in tray.retry(id, workspaceId: workspaceId, store: store) }
                        .padding(.leading, 12).padding(.trailing, 4)
                        .motionTransition(Motion.item)
                }
                HStack(alignment: .bottom, spacing: 4) {
                    attachMenu.padding(.bottom, 4)
                    TextField("", text: $draft, prompt: Text(placeholder).foregroundStyle(Theme.text3), axis: .vertical)
                        .font(.callout)
                        .lineLimit(1...6)
                        .focused($focused)
                        .submitLabel(.send)
                        .padding(.vertical, 11)
                        // A hardware keyboard: Return sends, ⇧Return / ⌥Return type a newline (`ShortcutCatalog`).
                        // iOS types nothing for an ignored ⇧Return, so the newline is added here, at the end (a
                        // SwiftUI field on iOS 17 doesn't say where the cursor is); `keyNewline` keeps the
                        // software-Return rule below from reading it as a send.
                        .onKeyPress(.return, phases: .down) { press in
                            guard ShortcutCatalog.returnSends(press.modifiers) else {
                                keyNewline = true
                                draft += "\n"
                                return .handled
                            }
                            if !blocked { submit() }
                            return .handled
                        }
                        // A multi-line field types a newline on Return instead of submitting, which left the message
                        // sitting in the field with the keyboard up. Return at the end of the text sends, as on the
                        // Mac (`ComposerSend.returnSends`); a newline typed mid-text or pasted stays.
                        .onChange(of: draft) { old, new in
                            store.setComposer(key, workspaceId: workspaceId, hasText: !new.isEmpty)
                            ComposerDrafts.shared.set(new, for: key)
                            if keyNewline {
                                keyNewline = false
                            } else if ComposerSend.returnSends(old: old, new: new) {
                                draft = old
                                if !blocked { submit() }
                            } else {
                                offloadPasted(old: old, new: new)
                            }
                        }
                    Button(action: submit) {
                        ZStack {
                            if waiting {
                                ProgressView().controlSize(.small).tint(Theme.text2).transition(.opacity)
                            } else {
                                Image(systemName: "arrow.up")
                                    .font(.system(size: 17, weight: .heavy))
                                    .foregroundStyle(blocked ? Theme.text3 : Theme.onAccent)
                                    .transition(.opacity)
                            }
                        }
                        .frame(width: 36, height: 36)
                        .background(blocked ? Theme.surface3 : Theme.accent, in: Circle())
                        .motion(Motion.quick, value: blocked)
                        .motion(Motion.quick, value: waiting)
                    }
                    .buttonStyle(SendPressStyle())
                    .disabled(blocked)
                    // ⌘Return, only from the composer being typed in (a pushed Session's chat sits over its
                    // project's, and both are built).
                    .shortcut(.send, enabled: focused)
                    .accessibilityLabel("Send")
                    .accessibilityHint(!empty && !tray.ready ? "Waits for the attachments to upload" : "")
                    .padding(.bottom, 4)
                }
            }
            .padding(.leading, 4).padding(.trailing, 4)
            .frame(minHeight: 44)
            .background(Theme.bg, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 22, style: .continuous)
                .strokeBorder(sendFailure != nil ? Theme.destructive : Theme.text, lineWidth: 1.5))
            .padding(.horizontal, 16).padding(.top, 6).padding(.bottom, 10)
        }
        .motion(value: replying?.ref)
        .motion(value: slashResult.isEmpty)
        .onChange(of: slashQuery) { if slashQuery != nil { store.touchComposerSkills(workspaceId) } }
        .motion(value: sendFailure)
        .motion(value: pasteUpload)
        // Attachment chips arriving and leaving, and the composer growing for them.
        .motion(value: tray.items.map(\.id))
        .background(Theme.bg)
    }

    /// Sends what's in the composer, optimistically: the field clears and the keyboard goes down at once, and the
    /// message shows as a pending bubble while the request runs; nothing waits on the network. A failed send puts the
    /// words (ahead of anything typed since), the reply and the images back, with the error and Retry above the field.
    private func submit() {
        let replying = store.replyDrafts[key]
        guard let typed = ComposerSend.take(draft, hasAttachments: !tray.isEmpty), tray.ready else { return }
        // A reply goes with its header (`ReplyDraft.wireText`); the bubble shows the quote.
        let text = replying.map { $0.wireText(typed.trimmingCharacters(in: .whitespacesAndNewlines)) } ?? typed
        let taken = tray.take()
        draft = ""
        sendFailure = nil
        focused = false
        store.replyDrafts[key] = nil
        refusedPastes = []
        Task {
            guard await !store.send(chat, text: text, attachments: taken.compactMap(\.path)) else { return }
            draft = ComposerSend.restored(typed, into: draft)
            if let replying, store.replyDrafts[key] == nil { store.replyDrafts[key] = replying }
            tray.restore(taken)
            sendFailure = store.sendFailures[key] ?? "The request failed."
        }
    }

    /// A large paste landed in the field: take it back out and upload it as a `text/plain` file, then append its path
    /// on its own line, like an attached image (PasteOffload.swift). A failed upload keeps the text for Retry / "Keep
    /// as text"; nothing is offloaded while another paste's upload is still up.
    private func offloadPasted(old: String, new: String) {
        guard pasteUpload == nil, canOffloadPastes,
              let pasted = PhonePasteOffload.inserted(old: old, new: new),
              !refusedPastes.contains(pasted),
              PhonePasteOffload.shouldOffload(pasted) else { return }
        draft = old
        startPasteUpload(pasted)
    }

    private func startPasteUpload(_ text: String) {
        let upload = PasteUpload(text: text)
        pasteUpload = upload
        Task {
            do {
                let file = try await store.upload(workspaceId, data: Data(text.utf8), contentType: "text/plain") { _ in }
                guard pasteUpload == upload else { return }
                draft = PhonePasteOffload.adding(path: file.path, to: draft)
                pasteUpload = nil
            } catch {
                guard pasteUpload == upload else { return }
                pasteUpload?.failure = error.localizedDescription
            }
        }
    }

    private func retryPasteUpload() {
        guard let upload = pasteUpload, !upload.uploading else { return }
        pasteUpload = nil
        startPasteUpload(upload.text)
    }

    /// "Keep as text" on a failed paste upload: the words go back in the field, and this exact text never offloads again.
    private func keepPaste() {
        guard let upload = pasteUpload else { return }
        refusedPastes.insert(upload.text)
        draft = PhonePasteOffload.adding(path: upload.text, to: draft)
        pasteUpload = nil
    }

    /// "+": where to attach images and files from. Up to five per message.
    private var attachMenu: some View {
        Menu {
            Button { picking = .images } label: { Label("Photo Library", systemImage: "photo.on.rectangle") }
            Button { picking = .screenshots } label: { Label("Screenshots", systemImage: "camera.viewfinder") }
            if canOffloadPastes {
                Button { pickingFiles = true } label: { Label("Files", systemImage: "doc") }
            }
            if CameraPicker.available {
                Button { camera = true } label: { Label("Take Photo", systemImage: "camera") }
            }
            if PastedImages.available {
                Button { tray.add(PastedImages.read(), workspaceId: workspaceId, store: store) } label: { Label("Paste Image", systemImage: "doc.on.clipboard") }
            }
        } label: {
            Image(systemName: "plus")
                .font(.system(size: 17, weight: .semibold))
                .foregroundStyle(tray.room == 0 ? Theme.text3 : Theme.text2)
                .frame(width: 36, height: 36)
                .contentShape(Circle())
        }
        .disabled(tray.room == 0)
        .accessibilityLabel("Attach images or files")
        .accessibilityHint(tray.room == 0 ? "Five attachments is the most for one message" : "Photo library, screenshots, files, camera or paste")
    }
}

/// A large paste being uploaded as a file, or its failure with Retry / "Keep as text" / × (PasteOffload.swift).
private struct PasteUploadRow: View {
    let upload: PasteUpload
    let retry: () -> Void
    let keep: () -> Void
    let dismiss: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            if upload.uploading {
                ProgressView().controlSize(.small)
                Text("Uploading the pasted text as a file…")
                    .font(.footnote).foregroundStyle(Theme.text2)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                Image(systemName: "exclamationmark.circle.fill")
                    .foregroundStyle(Theme.destructive)
                    .accessibilityHidden(true)
                Text("Couldn't upload the pasted text · \(upload.failure ?? "")")
                    .font(.footnote)
                    .foregroundStyle(Theme.text2)
                    .lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Button("Retry", action: retry)
                    .font(.footnote.weight(.semibold))
                    .tint(Theme.text)
                Button("Keep as text", action: keep)
                    .font(.footnote.weight(.semibold))
                    .tint(Theme.text2)
                Button("Dismiss", systemImage: "xmark", action: dismiss)
                    .labelStyle(.iconOnly)
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Theme.text3)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityElement(children: .contain)
    }
}

/// The send button's press: it dips a little (`Motion.quick`), as the mock's `.send` grows on hover.
private struct SendPressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.92 : 1)
            .animation(Motion.quick, value: configuration.isPressed)
    }
}

/// A transcript row that fades up once when it is inserted as the newest (`fresh` at the moment it is built), and
/// never again: not while its text streams in, not when the lazy stack rebuilds it on scrolling back (by then
/// `fresh` is false). With Reduce Motion it only fades.
private struct FreshRow: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var settled: Bool

    init(fresh: Bool) { _settled = State(initialValue: !fresh) }

    func body(content: Content) -> some View {
        content
            .opacity(settled ? 1 : 0)
            .offset(y: settled || reduceMotion ? 0 : 8)
            .onAppear {
                guard !settled else { return }
                withAnimation(reduceMotion ? Motion.reduced : Motion.standard) { settled = true }
            }
    }
}

private extension View {
    func freshRow(_ fresh: Bool) -> some View { modifier(FreshRow(fresh: fresh)) }
}

struct MessageView: View {
    let message: ChatMessage
    var workspaceId: String? = nil
    /// Show the time under your bubble: the last of a group of yours (`ChatTime.timed`).
    var showsTime = false
    /// Who a message another agent sent into this chat went to (`RelayBlock`): this chat's agent.
    var relayTo = "this Session"
    /// The Workspace's Sessions, to name the receiver of a message this chat's agent sent (`SentRelay.to` is a tab id or a name).
    var sessions: [Orchestrator] = []
    /// A reply's quote was tapped (ChatView scrolls to the original).
    var onQuote: ((ReplyRef) -> Void)? = nil

    var body: some View {
        if let relay = message.relayed {
            // Another agent's message (the server's `relay`, or its tag): its own block, not your bubble (Models/Relay.swift).
            RelayBlock(from: relay.from, to: relay.from == .projectAgent ? "Worker" : relayTo, text: relay.body, ts: message.ts)
        } else if let notice = ReportRow.notice(for: message) {
            // Shephrd's `[report]` / `[reminder]` turns fold to one row, from the server's parse (`ChatMessage.notice`),
            // as on the Mac: never your bubble with the raw text.
            ReportRow(message: message, notice: notice)
        } else if message.role == .tool {
            // A tool result's images (a Read of a .png, a screenshot tool), under the same viewer as a reply's.
            let media = message.toolMedia
            VStack(alignment: .leading, spacing: 8) {
                // What the agent is doing, live: a row of its steps (the Mac's work block), then any images they returned.
                // A message it sent another agent (`send_to_session`, `message_project`) comes out of the row as the
                // block the receiver shows, with the message in it.
                let tools = message.tools ?? []
                let steps = tools.filter { SentRelay.of($0) == nil }
                if !steps.isEmpty { ToolStepsRow(tools: steps) }
                ForEach(Array(tools.enumerated()), id: \.offset) { _, t in
                    if let sent = SentRelay.of(t) { SentRelayBlock(call: t, sent: sent, ts: message.ts, sessions: sessions) }
                }
                MediaGroup(items: media, siblings: media)
            }
        } else if message.role == .user {
            UserBubble(text: message.text, pending: false, ack: message.ack, replyTo: message.replyTo, onQuote: onQuote,
                       time: showsTime ? message.ts : nil)
        } else {
            VStack(alignment: .leading, spacing: 6) {
                // Agent replies aren't bubbles: full-width text under a byline with the app mark.
                // No byline any more: this chat has one speaker, the Workspace agent (Sessions' reports fold to
                // `ReportRow`), so a name on every reply said nothing. The user's own bubbles still set the turns apart.
                if let thinking = message.reasoning, !thinking.isEmpty { ReasoningFold(text: thinking, streaming: message.streaming == true) }
                if let rich = message.rich, !rich.isEmpty {
                    ForEach(Array(rich.enumerated()), id: \.offset) { _, seg in SegmentView(segment: seg) }
                } else if !message.text.isEmpty {
                    // Markdown, with any images and videos it names drawn inline (ChatMediaViews.swift).
                    MediaText(text: message.text)
                }
                if message.streaming == true { StreamingCaret() }
                // Its choices, when it asked you to decide (ChatCards.swift).
                if let d = message.decision, !d.choices.isEmpty, let workspaceId {
                    DecisionChoices(decision: d, workspaceId: workspaceId, showQuestion: message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
                ArtifactChips(text: message.text)
                // A message it sent another agent, when the reply itself carries the call (OpenCode): the block, as for a tool turn.
                ForEach(Array((message.tools ?? []).enumerated()), id: \.offset) { _, t in
                    if let sent = SentRelay.of(t) { SentRelayBlock(call: t, sent: sent, ts: message.ts, sessions: sessions) }
                }
                // Its tool calls are the `.tool` turns around it (`ToolStepsRow`), as the Mac folds them into a "Worked for … · N steps" block;
                // only an OpenCode reply carried them in the reply itself.
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

struct UserBubble: View {
    let text: String
    let pending: Bool
    /// How the Workspace agent handled it (server-decided, `MessageAck`): a reaction on the bubble once it settles (👍 / !; while it runs, "Seen" in the footer), and for
    /// a turn that answered with tool calls only, one line saying what it did ("Sent to Feedback tool").
    var ack: MessageAck? = nil
    /// The message this one replies to: its quote shows above the bubble.
    var replyTo: ReplyRef? = nil
    var onQuote: ((ReplyRef) -> Void)? = nil
    /// When it was sent, shown small under the bubble (the last of a group only); nil shows none.
    var time: Double? = nil

    var body: some View {
        // Images and videos you named show under the bubble, not as long paths (ChatMediaViews.swift).
        let sent = SentAttachments.split(text)
        let segments = MediaText.segments(sent.text)
        let media = segments.flatMap { s -> [ChatMedia] in if case .media(let m) = s { return m } else { return [] } }
        let words = media.isEmpty ? sent.text : segments.compactMap { s -> String? in
            if case .text(let t) = s { return ChatMediaParser.removingBare(t, media) } else { return nil }
        }.filter { !$0.isEmpty }.joined(separator: "\n\n")
        VStack(alignment: .trailing, spacing: 6) {
            if let pick = replyTo?.pickLabel(words) {
                // A decision's button you pressed: "↩︎ <choice>", compact (SystemChips.swift `ReplyRef.pickLabel`).
                HStack(spacing: 0) {
                    Spacer(minLength: 56)
                    Text(pick).font(.callout.weight(.medium))
                        .padding(.horizontal, 12).padding(.vertical, 7)
                        .background(Theme.bubble, in: Capsule())
                        .foregroundStyle(Theme.onBubble)
                        .opacity(pending ? 0.55 : 1)
                        .overlay(alignment: .bottomLeading) {
                            if let ack, AckReaction.shows(ack) { AckReaction(ack: ack).offset(x: -8, y: 8) }
                        }
                        .accessibilityLabel("You picked \(words)" + (replyTo.map { ", re: \($0.quote)" } ?? ""))
                }
            } else if let replyTo, !words.isEmpty {
                // The quote sits over the bubble, trailing-aligned and no wider than it (Reply.swift `ReplyStack`).
                HStack(spacing: 0) {
                    Spacer(minLength: 56)
                    ReplyStack {
                        ReplyQuote(ref: replyTo, onTap: onQuote, fills: true).opacity(pending ? 0.55 : 1)
                        bubble(words)
                    }
                }
            } else if let replyTo {
                ReplyQuote(ref: replyTo, onTap: onQuote).padding(.leading, 56).opacity(pending ? 0.55 : 1)
            } else if !words.isEmpty {
                HStack(spacing: 0) {
                    Spacer(minLength: 56)
                    bubble(words)
                }
            }
            if !media.isEmpty {
                MediaGroup(items: media, siblings: media.filter { $0.kind == .image }).padding(.leading, 56)
            }
            // Uploaded attachments: thumbnails and file chips, the composer's look (SentAttachmentViews.swift).
            if !sent.items.isEmpty {
                SentAttachmentRow(items: sent.items).frame(maxWidth: .infinity, alignment: .trailing).padding(.leading, 56)
            }
            // "Sent to …", for a turn that answered with tool calls only (the Mac's `AckLine`).
            if let ack, let line = Self.line(ack) {
                Text(line).font(.caption).foregroundStyle(Theme.text2).multilineTextAlignment(.trailing)
            }
            footer
        }
        .padding(.bottom, ack == nil ? 0 : 4)
    }

    /// One small, muted line under the bubble, as the Mac's "You · 2m ago · Seen": the time (the last of a group
    /// only), then while the turn runs a spinner and "Seen", or why it failed.
    @ViewBuilder private var footer: some View {
        let state = ack.flatMap(Self.status)
        if time != nil || state != nil {
            HStack(spacing: 4) {
                if let time { Text(ChatTime.label(time)) }
                if time != nil && state != nil { Text("·") }
                if ack?.state == .working { ProgressView().controlSize(.mini).tint(Theme.text3) }
                if let state { Text(state).foregroundStyle(ack?.state == .error ? Theme.destructive : Theme.text3) }
            }
            .font(.caption).foregroundStyle(Theme.text3).lineLimit(2).multilineTextAlignment(.trailing)
            .accessibilityElement(children: .combine)
        }
    }

    private func bubble(_ words: String) -> some View {
        Text(MarkdownText.inline(words))
            .font(.callout)
            .padding(.horizontal, 14).padding(.vertical, 10)
            .background(Theme.bubble, in: UnevenRoundedRectangle(
                topLeadingRadius: Theme.Radius.bubble, bottomLeadingRadius: Theme.Radius.bubble,
                bottomTrailingRadius: Theme.Radius.bubbleTail, topTrailingRadius: Theme.Radius.bubble, style: .continuous))
            .foregroundStyle(Theme.onBubble)
            .opacity(pending ? 0.55 : 1)
            .overlay(alignment: .bottomLeading) {
                // Only a settled turn gets a reaction (👍 / !). While it runs, "Seen" under the bubble says
                // so: a "…" chip on the corner read as a More button on a phone.
                if let ack, AckReaction.shows(ack) { AckReaction(ack: ack).offset(x: -8, y: 8) }
            }
    }

    /// The words in the footer: "Seen" while the turn runs, or the error. Nil once it is done.
    static func status(_ ack: MessageAck) -> String? {
        switch ack.state {
        case .working: return "Seen"
        case .error: return "Didn't finish: \(ack.error ?? "the turn failed")"
        default: return nil
        }
    }

    /// The tools-only line ("Sent to Feedback tool") for a turn that wrote no text. Nil otherwise.
    static func line(_ ack: MessageAck) -> String? {
        guard let verb = ack.lineVerb else { return nil }
        let names = ack.targets.map(\.label)
        return names.isEmpty ? "\(verb)" : "\(verb) \(names.joined(separator: ", "))"
    }
}

/// The reaction badge on your bubble's corner.
struct AckReaction: View {
    let ack: MessageAck

    /// A reaction for a settled turn only: 👍 when it is done, ! when it failed. A running one has none.
    static func shows(_ ack: MessageAck) -> Bool { ack.state == .done || ack.state == .error }

    var body: some View {
        Group {
            switch ack.state {
            case .working: Text("…").font(.caption.weight(.semibold))
            case .error: Image(systemName: "exclamationmark").font(.caption2.weight(.bold)).foregroundStyle(Theme.destructive)
            default: Text("👍").font(.caption)
            }
        }
        .frame(minWidth: 24, minHeight: 22)
        .padding(.horizontal, 2)
        // The theme's raised surface and hairline, as the Mac's `AckBadge` (not the system grey, off-palette here).
        .background(Theme.surface2, in: Capsule())
        .overlay(Capsule().strokeBorder(ack.state == .error ? Theme.destructive.opacity(0.6) : Theme.line, lineWidth: 1))
        .accessibilityLabel(ack.state == .working ? "Seen" : ack.state == .error ? "Didn't finish" : "Handled")
    }
}

/// Shephrd's own turns as one small centered chip, as on the Mac (`SystemChipView`): "📥 3 updates read",
/// "⏰ Reminder: <title>", "Context compacted". Tap to open it: the reports as their rows, anything else as its text.
struct SystemChipRow: View {
    let chip: SystemChip
    @State private var open = false

    var body: some View {
        VStack(spacing: 10) {
            Button {
                withAnimation(Motion.standard) { open.toggle() }
            } label: {
                HStack(spacing: 5) {
                    Text(chip.label).fontWeight(.medium).lineLimit(1).truncationMode(.tail)
                    Text("· \(ChatTime.label(chip.ts))").monospacedDigit().lineLimit(1).fixedSize()
                    Image(systemName: open ? "chevron.up" : "chevron.down").font(.system(size: 9, weight: .semibold))
                }
                .font(.caption)
                .foregroundStyle(Theme.text2)
                .padding(.horizontal, 12)
                .frame(minHeight: 30)
                // Aqua: a hairline capsule on the page, no fill.
                .overlay(Capsule().strokeBorder(Theme.line, lineWidth: 1))
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .accessibilityHint(open ? "Hides what Shephrd sent the agent" : "Shows what Shephrd sent the agent")
            if open {
                VStack(alignment: .leading, spacing: 8) {
                    if chip.kind == .updates || chip.kind == .reminder {
                        ForEach(chip.messages) { m in
                            if let n = m.folded { ReportRow(message: m, notice: n) }
                        }
                    } else {
                        MarkdownText(text: chip.body)
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(Theme.surface2, in: RoundedRectangle(cornerRadius: Theme.Radius.row, style: .continuous))
                    }
                }
                .motionTransition(Motion.item)
            }
        }
        .frame(maxWidth: .infinity)
    }
}

/// A `[report]` / `[reminder]` message the server wrote into the chat, folded to one 36pt row; tap to read it all.
/// The Mac's `ReportRow` / `ReminderRow`: the Session's name (or the reminder's title) then the one-line summary, both
/// from the server's `ChatNotice`; opened, the whole text without its tag.
struct ReportRow: View {
    let message: ChatMessage
    let notice: ChatNotice
    @State private var open = false

    /// The notice to fold `message` into: the server's (`ChatMessage.folded`). Another agent's message is not one: it
    /// is its own block (`RelayBlock`, `ChatMessage.relayed`).
    static func notice(for message: ChatMessage) -> ChatNotice? { message.folded }

    private var reminder: Bool { notice.kind == .reminder }

    /// The folded row's one line: the Session's name (or the reminder's title) in bold, then the summary.
    static func line(lead: String?, summary: String) -> Text {
        guard let lead, !lead.isEmpty else { return Text(summary).foregroundStyle(Theme.text2) }
        return Text("\(Text(lead).fontWeight(.semibold).foregroundStyle(Theme.text))  \(Text(summary).foregroundStyle(Theme.text2))")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(Motion.standard) { open.toggle() }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: reminder ? "bell.fill" : "arrow.turn.down.right").font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(reminder ? Theme.text : Theme.text3)
                    // The name and the summary as one line of text that truncates at its end, as the Mac reads
                    // ("↳ name summary"). Two `Text`s with the name at a higher layout priority let a long Session name
                    // take the whole row: the summary shrank to a clipped letter, and the time wrapped one glyph per
                    // line into a column, which made the row about 100 pt tall.
                    Self.line(lead: reminder ? (notice.title ?? "Reminder") : notice.name, summary: notice.summary)
                        .font(.footnote).lineLimit(1).truncationMode(.tail)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    // The time never shrinks or wraps: it keeps its width and the line gives way.
                    Text(ChatTime.label(message.ts)).font(.caption).monospacedDigit()
                        .foregroundStyle(Theme.text3).lineLimit(1).fixedSize()
                }
                .padding(.horizontal, 12)
                .frame(minHeight: 36)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint(open ? "Folds the report" : "Shows the whole report")
            if open {
                MarkdownText(text: notice.body)
                    .padding(.horizontal, 12).padding(.bottom, 10)
                    .motionTransition(Motion.item)
            }
        }
        // Aqua: a fold is a hairline row on the page, not a filled one.
        .overlay(RoundedRectangle(cornerRadius: Theme.Radius.row, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
    }
}

/// Markdown, block by block: headings, bullets, fenced code; inline bold, code and links through `AttributedString`.
struct MarkdownText: View {
    let text: String

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(Self.blocks(text).enumerated()), id: \.offset) { _, b in
                switch b {
                case .code(let code):
                    ScrollView(.horizontal, showsIndicators: false) {
                        Text(code).font(.caption.monospaced()).foregroundStyle(Theme.text).padding(10)
                    }
                    .background(Theme.surface2, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                case .heading(let t):
                    Text(Self.inline(t)).font(.headline).foregroundStyle(Theme.text)
                case .paragraph(let t):
                    Text(Self.inline(t)).font(.callout).lineSpacing(4).foregroundStyle(Theme.text)
                }
            }
        }
        // Links read as `Theme.link` (deep aqua on paper, aqua on the dark page).
        .tint(Theme.link)
        .textSelection(.enabled)
    }

    enum Block { case paragraph(String), heading(String), code(String) }

    /// Parsed blocks by message text: a row redrawn (scrolling back, a new message) doesn't parse its text again.
    @MainActor private static var blockCache: [String: [Block]] = [:]

    @MainActor static func blocks(_ text: String) -> [Block] {
        if let hit = blockCache[text] { return hit }
        let out = parseBlocks(text)
        if blockCache.count > 2000 { blockCache.removeAll() }
        blockCache[text] = out
        return out
    }

    static func parseBlocks(_ text: String) -> [Block] {
        var out: [Block] = []
        var para: [String] = []
        var code: [String]?
        func flush() {
            if !para.isEmpty { out.append(.paragraph(para.joined(separator: "\n"))); para = [] }
        }
        for line in text.components(separatedBy: "\n") {
            if line.trimmingCharacters(in: .whitespaces).hasPrefix("```") {
                if let c = code { out.append(.code(c.joined(separator: "\n"))); code = nil } else { flush(); code = [] }
                continue
            }
            if code != nil { code!.append(line); continue }
            if line.hasPrefix("#") {
                flush()
                out.append(.heading(line.drop(while: { $0 == "#" }).trimmingCharacters(in: .whitespaces)))
            } else if line.trimmingCharacters(in: .whitespaces).isEmpty {
                flush()
            } else if line.hasPrefix("- ") || line.hasPrefix("* ") {
                para.append("• " + line.dropFirst(2))
            } else {
                para.append(line)
            }
        }
        if let c = code { out.append(.code(c.joined(separator: "\n"))) }
        flush()
        return out
    }

    static func inline(_ s: String) -> AttributedString {
        (try? AttributedString(markdown: s, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(s)
    }
}

// MARK: - Rich UI (packages/shared/src/rich-ui.ts), a compact native rendering

struct SegmentView: View {
    let segment: RichSegment
    var body: some View {
        switch segment {
        case .markdown(let t): MediaText(text: t)
        case .ui(let nodes, _): ForEach(Array(nodes.enumerated()), id: \.offset) { _, n in NodeView(node: n) }
        case .invalid(let t, _), .pending(let t): MarkdownText(text: "```\n\(t)\n```")
        case .unknown: EmptyView()
        }
    }
}

struct NodeView: View {
    let node: UiNode

    var body: some View {
        switch node {
        case .markdown(let t):
            MarkdownText(text: t)
        case .callout(let p):
            VStack(alignment: .leading, spacing: 4) {
                if let t = p.title { Text(t).font(.subheadline.bold()) }
                MarkdownText(text: p.text)
            }
            .padding(12).frame(maxWidth: .infinity, alignment: .leading)
            .background(tone(p.tone).opacity(0.12), in: RoundedRectangle(cornerRadius: Theme.Radius.row, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: Theme.Radius.row, style: .continuous).strokeBorder(tone(p.tone).opacity(0.28), lineWidth: 1))
        case .keyValue(let p):
            card(p.title) {
                ForEach(Array(p.items.enumerated()), id: \.offset) { _, i in
                    HStack(alignment: .top) {
                        Text(i.key).foregroundStyle(Theme.text2)
                        Spacer()
                        Text(i.value?.text ?? "").multilineTextAlignment(.trailing).foregroundStyle(i.tone.map(tone) ?? Theme.text)
                    }.font(.subheadline)
                }
            }
        case .stat(let p):
            card(nil) {
                Text(p.label).font(.caption).foregroundStyle(Theme.text2)
                Text(p.value.text + (p.unit.map { " \($0)" } ?? "")).font(.title2.bold()).foregroundStyle(Theme.text)
                if let d = p.detail ?? p.delta { Text(d).font(.caption).foregroundStyle(Theme.text2) }
            }
        case .statusList(let p):
            card(p.title) {
                ForEach(Array(p.items.enumerated()), id: \.offset) { n, i in
                    if n > 0 { Rectangle().fill(Theme.line).frame(height: Theme.hairline) }
                    HStack(alignment: .center, spacing: 12) {
                        Circle().fill(statusColor(i.status)).frame(width: 8, height: 8)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(i.text).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text)
                            if let d = i.detail { Text(d).font(.footnote).foregroundStyle(Theme.text2) }
                        }
                        Spacer(minLength: 8)
                        Pill(text: statusWord(i.status), color: statusColor(i.status))
                    }
                    .frame(minHeight: 44)
                }
            }
        case .table(let p):
            TableNode(props: p)
        case .beforeAfter(let p):
            card(p.title) {
                if let t = p.before.table { Text(p.before.label ?? "Before").font(.caption.weight(.semibold)).foregroundStyle(Theme.text2); TableNode(props: t) }
                if let t = p.after.table { Text(p.after.label ?? "After").font(.caption.weight(.semibold)).foregroundStyle(Theme.text2); TableNode(props: t) }
            }
        case .code(let p):
            MarkdownText(text: "```\n\(p.code)\n```")
        case .card(let p, let children):
            card(p.title) {
                if let s = p.subtitle { Text(s).font(.footnote).foregroundStyle(Theme.text2) }
                ForEach(Array(children.enumerated()), id: \.offset) { _, c in NodeView(node: c) }
            }
        case .row(let children):
            VStack(alignment: .leading, spacing: 8) {
                ForEach(Array(children.enumerated()), id: \.offset) { _, c in NodeView(node: c) }
            }
        case .prRef(let p):
            if let url = URL(string: p.url) {
                Link(destination: url) {
                    Pill(text: p.title ?? p.url, color: Theme.review, systemImage: "arrow.triangle.pull")
                }
            }
        case .sessionRef(let p):
            HStack(spacing: 10) {
                Circle().fill(Theme.working).frame(width: 8, height: 8)
                Text(p.name).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text).lineLimit(1)
                Spacer(minLength: 8)
                if let s = p.status { Text(s).font(.footnote).foregroundStyle(Theme.text2) }
            }
            .padding(.leading, 14).padding(.trailing, 12)
            .frame(minHeight: 44)
            .card(radius: Theme.Radius.row)
        case .unknown(_, let raw):
            Text(raw).font(.caption2.monospaced()).foregroundStyle(Theme.text3)
        }
    }

    @ViewBuilder
    private func card<C: View>(_ title: String?, @ViewBuilder _ content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if let title { Text(title).font(.headline).foregroundStyle(Theme.text) }
            content()
        }
        .padding(14).frame(maxWidth: .infinity, alignment: .leading)
        .card()
    }

    private func tone(_ t: UiTone) -> Color {
        switch t {
        case .success: return Theme.done
        case .warning: return Theme.needsText
        case .error: return Theme.destructive
        case .info: return Theme.working
        default: return Theme.text2
        }
    }

    private func statusIcon(_ s: UiStatus) -> String {
        switch s {
        case .done: return "checkmark.circle.fill"
        case .running, .pending: return "circle.dotted.circle"
        case .warning, .error: return "exclamationmark.circle.fill"
        case .skipped: return "minus.circle"
        default: return "circle"
        }
    }

    private func statusColor(_ s: UiStatus) -> Color {
        switch s {
        case .done: return Theme.done
        case .running, .pending: return Theme.working
        case .warning: return Theme.needsText
        case .error: return Theme.destructive
        default: return Theme.idle
        }
    }

    private func statusWord(_ s: UiStatus) -> String {
        switch s {
        case .done: return "Done"
        case .running: return "Running"
        case .pending: return "Pending"
        case .warning: return "Warning"
        case .error: return "Error"
        case .skipped: return "Skipped"
        case .todo: return "To do"
        case .unconfirmed: return "Unconfirmed"
        case .info: return "Info"
        }
    }
}

/// A rich `Table`, scrolled sideways on a phone.
struct TableNode: View {
    let props: UiTableProps
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if let t = props.title { Text(t).font(.headline).foregroundStyle(Theme.text) }
            ScrollView(.horizontal, showsIndicators: false) {
                Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 6) {
                    GridRow {
                        ForEach(props.columns, id: \.key) { c in Text(c.label ?? c.key).font(.caption.weight(.semibold)).foregroundStyle(Theme.text3) }
                    }
                    Rectangle().fill(Theme.line).frame(height: Theme.hairline)
                    ForEach(Array(props.rows.enumerated()), id: \.offset) { _, r in
                        GridRow {
                            ForEach(props.columns, id: \.key) { c in Text(r.cells[c.key]?.text ?? "").font(.subheadline).foregroundStyle(Theme.text) }
                        }
                    }
                }
                .padding(14)
            }
            .card()
            if let n = props.note { Text(n).font(.footnote).foregroundStyle(Theme.text2) }
        }
    }
}
