import ImageIO
import SwiftUI

// The chat thread as ovis draws it: text turns, with every run of tool calls between two texts folded into one
// "Worked for 2m 14s · 9 steps" block.

/// A run of tool calls between two text turns.
struct WorkBlock: Hashable, Identifiable {
    var id: String
    var steps: [ToolCall]
    /// ms epoch of the first and last message in the run.
    var start: Double
    var end: Double

    var pending: Bool { steps.contains { $0.state == .pending } }
    var errors: Int { steps.filter { $0.state == .error }.count }
}

enum ChatItem: Hashable, Identifiable {
    case text(ChatMessage)
    case work(WorkBlock)
    /// Shephrd's own turns (SystemChips.swift): `[report]`s (consecutive ones in one chip), a `[reminder]` that fired,
    /// a context compaction's summary, a `[shephrd]` prompt. A small centered chip, never your bubble.
    case chip(SystemChip)
    /// One of the Workspace agent's own Session tools (`mcp__shephrd__spawn_session`, …), shown as a chip.
    case session(id: String, call: ToolCall, ts: Double)
    /// Messages between agents, in a row (Models/Relay.swift): another agent's message to this chat's agent
    /// (`ChatMessage.relayed`), or one this chat's agent sent (`send_to_session`, `message_project`). Each is one quiet
    /// centered line, collapsed (`RelayGroupView`), never your bubble; relays in a row share the item and stack tight.
    case relays(id: String, entries: [RelayEntry])
    /// Images a tool returned (a Read of a .png, a screenshot tool), drawn inline right after the block of steps that
    /// produced them: a closed block would hide them.
    case toolMedia(id: String, media: [ChatMedia], ts: Double)

    var id: String {
        switch self {
        case .text(let m): return m.id
        case .chip(let c): return c.id
        case .work(let b): return b.id
        case .session(let id, _, _): return id
        case .toolMedia(let id, _, _): return id
        case .relays(let id, _): return id
        }
    }

    /// The Workspace agent's Session tools that become chips; `list_sessions` / `recall` stay as muted rows in blocks.
    static let sessionTools: Set<String> = ["spawn_session", "send_to_session", "read_session", "close_session", "reopen_session"]

    static func shephrdTool(_ t: ToolCall) -> String? {
        t.name.hasPrefix("mcp__shephrd__") ? String(t.name.dropFirst("mcp__shephrd__".count)) : nil
    }

    /// Splits messages into text turns and work blocks. Tools on an assistant message follow its text (Claude writes,
    /// then calls tools); `tool` messages join the open block; a user, system or text turn closes it.
    static func build(_ messages: [ChatMessage]) -> [ChatItem] {
        var items: [ChatItem] = []
        var block: WorkBlock?

        /// Closes the open block. `next` is the turn that follows it: tool results land before it, so the work ran
        /// until then (a block is often a single tool message whose own ts is when the call was made).
        func flush(next: ChatMessage? = nil) {
            if var b = block, !b.steps.isEmpty {
                if let next, next.ts > b.end, next.ts - b.start < 6 * 3600 * 1000 { b.end = next.ts }
                items.append(.work(b))
            }
            block = nil
        }
        /// A relay joins the relays right before it, else starts a group of its own.
        func relay(_ e: RelayEntry) {
            if case .relays(let id, let entries)? = items.last {
                items[items.count - 1] = .relays(id: id, entries: entries + [e])
            } else {
                items.append(.relays(id: e.id, entries: [e]))
            }
        }
        func add(_ tools: [ToolCall], from m: ChatMessage) {
            for (i, t) in tools.enumerated() {
                if let sent = SentRelay.of(t) {
                    // The message it sent, as a notice line (RelayViews.swift), between the blocks around it.
                    flush(next: m)
                    relay(.sent(id: "relay-\(m.id)-\(i)", call: t, sent: sent, ts: m.ts))
                    continue
                }
                if let name = shephrdTool(t), sessionTools.contains(name) {
                    // A Session chip stands on its own line, between the blocks around it.
                    flush(next: m)
                    items.append(.session(id: "session-\(m.id)-\(i)", call: t, ts: m.ts))
                    continue
                }
                if block == nil { block = WorkBlock(id: "work-\(m.id)-\(i)", steps: [], start: m.ts, end: m.ts) }
                block!.steps.append(t)
                block!.end = max(block!.end, m.ts)
                if !t.media.isEmpty {
                    flush(next: m)
                    items.append(.toolMedia(id: "toolmedia-\(m.id)-\(i)", media: t.media, ts: m.ts))
                }
            }
        }

        for m in messages {
            let tools = m.tools ?? []
            switch m.role {
            case .tool:
                add(tools, from: m)
            case .assistant, .unknown:
                let hasText = !m.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                // A message that asked a decision always shows, for its buttons, even when it is only the tool call.
                if hasText || m.prUrl != nil || m.decision != nil || !(m.reasoning ?? "").isEmpty {
                    flush(next: m)
                    var textOnly = m
                    textOnly.tools = nil
                    items.append(.text(textOnly))
                }
                add(tools, from: m)
            // Another agent's message (the server's `relay`, or its tag): its own block, never your bubble.
            case .user where m.relayed != nil:
                flush(next: m)
                if let r = m.relayed { relay(.received(m, r)) }
            // Shephrd's own turns, by the server's `notice` (or their tag, `ChatMessage.folded`): a chip, and a report
            // right after a reports chip joins it ("📥 3 updates read").
            case .user where m.folded != nil:
                flush(next: m)
                guard let chip = SystemChip(m) else { break }
                if case .chip(let last)? = items.last, let merged = last.merging(chip) {
                    items[items.count - 1] = .chip(merged)
                } else {
                    items.append(.chip(chip))
                }
            case .user, .system:
                flush(next: m)
                items.append(.text(m))
            }
        }
        flush()
        return items
    }
}

