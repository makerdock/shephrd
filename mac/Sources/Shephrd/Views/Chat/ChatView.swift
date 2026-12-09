import AppKit
import SwiftUI

/// Something you can address with `@` in the composer: a Project (from the Workspace agent tab) or a todo / Worker
/// (from a Project tab). Sending then targets `paneId` instead of the chat's own agent.
struct Mentionable: Identifiable, Hashable {
    var id: String
    var label: String
    var detail: String
    var paneId: String
}

/// How a `ChatView` is drawn: `regular` is the main page's chat; `compact` is the right side panel's (`SideChatPanel`),
/// with tighter spacing and a smaller composer that takes keyboard focus only when asked (`Composer.focusToken`).
enum ChatStyle: Hashable {
    case regular, compact

    /// Space between transcript rows.
    var rowSpacing: CGFloat { self == .compact ? 16 : 22 }
    /// Space above the first row and below the last.
    var verticalPadding: CGFloat { self == .compact ? 14 : 24 }
    /// Space under the composer (or the footer).
    var composerBottom: CGFloat { self == .compact ? 12 : 18 }
}

private struct ChatStyleKey: EnvironmentKey { static let defaultValue: ChatStyle = .regular }

extension EnvironmentValues {
    /// The chat's style, for what it draws inside (rich blocks): `ChatView` sets it on its transcript.
    var chatStyle: ChatStyle {
        get { self[ChatStyleKey.self] }
        set { self[ChatStyleKey.self] = newValue }
    }
}

/// Which visible chat loads and re-reads a pane's content. Two chats can show the same pane at once (the main page
/// and the side panel); only the first one's `.task` talks to the server, so a second one doesn't double the polling.
/// The second one waits (`waitForTurn`): when the owner goes away (its page closed, its tab switched), the pane is
/// handed to the next waiting chat, which loads it, so the chat left on screen never goes stale.
@MainActor
enum ChatContentLoads {
    private static var owners: [String: UUID] = [:]
    /// Chats of a pane that someone else loads, oldest first, each resumed when the pane is handed to it.
    private static var waiting: [String: [(token: UUID, resume: CheckedContinuation<Void, Never>)]] = [:]
    /// How many times each pane was granted to a loader (a `claim` that made a new owner, or a handoff). Tests read it
    /// to check that two chats of one pane load it once.
    private(set) static var grants: [String: Int] = [:]

    /// True when `token` is (or now becomes) the one loading `paneId`.
    static func claim(_ paneId: String, _ token: UUID) -> Bool {
        if let owner = owners[paneId] { return owner == token }
        owners[paneId] = token
        grants[paneId, default: 0] += 1
        return true
    }

    /// Returns once `token` owns `paneId` (at once when nobody does), or when the calling task is cancelled; check
    /// `owns` after it returns.
    static func waitForTurn(_ paneId: String, _ token: UUID) async {
        await withTaskCancellationHandler {
            await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
                if Task.isCancelled || claim(paneId, token) { c.resume(); return }
                waiting[paneId, default: []].append((token, c))
            }
        } onCancel: {
            Task { @MainActor in dropWaiter(paneId, token) }
        }
    }

    static func owns(_ paneId: String, _ token: UUID) -> Bool { owners[paneId] == token }

    static func release(_ paneId: String, _ token: UUID) {
        dropWaiter(paneId, token)
        guard owners[paneId] == token else { return }
        owners[paneId] = nil
        // Hand the pane to the chat that has waited longest.
        guard var queue = waiting[paneId], !queue.isEmpty else { return }
        let next = queue.removeFirst()
        waiting[paneId] = queue.isEmpty ? nil : queue
        owners[paneId] = next.token
        grants[paneId, default: 0] += 1
        next.resume.resume()
    }

    /// Stop waiting (cancelled or gone): resumes its wait so the task can finish.
    private static func dropWaiter(_ paneId: String, _ token: UUID) {
        guard var queue = waiting[paneId], let i = queue.firstIndex(where: { $0.token == token }) else { return }
        let w = queue.remove(at: i)
        waiting[paneId] = queue.isEmpty ? nil : queue
        w.resume.resume()
    }
}

/// One agent's conversation, ovis-style: text turns, work blocks folding tool calls, inline cards, the blocked
/// agent's question as a card at the end, and the composer. Never a raw terminal for Claude Code / OpenCode: before
/// their session exists the chat shows an empty state, with the screen behind "Show terminal".
struct ChatView: View {
    @Environment(AppStore.self) private var store
    /// The pane whose transcript this is, and where messages go by default.
    var paneId: String
    var orchestrator: Orchestrator?
    var placeholder: String
    var hint: String
    var mentionables: [Mentionable] = []
    /// Cards shown after the transcript (the Workspace agent's live "waiting on you" cards).
    var trailingCards: [ChatCard] = []
    var maxWidth: CGFloat = 760
    var horizontalPadding: CGFloat = 40
    /// Extra room on the right, outside the content, where the scroller sits (so it never overlaps cards).
    var scrollGutter: CGFloat = 0
    var onMic: (() -> Void)? = nil
    /// Shown in place of the composer: a read-only chat's action bar (a closed Session's Reopen).
    var footer: AnyView? = nil
    /// `compact` for the side panel; the default is the main page's chat as it has always been.
    var style: ChatStyle = .regular
    /// The side panel: its composer takes focus only when this turns true (`SideChatState.wantsFocus`, `Composer.focusRequest`).
    var composerFocusRequest: Binding<Bool>? = nil
    /// Reports the bottom section's measured height (composer or footer, including its bottom padding) when a
    /// floating overlay beside the chat needs to stop above it.
    var composerClearance: Binding<CGFloat>? = nil

