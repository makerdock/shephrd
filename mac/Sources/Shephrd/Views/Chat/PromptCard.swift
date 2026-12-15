import SwiftUI

/// A blocked agent's question, as an assistant-side card at the end of the thread: the question, one button per option
/// (with its description), and a text field when the prompt takes free text. Answers go through
/// `POST /agents/:paneId/prompt/answer` (the server moves the cursor and presses Enter); a 409 re-reads the prompt.
struct PromptCard: View {
    @Environment(AppStore.self) private var store
    var paneId: String
    var agentName: String
    @Environment(\.renderingSnapshot) private var snapshot
    @State private var text = ""

    var body: some View {
        let sending = store.answering.contains(paneId)
        // Aqua redesign: it waits on you, so the whole card is an aqua block (the mocks' `.ask`) with `onField` inks; it
        // was a grey card with an amber edge and an amber header.
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Text("\(agentName) is waiting on you").font(Theme.font(12, .semibold)).foregroundStyle(Theme.onFieldMuted)
                Spacer()
                if sending { Spinner(size: 11, color: Theme.onField).motionTransition(Motion.overlay) }
            }
            Group {
            switch store.prompts[paneId] {
            case .ready(let p?):
                if let q = p.question {
                    Text(q).font(Theme.font(18, .bold)).tracking(-0.36).foregroundStyle(Theme.onField)
                        .fixedSize(horizontal: false, vertical: true)
                }
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(Array(p.options.enumerated()), id: \.offset) { i, opt in
                        PromptCardOption(number: i + 1, label: opt.label, detail: opt.description) {
                            store.answerPrompt(paneId: paneId, optionIndex: i)
                        }
                        .disabled(sending)
                    }
                }
                if p.freeText == true {
                    HStack(spacing: 8) {
                        if snapshot {
                            Text("Or type an answer…").font(Theme.font(13.5)).foregroundStyle(Theme.onFieldMuted)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        } else {
                            TextField("", text: $text, prompt: Text("Or type an answer…").foregroundStyle(Theme.onFieldMuted))
                                .textFieldStyle(.plain).font(Theme.font(13.5)).foregroundStyle(Theme.onField)
                                .onSubmit(sendText)
                        }
                        Button("Send", action: sendText)
                            .buttonStyle(ChatButtonStyle(kind: .onFieldPrimary, size: 12, horizontal: 12, vertical: 5))
                            .disabled(sending || text.isEmpty)
                    }
                    .padding(.leading, 14).padding(.trailing, 5).padding(.vertical, 5)
                    .frame(minHeight: 36)
                    .background(Capsule().strokeBorder(Theme.onFieldLine))
                }
            case .parsing:
                HStack(spacing: 6) {
                    Spinner(size: 11, color: Theme.onField)
                    Text("Reading the question on its screen…").font(Theme.font(13)).foregroundStyle(Theme.onFieldMuted)
                }
            case .failed(let e):
                Text("Couldn't read the question (\(e)). Its screen is below; Open in herdr to answer there.")
                    .font(Theme.font(13)).foregroundStyle(Theme.onField)
            case .ready(nil), .none:
                Text("It's blocked, but its screen isn't asking a question right now.").font(Theme.font(13)).foregroundStyle(Theme.onField)
            }
            }
            .motionTransition(Motion.item)
            HStack(spacing: 12) {
                TerminalDisclosure(paneId: paneId)
                Spacer()
                Button("Esc") { store.sendKeys(["esc"], to: paneId) }
                    .buttonStyle(ChatButtonStyle(kind: .onFieldQuiet, size: 11.5, horizontal: 9, vertical: 3))
                    .help("Press Escape in its pane (cancels the prompt)")
            }
        }
        .frame(maxWidth: 620, alignment: .leading)
        .askBlock()
        .opacity(sending ? 0.7 : 1)
        .motion(Motion.quick, value: sending)
        .motion(value: promptPhase)
        .task(id: paneId) { if store.prompts[paneId] == nil, !store.demo { await store.loadPrompt(paneId: paneId) } }
    }

    private func sendText() {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return }
        text = ""
        store.answerPrompt(paneId: paneId, text: t)
    }

    /// Which of the card's states shows (reading, read, failed, nothing), so a change between them animates.
    private var promptPhase: Int {
        switch store.prompts[paneId] {
        case .ready(.some): return 1
        case .parsing: return 2
        case .failed: return 3
        case .ready(nil), .none: return 0
        }
    }
}

/// One option of a `PromptCard`: its number, label and description in a hairline box on the aqua block, the block's ink
/// on hover.
private struct PromptCardOption: View {
    var number: Int
    var label: String
    var detail: String?
    var action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Text("\(number)").font(Theme.mono(11, .medium)).foregroundStyle(Theme.onFieldMuted).frame(width: 14)
                VStack(alignment: .leading, spacing: 2) {
                    Text(label).font(Theme.font(13.5, .medium)).foregroundStyle(Theme.onField)
                    if let detail {
                        Text(detail).font(Theme.font(12)).foregroundStyle(Theme.onFieldMuted).fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 14).padding(.vertical, 9)
            .background(RoundedRectangle(cornerRadius: 12).fill(hover ? Theme.onFieldLine : .clear))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Theme.onFieldLine))
            .contentShape(RoundedRectangle(cornerRadius: 12))
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .motion(Motion.quick, value: hover)
    }
}