/// The thread, without scrolling (ChatView wraps it in a ScrollView; `--render-chat` renders it straight to PNG).
/// Equatable on what it draws: an Orchestrator's Verdict or activity time changing doesn't rebuild the thread.
struct TranscriptView: View, Equatable {
    @Environment(AppStore.self) private var store
    var messages: [ChatMessage]
    var orchestrator: Orchestrator?
    /// The agent is working: the newest work block opens and shows a live spinner.
    var working = false
    var spacing: CGFloat = 22

    nonisolated static func == (a: TranscriptView, b: TranscriptView) -> Bool {
        a.messages == b.messages && a.orchestrator?.id == b.orchestrator?.id && a.orchestrator?.workspaceId == b.orchestrator?.workspaceId
            && a.working == b.working && a.spacing == b.spacing
    }

    var body: some View {
        let items = ChatItem.build(messages)
        let openWork = ChatItem.openWork(items, working: working)
        VStack(alignment: .leading, spacing: spacing) {
            ForEach(items) { item in
                TranscriptRow(item: item, orchestratorId: orchestrator?.id, workspaceId: orchestrator?.workspaceId,
                              live: item.id == openWork && items.last?.id == item.id,
                              open: item.id == openWork)
            }
        }
    }
}

/// One item of a thread. Shared by `TranscriptView` and `ChatView`'s lazy stack, which puts these straight into its
/// `LazyVStack` so only the rows on screen are built.
struct TranscriptRow: View {
    var item: ChatItem
    var orchestratorId: String?
    var workspaceId: String?
    /// The chat's pane: where a decision's buttons send the pick. Nil (a rendered snapshot): the buttons don't send.
    /// Also what Reply needs (ReplyViews.swift): nil off screen and in the Subagents sheet, where there is no Reply.
    var paneId: String? = nil
    /// A work block: the newest while the agent works (live spinner) / opened by default.
    var live = false
    var open = false

    var body: some View {
        switch item {
        case .text(let m) where m.isLocal:
            // Yours, not back in the chat yet: one that never came back says so, with Retry and Dismiss.
            VStack(alignment: .trailing, spacing: 6) {
                MessageView(message: m, orchestratorId: orchestratorId, workspaceId: workspaceId, paneId: paneId)
                    .equatable()
                PendingChipsRow(messageId: m.id)
                if let paneId { PendingFailedRow(messageId: m.id, paneId: paneId) }
            }
            .frame(maxWidth: .infinity, alignment: .trailing)
        case .text(let m):
            MessageView(message: m, orchestratorId: orchestratorId, workspaceId: workspaceId, paneId: paneId)
                .equatable()
        case .work(let b):
            WorkBlockView(block: b, live: live, defaultOpen: open)
        case .chip(let c):
            SystemChipView(chip: c)
        case .session(_, let call, _):
            SessionChip(call: call)
        case .relays(_, let entries):
            RelayGroupView(entries: entries)
        case .toolMedia(_, let media, _):
            MediaGroupView(items: media, siblings: media)
        }
    }
}