    private var agent: Agent? { orchestrator?.agents.first { $0.paneId == paneId } }

    /// Set for the headless Workspace agent's pane (`agent:<workspaceId>`).
    private var agentWorkspaceId: String? { AppStore.workspaceId(ofAgentPane: paneId) }

    var body: some View {
        let wsAgent = agentWorkspaceId.map(store.agentState)
        let approval = wsAgent?.approval
        let blocked = agent?.status == .blocked
        let question = blocked ? store.prompts[paneId]?.parsed : nil
        let replying = store.replyDrafts[paneId]
        VStack(spacing: 0) {
            // Its own view, keyed by the pane: a new tab (another Project, Workspace, or a tab's Worker) hands this
            // same ChatView a new `paneId`, and without the key the scroll view and its follow state were the last chat's,
            // so the new one opened wherever the old one had been scrolled to. Keyed, every chat opens at its newest message.
            // The composer stays outside, so a draft you are typing isn't touched.
            ChatTranscript(paneId: paneId, orchestrator: orchestrator, trailingCards: trailingCards, maxWidth: maxWidth,
                           horizontalPadding: horizontalPadding, scrollGutter: scrollGutter, style: style)
                .id(paneId)

            if let footer {
                footer
                    .frame(maxWidth: maxWidth)
                    .padding(.horizontal, horizontalPadding)
                    .padding(.trailing, scrollGutter)
                    .padding(.bottom, style.composerBottom)
                    .reportsComposerClearance(composerClearance)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else {
            Composer(
                placeholder: question != nil || approval != nil ? "Answer the question above"
                    : (replying.map { _ in "Reply…" } ?? placeholder),
                hint: hint, mentionables: mentionables,
                disabled: (question != nil && question?.freeText != true) || approval != nil,
                mentionInsertsText: agentWorkspaceId != nil,
                prefill: store.composerPrefill[paneId],
                onPrefillUsed: { store.composerPrefill[paneId] = nil },
                accessory: replying.map { draft in AnyView(ReplyBar(paneId: paneId, draft: draft)) },
                onSend: { text, target in
                    if let draft = store.replyDrafts[paneId], target == nil {
                        store.replyDrafts[paneId] = nil
                        // The reply hands the work off: hide the card until the server's next list confirms it.
                        if let item = draft.item { store.hideOptimistically(item.id) }
                        store.send(draft.wireText(text), to: paneId, showIn: paneId)
                    } else if question?.freeText == true && target == nil {
                        store.answerPrompt(paneId: paneId, text: text)
                    } else if let target {
                        store.send(text, to: target.paneId, showIn: target.paneId)
                        store.toast = "Sent to \(target.label)"
                    } else {
                        store.send(text, to: paneId, showIn: paneId)
                    }
                },
                onMic: onMic,
                uploadWorkspaceId: agentWorkspaceId ?? orchestrator?.workspaceId,
                pasteChat: paneId,
                compact: style == .compact,
                focusRequest: composerFocusRequest
            )
            .frame(maxWidth: maxWidth)
            .padding(.horizontal, horizontalPadding)
            .padding(.trailing, scrollGutter)
            .padding(.bottom, style.composerBottom)
            .reportsComposerClearance(composerClearance)
            .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .environment(\.chatStyle, style)
        .task(id: paneId) {
            // Another visible chat of this pane (main page + side panel) already loads it: only one of them reads.
            let token = UUID()
            defer { ChatContentLoads.release(paneId, token) }
            if !ChatContentLoads.claim(paneId, token) {
                // The other chat of this pane loads it; if it goes away first, this one takes over and reads it.
                await ChatContentLoads.waitForTurn(paneId, token)
                guard !Task.isCancelled, ChatContentLoads.owns(paneId, token) else { return }
            }
            await store.loadContent(paneId: paneId)
            // No transcript yet (terminal mode): no `messages` events arrive, so re-read until one exists.
            while !Task.isCancelled, store.terminals[paneId] != nil, store.transcripts[paneId]?.isEmpty ?? true {
                try? await Task.sleep(nanoseconds: 4_000_000_000)
                if Task.isCancelled { break }
                await store.loadContent(paneId: paneId)
            }
            // Keep owning the pane while this chat is on screen, so a second chat of it keeps waiting instead of loading
            // it again; the `defer` hands it over once this one goes away.
            try? await Task.sleep(nanoseconds: .max)
        }
    }
}

private extension View {
    /// Writes this bottom section's height into the optional clearance binding. Height changes are rare (typing
    /// another composer line, or a reply accessory), and the binding only moves the floating Needs-you panel.
    @ViewBuilder func reportsComposerClearance(_ binding: Binding<CGFloat>?) -> some View {
        if let binding {
            onGeometryChange(for: CGFloat.self) { $0.size.height } action: { binding.wrappedValue = $0 }
        } else {
            self
        }
    }
}

/// A chat's transcript and its scroll state, for one pane (`ChatView` keys it by `paneId`): the rows, the ↓ button, and
/// following the newest message (`ScrollBottomState`).
private struct ChatTranscript: View {
    @Environment(AppStore.self) private var store
    var paneId: String
    var orchestrator: Orchestrator?
    var trailingCards: [ChatCard]
    var maxWidth: CGFloat
    var horizontalPadding: CGFloat
    var scrollGutter: CGFloat
    var style: ChatStyle = .regular

    /// `store.transcripts` is one observed property for every pane, so any pane's new message re-evaluates a view that
    /// reads it. The thread is read here and handed to an `Equatable` body: another pane's stream (a Worker, the side
    /// chat) stops at this line instead of rebuilding every row's `ForEach` identity in the lazy stack, whose layout
    /// pass was the main-thread hang in the macOS hang report.
    var body: some View {
        ChatTranscriptRows(messages: store.messages(for: paneId), paneId: paneId, orchestrator: orchestrator,
                           trailingCards: trailingCards, maxWidth: maxWidth, horizontalPadding: horizontalPadding,
                           scrollGutter: scrollGutter, style: style)
            .equatable()
    }
}

private struct ChatTranscriptRows: View, Equatable {
    @Environment(AppStore.self) private var store
    var messages: [ChatMessage]
    var paneId: String
    var orchestrator: Orchestrator?
    var trailingCards: [ChatCard]
    var maxWidth: CGFloat
    var horizontalPadding: CGFloat
    var scrollGutter: CGFloat
    var style: ChatStyle = .regular
    /// Where the end of the transcript is, for the ↓ button (`ScrollBottomState`, shared with the phone).
    @State private var bottom = ScrollBottomState()
    /// How many messages there were when you scrolled up, for the ↓ button's count of new ones.
    @State private var countWhenLeft: Int?
    /// `ChatItem.build(messages)` walks the whole thread; the body also runs for what it reads of the store (a status, a
    /// prompt, a patch of the fleet state) with the messages unchanged, so the last build is kept per thread.
    @State private var builtItems = ChatItemsCache()
    /// Only the newest messages are rows (`ChatWindow`); scrolling to the top grows it, a jump to an older one widens it.
    @State private var window = ChatWindow()
    /// The newest row the transcript has already shown (Aqua motion): a row that becomes the newest after it fades in
    /// once (`FreshRow`). Nil until the chat has opened, so opening a chat animates nothing.
    @State private var settledLast: String?

    private var items: [ChatItem] { builtItems.items(for: window.slice(messages)) }

    /// The row a "Show in chat" focus lands on, widening the window first when the message is above it.
    private func revealFocus(_ focus: ChatFocus) -> String? {
        var w = window
        if let i = ChatWindow.index(of: focus, in: messages), i < messages.count - w.size { w.reveal(index: i, of: messages.count) }
        window = w
        return ChatItem.scrollTarget(builtItems.items(for: w.slice(messages)), messages: messages, focus: focus)
    }

    nonisolated static func == (a: ChatTranscriptRows, b: ChatTranscriptRows) -> Bool {
        a.messages == b.messages && a.paneId == b.paneId && a.orchestrator == b.orchestrator && a.trailingCards == b.trailingCards
            && a.maxWidth == b.maxWidth && a.horizontalPadding == b.horizontalPadding && a.scrollGutter == b.scrollGutter
            && a.style == b.style
    }

    private var agent: Agent? { orchestrator?.agents.first { $0.paneId == paneId } }
    private var agentWorkspaceId: String? { AppStore.workspaceId(ofAgentPane: paneId) }

    /// The ↓ button and your own sends: onto the bottom marker now, and again after the new rows have been measured. The
    /// marker is data in the lazy stack, so the imperative jump can realize it even after it was thrown away. One
    /// `scrollTo` per jump: no `scrollPosition(id:)` binding is held, because SwiftUI re-resolves a held id against the
    /// whole `ForEach` (builds every row's ID, string-compares) on every layout pass: the ~1 s main-thread hangs.
    private func jumpToBottom(_ proxy: ScrollViewProxy) {
        bottom.follow()
        Task { @MainActor in
            await Task.yield()
            proxy.scrollTo("chat-bottom", anchor: .bottom)
            try? await Task.sleep(for: .milliseconds(250))
            proxy.scrollTo("chat-bottom", anchor: .bottom)
        }
    }

    var body: some View {
        let _ = RenderProbe.hit("chatRows")
        let wsAgent = agentWorkspaceId.map(store.agentState)
        let approval = wsAgent?.approval
        let blocked = agent?.status == .blocked
        let working = agent?.status == .working || wsAgent?.status == .working || wsAgent?.status == .starting
        ScrollViewReader { proxy in
            ScrollView {
                // Lazy, rows straight in the stack (no wrapper view around them): only the rows on screen are built
                // and laid out. The Workspace agent's thread runs to hundreds of reports, tool cards and UI blocks.
                LazyVStack(alignment: .leading, spacing: style.rowSpacing) {
                    if window.hiddenCount(of: messages.count) > 0 {
                        EarlierInWindowRow(hidden: window.hiddenCount(of: messages.count)) {
                            // Only once you've scrolled up: the row can be built while the chat is still landing on
                            // its end, and a page loading then would move the end it is landing on.
                            if !bottom.following { window.loadEarlier() }
                        }
                    } else if store.hasOlder(paneId) {
                        OlderMessagesRow(paneId: paneId)
                    }
                    if messages.isEmpty, let ws = agentWorkspaceId {
                        WorkspaceAgentEmptyChat(workspaceId: ws, paneId: paneId, compact: style == .compact)
                    } else if messages.isEmpty {
                        NoTranscriptView(paneId: paneId, agent: agent, cloudLink: orchestrator?.session?.cloud?.link)
                    }
                    let items = self.items
                    let lastWork = items.last { if case .work = $0 { return true } else { return false } }?.id
                    ForEach(items) { item in
                        TranscriptRow(item: item, orchestratorId: orchestrator?.id, workspaceId: orchestrator?.workspaceId,
                                      paneId: paneId,
                                      live: working && item.id == lastWork && items.last?.id == item.id,
                                      open: working && item.id == lastWork)
                            // Aqua redesign: a row that is inserted fades up (`ChatMotion.row`). The transition only
                            // runs inside the one animated transaction below (the newest row's id changing); a
                            // streaming token, a scroll, or a row the lazy stack builds while scrolling is not one.
                            // (Later: the fade is the row's own, `FreshRow`, not a transition. Animating the stack
                            // on a new row animated its height too, and the scroll to the end ran against the old
                            // height: the chat stopped a row short of its newest message, ChatSubmitScrollTests.)
                            .freshRow(settledLast != nil && item.id == items.last?.id && item.id != settledLast)
                    }
                    if let ws = agentWorkspaceId, let wsAgent {
                        AgentActivityRow(workspaceId: ws, state: wsAgent)
                    }
                    if let ws = agentWorkspaceId, let approval {
                        AgentApprovalCard(workspaceId: ws, approval: approval)
                            .motionTransition(Motion.item)
                    }
                    ForEach(trailingCards, id: \.self) { card in ChatCardView(card: card).motionTransition(Motion.item) }
                    // A prompt the plugin's hooks hold open answers without the screen; else the screen-read card.
                    if let pending = store.pendingPrompt(paneId: paneId) {
                        PendingPromptBlock(prompt: pending, agentName: orchestrator.map { $0.isWorkspaceAgent ? "The Workspace agent" : $0.displayName } ?? "The agent")
                            .motionTransition(Motion.item)
                    } else if blocked {
                        PromptCard(paneId: paneId, agentName: orchestrator.map { $0.isWorkspaceAgent ? "The Workspace agent" : $0.displayName } ?? "The agent")
                            .motionTransition(Motion.item)
                    }
                    // Data in a `ForEach`, even though it is one fixed row: `scrollTo` can realize the
                    // marker while it is still unbuilt by the lazy stack. A stray view after the message rows cannot be.
                    ForEach(["chat-bottom"], id: \.self) { id in
                        Color.clear.frame(height: 1).id(id)
                            .marksScrollBottom($bottom)
                    }
                }
                .padding(.top, style.verticalPadding)
                .frame(maxWidth: maxWidth, alignment: .leading)
                .padding(.horizontal, horizontalPadding)
                .padding(.trailing, scrollGutter)
                .padding(.bottom, style.verticalPadding)
                .frame(maxWidth: .infinity, alignment: .leading)
                // Aqua redesign, motion. Each of these values changes on a discrete event, never per streamed token (a
                // streaming reply keeps its message id, and its text is not read here), so the thread is laid out
                // with an animation only then: a new newest row, a question or approval appearing or being answered,
                // a trailing card coming or going. Nothing here holds a scroll position (ChatScrollAnchorTests).
                // (Not `items.last?.id`: see `FreshRow`. The stack's height must not animate when a row is added.)
                .motion(value: store.pendingPrompt(paneId: paneId)?.id)
                .motion(value: blocked)
                .motion(value: approval?.id)
                .motion(value: trailingCards)
            }
            .scrollIndicators(.automatic)
            // Opens at the newest message; an older page loading above keeps the rows you're reading in place.
            .opensAtBottom()
            .measuresScrollViewport($bottom)
            // While following, a streaming reply growing the content keeps the end in view; scrolled up, nothing
            // moves (ScrollBottom.swift).
            .followsScrollBottom($bottom) { proxy.scrollTo("chat-bottom", anchor: .bottom) }
            // A mouse wheel over the chat is a scroll by hand even when the scroll view reports no phase for it.
            .reportsWheelScrolls($bottom)
            // Keep scrolled text inside the chat: without this it draws up over the header line and down behind the composer.
            .clipped()
            // Open at the newest message, and follow new ones and a new question.
            .onAppear { proxy.scrollTo("chat-bottom", anchor: .bottom) }
            // Opened: rows that arrive from now on fade in (`settledLast`). After the body that inserted the newest
            // row, it has started its fade; later rows are compared to it.
            .onAppear { DispatchQueue.main.async { settledLast = items.last?.id ?? "" } }
            .onChange(of: items.last?.id) { _, now in if settledLast != nil { settledLast = now ?? "" } }
            // A new message follows you down only when you're at the bottom (or it's your own); scrolled up, it's
            // counted on the ↓ button instead of pulling you away from what you're reading.
            // "At the bottom" is `bottom.following`: off from your first scroll up, even a few points; your own
            // message turns it back on.
            .onChange(of: messages.last?.id) {
                // Your own: not a turn Shephrd wrote (a report, reminder, compaction summary: SystemChips.swift),
                // which is a `user` line too but must not pull you down.
                if let last = messages.last, last.role == .user, last.folded == nil {
                    jumpToBottom(proxy)
                } else if bottom.following, bottom.atBottom(slack: 120) {
                    // Following: the end stays in view.
                    jumpToBottom(proxy)
                }
            }
            // Scrolled up: a round ↓ at the bottom right of the transcript with the count of new messages.
            .overlay(alignment: .bottomTrailing) {
                if !bottom.following {
                    JumpToBottomButton(newCount: countWhenLeft.map { n in messages.dropFirst(n).filter { $0.role != .user }.count } ?? 0) {
                        jumpToBottom(proxy)
                    }
                    .padding(.trailing, 16 + scrollGutter).padding(.bottom, 14)
                }
            }
            .motion(Motion.quick, value: bottom.following)
            .onChange(of: bottom.following) { _, now in
                countWhenLeft = now ? nil : messages.count
            }
            // A page prepended above (the window widening, an older page from the server) while you read: put the row
            // that was first back at the top once, instead of holding an id through every layout pass.
            .onChange(of: items.first?.id) { old, new in
                guard let old, old != new, !bottom.following else { return }
                DispatchQueue.main.async { proxy.scrollTo(old, anchor: .top) }
            }
            // A new question at the end: shown when you're following; scrolled up, the ↓ button takes you there.
            .onChange(of: blocked) { if bottom.following { jumpToBottom(proxy) } }
            .onChange(of: approval?.id) { if bottom.following { jumpToBottom(proxy) } }
            // A chat card's "Show in chat": scroll to its message (ChatCardViews.swift).
            .onChange(of: store.chatFocus[paneId]) { _, focus in
                guard let focus, let id = revealFocus(focus) else { return }
                bottom.stopFollowing()
                DispatchQueue.main.async { withAnimation { proxy.scrollTo(id, anchor: .center) } }
            }
            .onAppear {
                // Opened by "Show in chat": land on the message, not the bottom.
                guard let focus = store.chatFocus[paneId], let id = revealFocus(focus) else { return }
                bottom.stopFollowing()
                DispatchQueue.main.async { proxy.scrollTo(id, anchor: .center) }
            }
        }
    }
}

/// The top of a windowed chat (`ChatWindow`): messages already loaded but not rendered. Reaching it renders a page more.
struct EarlierInWindowRow: View {
    var hidden: Int
    var load: () -> Void

    var body: some View {
        Text("\(hidden) earlier messages")
            .font(Theme.font(12)).foregroundStyle(Theme.text)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 6)
            .onAppear(perform: load)
    }
}

/// The top of a chat with older messages on the server: loads the page before when it scrolls into view.
struct OlderMessagesRow: View {
    @Environment(AppStore.self) private var store
    var paneId: String

    var body: some View {
        HStack(spacing: 8) {
            Spinner(size: 11, color: Theme.text)
            Text("Loading earlier messages…").font(Theme.font(12)).foregroundStyle(Theme.text)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 6)
        .onAppear { Task { await store.loadOlder(paneId: paneId) } }
        // A page that ends still on screen (short pages) asks for the next one.
        .onChange(of: store.transcriptPages[paneId]?.cursor) { Task { await store.loadOlder(paneId: paneId) } }
    }
}

// MARK: - Workspace agent

/// The empty Workspace agent chat: no start button; the first message starts it.
struct WorkspaceAgentEmptyChat: View {
    @Environment(AppStore.self) private var store
    var workspaceId: String
    var paneId: String
    /// The side panel's chat: less room above and a smaller title.
    var compact = false

    private var suggestions: [String] {
        workspaceId == Supervisor.id ? ["What's in flight?", "What needs me?", "Open: "] : ["What's in flight?", "What needs me?", "Start: "]
    }

    var body: some View {
        let isSupervisor = workspaceId == Supervisor.id
        let name = isSupervisor ? "your Workspaces" : store.workspaces.first { $0.id == workspaceId }?.displayName ?? "this Workspace"
        // Aqua redesign: set at the thread's leading edge like everything else in it, a large tight title and one
        // sentence, the suggestions as hairline capsules. It was a centered column under a bot tile (the tile is gone).
        VStack(alignment: .leading, spacing: 10) {
            Text("Ask for anything in \(name)").font(Theme.font(compact ? 20 : 30, .bold)).tracking(compact ? -0.5 : -1.1)
                .foregroundStyle(Theme.textStrong)
                .fixedSize(horizontal: false, vertical: true)
            Text(isSupervisor ? "It sees every Workspace, opens or clones repos, and instructs the Workspace agents."
                              : "It routes each request to a session, or starts one in its own worktree.")
                .font(Theme.font(compact ? 13.5 : 15)).foregroundStyle(Theme.text)
                .fixedSize(horizontal: false, vertical: true)
            FlowRow(spacing: 6) {
                ForEach(suggestions, id: \.self) { s in
                    Button(s.hasSuffix(": ") ? s + "…" : s) { store.composerPrefill[paneId] = s }
                        .buttonStyle(ChatButtonStyle(kind: .outline, size: 13))
                }
            }
            .padding(.top, 8)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.top, compact ? 24 : 48)
    }
}

/// "Working…" with Stop while the agent runs; its error when it failed. "· N queued" opens the list of what is queued.
struct AgentActivityRow: View {
    @Environment(AppStore.self) private var store
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var workspaceId: String
    var state: WorkspaceAgentState
    @State private var open: Bool

    init(workspaceId: String, state: WorkspaceAgentState, open: Bool = false) {
        self.workspaceId = workspaceId
        self.state = state
        _open = State(initialValue: open)
    }

    var body: some View {
        switch state.status {
        case .working, .starting:
            let queue = state.queue ?? []
            let q = state.queued ?? 0
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    Spinner(size: 11, color: Theme.text)
                    Text(state.status == .starting ? "Starting…" : "Working…").font(Theme.font(13)).foregroundStyle(Theme.text)
                        .contentTransition(.opacity)
                    if q > 0 {
                        QueuedToggle(count: q, expandable: !queue.isEmpty, open: open) {
                            withAnimation(reduceMotion ? nil : Motion.quick) { open.toggle() }
                        }
                    }
                    Button { store.interruptAgent(workspaceId: workspaceId) } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "stop.fill").font(.system(size: 8))
                            Text("Stop").font(Theme.font(12, .medium))
                        }
                    }
                    .buttonStyle(ChatButtonStyle(kind: .outline, size: 12, horizontal: 10, vertical: 3))
                    .help("Interrupt the Workspace agent")
                }
                if open, !queue.isEmpty {
                    QueuedInputsList(queue: queue, total: q)
                        .transition(reduceMotion ? .identity : .opacity.combined(with: .offset(y: -4)))
                }
            }
            // The queue drained while the list was open: it starts closed the next time.
            .onChange(of: q) { _, now in if now == 0 { open = false } }
            .motionTransition(Motion.item)
        case .error:
            HStack(spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 11)).foregroundStyle(Theme.destructive)
                Text(state.error ?? "The Workspace agent stopped with an error.").font(Theme.font(12.5)).foregroundStyle(Theme.text)
            }
            .motionTransition(Motion.item)
        default:
            EmptyView()
        }
    }
}

