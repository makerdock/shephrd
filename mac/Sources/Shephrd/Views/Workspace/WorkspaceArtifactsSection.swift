import AppKit
import SwiftUI

/// What the server adds to a Workspace's artifacts beyond the list the store keeps live: comment counts, a missing entry
/// page and the public link (`GET /api/public-host/artifacts`, full scope over the LAN). Read on appear and whenever the list changes.
@MainActor
@Observable
final class WorkspaceArtifactsModel {
    private(set) var extras: [String: WorkspaceArtifactItem] = [:]
    var expanded = false

    init(extras: WorkspaceArtifacts? = nil) {
        if let extras { self.extras = Dictionary(extras.items.map { ($0.artifact.id, $0) }, uniquingKeysWith: { a, _ in a }) }
    }

    /// A failed read leaves the rows without counts or links.
    func load(_ store: AppStore, workspaceId: String) async {
        guard !store.demo else { return }
        let r = try? await store.api.send(WorkspaceArtifacts.self, "GET", "public-host/artifacts", query: [URLQueryItem(name: "workspace", value: workspaceId)])
        extras = Dictionary((r?.items ?? []).map { ($0.artifact.id, $0) }, uniquingKeysWith: { a, _ in a })
    }
}

/// "Artifacts" in a Workspace's right column, under Prod watch: every page the Workspace's agents published, newest first,
/// with who published it, when, and how many public-host comments it has. A row opens the same viewer the chat chips use;
/// its menu copies or opens the public link while the public host runs.
///
/// Aqua redesign: it sits on paper below the aqua "Needs you" field, never inside it (the mock's `.below`): a 20 pt bold
/// head with the count beside it, then hairline-separated rows (title, one muted line).
struct WorkspaceArtifactsSection: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var rendering
    @State private var model: WorkspaceArtifactsModel
    var workspace: Workspace
    /// False inside the accordion, whose sticky header is the section's head.
    var showsHead = true
    static let collapsedCount = 6

    init(workspace: Workspace, extras: WorkspaceArtifacts? = nil, showsHead: Bool = true) {
        self.workspace = workspace
        self.showsHead = showsHead
        _model = State(initialValue: WorkspaceArtifactsModel(extras: extras))
    }

    var body: some View {
        let list = store.artifacts[workspace.id] ?? []
        let shown = model.expanded ? list : Array(list.prefix(Self.collapsedCount))
        VStack(alignment: .leading, spacing: 0) {
            if showsHead { HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text("Artifacts").font(Theme.font(20, .bold)).tracking(-0.6).foregroundStyle(Theme.textStrong)
                if !list.isEmpty {
                    Text("\(list.count)").font(Theme.font(13, .medium)).foregroundStyle(Theme.text).monospacedDigit()
                        .contentTransition(.numericText())
                }
                Spacer()
            }
            .padding(.bottom, 12) }
            Rectangle().fill(Theme.line).frame(height: 1)
            if list.isEmpty {
                Text("No artifacts yet. Pages the Workspace agent or a Session publishes land here.")
                    .font(Theme.font(12.5)).foregroundStyle(Theme.textFaint)
                    .fixedSize(horizontal: false, vertical: true).padding(.vertical, 14)
                    .motionTransition(Motion.item)
            } else {
                ForEach(shown) { a in
                    VStack(spacing: 0) {
                        WorkspaceArtifactRow(artifact: a, extra: model.extras[a.id])
                        Rectangle().fill(Theme.line).frame(height: 1)
                    }
                    .motionTransition(Motion.item)
                }
                if list.count > Self.collapsedCount {
                    Button { withAnimation(Motion.standard) { model.expanded.toggle() } } label: {
                        Text(model.expanded ? "Show fewer" : "Show all \(list.count)")
                            .font(Theme.font(12.5, .medium)).foregroundStyle(Theme.accent)
                            .frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 10).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .motion(Motion.standard, value: list.map(\.id))
        .task(id: workspace.id) { if !rendering { await store.loadArtifacts(workspace.id) } }
        .task(id: (store.artifacts[workspace.id] ?? []).map { "\($0.id)@\($0.version)" }) {
            if !rendering { await model.load(store, workspaceId: workspace.id) }
        }
    }
}

struct WorkspaceArtifactRow: View {
    @Environment(AppStore.self) private var store
    var artifact: Artifact
    var extra: WorkspaceArtifactItem?
    @State private var hover = false

    private var missing: Bool { extra?.missing ?? false }
    private var comments: Int { extra?.commentCount ?? 0 }
    private var publicUrl: String? { extra?.publicUrl }

    var body: some View {
        Button(action: open) {
            HStack(alignment: .top, spacing: 10) {
                // Aqua: no glyph on a healthy row (the mock's rows are text only); a missing page keeps its warning.
                if missing {
                    Image(systemName: "exclamationmark.triangle")
                        .font(.system(size: 13, weight: .medium)).foregroundStyle(Theme.warning)
                        .frame(width: 16).padding(.top, 2)
                }
                VStack(alignment: .leading, spacing: 3) {
                    Text(artifact.title).font(Theme.font(13.5, .semibold)).foregroundStyle(Theme.textStrong).lineLimit(2)
                        .multilineTextAlignment(.leading)
                        .offset(x: hover ? 6 : 0)
                    Text(subtitle).font(Theme.font(12)).foregroundStyle(missing ? Theme.warning : Theme.text).lineLimit(1)
                }
                Spacer(minLength: 6)
                if comments > 0 {
                    HStack(spacing: 3) {
                        Image(systemName: "bubble.left").font(.system(size: 10.5))
                        Text(comments > 99 ? "99+" : "\(comments)").font(Theme.font(11.5, .medium)).monospacedDigit()
                    }
                    .foregroundStyle(Theme.text).padding(.top, 2)
                    .help(comments == 1 ? "1 comment on the public host" : "\(comments) comments on the public host")
                }
            }
            .padding(.vertical, 11)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        // Hover: the title moves 6 pt (the mock's rows), no filled ground.
        .motion(Motion.quick, value: hover)
        .contextMenu {
            Button("Open", action: open)
            if let url = publicUrl.flatMap(URL.init(string:)) {
                Divider()
                Button { NSPasteboard.general.clearContents(); NSPasteboard.general.setString(url.absoluteString, forType: .string); store.toast = "Copied public link" } label: {
                    Label("Copy public link", systemImage: "link")
                }
                Button { NSWorkspace.shared.open(url) } label: { Label("Open public link", systemImage: "globe") }
            }
        }
        .help(missing ? "The page is gone from disk" : (artifact.summary ?? artifact.title))
    }

    private func open() {
        if missing { store.toast = "This artifact's page is missing from disk"; return }
        store.viewingArtifact = artifact
    }

    private var subtitle: String {
        if missing { return "Page missing" }
        let who = artifact.orchestratorId == nil ? "Workspace agent" : (artifact.ownerName ?? "Session")
        var parts = [who, artifact.updatedDate.formatted(.relative(presentation: .named))]
        if artifact.version > 1 { parts.append("v\(artifact.version)") }
        return parts.joined(separator: " · ")
    }
}

/// `--render-workspace-artifacts <dir>`: the section off screen from fixtures (mixed, no public host, empty, 200 artifacts),
/// then exits. Never an on-screen window.
@MainActor
enum WorkspaceArtifactsSnapshot {
    static let width: CGFloat = 340
    private static let now = Date().timeIntervalSince1970 * 1000

    private static func art(_ n: Int, _ title: String, ago: Double, by: String? = nil, v: Int = 1) -> Artifact {
        let id = "art-" + String(format: "%012x", 0xa1b2c3d4e5 + n)
        let t = now - ago * 60_000
        return Artifact(id: id, workspaceId: "wA", orchestratorId: by == nil ? nil : "wA:t\(n)", ownerName: by ?? "Workspace agent", title: title,
                        kind: n % 3 == 0 ? .plan : .report, format: .html, summary: nil, files: 1, bytes: 12_000, version: v,
                        createdAt: t - 600_000, updatedAt: t, path: "/api/artifacts/\(id)/")
    }

    static func renderAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        guard let ws = store.workspaces.first(where: { $0.id == "wA" }) else { exit(1) }
        let mixed = [
            art(1, "Price alerts for signals — plan", ago: 12, by: "Price alerts", v: 3),
            art(2, "Q4 retention dashboard", ago: 190),
            art(3, "Speed plan: cut cold start from 4s to under 1s by lazy-loading the model and caching the parse of every route table at boot", ago: 60 * 30, by: "Speed plan"),
            art(4, "Mac Artifacts section mockup", ago: 60 * 52, by: "Artifacts section"),
            art(5, "Billing migration comparison", ago: 60 * 24 * 4),
            art(6, "日本語のレポート：週次の振り返りと次の計画 🚀", ago: 60 * 24 * 9, by: "Weekly review"),
            art(7, "Old onboarding mockup", ago: 60 * 24 * 40),
        ]
        func extras(_ list: [Artifact], host: Bool) -> WorkspaceArtifacts {
            WorkspaceArtifacts(publicHostRunning: host, items: list.enumerated().map { (i: Int, a: Artifact) in
                WorkspaceArtifactItem(artifact: a, commentCount: host ? [4, 0, 1, 0, 12, 0, 150][i % 7] : 0, missing: a.title.hasPrefix("Billing"),
                                      publicUrl: host ? "http://box.tail1.ts.net:4850/a/\(a.id)" : nil)
            })
        }
        draw("1-mixed", ws, mixed, extras(mixed, host: true), store, out)
        draw("2-no-public-host", ws, mixed, extras(mixed, host: false), store, out)
        draw("3-empty", ws, [], nil, store, out)
        let many = (0..<200).map { (n: Int) -> Artifact in art(100 + n, "Artifact \(n + 1) — weekly report", ago: Double(n) * 90, by: n % 2 == 0 ? "Session \(n)" : nil) }
        draw("4-two-hundred", ws, many, extras(many, host: true), store, out)
        exit(0)
    }

    private static func draw(_ name: String, _ ws: Workspace, _ list: [Artifact], _ extras: WorkspaceArtifacts?, _ store: AppStore, _ out: URL) {
        store.artifacts[ws.id] = list
        let view = WorkspaceArtifactsSection(workspace: ws, extras: extras)
            .padding(14).frame(width: width, alignment: .topLeading)
            .environment(store).environment(\.renderingSnapshot, true)
            .background(Theme.surface).environment(\.colorScheme, RenderAppearance.scheme)
        let host = NSHostingView(rootView: view)
        host.appearance = RenderAppearance.ns
        host.frame = NSRect(origin: .zero, size: host.fittingSize)
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        host.layoutSubtreeIfNeeded()
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { exit(1) }
        host.cacheDisplay(in: host.bounds, to: rep)
        try? rep.representation(using: .png, properties: [:])?.write(to: out.appendingPathComponent("\(name).png"))
        print(name)
    }
}