// MARK: - Messages

/// "You · 5m ago", kept current by the store's `minuteTick`: `MessageView` redraws only when its message changes. One
/// shared tick, not a `TimelineView` per message: every frame of any animation on screen walks each time-driven view.
struct AgoText: View {
    @Environment(AppStore.self) private var store
    var prefix: String
    var ts: Double

    var body: some View {
        let _ = store.minuteTick
        Text(prefix + Fmt.ago(ts))
    }
}

/// Equatable on what it draws from (the message and two ids), so a thread redraws only the messages that changed. It
/// takes ids, not the Orchestrator: that changes with every Verdict and activity time, and would redraw every message.
struct MessageView: View, Equatable {
    @Environment(AppStore.self) private var store
    var message: ChatMessage
    var orchestratorId: String?
    var workspaceId: String?
    /// The chat it is in: set, the message has Reply (hover button and context menu, ReplyViews.swift).
    var paneId: String? = nil
    @State private var hover = false
    @Environment(\.replyHoverPreview) private var hoverPreview
    private var hovered: Bool { hover || hoverPreview }

    nonisolated static func == (a: MessageView, b: MessageView) -> Bool {
        a.message == b.message && a.orchestratorId == b.orchestratorId && a.workspaceId == b.workspaceId && a.paneId == b.paneId
    }

    /// Reply needs a chat, and a message the server knows (not one still waiting for its echo).
    private var canReply: Bool {
        paneId != nil && !message.isLocal && (message.role == .user || message.role == .assistant)
    }

    private func reply() {
        guard let paneId else { return }
        store.startReply(to: message, in: paneId, author: store.replyAuthor(message, orchestratorId: orchestratorId, paneId: paneId))
    }

    var body: some View {
        content
            .environment(\.replyAction, canReply ? reply : nil)
            .onHover { inside in if canReply { hover = inside } }
            .contextMenu {
                if canReply {
                    Button { reply() } label: { Label("Reply", systemImage: "arrowshape.turn.up.left") }
                }
            }
    }

    /// Canvas chips we can't name (the message is from an earlier run, or another device): "Canvas data".
    private static func generic(_ n: Int) -> [ComposerChip] {
        (0..<n).map { ComposerChip(chip: CanvasChip(canvasId: "?\($0)", version: 0, nodeIds: []), canvasName: n == 1 ? "Canvas attached" : "Canvas \($0 + 1) attached") }
    }

