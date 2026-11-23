import AppKit
import SwiftUI

// Session and PR references in chat text, drawn as inline chips. `ChatRefs` finds them; this file resolves them
// against the fleet, splits a message into text and chip segments, and draws the chips with a `TextRenderer`, so the
// message stays one `Text`: it wraps, selects and copies as readable text ("Watcher Guru hourly feed source",
// "#2,532 · Fix share sheet"), and a click goes through the chip's link to `AppStore.open`.

/// How a chip looks: a Session's status dot, or a PR's state (the colour of its PR glyph).
enum ChipStyle: Hashable {
    case session(ProjectMark?)
    case pr(ChipPRState)
    case artifact(ArtifactStatus)
}

enum ChipPRState: Hashable {
    case open, draft, merged, closed, unknown

    init(_ s: PRState) {
        switch s {
        case .draft: self = .draft
        case .review, .approved: self = .open
        case .merged: self = .merged
        case .closed: self = .closed
        case .unknown: self = .unknown
        }
    }

    init(_ s: String?) {
        switch s?.lowercased() {
        case "open"?: self = .open
        case "draft"?: self = .draft
        case "merged"?: self = .merged
        case "closed"?: self = .closed
        default: self = .unknown
        }
    }

    /// The PR glyph for this state.
    var symbol: String {
        switch self {
        case .merged: return "arrow.triangle.merge"
        case .closed: return "xmark.circle"
        default: return "arrow.triangle.pull"
        }
    }

    var label: String? {
        switch self {
        case .open: return "open"
        case .draft: return "draft"
        case .merged: return "merged"
        case .closed: return "closed"
        case .unknown: return nil
        }
    }
}

struct ChatChip: Hashable {
    var label: String
    var url: URL
    var style: ChipStyle
    /// A PR chip's GitHub URL: hovering it shows `PRDetail`, the same model as the PR card.
    var prURL: String? = nil
}

enum ChatSegment: Hashable {
    case text(AttributedString)
    case chip(ChatChip)
}

/// A PR the app knows about in a Workspace: from plans, the ledger, Needs you, closed Sessions, or a link in the text.
struct KnownPR: Hashable {
    var number: Int
    var url: String?
    var title: String?
    var state: ChipPRState
    /// The Project whose plan lists it, opened when there is no URL.
    var orchestratorId: String?
}

extension Links {
    /// `shephrd://pr?url=<github url>&workspace=<id>`: the Needs-you card for that PR if there is one, else GitHub.
    static func pr(url: String?, workspaceId: String?, orchestratorId: String?) -> URL {
        var c = URLComponents()
        c.scheme = "shephrd"
        c.host = "pr"
        c.queryItems = [("url", url), ("workspace", workspaceId), ("orchestrator", orchestratorId)]
            .compactMap { k, v in v.map { URLQueryItem(name: k, value: $0) } }
        return c.url!
    }

    /// `owner/repo` of a GitHub PR URL.
    static func repo(ofPR url: String) -> String? {
        let parts = url.split(separator: "/")
        guard let i = parts.firstIndex(of: "github.com"), parts.count > i + 2 else { return nil }
        return "\(parts[i + 1])/\(parts[i + 2])"
    }
}

extension AppStore {
    /// Chip labels are cut here; the full name is a click away.
    static let chipMaxLabel = 36