/// The Workspace agent's own question (an approval): question, detail in a mono block, one button per option.
struct AgentApprovalCard: View {
    @Environment(AppStore.self) private var store
    var workspaceId: String
    var approval: AgentApproval

    var body: some View {
        let sending = store.answeringApproval.contains(approval.id)
        // Aqua redesign: it waits on you, so it is an aqua block (the mocks' `.ask`); it was a grey card with an amber edge.
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Text("The Workspace agent is waiting on you").font(Theme.font(12, .semibold)).foregroundStyle(Theme.onFieldMuted)
                Spacer()
                if sending { Spinner(size: 11, color: Theme.onField).motionTransition(Motion.overlay) }
            }
            Text(approval.question).font(Theme.font(18, .bold)).tracking(-0.36).foregroundStyle(Theme.onField)
                .fixedSize(horizontal: false, vertical: true)
            if let d = approval.detail, !d.isEmpty {
                Text(d).font(Theme.mono(11.5)).foregroundStyle(Theme.onField).textSelection(.enabled)
                    .padding(.horizontal, 12).padding(.vertical, 10).frame(maxWidth: .infinity, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: 12).strokeBorder(Theme.onFieldLine))
            }
            VStack(alignment: .leading, spacing: 6) {
                ForEach(approval.options, id: \.key) { opt in
                    ApprovalOptionButton(label: opt.label, detail: opt.description) {
                        store.answerApproval(workspaceId: workspaceId, approvalId: approval.id, key: opt.key)
                    }
                    .disabled(sending)
                }
            }
        }
        .frame(maxWidth: 620, alignment: .leading)
        .askBlock()
        .opacity(sending ? 0.7 : 1)
        .motion(Motion.quick, value: sending)
    }
}