/// "▸ Show terminal": the pane's raw screen, behind a disclosure. Uses the content's terminal text when there is
/// one, otherwise reads `GET /agents/:paneId/screen` when opened.
struct TerminalDisclosure: View {
    @Environment(AppStore.self) private var store
    var paneId: String
    var title = "Show terminal"
    var initiallyOpen = false
    /// How old the screen is ("last screen 12 min ago"), for a cloud Session's cached screen: shown beside the label.
    var ageNote: String?
    @State private var open: Bool?
    @State private var screen: String?
    /// Inside a `PromptCard` (an aqua block) the label takes the block's muted ink.
    @Environment(\.onField) private var onField

    var body: some View {
        let isOpen = open ?? initiallyOpen
        let ink = AskPalette(onField: onField)
        VStack(alignment: .leading, spacing: 8) {
            Button { chatAnimate { open = !isOpen } } label: {
                HStack(spacing: 5) {
                    FoldChevron(open: isOpen, size: 7.5, color: ink.muted)
                    Image(systemName: "terminal").font(.system(size: 10))
                    Text(isOpen ? "Hide terminal" : title).font(Theme.font(11.5))
                    if let ageNote { Text("· \(ageNote)").font(Theme.font(11.5)).foregroundStyle(ink.muted.opacity(0.8)) }
                }
                .foregroundStyle(ink.muted)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if isOpen {
                let text = store.terminals[paneId] ?? screen
                if let text {
                    TerminalBlock(text: Self.tail(text, 60)).motionTransition(Motion.item)
                } else {
                    HStack(spacing: 6) { Spinner(size: 10, color: ink.muted); Text("Reading its screen…").font(Theme.font(11.5)).foregroundStyle(ink.muted) }
                        .task { screen = await store.screen(paneId: paneId) }
                }
            }
        }
        .motion(value: screen == nil)
    }

    /// The last `n` non-empty-trailing lines (a pane read has lots of blank rows at the bottom).
    static func tail(_ text: String, _ n: Int) -> String {
        var lines = text.components(separatedBy: "\n")
        while let last = lines.last, last.trimmingCharacters(in: .whitespaces).isEmpty { lines.removeLast() }
        return lines.suffix(n).joined(separator: "\n")
    }
}

struct TerminalBlock: View {
    var text: String
    var body: some View {
        ScrollView(.horizontal) {
            Text(text).font(Theme.mono(11)).foregroundStyle(Theme.text).textSelection(.enabled)
                .fixedSize(horizontal: true, vertical: true)
                .padding(12)
        }
        .scrollIndicators(.never)
        .frame(maxWidth: .infinity, alignment: .leading)
        // Aqua redesign: a screen well is the sidebar's ground with a hairline, radius 12, in both appearances (also
        // when it sits on an aqua block, where it reads as a sheet of paper laid on the field).
        .background(RoundedRectangle(cornerRadius: 12).fill(Theme.canvas))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Theme.line))
    }
}

/// What a chat shows instead of a transcript.
/// - Claude Code / Codex / OpenCode / Devin before their session exists (`pending`, or blocked on a startup prompt): an
///   empty state, with the raw screen only behind "Show terminal".
/// - Harnesses with no transcript at all (gemini, droid, …): their screen in an assistant-style bubble, same disclosure.
struct NoTranscriptView: View {
    @Environment(AppStore.self) private var store
    var paneId: String
    var agent: Agent?
    /// Set while a cloud Session's tab is not attached to its box: the chat shows the last cached screen, marked by an icon.
    var cloudLink: CloudLink?
    /// A cloud Session's chat state (`CloudSessionInfo.chat`): why it is empty, said per reason instead of one line for all.
    var cloudChat: CloudChatState?
    @State private var fallbacks: TranscriptFallbacks?

    static let transcriptKinds: Set<String> = Set(TabAgentKind.allCases.map(\.rawValue))

    var body: some View {
        content
            // No cached screen to mark: the usual empty state, with the icon alone saying the tab is disconnected.
            .overlay(alignment: .topTrailing) {
                if let cloudLink, cloudChat?.reason == nil, CloudLinkNotice.kept(store.terminals[paneId]) == nil { CloudLinkIcon(link: cloudLink, hasCache: false) }
            }
    }

    @ViewBuilder private var content: some View {
        contentBody
            .task(id: cloudChat?.reason) { if cloudChat?.reason != nil, Self.renderNow == nil { fallbacks = await store.transcriptFallbacks() } }
    }