    /// Every PR this Workspace knows by number, plus PR links in `text`. First source wins: plans (titles and
    /// states), Needs you, the ledger, closed Sessions, the text.
    func knownPRs(workspaceId: String?, text: String) -> [Int: KnownPR] {
        var out: [Int: KnownPR] = [:]
        func add(_ p: KnownPR) {
            if var cur = out[p.number] {
                cur.url = cur.url ?? p.url
                cur.title = cur.title ?? p.title
                if cur.state == .unknown { cur.state = p.state }
                out[p.number] = cur
            } else { out[p.number] = p }
        }
        if let ws = workspaces.first(where: { $0.id == workspaceId }) {
            // Live status (`GET /prs`, the Needs-you feed) for this Workspace's repo beats what a plan last said.
            let repo = ws.profile?.github
            for p in prStatus.values where repo == nil || p.repo == repo {
                guard let n = p.number else { continue }
                add(KnownPR(number: n, url: p.url, title: p.title, state: ChipPRState(p.state)))
            }
            for o in ws.orchestrators {
                guard let plan = plan(for: o) else { continue }
                for pr in plan.pullRequests + (plan.finalPr.map { [$0] } ?? []) {
                    add(KnownPR(number: pr.number, url: pr.url, title: pr.title, state: ChipPRState(pr.state), orchestratorId: o.id))
                }
            }
            for item in attention[ws.id] ?? [] {
                guard let pr = item.pr, let n = pr.number ?? Int(pr.url.split(separator: "/").last ?? "") else { continue }
                add(KnownPR(number: n, url: pr.url, title: pr.title, state: ChipPRState(pr.state), orchestratorId: item.orchestratorId))
            }
            for r in requests[ws.id] ?? [] {
                for pr in r.prs {
                    guard let n = pr.number ?? Int(pr.url.split(separator: "/").last ?? "") else { continue }
                    add(KnownPR(number: n, url: pr.url, title: pr.title, state: .unknown))
                }
            }
            for c in ws.closedSessions {
                for pr in c.prs {
                    guard let n = pr.number ?? Int(pr.url.split(separator: "/").last ?? "") else { continue }
                    add(KnownPR(number: n, url: pr.url, title: nil, state: ChipPRState(pr.state)))
                }
            }
        }
        for u in Links.prURLs(in: text) {
            if let n = Int(u.split(separator: "/").last ?? "") { add(KnownPR(number: n, url: u, title: nil, state: .unknown)) }
        }
        return out
    }

    /// The GitHub repo a bare "PR #n" in this Workspace refers to: the Workspace's remote, else the repo of a known PR.
    func contextRepo(workspaceId: String?, known: [Int: KnownPR]) -> String? {
        if let g = workspaces.first(where: { $0.id == workspaceId })?.profile?.github, !g.isEmpty { return g }
        return known.values.compactMap { $0.url.flatMap(Links.repo(ofPR:)) }.first
    }

    /// Projects by title, for names the agent writes out.
    private func sessionsByName() -> [String: Orchestrator] {
        var out: [String: Orchestrator] = [:]
        for ws in workspaces {
            for o in ws.orchestrators where !o.isWorkspaceAgent {
                let t = title(of: o)
                if out[t.lowercased()] == nil { out[t.lowercased()] = o }
            }
        }
        return out
    }

    /// A message as text and chip segments: inline markdown, file/URL/@mention links on the text, and chips for every
    /// Session and PR reference that resolves (never inside inline code or a markdown link).
    func chatSegments(_ text: String, workspaceId: String? = nil) -> [ChatSegment] {
        let opts = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        var attr = (try? AttributedString(markdown: text, options: opts)) ?? AttributedString(text)
        let plain = String(attr.characters)
        let wsId = workspaceId ?? selectedWorkspace?.id
        let known = knownPRs(workspaceId: wsId, text: text)
        let repo = contextRepo(workspaceId: wsId, known: known)
        let names = sessionsByName()

        let context = ChatRefContext(
            isSession: { [unowned self] in herdrTarget($0) != nil },
            sessionNames: Array(names.values.map { title(of: $0) }),
            isPR: { n, explicit in known[n] != nil || (explicit && repo != nil) },
            isArtifact: { [unowned self] in knownArtifact($0) != nil }
        )
        let skip = ChatRefs.codeRanges(in: attr) + ChatRefs.linkRanges(in: attr)
        let matches = ChatRefs.find(in: plain, skipping: skip, context: context)

        applyLinks(&attr, plain: plain, excluding: matches.map(\.range))

        var out: [ChatSegment] = []
        var cursor = attr.startIndex
        for m in matches {
            guard let chip = chip(for: m.ref, known: known, repo: repo, names: names, workspaceId: wsId),
                  let r = Range(m.range, in: plain),
                  let lower = AttributedString.Index(r.lowerBound, within: attr),
                  let upper = AttributedString.Index(r.upperBound, within: attr) else { continue }
            if cursor < lower { out.append(.text(AttributedString(attr[cursor..<lower]))) }
            out.append(.chip(chip))
            cursor = upper
        }
        if cursor < attr.endIndex { out.append(.text(AttributedString(attr[cursor..<attr.endIndex]))) }
        return out
    }