/// One option of an `AgentApprovalCard`: label and description in a hairline box on the aqua block.
private struct ApprovalOptionButton: View {
    var label: String
    var detail: String?
    var action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 2) {
                Text(label).font(Theme.font(13.5, .medium)).foregroundStyle(Theme.onField)
                if let detail { Text(detail).font(Theme.font(12)).foregroundStyle(Theme.onFieldMuted) }
            }
            .padding(.horizontal, 14).padding(.vertical, 9)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 12).fill(hover ? Theme.onFieldLine : .clear))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Theme.onFieldLine))
            .contentShape(RoundedRectangle(cornerRadius: 12))
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .motion(Motion.quick, value: hover)
    }
}

/// "Replying to <title>  ×" above the composer.
/// "Replying to <author>" over a one-line quote of the message or card, and × to cancel.
struct ReplyBar: View {
    @Environment(AppStore.self) private var store
    var paneId: String
    var draft: ReplyDraft

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "arrowshape.turn.up.left").font(.system(size: 10.5)).foregroundStyle(Theme.text)
            VStack(alignment: .leading, spacing: 1) {
                Text("Replying to \(draft.author)").font(Theme.font(11.5, .medium)).foregroundStyle(Theme.text)
                Text(draft.ref.quote).font(Theme.font(12.5)).foregroundStyle(Theme.textStrong).lineLimit(1).truncationMode(.tail)
            }
            Spacer()
            Button { store.replyDrafts[paneId] = nil } label: {
                Image(systemName: "xmark").font(.system(size: 9, weight: .bold)).foregroundStyle(Theme.text)
                    .frame(width: 18, height: 18).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help("Cancel the reply")
            .accessibilityLabel("Cancel the reply")
            .keyboardShortcut(.cancelAction)
        }
        // Aqua redesign: the sidebar's ground (it was tinted in the accent).
        .padding(.leading, 16).padding(.trailing, 10).padding(.vertical, 8)
        .chatWell(radius: 14)
    }
}

