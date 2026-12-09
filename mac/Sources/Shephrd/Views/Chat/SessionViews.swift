import SwiftUI

// What the Workspace agent's thread shows beyond text and work blocks: its own Session tools as chips, and
// Shephrd's automatic `[report]` turns as compact system rows, and fired `[reminder]` turns as tinted rows.

/// `mcp__shephrd__spawn_session` → "Started session <title> · <branch>" (linked to the tab once it exists),
/// `send_to_session` → "Sent to …", `read_session` → "Read …", `close_session` → "Closed …".
struct SessionChip: View {
    @Environment(AppStore.self) private var store
    var call: ToolCall
    @State private var open = false
    @State private var hover = false

    var body: some View {
        let tool = ChatItem.shephrdTool(call) ?? call.name
        let input = Self.input(call)
        let target = resolve(tool: tool, input: input)
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                mark
                Text(verb(tool)).font(Theme.font(13)).foregroundStyle(Theme.text)
                if let o = target {
                    Button { store.jump(to: o.id) } label: {
                        Text(store.title(of: o)).font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong).lineLimit(1)
                            .underline(false)
                    }
                    .buttonStyle(.plain)
                    .help("Open its tab")
                    .contextMenu {
                        Button("Open its tab") { store.jump(to: o.id) }
                        OpenInSideChatMenuItem(paneId: o.leadPaneId)
                    }
                } else {
                    Text(name(tool: tool, input: input)).font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong).lineLimit(1)
                }
                if let branch = target?.session?.branch ?? (input["branch"] as? String) {
                    // The mocks' receipt writes the branch as plain mono text, not a badge.
                    Text(branch).font(Theme.mono(12)).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.middle)
                }
                Spacer(minLength: 0)
                if detailText(tool: tool, input: input) != nil {
                    Button { chatAnimate { open.toggle() } } label: {
                        FoldChevron(open: open, size: 8)
                            .frame(width: 16, height: 16).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(open ? "Hide what was sent" : "Show what was sent")
                }
                if let o = target {
                    Button { store.jump(to: o.id) } label: {
                        Image(systemName: "arrow.right").font(.system(size: 11, weight: .medium)).foregroundStyle(Theme.text)
                            .frame(width: 16, height: 16).contentShape(Rectangle())
                            .offset(x: hover ? 3 : 0)
                    }
                    .buttonStyle(.plain)
                    .help("Open its tab")
                    .accessibilityLabel("Open its tab")
                }
            }
            if open, let d = detailText(tool: tool, input: input) {
                Text(d).font(Theme.font(12.5)).foregroundStyle(Theme.text).textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .motionTransition(Motion.item)
            }
        }
        // Aqua redesign: the mocks' `.receipt` ("Sent to <title> <branch> →"): the sidebar's ground, radius 12, no
        // border, no tool icon.
        .padding(.horizontal, 14).padding(.vertical, 10)
        .frame(maxWidth: 660, alignment: .leading)
        .chatWell()
        .onHover { hover = $0 }
        .motion(Motion.quick, value: hover)
    }

    @ViewBuilder private var mark: some View {
        switch call.state {
        case .pending: Spinner(size: 10, color: Theme.text)
        case .error: Image(systemName: "xmark.circle.fill").font(.system(size: 10)).foregroundStyle(Theme.destructive)
        default: EmptyView()
        }
    }

    private func icon(_ tool: String) -> String {
        switch tool {
        case "spawn_session": return "plus.square.on.square"
        case "send_to_session": return "paperplane"
        case "read_session": return "text.magnifyingglass"
        case "close_session": return "xmark.square"
        default: return "square.stack"
        }
    }

    private func verb(_ tool: String) -> String {
        switch tool {
        case "spawn_session":
            // The Workspace agent's feature/bug call: "Started bug session", "Starting feature session".
            let kind = (Self.input(call)["kind"] as? String).map { "\($0) " } ?? ""
            return call.state == .pending ? "Starting \(kind)session" : "Started \(kind)session"
        case "send_to_session": return "Sent to"
        case "read_session": return "Read"
        case "close_session": return "Closed"
        default: return tool
        }
    }

    private func name(tool: String, input: [String: Any]) -> String {
        (input["title"] as? String) ?? (input["session"] as? String) ?? call.hint ?? "session"
    }

    private func detailText(tool: String, input: [String: Any]) -> String? {
        switch tool {
        case "spawn_session": return (input["request"] as? String).map { "Request: \($0)" }.map { r in [r, input["prompt"] as? String].compactMap { $0 }.joined(separator: "\n\n") }
        case "send_to_session": return input["prompt"] as? String
        case "close_session": return input["reason"] as? String
        default: return nil
        }
    }

    /// The tab the call is about: by title for a spawn, by the ref (tab id, branch, request id or name) otherwise.
    private func resolve(tool: String, input: [String: Any]) -> Orchestrator? {
        let all = (store.selectedWorkspace?.orchestrators ?? []) + store.workspaces.flatMap(\.orchestrators)
        if tool == "spawn_session", let title = input["title"] as? String {
            let t = title.lowercased()
            return all.first { $0.session != nil && store.title(of: $0).lowercased() == t }
                ?? all.first { store.title(of: $0).lowercased() == t || $0.displayName.lowercased().contains(t) }
        }
        guard let ref = (input["session"] as? String)?.lowercased() else { return nil }
        return all.first {
            $0.id.lowercased() == ref || $0.session?.branch?.lowercased() == ref || $0.session?.requestId?.lowercased() == ref
                || store.title(of: $0).lowercased() == ref || $0.name.lowercased() == ref
        }
    }

    static func input(_ call: ToolCall) -> [String: Any] {
        guard case .mcp(_, _, let raw)? = call.detail, let raw, let data = raw.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [:] }
        return obj
    }
}

/// Shephrd's own turns as one small centered chip (SystemChips.swift): "📥 3 updates read", "⏰ Reminder: <title>",
/// "Context compacted". Click to open it: the reports as their rows (each linked to its tab), a reminder as its card,
/// anything else as its whole text.
struct SystemChipView: View {
    var chip: SystemChip
    @State private var open: Bool
    @State private var hover = false

    /// `open`: start opened (the `--render-system-chips` snapshot); the thread always starts it closed.
    init(chip: SystemChip, open: Bool = false) {
        self.chip = chip
        _open = State(initialValue: open)
    }

    var body: some View {
        // Aqua redesign: the mocks' `.meta` row ("1 update read · 53m ago ›"): one quiet line at the thread's leading
        // edge, ink on hover. It was a centered capsule chip.
        VStack(alignment: .leading, spacing: 10) {
            Button { chatAnimate { open.toggle() } } label: {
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