    private func chip(for ref: ChatRef, known: [Int: KnownPR], repo: String?, names: [String: Orchestrator], workspaceId: String?) -> ChatChip? {
        func cut(_ s: String) -> String { s.count > Self.chipMaxLabel ? String(s.prefix(Self.chipMaxLabel - 1)) + "…" : s }
        switch ref {
        case .session(let id):
            guard let (name, url) = herdrTarget(id) else { return nil }
            let o = orchestrator(id) ?? workspaces.lazy.flatMap(\.orchestrators).first { $0.agents.contains { $0.paneId == id } }
            return ChatChip(label: cut(name), url: url, style: .session(o.map { ProjectMark.of($0, plan: plan(for: $0)) }))
        case .sessionName(let written):
            guard let o = names[written.lowercased()] else { return nil }
            return ChatChip(label: cut(title(of: o)), url: Links.orchestrator(o.id), style: .session(ProjectMark.of(o, plan: plan(for: o))))
        case .pr(let n, _):
            let k = known[n]
            let url = k?.url ?? repo.map { "https://github.com/\($0)/pull/\(n)" }
            guard url != nil || k?.orchestratorId != nil else { return nil }
            let detail = k?.title.map(cut) ?? k?.state.label
            let label = "#\(ChatRefs.formatted(n))" + (detail.map { " · \($0)" } ?? "")
            return ChatChip(label: label, url: Links.pr(url: url, workspaceId: workspaceId, orchestratorId: k?.orchestratorId),
                            style: .pr(k?.state ?? .unknown), prURL: url)
        case .artifact(let id):
            guard let a = knownArtifact(id) else { return nil }
            return ChatChip(label: cut(a.title), url: Links.artifact(id), style: .artifact(a.status))
        }
    }

    /// Opens a `shephrd://pr` link: its Needs-you card when one is open, else the PR on GitHub, else its Project.
    func openPR(_ url: URL) {
        let q = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        func v(_ k: String) -> String? { q.first { $0.name == k }?.value }
        let pr = v("url")
        if let pr, let ws = v("workspace"),
           let item = attentionItems(ws).first(where: { $0.pr?.url == pr }) {
            openWorkspaceAgent(ws)
            attentionCurrent[ws] = item.id
            return
        }
        if let pr, let u = URL(string: pr) { NSWorkspace.shared.open(u); return }
        if let o = v("orchestrator"), orchestrator(o) != nil { jump(to: o); return }
        toast = "No link for that PR"
    }
}

// MARK: - Drawing

/// Tags a chip's run in a `Text`, so `ChipTextRenderer` can draw the chip behind it. `id` groups the runs of one chip.
@available(macOS 15, *)
struct ChipAttribute: TextAttribute {
    var id: Int
    var style: ChipStyle
}

/// The chips' frames from the last draw, in the text's coordinates. A plain reference so drawing doesn't invalidate
/// the view.
final class ChipHits {
    var rects: [Int: CGRect] = [:]
}

@available(macOS 15, *)
struct ChipTextRenderer: TextRenderer {
    var hovered: Int?
    var hits: ChipHits
    /// False on the layer under selectable text: chips only, the glyphs come from the layer on top.
    var drawsGlyphs = true

    /// Space the chip's padding characters leave for the dot or glyph, from the chip's leading edge.
    static let iconInset: CGFloat = 6