// MARK: - Chips and cards

// The PR under a message is `PRCard` (PRCard.swift).

// MARK: - Cards

struct ChatCardView: View {
    @Environment(AppStore.self) private var store
    var card: ChatCard

    var body: some View {
        Group {
            switch card {
            case .waiting(let id):
                if let o = store.orchestrator(id) { WaitingCard(orchestrator: o) }
            case .prd(let title, let id, let summary, let branch, let url, let prompt):
                HStack(spacing: 14) {
                    Image(systemName: "doc.text").font(.system(size: 13)).foregroundStyle(Theme.icon)
                        .frame(width: 30, height: 30)
                        .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(Theme.canvas))
                    VStack(alignment: .leading, spacing: 3) {
                        Text(title).font(Theme.font(15, .semibold)).tracking(-0.15).foregroundStyle(Theme.textStrong)
                        Text("\(id) · \(summary) · \(branch)").font(Theme.mono(12)).foregroundStyle(Theme.text)
                    }
                    Spacer()
                    Button("Read PRD") { if let url, let u = URL(string: url) { NSWorkspace.shared.open(u) } }
                        .buttonStyle(ChatButtonStyle(kind: .outline))
                    // Click starts it on the configured primary harness; the arrow picks another.
                    Menu {
                        ForEach(TabAgentKind.allCases, id: \.self) { kind in
                            Button("Start on \(kind.displayName)") {
                                if let ws = store.selectedWorkspace { store.startProject(in: ws, prompt: prompt, kind: kind) }
                            }
                        }
                    } label: {
                        Text("Start project")
                    } primaryAction: {
                        if let ws = store.selectedWorkspace { store.startProject(in: ws, prompt: prompt) }
                    }
                    .menuStyle(.borderlessButton)
                    .fixedSize()
                    .buttonStyle(PrimaryButtonStyle())
                }
                .padding(.horizontal, 18).padding(.vertical, 16)
                .cardBackground()
            case .todo(let title, let note):
                HStack(spacing: 10) {
                    Image(systemName: "checkmark.circle").font(.system(size: 12)).foregroundStyle(Theme.icon)
                    Text(title).font(Theme.font(12.5, .medium)).foregroundStyle(Theme.textStrong)
                    Spacer()
                    Text(note).font(Theme.font(12.5)).foregroundStyle(Theme.text)
                }
                .padding(.horizontal, 14).padding(.vertical, 10)
                .chatWell()
            }
        }
        .frame(maxWidth: 620, alignment: .leading)
    }
}

