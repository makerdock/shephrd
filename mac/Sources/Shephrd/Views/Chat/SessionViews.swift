import SwiftUI

// What the Workspace agent's thread shows beyond text and work blocks: its own Session tools as chips, and
// Shephrd's automatic `[report]` turns as compact system rows, and fired `[reminder]` turns as tinted rows.

/// `mcp__shephrd__spawn_session` → "Started session <title> · <branch>", `send_to_session` → "Sent to …", `reopen_session` →
/// "Reopened …", `read_session` → "Read …", `close_session` → "Closed …". Once the result is in, the row opens what it
/// acted on (`SessionToolOutcome`): the Session's tab, a closed one's history, or the queue for a held-back spawn. A
/// refusal shows its message under the title instead, and leads nowhere.
struct SessionChip: View {
    @Environment(AppStore.self) private var store
    var call: ToolCall
    @State private var open = false
    @State private var hover: Bool
    @State private var errorOpen: Bool

    /// `hovering` / `errorOpen`: start in that state (the `--render-session-rows` snapshot); the thread starts both off.
    init(call: ToolCall, hovering: Bool = false, errorOpen: Bool = false) {
        self.call = call
        _hover = State(initialValue: hovering)
        _errorOpen = State(initialValue: errorOpen)
    }

    /// The error text is clamped to this many lines until it is expanded.
    static let errorLines = 2

    var body: some View {
        let tool = ChatItem.shephrdTool(call) ?? call.name
        let input = Self.input(call)
        let outcome = SessionToolOutcome.parse(tool: tool, state: call.state, result: call.result)
        let action = store.sessionRowAction(outcome)
        let tab: Orchestrator? = { if case .tab(let id)? = action { return store.workspace(of: id)?.orchestrators.first { $0.id == id } } else { return nil } }()
        let title = name(tool: tool, input: input, tab: tab)
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                if let action {
                    Button { store.perform(action) } label: { header(tool, outcome, input, title, tab) }
                        .buttonStyle(SessionRowButtonStyle())
                        .onHover { inside in
                            hover = inside
                            if inside { NSCursor.pointingHand.push() } else { NSCursor.pop() }
                        }
                        .help(Self.help(action))
                        .accessibilityLabel(Self.accessibilityLabel(action, title: title))
                } else {
                    header(tool, outcome, input, title, tab)
                }
                if detailText(tool: tool, input: input) != nil {
                    Button { chatAnimate { open.toggle() } } label: {
                        FoldChevron(open: open, size: 8)
                            .frame(width: 16, height: 16).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(open ? "Hide what was sent" : "Show what was sent")
                }
                if action != nil {
                    Image(systemName: "arrow.right").font(.system(size: 11, weight: .medium)).foregroundStyle(hover ? Theme.textStrong : Theme.text)
                        .frame(width: 16, height: 16)
                        .offset(x: hover ? 3 : 0)
                        .accessibilityHidden(true)
                }
            }
            if case .failed(let message) = outcome {
                errorText(message)
            }
            if open, let d = detailText(tool: tool, input: input) {
                Text(d).font(Theme.font(12.5)).foregroundStyle(Theme.text).textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .motionTransition(Motion.item)
            }
        }
        // Aqua redesign: the mocks' `.receipt` ("Sent to <title> <branch> →"): the sidebar's ground, radius 12, no
        // border, no tool icon. A row that opens something darkens a step under the pointer.
        .padding(.horizontal, 14).padding(.vertical, 10)
        .frame(maxWidth: 660, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 12).fill(hover && action != nil ? Theme.raised : Theme.canvas))
        .motion(Motion.quick, value: hover)
        .motion(Motion.quick, value: action != nil)
    }

    @ViewBuilder private func header(_ tool: String, _ outcome: SessionToolOutcome, _ input: [String: Any], _ title: String, _ tab: Orchestrator?) -> some View {
        HStack(spacing: 10) {
            mark(outcome)
            Text(verb(tool, outcome)).font(Theme.font(13)).foregroundStyle(Theme.text)
            Text(title).font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong).lineLimit(1)
            if let branch = tab?.session?.branch ?? (input["branch"] as? String) {
                // The mocks' receipt writes the branch as plain mono text, not a badge.
                Text(branch).font(Theme.mono(12)).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.middle)
            }
            Spacer(minLength: 0)
        }
        .contentShape(Rectangle())
    }

    /// The refusal, in plain words under the title: two lines, then "Show more"; selectable either way.
    @ViewBuilder private func errorText(_ message: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(message).font(Theme.font(12.5)).foregroundStyle(Theme.destructive)
                .lineLimit(errorOpen ? nil : Self.errorLines)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
            if Self.errorIsLong(message) {
                Button { chatAnimate { errorOpen.toggle() } } label: {
                    Text(errorOpen ? "Show less" : "Show more").font(Theme.font(12, .medium)).foregroundStyle(Theme.text)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(errorOpen ? "Show less of the error" : "Show the full error")
            }
        }
        .padding(.leading, 20)
    }

    /// Whether `message` is likely to run past `errorLines` lines at the row's width (about 80 characters a line).
    static func errorIsLong(_ message: String) -> Bool {
        message.count > 80 * errorLines - 20 || message.filter { $0 == "\n" }.count >= errorLines
    }

    static func accessibilityLabel(_ action: SessionRowAction, title: String) -> String {
        switch action {
        case .tab, .closed: return "Open Session \(title)"
        case .queue: return "Show the queue for Session \(title)"
        }
    }

    static func help(_ action: SessionRowAction) -> String {
        switch action {
        case .tab: return "Open its tab"
        case .closed: return "Open its history"
        case .queue: return "Show the queue"
        }
    }

    @ViewBuilder private func mark(_ outcome: SessionToolOutcome) -> some View {
        if call.state == .pending {
            Spinner(size: 10, color: Theme.text)
        } else if case .failed = outcome {
            Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 10)).foregroundStyle(Theme.destructive)
        }
    }

    private func verb(_ tool: String, _ outcome: SessionToolOutcome) -> String {
        let failed: Bool = { if case .failed = outcome { return true } else { return false } }()
        switch tool {
        case "spawn_session":
            // The Workspace agent's feature/bug call: "Started bug session", "Starting feature session".
            let kind = (Self.input(call)["kind"] as? String).map { "\($0) " } ?? ""
            if failed { return "Couldn't start \(kind)session" }
            if outcome == .queued { return "Queued \(kind)session" }
            return call.state == .pending ? "Starting \(kind)session" : "Started \(kind)session"
        case "send_to_session": return failed ? "Couldn't send to" : "Sent to"
        case "read_session": return failed ? "Couldn't read" : "Read"
        case "close_session": return failed ? "Couldn't close" : "Closed"
        case "reopen_session": return failed ? "Couldn't reopen" : "Reopened"
        default: return tool
        }
    }

    private func name(tool: String, input: [String: Any], tab: Orchestrator?) -> String {
        if let tab { return store.title(of: tab) }
        if tool == "reopen_session", let id = input["id"] as? String, let c = store.closedSession(id) { return c.name }
        return (input["title"] as? String) ?? (input["session"] as? String) ?? (input["id"] as? String) ?? call.hint ?? "session"
    }

    private func detailText(tool: String, input: [String: Any]) -> String? {
        switch tool {
        case "spawn_session": return (input["request"] as? String).map { "Request: \($0)" }.map { r in [r, input["prompt"] as? String].compactMap { $0 }.joined(separator: "\n\n") }
        case "send_to_session": return input["prompt"] as? String
        case "close_session": return input["reason"] as? String
        default: return nil
        }
    }

    static func input(_ call: ToolCall) -> [String: Any] {
        guard case .mcp(_, _, let raw)? = call.detail, let raw, let data = raw.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [:] }
        return obj
    }
}