    func draw(layout: Text.Layout, in ctx: inout GraphicsContext) {
        var frames: [Int: CGRect] = [:]
        var chips: [(id: Int, rect: CGRect, style: ChipStyle)] = []
        for line in layout {
            var onLine: [Int: (CGRect, ChipStyle)] = [:]
            for run in line {
                guard let a = run[ChipAttribute.self] else { continue }
                let r = run.typographicBounds.rect
                onLine[a.id] = onLine[a.id].map { ($0.0.union(r), $0.1) } ?? (r, a.style)
            }
            for (id, v) in onLine.sorted(by: { $0.key < $1.key }) {
                let rect = v.0.insetBy(dx: 1, dy: -1.5)
                chips.append((id, rect, v.1))
                frames[id] = frames[id].map { $0.union(rect) } ?? rect
            }
        }
        hits.rects = frames

        for c in chips {
            let hover = c.id == hovered
            let shape = Path(roundedRect: c.rect, cornerRadius: Theme.radiusSm)
            ctx.fill(shape, with: .color(hover ? Theme.ink4 : Theme.ink2))
            ctx.stroke(shape, with: .color(hover ? Theme.ink5 : Theme.line), lineWidth: 1)
            let mid = c.rect.midY
            let x = c.rect.minX + Self.iconInset
            switch c.style {
            case .session(let mark):
                let dot = CGRect(x: x, y: mid - 3, width: 6, height: 6)
                switch mark {
                case .draft?, .handedOff?:
                    ctx.stroke(Path(ellipseIn: dot.insetBy(dx: 0.5, dy: 0.5)), with: .color(ChipPalette.color(mark)), lineWidth: 1.2)
                default:
                    ctx.fill(Path(ellipseIn: dot), with: .color(ChipPalette.color(mark)))
                }
            case .pr(let state):
                var glyph = ctx.resolve(Image(systemName: state.symbol))
                glyph.shading = .color(ChipPalette.color(state))
                ctx.draw(glyph, in: CGRect(x: x - 1, y: mid - 4.5, width: 9, height: 9))
            case .artifact(let status):
                var glyph = ctx.resolve(Image(systemName: "doc.text"))
                glyph.shading = .color(ArtifactStatusBadge.color(status))
                ctx.draw(glyph, in: CGRect(x: x - 1, y: mid - 4.5, width: 9, height: 9))
            }
        }
        if drawsGlyphs { for line in layout { for run in line { ctx.draw(run) } } }
    }
}

/// Chip colours, shared by the TextKit chip (`ChipCell`) and the off-screen renderer.
enum ChipPalette {
    static func color(_ mark: ProjectMark?) -> Color {
        switch mark {
        case .running?, .handedOff?: return Theme.accent
        case .needsYou?: return Theme.warning
        case .review?: return Theme.ok
        case .draft?: return Theme.text
        case .done?, .idle?, nil: return Theme.textFaint
        }
    }

    static func color(_ s: ChipPRState) -> Color {
        switch s {
        case .open: return Theme.ok
        case .merged: return Theme.merged
        case .closed: return Theme.destructive
        case .draft, .unknown: return Theme.icon
        }
    }
}

/// A message's text with chips. Live: `ChatTextView` (TextKit: selection, copy as labels, hover, PR popovers). In
/// off-screen renders (`ImageRenderer` can't draw an NSView): one `Text` drawn by `ChipTextRenderer` (macOS 15+), or a
/// tinted run on macOS 14.
struct ChipText: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var snapshot
    var segments: [ChatSegment]
    var size: CGFloat
    var color: Color
    var lineSpacing: CGFloat = 5

    /// Kerning on zero-width word joiners makes room for the icon and padding in the off-screen `Text`; spaces would
    /// let the line break between the icon and the label. The label's spaces become no-break spaces.
    static let leadingRoom: CGFloat = 17
    static let trailingRoom: CGFloat = 6

    static func chipString(_ chip: ChatChip, size: CGFloat) -> AttributedString {
        var lead = AttributedString("\u{2060}")
        lead.kern = leadingRoom
        var label = AttributedString(chip.label.replacingOccurrences(of: " ", with: "\u{00A0}"))
        label.kern = 0
        var tail = AttributedString("\u{2060}")
        tail.kern = trailingRoom
        var a = lead + label + tail
        a.link = chip.url
        a.font = Theme.font(size - 1.5, .medium)
        a.foregroundColor = Theme.textStrong
        return a
    }

    var body: some View {
        if !snapshot {
            ChatTextView(segments: segments, size: size, color: color, lineSpacing: lineSpacing,
                         popoverContent: { [store] url in AnyView(PRPopoverContent(url: url).environment(store)) })
        } else if #available(macOS 15, *) {
            text.textRenderer(ChipTextRenderer(hovered: nil, hits: ChipHits()))
        } else {
            Text(flattened)
        }
    }

    @available(macOS 15, *)
    private var text: Text {
        var out = Text("")
        for (i, s) in segments.enumerated() {
            switch s {
            case .text(let a):
                out = out + Text(a)
            case .chip(let c):
                out = out + Text(Self.chipString(c, size: size)).customAttribute(ChipAttribute(id: i, style: c.style))
            }
        }
        return out
    }

    /// macOS 14 snapshots: the chip as a tinted run.
    private var flattened: AttributedString {
        var out = AttributedString()
        for s in segments {
            switch s {
            case .text(let a): out += a
            case .chip(let c):
                var a = Self.chipString(c, size: size)
                a.backgroundColor = Theme.ink4
                out += a
            }
        }
        return out
    }
}