/// "Coinbase schema fix · waiting 18m" with the blocked agent's options as quick answers, and "Ask its agent".
struct WaitingCard: View {
    @Environment(AppStore.self) private var store
    var orchestrator: Orchestrator

    var body: some View {
        let pane = orchestrator.leadPaneId
        let prompt = store.prompts[pane]
        // Aqua redesign: a Project that waits on you is an aqua block (the mocks' `.ask`): its name as the title, the
        // first option as the one that answers, the rest and "Ask its agent" quiet.
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                Text("waiting \(Fmt.duration(since: orchestrator.lastActivityAt))").font(Theme.font(12, .semibold)).foregroundStyle(Theme.onFieldMuted)
                Text(orchestrator.displayName).font(Theme.font(18, .bold)).tracking(-0.36).foregroundStyle(Theme.onField)
            }
            FlowRow(spacing: 6) {
                if let options = prompt?.parsed?.options {
                    ForEach(Array(options.enumerated()), id: \.offset) { i, opt in
                        Button(opt.label) { store.answerPrompt(paneId: pane, optionIndex: i) }
                            .buttonStyle(ChatButtonStyle(kind: i == 0 ? .onFieldPrimary : .onFieldQuiet))
                            .disabled(store.answering.contains(pane))
                            .help(opt.description ?? opt.label)
                    }
                    if store.answering.contains(pane) { Spinner(size: 11, color: Theme.onField) }
                } else if case .parsing = prompt {
                    HStack(spacing: 6) {
                        Spinner(size: 11, color: Theme.onField)
                        Text("Reading its screen…").font(Theme.font(12)).foregroundStyle(Theme.onFieldMuted)
                    }
                    .padding(.vertical, 7)
                }
                Button("Ask its agent") { store.jump(to: orchestrator.id) }
                    .buttonStyle(ChatButtonStyle(kind: .onFieldQuiet))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .askBlock()
    }
}