    @ViewBuilder private var content: some View {
        switch message.role {
        case .user:
            // Pasted image paths show as previews, not as long paths. Images and videos the message names are drawn
            // under the bubble (ChatMediaViews.swift), and the bubble keeps the words.
            // Uploaded attachments (the server paths the composer appended) leave the words and show as thumbnails and file chips
            // under the bubble (SentAttachmentViews.swift); the stored message keeps the paths for the agent.
            let chipSplit = SentChips.split(message.text)
            let sent = SentAttachments.split(chipSplit.text)
            let segments = MediaText.segments(sent.text, remote: store.isRemote)
            let media = segments.flatMap { s -> [ChatMedia] in if case .media(let m) = s { return m } else { return [] } }
            let rawText = segments.compactMap { s -> String? in
                if case .text(let t) = s { return ChatMediaParser.removingBare(t, media) } else { return nil }
            }
            .filter { !$0.isEmpty }.joined(separator: "\n\n")
            let text = rawText
            // A decision's button you pressed: "↩︎ <choice>", compact, with the question on hover (SystemChips.swift).
            let pick = message.replyTo?.pickLabel(text)
            VStack(alignment: .trailing, spacing: 6) {
                if let r = message.replyTo, pick == nil { ReplyQuoteView(ref: r, paneId: paneId) }
                if pick != nil, let r = message.replyTo, r.contextLine != nil {
                    // What the pick answers (the card's question), above the pill: tap to find it.
                    ReplyQuoteView(ref: r, paneId: paneId, plain: true)
                }
                if let pick {
                    Text(pick).font(Theme.font(13, .medium)).foregroundStyle(Theme.onInk)
                        .padding(.horizontal, 14).padding(.vertical, 7)
                        .background(Capsule().fill(Theme.ink))
                        .overlay(alignment: .bottomLeading) {
                            if let ack = message.ack { AckBadge(ack: ack).offset(x: -10, y: 9) }
                        }
                        .help(message.replyTo.map { "Re: \($0.quote)" } ?? "")
                } else if !text.isEmpty {
                    HStack(spacing: 12) {
                        if canReply { ReplyHoverButton(visible: hovered, action: reply) }
                        // Aqua redesign: your bubble is ink with paper text (the mocks' `.you span`), its tail corner tight.
                        MarkdownText(text: text, color: Theme.onInk, onInk: true)
                            .padding(.horizontal, 16).padding(.vertical, 9)
                            .background(UserBubbleShape().fill(Theme.ink))
                            // The Workspace agent's reaction (AckViews.swift), like a reaction on a chat bubble.
                            .overlay(alignment: .bottomLeading) {
                                if let ack = message.ack { AckBadge(ack: ack).offset(x: -10, y: 9) }
                            }
                            .frame(maxWidth: 460, alignment: .trailing)
                    }
                }
                if !media.isEmpty {
                    MediaGroupView(items: media, siblings: media.filter { $0.kind == .image })
                        .frame(maxWidth: MediaLayout.maxWidth, alignment: .trailing)
                }
                if chipSplit.count > 0 { SentChipsRow(chips: store.sentChips[message.id] ?? Self.generic(chipSplit.count)).frame(maxWidth: 460, alignment: .trailing) }
                if !sent.items.isEmpty {
                    SentAttachmentRow(items: sent.items).frame(maxWidth: 460, alignment: .trailing)
                }
                HStack(spacing: 4) {
                    AgoText(prefix: "You · ", ts: message.ts)
                    if let ack = message.ack { AckFooter(ack: ack) }
                }
                .font(Theme.font(12)).foregroundStyle(Theme.text)
                if let ack = message.ack { AckLine(ack: ack, workspaceId: workspaceId) }
            }
            .frame(maxWidth: .infinity, alignment: .trailing)
        case .tool:
            WorkBlockView(block: WorkBlock(id: "work-\(message.id)", steps: message.tools ?? [], start: message.ts, end: message.ts),
                          live: false, defaultOpen: false)
        case .system:
            Text(message.text).font(Theme.font(12)).foregroundStyle(Theme.text)
                .frame(maxWidth: .infinity, alignment: .leading)
        case .assistant, .unknown:
            VStack(alignment: .leading, spacing: 12) {
                if let thinking = message.reasoning, !thinking.isEmpty { ReasoningFold(text: thinking, streaming: message.streaming == true, id: message.id) }
                if let rich = message.rich, !rich.isEmpty {
                    RichMessageView(segments: rich)
                } else if !message.text.isEmpty {
                    // Markdown, with any images and videos it names drawn inline (ChatMediaViews.swift).
                    MediaText(text: message.text, workspaceId: workspaceId)
                }
                if message.streaming == true { StreamingCaret() }
                // Its choices, when it asked the user to decide (DecisionButtons.swift).
                if let d = message.decision, !d.choices.isEmpty {
                    DecisionButtons(decision: d, paneId: paneId ?? "", showQuestion: message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
                ForEach(prLinks, id: \.self) { url in PRCard(url: url, orchestratorId: orchestratorId) }
                ForEach(store.demoCards[message.id] ?? [], id: \.self) { card in ChatCardView(card: card) }
            }
            // A streaming reply grows token by token: never animated, so a chat pinned to its end doesn't chase it.
            .transaction(value: message.text) { $0.animation = nil }
            // Reply sits just outside the text, at the right edge of the turn.
            .overlay(alignment: .topTrailing) {
                if canReply { ReplyHoverButton(visible: hovered, action: reply).offset(x: 34, y: -3) }
            }
        }
    }

    /// `prUrl` plus any other GitHub PR links in the text, each once.
    private var prLinks: [String] {
        var out = message.prUrl.map { [$0] } ?? []
        for u in Links.prURLs(in: message.text) where !out.contains(u) { out.append(u) }
        return Array(out.prefix(4))
    }
}

/// A pasted image in a message: a thumbnail of the file on disk that opens it in its default app (Preview) on click.
/// Loaded off the main thread and downsampled, since screenshots are often 5k pixels wide.
struct ImagePreview: View {
    var path: String
    var maxHeight: CGFloat = 200
    @State private var image: NSImage?

    var body: some View {
        Button { NSWorkspace.shared.open(URL(fileURLWithPath: path)) } label: {
            Group {
                if let image {
                    Image(nsImage: image).resizable().aspectRatio(contentMode: .fit)
                } else {
                    RoundedRectangle(cornerRadius: 12).fill(Theme.canvas).frame(width: 160, height: 100)
                }
            }
            .frame(maxWidth: 440, maxHeight: maxHeight)
            .clipShape(RoundedRectangle(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line, lineWidth: 1))
        }
        .buttonStyle(.plain)
        .help((path as NSString).lastPathComponent)
        .task(id: path) { image = await Self.thumbnail(path, maxPixel: 900) }
    }

    static func thumbnail(_ path: String, maxPixel: Int) async -> NSImage? {
        await Task.detached(priority: .utility) { () -> NSImage? in
            let url = URL(fileURLWithPath: path) as CFURL
            guard let src = CGImageSourceCreateWithURL(url, nil),
                  let cg = CGImageSourceCreateThumbnailAtIndex(src, 0, [
                      kCGImageSourceCreateThumbnailFromImageAlways: true,
                      kCGImageSourceThumbnailMaxPixelSize: maxPixel,
                      kCGImageSourceCreateThumbnailWithTransform: true,
                  ] as CFDictionary)
            else { return nil }
            return NSImage(cgImage: cg, size: NSSize(width: cg.width, height: cg.height))
        }.value
    }
}

/// Text with inline markdown, plus inner links: file paths (open in the editor), bare URLs, `@project` mentions.
struct MarkdownText: View {
    @Environment(AppStore.self) private var store
    @Environment(\.chatStyle) private var chatStyle
    var text: String
    /// Nil: the thread's reading size (Aqua redesign: 16 in the main chat, 14 in the side chat; it was 14.5).
    var size: CGFloat? = nil
    var color: Color = Theme.textStrong
    /// The Workspace PR numbers resolve in (`#32` → that Workspace's PR); the selected one when nil.
    var workspaceId: String? = nil
    /// Inside your own bubble (ink fill): see `ChatTextView.onInk`.
    var onInk = false

    /// The thread's reading size for a chat style.
    /// (15 and 13.5, a step down from the redesign's 16 and 14, which the user found too large.)
    static func readingSize(_ style: ChatStyle) -> CGFloat { style == .compact ? 13.5 : 15 }

    var body: some View {
        let size = self.size ?? Self.readingSize(chatStyle)
        // The mocks' 1.55 line height at the reading size; smaller text keeps the 5 pt it has always had.
        let spacing: CGFloat = size >= 15.5 ? 6.5 : 5
        // Session and PR references become chips (ChatChips.swift); the rest is one selectable Text.
        ChipText(segments: store.chatSegments(text, workspaceId: workspaceId), size: size, color: color, lineSpacing: spacing, onInk: onInk)
            .font(Theme.font(size))
            .foregroundStyle(color)
            .lineSpacing(spacing)
            // Selection lives on ChipText's top layer (see ChipText).
            .fixedSize(horizontal: false, vertical: true)
            .tint(Theme.accent)
    }
}

/// A file path as a link: `~/code/x/routes.ts:132`, opening in the chosen editor. Plain text on a remote server (the
/// file is on that box).
struct FileLink: View {
    @Environment(AppStore.self) private var store: AppStore?
    var path: String
    var line: Int? = nil
    var size: CGFloat = 12

    var body: some View {
        Text(AttributedString(label, attributes: store?.isRemote == true ? AttributeContainer() : AttributeContainer().link(Links.file(path, line: line))))
            .font(Theme.mono(size))
            .tint(Theme.accent)
            .lineLimit(1)
            .truncationMode(.head)
            .help(path)
    }

    private var label: String {
        let home = NSHomeDirectory()
        let p = path.hasPrefix(home) ? "~" + path.dropFirst(home.count) : path
        return p + (line.map { ":\($0)" } ?? "")
    }
}

/// Your message's bubble (the mocks' `border-radius: 18px 18px 4px 18px`): round, with the bottom-right corner tight.
struct UserBubbleShape: Shape {
    var radius: CGFloat = 18
    var tail: CGFloat = 4

    func path(in rect: CGRect) -> Path {
        // A short one-line bubble is 18 pt round at most half its height.
        let r = min(radius, rect.height / 2)
        return UnevenRoundedRectangle(topLeadingRadius: r, bottomLeadingRadius: r, bottomTrailingRadius: min(tail, r), topTrailingRadius: r)
            .path(in: rect)
    }
}
