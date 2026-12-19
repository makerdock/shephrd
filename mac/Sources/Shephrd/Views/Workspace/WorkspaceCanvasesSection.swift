import SwiftUI

/// "Canvases" in a Workspace's right column, next to Artifacts: the Workspace's design canvases, newest first, each with
/// its node count, last edit and version, and a New canvas button. A row opens the canvas viewer (`Views/Canvas/`).
/// Nothing here touches a web view: the page is built when a canvas is opened.
struct WorkspaceCanvasesSection: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var rendering
    var workspace: Workspace
    /// The head's size: 20 as a column section, smaller under the accordion's Artifacts.
    var headSize: CGFloat = 20
    @State private var creating = false

    var body: some View {
        let list = store.canvases[workspace.id] ?? []
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text("Canvases").font(Theme.font(headSize, .bold)).tracking(-0.6).foregroundStyle(Theme.textStrong)
                if !list.isEmpty {
                    Text("\(list.count)").font(Theme.font(13, .medium)).foregroundStyle(Theme.text).monospacedDigit()
                        .contentTransition(.numericText())
                }
                Spacer()
                Button { store.openFigma(workspaceId: workspace.id) } label: { Label("Figma", systemImage: "square.on.square") }
                    .buttonStyle(OutlineCapsuleButtonStyle(size: 12, horizontal: 10, height: 24))
                    .disabled(store.demo)
                    .help("Open Figma files in this Workspace")
                Button { create() } label: { Label("New", systemImage: "plus") }
                    .buttonStyle(OutlineCapsuleButtonStyle(size: 12, horizontal: 10, height: 24))
                    .disabled(creating || store.demo)
                    .help("A new empty canvas")
            }
            .padding(.bottom, 8)
            if list.isEmpty {
                Text("No canvases yet. A canvas is a design board for this Workspace: frames, text and images, saved as you edit.")
                    .font(Theme.font(12.5)).foregroundStyle(Theme.textFaint)
                    .fixedSize(horizontal: false, vertical: true).padding(.vertical, 10)
            } else {
                ForEach(list) { c in
                    WorkspaceCanvasRow(canvas: c).motionTransition(Motion.item)
                }
            }
        }
        .motion(Motion.standard, value: list.map(\.id))
        .task(id: workspace.id) { if !rendering { await store.loadCanvases(workspace.id) } }
    }

    private func create() {
        creating = true
        Task {
            await store.createCanvas(workspaceId: workspace.id, name: Self.newName(existing: store.canvases[workspace.id] ?? []))
            creating = false
        }
    }

    /// "Untitled canvas", then "Untitled canvas 2"… (the server does not require unique names; people do).
    static func newName(existing: [CanvasSummary]) -> String {
        let taken = Set(existing.map(\.name))
        if !taken.contains("Untitled canvas") { return "Untitled canvas" }
        var n = 2
        while taken.contains("Untitled canvas \(n)") { n += 1 }
        return "Untitled canvas \(n)"
    }
}

struct WorkspaceCanvasRow: View {
    @Environment(AppStore.self) private var store
    var canvas: CanvasSummary
    @State private var hover = false

    var body: some View {
        Button { store.openCanvasOrFigma(canvas) } label: {
            VStack(alignment: .leading, spacing: 3) {
                Text(canvas.name).font(Theme.font(13.5, .semibold)).foregroundStyle(Theme.textStrong).lineLimit(2)
                    .multilineTextAlignment(.leading)
                    .offset(x: hover ? 6 : 0)
                Text(Self.subtitle(canvas)).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, 11)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .motion(Motion.quick, value: hover)
        .accessibilityLabel("\(canvas.name), \(Self.subtitle(canvas))")
    }

    static func subtitle(_ c: CanvasSummary) -> String {
        let nodes = c.nodeCount == 1 ? "1 node" : "\(c.nodeCount) nodes"
        var parts = [nodes, c.updatedDate.formatted(.relative(presentation: .named))]
        if c.version > 1 { parts.append("v\(c.version)") }
        return parts.joined(separator: " · ")
    }
}