extension View {
    func cardBackground() -> some View {
        // Aqua redesign: paper, a hairline, radius 18 (it was a faint grey fill at radius 8).
        background(RoundedRectangle(cornerRadius: Theme.radiusCard).fill(Theme.page))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusCard).strokeBorder(Theme.line))
    }
}

private extension View {
    /// Opens the chat at its end, and a short chat sits at the bottom. On macOS 15 and later only for the first offset
    /// and the alignment, not for size changes: a bottom anchor for size changes kept the distance to the end as a reply
    /// streamed in, so the text you had scrolled up to read slid away under you (measured: +187pt in one update, 15pt
    /// above the end). Following the end is `followsScrollBottom`'s job, and only while you're following.
    @ViewBuilder func opensAtBottom() -> some View {
        if #available(macOS 15, *) {
            defaultScrollAnchor(.bottom, for: .initialOffset).defaultScrollAnchor(.bottom, for: .alignment)
        } else {
            defaultScrollAnchor(.bottom)
        }
    }
}

private extension View {
    /// Mouse-wheel and trackpad scrolls over this view, reported to `ScrollBottomState.userScrolled`: a wheel up pauses
    /// following at once. A local event monitor, so the scroll view still gets every event.
    func reportsWheelScrolls(_ state: Binding<ScrollBottomState>) -> some View {
        modifier(WheelScrollReporter(state: state))
    }
}

