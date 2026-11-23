import SwiftUI

/// The Workspace agent's chat: its transcript (live through `messages` events) and a composer that sends to it.
struct ChatView: View {
    @Environment(MobileStore.self) private var store
    let workspaceId: String
    @State private var draft = ""
    @FocusState private var focused: Bool
    /// How many of the newest messages are shown; "Show earlier" adds more.
    @State private var limit = 60

    var body: some View {
        let all = (store.chats[workspaceId] ?? []).filter { $0.role == .user || $0.role == .assistant }
        let shown = Array(all.suffix(limit))
        let pending = store.sending[workspaceId] ?? []
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 14) {
                    if all.count > shown.count {
                        Button("Show earlier messages") { limit += 60 }.font(.footnote).frame(maxWidth: .infinity)
                    }
                    if store.chats[workspaceId] == nil {
                        ProgressView().frame(maxWidth: .infinity).padding(.top, 40)
                    } else if all.isEmpty && pending.isEmpty {
                        Text("No messages yet. Say what you want done; the Workspace agent starts a Session for it.")
                            .font(.callout).foregroundStyle(.secondary).padding(.top, 40)
                    }
                    ForEach(shown) { m in MessageView(message: m).id(m.id) }
                    ForEach(Array(pending.enumerated()), id: \.offset) { _, text in
                        UserBubble(text: text, pending: true)
                    }
                    if let a = store.agents[workspaceId], a.status == .working {
                        HStack(spacing: 6) { ProgressView().controlSize(.small); Text("Working…").font(.caption).foregroundStyle(.secondary) }
                    }
                    Color.clear.frame(height: 1).id("bottom")
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
            }
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: shown.last?.id) { proxy.scrollTo("bottom", anchor: .bottom) }
            .onChange(of: pending.count) { proxy.scrollTo("bottom", anchor: .bottom) }
            .task {
                await store.loadChat(workspaceId)
                proxy.scrollTo("bottom", anchor: .bottom)
            }
        }
        .safeAreaInset(edge: .bottom) { composer }
        .navigationTitle("Workspace agent")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                AgentStatusLabel(status: store.agents[workspaceId]?.status ?? .off).labelStyle(.iconOnly)
            }
        }
    }

    private var composer: some View {
        HStack(alignment: .bottom, spacing: 8) {
            TextField("Message the Workspace agent", text: $draft, axis: .vertical)
                .lineLimit(1...6)
                .focused($focused)
                .padding(.horizontal, 12).padding(.vertical, 9)
                .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 18))
            Button {
                let text = draft
                draft = ""
                Task { await store.send(workspaceId, text: text) }
            } label: {
                Image(systemName: "arrow.up.circle.fill").font(.system(size: 32))
            }
            .disabled(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .background(.bar)
    }
}

struct MessageView: View {
    let message: ChatMessage