    @ViewBuilder private var contentBody: some View {
        let kind = agent?.kind ?? ""
        let kept = cloudLink != nil ? CloudLinkNotice.kept(store.terminals[paneId]) : nil
        if cloudChat?.reason != nil {
            // The box's own transcript is the chat; when it has none, say which of the reasons it is, with the cached
            // screen (and its age) behind Show terminal.
            TimelineView(.periodic(from: .now, by: 1)) { ctx in
                let words = CloudChatNotice.empty(cloudChat, link: cloudLink, now: Self.renderNow ?? ctx.date)
                VStack(alignment: .leading, spacing: 10) {
                    HStack(spacing: 8) {
                        if cloudChat?.reason == "mirror-down" || cloudChat?.reason == "reading-failed" { Spinner(size: 11, color: Theme.text) }
                        Text(words?.title ?? "").font(Theme.font(18, .bold)).tracking(-0.36).foregroundStyle(Theme.textStrong)
                    }
                    Text(words?.subtitle ?? "").font(Theme.font(14)).foregroundStyle(Theme.text)
                    if agent?.status != .blocked { TerminalDisclosure(paneId: paneId, ageNote: CloudChatNotice.screenAge(cloudChat, now: Self.renderNow ?? ctx.date)) }
                    if let line = fallbacks?.cloudLine { Text(line).font(Theme.font(11)).foregroundStyle(Theme.textFaint) }
                }
                .frame(maxWidth: 620, alignment: .leading)
            }
        } else if let cloudLink, let kept {
            CloudLinkScreen(link: cloudLink, screen: kept)
        } else if offline {
            // Before the agent's kind: a pane that left the fleet has no agent any more, and no screen to read.
            VStack(alignment: .leading, spacing: 10) {
                Text(emptyTitle).font(Theme.font(18, .bold)).tracking(-0.36).foregroundStyle(Theme.textStrong)
                Text(emptySubtitle).font(Theme.font(14)).foregroundStyle(Theme.text)
            }
            .frame(maxWidth: 620, alignment: .leading)
        } else if Self.transcriptKinds.contains(kind) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    if agent?.status == .working { Spinner(size: 11, color: Theme.text) }
                    Text(emptyTitle).font(Theme.font(18, .bold)).tracking(-0.36).foregroundStyle(Theme.textStrong)
                }
                Text(emptySubtitle).font(Theme.font(14)).foregroundStyle(Theme.text)
                if agent?.status != .blocked { TerminalDisclosure(paneId: paneId) }
            }
            .frame(maxWidth: 620, alignment: .leading)
        } else if let text = store.terminals[paneId] {
            VStack(alignment: .leading, spacing: 8) {
                Text("\(kind.isEmpty ? "This agent" : TabAgentKind.displayName(kind)) has no transcript Shephrd can read; this is its screen.")
                    .font(Theme.font(12.5)).foregroundStyle(Theme.text)
                Text(TerminalDisclosure.tail(text, 14)).font(Theme.mono(11.5)).foregroundStyle(Theme.textStrong)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                TerminalDisclosure(paneId: paneId, title: "Show full terminal")
            }
            .padding(16)
            .frame(maxWidth: 620, alignment: .leading)
            .chatCard()
        } else {
            Text(store.demo || store.connection == .online ? "No messages yet." : "Loading…")
                .font(Theme.font(13)).foregroundStyle(Theme.text)
                .contentTransition(.opacity)
        }
    }

    /// Off-screen renders (`--render-cloud-link`) fix the clock so the words they show are the same every run.
    nonisolated(unsafe) static var renderNow: Date?

    private var offline: Bool { store.offlinePanes.contains(paneId) }

    private var emptyTitle: String { Self.emptyCopy(status: agent?.status, pending: store.audit?.transcripts?[paneId] == "pending", offline: offline).title }

    private var emptySubtitle: String { Self.emptyCopy(status: agent?.status, pending: store.audit?.transcripts?[paneId] == "pending", offline: offline).subtitle }

    /// The empty state's words. `offline`: the agent is gone and its transcript could not be read, which is not the same
    /// as a Session that has not said anything yet.
    static func emptyCopy(status: AgentStatus?, pending: Bool, offline: Bool) -> (title: String, subtitle: String) {
        if offline {
            return ("This Session is offline", "Its conversation could not be read: the transcript is unavailable. Its todos and artifacts are still shown.")
        }
        if status == .blocked { return ("It needs an answer before it can start", "Answer the question below and its conversation shows up here.") }
        let title = pending ? "Waiting for its first message" : status == .working ? "Starting…" : "Waiting for its first message"
        return (title, "Its conversation shows up here once its session has a message.")
    }
}

/// Above a conversation the server kept for an agent that is gone (`ChannelContent` `offline`): what follows is read-only
/// and may be incomplete. With nothing kept the chat shows `NoTranscriptView`'s offline empty state instead.
struct OfflineNote: View {
    static let text = "This Session is offline. This is its last saved conversation."

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "bolt.slash").font(.system(size: 12, weight: .medium)).foregroundStyle(Theme.warning)
            Text(Self.text).font(Theme.font(12.5)).foregroundStyle(Theme.text)
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 10).fill(Theme.canvas))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Theme.line))
        .accessibilityElement(children: .combine)
    }
}
