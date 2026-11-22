import SwiftUI

// What the Workspace agent's thread shows beyond text and work blocks: its own Session tools as chips, and
// Shephrd's automatic `[report]` turns as compact system rows.

/// `mcp__shephrd__spawn_session` → "Started session <title> · <branch>" (linked to the tab once it exists),
/// `send_to_session` → "Sent to …", `read_session` → "Read …", `close_session` → "Closed …".
struct SessionChip: View {
    @Environment(AppStore.self) private var store
    var call: ToolCall
    @State private var open = false

    var body: some View {
        let tool = ChatItem.shephrdTool(call) ?? call.name
        let input = Self.input(call)
        let target = resolve(tool: tool, input: input)
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                mark
                Image(systemName: icon(tool)).font(.system(size: 11)).foregroundStyle(Theme.icon)
                Text(verb(tool)).font(Theme.font(13)).foregroundStyle(Theme.text)
                if let o = target {
                    Button { store.jump(to: o.id) } label: {
                        Text(store.title(of: o)).font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1)
                            .underline(false)
                    }
                    .buttonStyle(.plain)
                    .help("Open its tab")
                } else {
                    Text(name(tool: tool, input: input)).font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1)
                }
                if let branch = target?.session?.branch ?? (input["branch"] as? String) {
                    BranchBadge(branch: branch)
                }
                Spacer(minLength: 0)
                if detailText(tool: tool, input: input) != nil {
                    Button { open.toggle() } label: {
                        Image(systemName: open ? "chevron.down" : "chevron.right").font(.system(size: 8, weight: .semibold))
                            .foregroundStyle(Theme.textFaint).frame(width: 16, height: 16).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            if open, let d = detailText(tool: tool, input: input) {
                Text(d).font(Theme.font(12.5)).foregroundStyle(Theme.text).textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.leading, 22)
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 9)
        .frame(maxWidth: 620, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Theme.radiusMd).fill(Theme.ink1))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusMd).strokeBorder(Theme.lineFaint))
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

/// `[report] Session "README hello line" (w9:t1, fleet/readme) went idle…` → "↳ README hello line went idle…",
/// linked to the tab; click to read the whole report.
struct ReportRow: View {
    @Environment(AppStore.self) private var store
    var message: ChatMessage
    @State private var open = false

    var body: some View {
        let parsed = Self.parse(message.text)
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text("↳").font(Theme.font(12.5)).foregroundStyle(Theme.textFaint)
                if let name = parsed.name {
                    Button { if let id = parsed.tabId { store.open(Links.orchestrator(id)) } } label: {
                        Text(name).font(Theme.font(12.5, .medium)).foregroundStyle(Theme.text)
                    }
                    .buttonStyle(.plain)
                    .help("Open its tab")
                }
                Text(parsed.summary).font(Theme.font(12.5)).foregroundStyle(Theme.textFaint).lineLimit(open ? nil : 1)
                Spacer(minLength: 4)
                Text(Fmt.ago(message.ts)).font(Theme.font(11)).foregroundStyle(Theme.textFaint)
            }
            .contentShape(Rectangle())
            .onTapGesture { open.toggle() }
            if open, !parsed.rest.isEmpty {
                MarkdownText(text: parsed.rest, size: 12.5, color: Theme.text).padding(.leading, 18)
            }
        }
        .frame(maxWidth: 680, alignment: .leading)
    }

    struct Parsed { var name: String?; var tabId: String?; var summary: String; var rest: String }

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
        .padding(.horizontal, 6).padding(.vertical, 2)
        .background(Capsule().fill(Theme.ink2))
    }
}
