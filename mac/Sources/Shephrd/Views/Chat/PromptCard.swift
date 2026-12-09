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
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Circle().fill(Theme.warning).frame(width: 7, height: 7)
                Text("\(agentName) is waiting on you").font(Theme.font(12.5, .medium)).foregroundStyle(Theme.warning)
                Spacer()
                if sending { Spinner(size: 11, color: Theme.text) }
            }
            switch store.prompts[paneId] {
            case .ready(let p?):
                if let q = p.question {
                    Text(q).font(Theme.font(14.5, .medium)).foregroundStyle(Theme.textStrong)
                        .fixedSize(horizontal: false, vertical: true)
                }
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(Array(p.options.enumerated()), id: \.offset) { i, opt in
                        Button { store.answerPrompt(paneId: paneId, optionIndex: i) } label: {
                            HStack(alignment: .firstTextBaseline, spacing: 10) {
                                Text("\(i + 1)").font(Theme.mono(11, .medium)).foregroundStyle(Theme.textFaint).frame(width: 14)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(opt.label).font(Theme.font(13.5, .medium)).foregroundStyle(Theme.textStrong)
                                    if let d = opt.description {
                                        Text(d).font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
                                    }
                                }
                                Spacer(minLength: 0)
                            }
                            .padding(.horizontal, 12).padding(.vertical, 9)
                            .background(RoundedRectangle(cornerRadius: Theme.radiusSm).fill(Theme.ink2))
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(RowButtonStyle())
                        .disabled(sending)
                    }
                }
                if p.freeText == true {
                    HStack(spacing: 8) {
                        if snapshot {
                            Text("Or type an answer…").font(Theme.font(13.5)).foregroundStyle(Theme.textFaint)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        } else {
                            TextField("Or type an answer…", text: $text)
                                .textFieldStyle(.plain).font(Theme.font(13.5)).foregroundStyle(Theme.textStrong)
                                .onSubmit(sendText)
                        }
                        Button("Send", action: sendText).buttonStyle(QuietButtonStyle(fill: Theme.ink3)).disabled(sending || text.isEmpty)
                    }
                    .padding(.horizontal, 12).padding(.vertical, 7)
                    .background(RoundedRectangle(cornerRadius: Theme.radiusSm).strokeBorder(Theme.line))
                }
            case .parsing:
                HStack(spacing: 6) {
                    Spinner(size: 11, color: Theme.text)
                    Text("Reading the question on its screen…").font(Theme.font(12.5)).foregroundStyle(Theme.textFaint)
                }
            case .failed(let e):
                Text("Couldn't read the question (\(e)). Its screen is below; Open in herdr to answer there.")
                    .font(Theme.font(12.5)).foregroundStyle(Theme.text)
            case .ready(nil), .none:
                Text("It's blocked, but its screen isn't asking a question right now.").font(Theme.font(12.5)).foregroundStyle(Theme.text)
            }
            HStack(spacing: 12) {
                TerminalDisclosure(paneId: paneId)
                Spacer()
                Button("Esc") { store.sendKeys(["esc"], to: paneId) }
                    .buttonStyle(QuietButtonStyle(fill: .clear, foreground: Theme.textFaint, size: 11.5, horizontal: 6, vertical: 2))
                    .help("Press Escape in its pane (cancels the prompt)")
            }
        }
        .padding(14)
        .frame(maxWidth: 620, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(Theme.ink1))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg).strokeBorder(Theme.warning.opacity(0.35)))
        .opacity(sending ? 0.7 : 1)
        .task(id: paneId) { if store.prompts[paneId] == nil, !store.demo { await store.loadPrompt(paneId: paneId) } }
    }

    private func sendText() {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return }
        text = ""
        store.answerPrompt(paneId: paneId, text: t)
    }
}

/// "▸ Show terminal": the pane's raw screen, behind a disclosure. Uses the content's terminal text when there is
/// one, otherwise reads `GET /agents/:paneId/screen` when opened.
struct TerminalDisclosure: View {
    @Environment(AppStore.self) private var store
    var paneId: String
    var title = "Show terminal"
    var initiallyOpen = false
    @State private var open: Bool?
    @State private var screen: String?

    var body: some View {
        let isOpen = open ?? initiallyOpen
        VStack(alignment: .leading, spacing: 8) {
            Button { open = !isOpen } label: {
                HStack(spacing: 5) {
                    Image(systemName: isOpen ? "chevron.down" : "chevron.right").font(.system(size: 7.5, weight: .semibold))
                    Image(systemName: "terminal").font(.system(size: 10))
                    Text(isOpen ? "Hide terminal" : title).font(Theme.font(11.5))
                }
                .foregroundStyle(Theme.textFaint)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if isOpen {
                let text = store.terminals[paneId] ?? screen
                if let text {
                    TerminalBlock(text: Self.tail(text, 60))
                } else {
                    HStack(spacing: 6) { Spinner(size: 10, color: Theme.text); Text("Reading its screen…").font(Theme.font(11.5)).foregroundStyle(Theme.textFaint) }
                        .task { screen = await store.screen(paneId: paneId) }
                }
            }
        }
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
        .background(RoundedRectangle(cornerRadius: Theme.radiusMd).fill(Theme.page))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusMd).strokeBorder(Theme.line))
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

    static let transcriptKinds: Set<String> = Set(TabAgentKind.allCases.map(\.rawValue))

    var body: some View {
        content
            // No cached screen to mark: the usual empty state, with the icon alone saying the tab is disconnected.
            .overlay(alignment: .topTrailing) {
                if let cloudLink, CloudLinkNotice.kept(store.terminals[paneId]) == nil { CloudLinkIcon(link: cloudLink, hasCache: false) }
            }
    }

    @ViewBuilder private var content: some View {
        let kind = agent?.kind ?? ""
        let kept = cloudLink != nil ? CloudLinkNotice.kept(store.terminals[paneId]) : nil
        if let cloudLink, let kept {
            CloudLinkScreen(link: cloudLink, screen: kept)
        } else if Self.transcriptKinds.contains(kind) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    if agent?.status == .working { Spinner(size: 11, color: Theme.text) }
                    Text(emptyTitle).font(Theme.font(14, .medium)).foregroundStyle(Theme.textStrong)
                }
                Text(emptySubtitle).font(Theme.font(12.5)).foregroundStyle(Theme.text)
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
            .padding(14)
            .frame(maxWidth: 620, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(Theme.ink1))
        } else {
            Text(store.demo || store.connection == .online ? "No messages yet." : "Loading…")
                .font(Theme.font(13)).foregroundStyle(Theme.textFaint)
        }
    }

    private var emptyTitle: String {
        if agent?.status == .blocked { return "It needs an answer before it can start" }
        if store.audit?.transcripts?[paneId] == "pending" { return "Waiting for its first message" }
        return agent?.status == .working ? "Starting…" : "Waiting for its first message"
    }

    private var emptySubtitle: String {
        if agent?.status == .blocked { return "Answer the question below and its conversation shows up here." }
        return "Its conversation shows up here once its session has a message."
    }
}