/// A Session row's press: it sinks a hair and dims, as the chat's other buttons do (the hover fill is the row's own).
private struct SessionRowButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.7 : 1)
            .scaleEffect(configuration.isPressed ? 0.99 : 1, anchor: .leading)
            .motion(Motion.quick, value: configuration.isPressed)
    }
}

/// Shephrd's own turns as one small centered chip (SystemChips.swift): "📥 3 updates read", "⏰ Reminder: <title>",
/// "Context compacted". Click to open it: the reports as their rows (each linked to its tab), a reminder as its card,
/// anything else as its whole text.
struct SystemChipView: View {
    var chip: SystemChip
    private let startsOpen: Bool
    private var fold = FoldChoice()
    @State private var hover = false

    private var open: Bool { fold.isOpen(chip.id, default: startsOpen) }

    /// `open`: start opened (the `--render-system-chips` snapshot); the thread always starts it closed.
    init(chip: SystemChip, open: Bool = false) {
        self.chip = chip
        startsOpen = open
    }

    var body: some View {
        // Aqua redesign: the mocks' `.meta` row ("1 update read · 53m ago ›"): one quiet line at the thread's leading
        // edge, ink on hover. It was a centered capsule chip.
        VStack(alignment: .leading, spacing: 10) {
            Button { chatAnimate { fold.set(chip.id, open: !open) } } label: {
                HStack(spacing: 5) {
                    if chip.kind == .compaction {
                        Image(systemName: "rectangle.compress.vertical").font(.system(size: 10.5))
                    }
                    Text(chip.label).lineLimit(1)
                    Text("·")
                    AgoText(prefix: "", ts: chip.ts)
                    FoldChevron(open: open, size: 8, color: hover ? Theme.textStrong : Theme.text)
                }
                .font(Theme.font(12))
                .foregroundStyle(hover ? Theme.textStrong : Theme.text)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .onHover { hover = $0 }
            .motion(Motion.quick, value: hover)
            .help(open ? "Hide" : "Show what Shephrd sent the agent")
            if open {
                VStack(alignment: .leading, spacing: 8) {
                    switch chip.kind {
                    case .updates:
                        ForEach(chip.messages) { m in ReportRow(message: m) }
                    case .reminder:
                        ForEach(chip.messages) { m in ReminderRow(message: m) }
                    case .compaction, .shephrd:
                        // The whole text, in the thread's own scroll (a compaction summary runs long).
                        MarkdownText(text: chip.body, size: 12.5, color: Theme.text)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                .padding(.horizontal, 14).padding(.vertical, 12)
                .chatWell()
                .frame(maxWidth: 680)
                .motionTransition(Motion.item)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// `[report] Session "README hello line" (w9:t1, fleet/readme) went idle…` → "↳ README hello line went idle…",
/// linked to the tab; click to read the whole report.
struct ReportRow: View {
    @Environment(AppStore.self) private var store
    var message: ChatMessage
    @State private var open = false

    var body: some View {
        // The server's parse (`ChatMessage.notice`, shared with the iPhone); the local one for the demo data.
        let parsed = message.notice.map(Self.parsed) ?? Self.parse(message.text)
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text("↳").font(Theme.font(12.5)).foregroundStyle(Theme.text)
                if let name = parsed.name {
                    Button { if let id = parsed.tabId { store.open(Links.orchestrator(id)) } } label: {
                        Text(name).font(Theme.font(12.5, .semibold)).foregroundStyle(Theme.textStrong)
                    }
                    .buttonStyle(.plain)
                    .help("Open its tab")
                }
                Text(parsed.summary).font(Theme.font(12.5)).foregroundStyle(Theme.text).lineLimit(open ? nil : 1)
                Spacer(minLength: 4)
                AgoText(prefix: "", ts: message.ts).font(Theme.mono(11)).foregroundStyle(Theme.text)
            }
            .contentShape(Rectangle())
            .onTapGesture { chatAnimate { open.toggle() } }
            if open, !parsed.rest.isEmpty {
                MarkdownText(text: parsed.rest, size: 12.5, color: Theme.text).padding(.leading, 18)
                    .motionTransition(Motion.item)
            }
        }
        .frame(maxWidth: 680, alignment: .leading)
    }

    struct Parsed { var name: String?; var tabId: String?; var summary: String; var rest: String }

    static func parsed(_ n: ChatNotice) -> Parsed {
        Parsed(name: n.name, tabId: n.tabId, summary: n.summary, rest: n.body)
    }

    static let pattern = try! NSRegularExpression(pattern: #"^\[report\]\s*(?:Session|Project)\s+"([^"]+)"\s*\(([^,)]+)(?:,[^)]*)?\)\s*(.*)$"#, options: [.dotMatchesLineSeparators])

    static func parse(_ text: String) -> Parsed {
        let ns = text as NSString
        guard let m = pattern.firstMatch(in: text, range: NSRange(location: 0, length: ns.length)) else {
            let body = text.replacingOccurrences(of: "[report]", with: "").trimmingCharacters(in: .whitespaces)
            return Parsed(name: nil, tabId: nil, summary: firstSentence(body), rest: body)
        }
        let rest = ns.substring(with: m.range(at: 3)).trimmingCharacters(in: .whitespaces)
        return Parsed(name: ns.substring(with: m.range(at: 1)), tabId: ns.substring(with: m.range(at: 2)).trimmingCharacters(in: .whitespaces),
                      summary: firstSentence(rest), rest: rest)
    }

    private static func firstSentence(_ s: String) -> String {
        let line = s.split(separator: "\n").first.map(String.init) ?? s
        if let r = line.range(of: ". ") { return String(line[..<r.lowerBound]) }
        return line.hasSuffix(".") ? String(line.dropLast()) : line
    }
}

/// `[reminder] Coinbase backfill: Ask whether… (about "Coinbase schema fix" [wA:coinbase])` → a tinted row: bell,
/// "Reminder", the title in bold, the task's first line, the time; click to read the whole text (the Session health
/// check's summary runs over several lines). The Session it is about links to its tab.
struct ReminderRow: View {
    @Environment(AppStore.self) private var store
    var message: ChatMessage
    @State private var open = false

    var body: some View {
        // The server's parse (`ChatMessage.notice`, shared with the iPhone); the local one for the demo data.
        let parsed = message.notice.map(Self.parsed) ?? Self.parse(message.text)
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 7) {
                Image(systemName: "bell.fill").font(.system(size: 10.5)).foregroundStyle(Theme.textStrong)
                Text("Reminder").font(Theme.font(12.5, .medium)).foregroundStyle(Theme.text)
                Text(parsed.title).font(Theme.font(12.5, .semibold)).foregroundStyle(Theme.textStrong).lineLimit(1).layoutPriority(1)
                if !parsed.summary.isEmpty {
                    Text(parsed.summary).font(Theme.font(12.5)).foregroundStyle(Theme.text).lineLimit(open ? nil : 1)
                }
                Spacer(minLength: 4)
                AgoText(prefix: "", ts: message.ts).font(Theme.mono(11)).foregroundStyle(Theme.text)
            }
            if open {
                if !parsed.rest.isEmpty {
                    MarkdownText(text: parsed.rest, size: 12.5, color: Theme.text).padding(.leading, 18)
                        .motionTransition(Motion.item)
                }
                if let name = parsed.sessionName {
                    Button { if let id = parsed.sessionId { store.open(Links.orchestrator(id)) } } label: {
                        Text("About \(name)").font(Theme.font(12, .medium)).foregroundStyle(Theme.accent)
                    }
                    .buttonStyle(.plain)
                    .padding(.leading, 18)
                    .help("Open its tab")
                    .motionTransition(Motion.item)
                }
            }
        }
        // Aqua redesign: a reminder that fired is history, not something waiting on you, so it is a paper row with a
        // hairline (it was tinted in the accent).
        .padding(.horizontal, 14).padding(.vertical, 10)
        .chatCard(radius: 12)
        .contentShape(Rectangle())
        .onTapGesture { chatAnimate { open.toggle() } }
        .frame(maxWidth: 680, alignment: .leading)
    }

    struct Parsed { var title: String; var summary: String; var rest: String; var sessionName: String?; var sessionId: String? }

    /// From the server's notice: the lines after the first are `rest`, as `parse` does.
    static func parsed(_ n: ChatNotice) -> Parsed {
        let lines = n.body.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
        let rest = lines.count > 1 ? lines[1].trimmingCharacters(in: .whitespacesAndNewlines) : ""
        return Parsed(title: n.title ?? "Reminder", summary: n.summary, rest: rest, sessionName: n.name, sessionId: n.tabId)
    }

    static let about = try! NSRegularExpression(pattern: #"\s*\(about\s+"([^"]+)"\s*\[([^\]]+)\]\)"#)

    /// `[reminder] <title>: <task>` with an optional ` (about "<Session>" [<id>])`. The first line of the task is the
    /// summary; any lines after it are `rest`.
    static func parse(_ text: String) -> Parsed {
        var body = text.hasPrefix("[reminder]") ? String(text.dropFirst("[reminder]".count)) : text
        var name: String?, id: String?
        let ns = body as NSString
        if let m = about.firstMatch(in: body, range: NSRange(location: 0, length: ns.length)) {
            name = ns.substring(with: m.range(at: 1))
            id = ns.substring(with: m.range(at: 2)).trimmingCharacters(in: .whitespaces)
            body = ns.replacingCharacters(in: m.range, with: "")
        }
        body = body.trimmingCharacters(in: .whitespacesAndNewlines)
        var title = "Reminder", task = body
        let firstLine = body.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? body
        if let r = firstLine.range(of: ": ") ?? (firstLine.hasSuffix(":") ? firstLine.range(of: ":", options: .backwards) : nil) {
            title = String(firstLine[..<r.lowerBound]).trimmingCharacters(in: .whitespaces)
            task = String(body[r.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        let lines = task.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
        let summary = lines.first?.trimmingCharacters(in: .whitespaces) ?? ""
        let rest = lines.count > 1 ? lines[1].trimmingCharacters(in: .whitespacesAndNewlines) : ""
        return Parsed(title: title.isEmpty ? "Reminder" : title, summary: summary, rest: rest, sessionName: name, sessionId: id)
    }
}

/// The git-branch icon and a branch name, for Sessions.
struct BranchBadge: View {
    var branch: String
    var size: CGFloat = 11.5

    var body: some View {
        HStack(spacing: 4) {
            Image(systemName: "arrow.triangle.branch").font(.system(size: size - 2))
            Text(branch).font(Theme.mono(size - 0.5)).lineLimit(1).truncationMode(.middle)
        }
        .foregroundStyle(Theme.text)
        // Aqua redesign: a hairline capsule, as the mocks' branch badge in a Session's header (it was a filled one).
        .padding(.horizontal, 7).padding(.vertical, 2)
        .overlay(Capsule().strokeBorder(Theme.line, lineWidth: 1))
    }
}