private struct WheelScrollReporter: ViewModifier {
    @Binding var state: ScrollBottomState
    @State private var hovering = false
    @State private var monitor: Any?

    func body(content: Content) -> some View {
        content
            .onHover { hovering = $0 }
            .onAppear {
                guard monitor == nil else { return }
                monitor = NSEvent.addLocalMonitorForEvents(matching: .scrollWheel) { event in
                    // Positive is toward the top (older messages), whichever way "natural scrolling" is set.
                    if hovering, abs(event.scrollingDeltaY) > 0.5 { state.userScrolled(up: event.scrollingDeltaY > 0) }
                    return event
                }
            }
            .onDisappear {
                if let monitor { NSEvent.removeMonitor(monitor) }
                monitor = nil
            }
    }
}
/// The last `ChatItem.build` of a thread, reused while the thread is the same (`==` is a pointer check for the same
/// storage, so asking again costs nothing).
@MainActor
final class ChatItemsCache {
    private var messages: [ChatMessage] = []
    private var built: [ChatItem] = []
    private var valid = false

    func items(for thread: [ChatMessage]) -> [ChatItem] {
        if valid, thread == messages { return built }
        messages = thread
        built = ChatItem.build(thread)
        valid = true
        return built
    }
}

/// The chat's own motion, built on `Motion` (Aqua redesign).
enum ChatMotion {
    /// A transcript row entering: fades up 6 pt. Only its insertion moves; it leaves with a plain fade.
    static let row = AnyTransition.asymmetric(insertion: .opacity.combined(with: .offset(y: 6)), removal: .opacity)
}

/// A transcript row that fades up once when it is inserted as the newest (`fresh` at the moment it is built), and
/// never again: not while its text streams in, not when the lazy stack rebuilds it on scrolling back (by then
/// `fresh` is false). Opacity and offset only, so the thread's height never animates. With Reduce Motion it only fades.
/// The same modifier as the phone's (`mobile/Sources/ChatView.swift`).
private struct FreshRow: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var settled: Bool

    init(fresh: Bool) { _settled = State(initialValue: !fresh) }

    func body(content: Content) -> some View {
        content
            .opacity(settled ? 1 : 0)
            .offset(y: settled || reduceMotion ? 0 : 6)
            .onAppear {
                guard !settled else { return }
                withAnimation(reduceMotion ? Motion.reduced : Motion.standard) { settled = true }
            }
    }
}

private extension View {
    func freshRow(_ fresh: Bool) -> some View { modifier(FreshRow(fresh: fresh)) }
}