    var body: some View {
        if message.role == .user {
            UserBubble(text: message.text, pending: false)
        } else {
            VStack(alignment: .leading, spacing: 8) {
                if let rich = message.rich, !rich.isEmpty {
                    ForEach(Array(rich.enumerated()), id: \.offset) { _, seg in SegmentView(segment: seg) }
                } else {
                    MarkdownText(text: message.text)
                }
                if let tools = message.tools, !tools.isEmpty {
                    Text(tools.map { $0.name }.joined(separator: " · "))
                        .font(.caption2.monospaced()).foregroundStyle(.tertiary).lineLimit(2)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

struct UserBubble: View {
    let text: String
    let pending: Bool
    var body: some View {
        HStack {
            Spacer(minLength: 40)
            Text(MarkdownText.inline(text))
                .padding(.horizontal, 12).padding(.vertical, 8)
                .background(Palette.accent.opacity(pending ? 0.4 : 0.85), in: RoundedRectangle(cornerRadius: 16))
                .foregroundStyle(.white)
        }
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
                        Text(code).font(.caption.monospaced()).padding(8)
                    }
                    .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 8))
                case .heading(let t):
                    Text(Self.inline(t)).font(.headline)
                case .paragraph(let t):
                    Text(Self.inline(t)).font(.callout)
                }
            }
        }
        .textSelection(.enabled)
    }

    enum Block { case paragraph(String), heading(String), code(String) }

    static func blocks(_ text: String) -> [Block] {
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
        case .markdown(let t): MarkdownText(text: t)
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
            .padding(10).frame(maxWidth: .infinity, alignment: .leading)
            .background(tone(p.tone).opacity(0.12), in: RoundedRectangle(cornerRadius: 10))
            .overlay(alignment: .leading) { Rectangle().fill(tone(p.tone)).frame(width: 3) }
        case .keyValue(let p):
            card(p.title) {
                ForEach(Array(p.items.enumerated()), id: \.offset) { _, i in
                    HStack(alignment: .top) {
                        Text(i.key).foregroundStyle(.secondary)
                        Spacer()
                        Text(i.value?.text ?? "").multilineTextAlignment(.trailing).foregroundStyle(i.tone.map(tone) ?? .primary)
                    }.font(.caption)
                }
            }
        case .stat(let p):
            card(nil) {
                Text(p.label).font(.caption).foregroundStyle(.secondary)
                Text(p.value.text + (p.unit.map { " \($0)" } ?? "")).font(.title2.bold())
                if let d = p.detail ?? p.delta { Text(d).font(.caption).foregroundStyle(.secondary) }
            }
        case .statusList(let p):
            card(p.title) {
                ForEach(Array(p.items.enumerated()), id: \.offset) { _, i in
                    HStack(alignment: .top, spacing: 6) {
                        Image(systemName: statusIcon(i.status)).foregroundStyle(statusColor(i.status))
                        VStack(alignment: .leading) {
                            Text(i.text).font(.caption)
                            if let d = i.detail { Text(d).font(.caption2).foregroundStyle(.secondary) }
                        }
                    }
                }
            }
        case .table(let p):
            TableNode(props: p)
        case .beforeAfter(let p):
            card(p.title) {
                if let t = p.before.table { Text(p.before.label ?? "Before").font(.caption.bold()); TableNode(props: t) }
                if let t = p.after.table { Text(p.after.label ?? "After").font(.caption.bold()); TableNode(props: t) }
            }
        case .code(let p):
            MarkdownText(text: "```\n\(p.code)\n```")
        case .card(let p, let children):
            card(p.title) {
                if let s = p.subtitle { Text(s).font(.caption).foregroundStyle(.secondary) }
                ForEach(Array(children.enumerated()), id: \.offset) { _, c in NodeView(node: c) }
            }
        case .row(let children):
            VStack(alignment: .leading, spacing: 8) {
                ForEach(Array(children.enumerated()), id: \.offset) { _, c in NodeView(node: c) }
            }
        case .prRef(let p):
            if let url = URL(string: p.url) {
                Link(destination: url) {
                    Label(p.title ?? p.url, systemImage: "arrow.triangle.pull").font(.caption)
                }
            }
        case .sessionRef(let p):
            Label(p.name + (p.status.map { " · \($0)" } ?? ""), systemImage: "rectangle.stack").font(.caption)
        case .unknown(_, let raw):
            Text(raw).font(.caption2.monospaced()).foregroundStyle(.secondary)
        }
    }

    @ViewBuilder
    private func card<C: View>(_ title: String?, @ViewBuilder _ content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            if let title { Text(title).font(.subheadline.bold()) }
            content()
        }
        .padding(10).frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 10))
    }

    private func tone(_ t: UiTone) -> Color {
        switch t {
        case .success: return Palette.ok
        case .warning: return Palette.warning
        case .error: return Palette.destructive
        case .info: return Palette.accent
        default: return .secondary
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
        case .done: return Palette.ok
        case .running, .pending: return Palette.accent
        case .warning: return Palette.warning
        case .error: return Palette.destructive
        default: return .secondary
        }
    }
}

/// A rich `Table`, scrolled sideways on a phone.
struct TableNode: View {
    let props: UiTableProps
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if let t = props.title { Text(t).font(.subheadline.bold()) }
            ScrollView(.horizontal, showsIndicators: false) {
                Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 6) {
                    GridRow {
                        ForEach(props.columns, id: \.key) { c in Text(c.label ?? c.key).font(.caption2.bold()).foregroundStyle(.secondary) }
                    }
                    Divider()
                    ForEach(Array(props.rows.enumerated()), id: \.offset) { _, r in
                        GridRow {
                            ForEach(props.columns, id: \.key) { c in Text(r.cells[c.key]?.text ?? "").font(.caption) }
                        }
                    }
                }
                .padding(10)
            }
            .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 10))
            if let n = props.note { Text(n).font(.caption2).foregroundStyle(.secondary) }
        }
    }
}
