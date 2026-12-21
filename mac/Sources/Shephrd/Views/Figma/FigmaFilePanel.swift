import SwiftUI

/// The file panel beside the canvas (F7): Pages, Layers and Components of the open Figma file. Pages open tabs; Layers is the open
/// page's tree (a click selects the node on the canvas and brings it into view); Components list the file's components and show the
/// one on the open page. Everything Figma wrote is plain, truncated text.
struct FigmaFilePanel: View {
    enum Section: String, CaseIterable, Identifiable { case pages = "Pages", layers = "Layers", components = "Components"; var id: String { rawValue } }

    /// The panel's width, and the least it narrows to in a narrow window (`ChatSlotMetrics`).
    static let width: CGFloat = 252
    static let minWidth: CGFloat = 200

    @Environment(AppStore.self) private var store
    var model: FigmaDesignModel
    /// The open page's canvas model (nil: no page open or not loaded yet).
    var canvas: CanvasViewerModel?
    @State private var section: Section
    @State private var query = ""
    @State private var expanded: Set<String> = []
    @State private var tree = FigmaLayerTree(nodes: [])
    @State private var treeKey = ""

    init(model: FigmaDesignModel, canvas: CanvasViewerModel?, section: Section = .layers, query: String = "", expanded: Set<String> = []) {
        self.model = model
        self.canvas = canvas
        _section = State(initialValue: section)
        _query = State(initialValue: query)
        let t = FigmaLayerTree(nodes: canvas?.scene?.nodes ?? [])
        _tree = State(initialValue: t)
        _expanded = State(initialValue: expanded.isEmpty ? Set(t.roots.prefix(3)) : expanded)
    }

    var body: some View {
        VStack(spacing: 0) {
            Picker("", selection: $section) { ForEach(Section.allCases) { Text($0.rawValue).tag($0) } }
                .pickerStyle(.segmented).labelsHidden().padding(10)
            Rectangle().fill(Theme.line).frame(height: 1)
            switch section {
            case .pages: pages
            case .layers: layers
            case .components: components
            }
        }
        .frame(minWidth: Self.minWidth, idealWidth: Self.width, maxWidth: Self.width)
        .frame(maxHeight: .infinity, alignment: .top)
        .background(Theme.sheet)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("File panel")
    }

    // MARK: Pages

    private var pages: some View {
        let list = model.file?.pages ?? []
        return ScrollView {
            LazyVStack(spacing: 1) {
                ForEach(list) { p in
                    PanelRow(icon: p.isImported ? "doc.fill" : "doc", title: p.name, trailing: p.removed == true ? "removed" : (p.isImported ? nil : "not imported"),
                             selected: model.tab == .page(p.id)) { model.openPage(p.id) }
                }
                if list.isEmpty { empty("This file has no pages.") }
            }.padding(6)
        }
    }

    // MARK: Layers

    private var layers: some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass").font(.system(size: 11)).foregroundStyle(Theme.textFaint)
                TextField("Search layers", text: $query).textFieldStyle(.plain).font(Theme.font(12.5))
                if !query.isEmpty { Button { query = "" } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(Theme.textFaint) }.buttonStyle(.plain).accessibilityLabel("Clear search") }
            }
            .padding(.horizontal, 10).frame(height: 30)
            .background(Theme.ink2, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .padding(8)
            if let canvas, canvas.scene != nil {
                let r = tree.rows(expanded: expanded, query: query, pinned: canvas.selectedIds)
                if r.rows.isEmpty { empty(query.isEmpty ? "This page has no layers." : "No layer is named “\(String(query.prefix(40)))”.") }
                else {
                    ScrollView {
                        LazyVStack(spacing: 1) {
                            ForEach(r.rows) { row in
                                LayerRowView(row: row, selected: canvas.selectedIds.contains(row.id),
                                             toggle: { if expanded.contains(row.id) { expanded.remove(row.id) } else { expanded.insert(row.id) } },
                                             pick: { canvas.reveal(row.id) })
                            }
                            if r.hidden > 0 { Text("+ \(r.hidden) more. Search to narrow the list.").font(Theme.font(11.5)).foregroundStyle(Theme.textFaint).padding(10) }
                        }.padding(.horizontal, 6).padding(.bottom, 8)
                    }
                }
            } else {
                empty(model.tab == .files || canvas == nil ? "Open a page to see its layers." : "Loading layers…")
            }
        }
        .task(id: canvas?.sceneRevision) { rebuild() }
        .onChange(of: canvas?.selectedIds ?? []) { _, ids in
            // A layer picked on the canvas opens the branches above it, so the row is there to see.
            for id in ids.prefix(1) { expanded.formUnion(tree.ancestors(of: id)) }
            if let c = canvas {
                store.designSelection[c.ref.workspaceId] = ids.isEmpty ? nil
                    : ComposerChip(chip: CanvasChip(canvasId: c.ref.id, version: c.version, nodeIds: ids), canvasName: c.ref.name)
            }
        }
    }

    private func rebuild() {
        guard let s = canvas?.scene else { tree = FigmaLayerTree(nodes: []); return }
        tree = FigmaLayerTree(nodes: s.nodes)
        if expanded.isEmpty { expanded = Set(tree.roots.prefix(3)) }   // the first frames open, the rest closed
    }

    // MARK: Components

    private var components: some View {
        let list = model.file?.components ?? []
        return ScrollView {
            LazyVStack(spacing: 1) {
                ForEach(list) { c in
                    let target = tree.nodeId(figmaId: c.id)
                    PanelRow(icon: "puzzlepiece.extension", title: c.name, trailing: nil, selected: false, onPage: target != nil,
                             help: target == nil ? "Not on the open page" : (c.description ?? "Show on the canvas")) { if let t = target { canvas?.reveal(t) } }
                }
                if list.isEmpty { empty("This file has no components.") }
            }.padding(6)
        }
    }

    private func empty(_ text: String) -> some View {
        Text(text).font(Theme.font(12.5)).foregroundStyle(Theme.textFaint).multilineTextAlignment(.center)
            .frame(maxWidth: .infinity).padding(24)
    }
}

private struct PanelRow: View {
    var icon: String
    var title: String
    var trailing: String?
    var selected: Bool
    /// A positive marker (an accent dot and "On this page"), not a dimmed row: dimming reads as disabled in dark mode.
    var onPage = false
    var help: String?
    var action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Image(systemName: icon).font(.system(size: 11)).foregroundStyle(Theme.icon).frame(width: 16)
                Text(title).font(Theme.font(12.5, selected ? .semibold : .regular)).lineLimit(1).truncationMode(.middle)
                Spacer(minLength: 4)
                if onPage {
                    HStack(spacing: 4) {
                        Circle().fill(Theme.accent).frame(width: 6, height: 6)
                        Text("On this page").font(Theme.font(10.5, .medium)).foregroundStyle(Theme.text).lineLimit(1)
                    }
                    .fixedSize()
                    .accessibilityElement(children: .combine)
                }
                if let trailing { Text(trailing).font(Theme.font(10.5)).foregroundStyle(Theme.textFaint).lineLimit(1) }
            }
            .foregroundStyle(Theme.textStrong)
            .padding(.horizontal, 8).frame(height: 28)
            .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(selected ? Theme.ink3 : hover ? Theme.ink1 : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain).onHover { hover = $0 }.help(help ?? title)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

private struct LayerRowView: View {
    var row: FigmaLayerRow
    var selected: Bool
    var toggle: () -> Void
    var pick: () -> Void
    @State private var hover = false

    var body: some View {
        HStack(spacing: 2) {
            Color.clear.frame(width: FigmaLayerRow.indent(row.depth))
            Button(action: toggle) {
                Image(systemName: "chevron.right").font(.system(size: 8, weight: .bold)).rotationEffect(.degrees(row.expanded ? 90 : 0))
                    .frame(width: 14, height: 20).foregroundStyle(Theme.textFaint).opacity(row.hasChildren ? 1 : 0).contentShape(Rectangle())
            }.buttonStyle(.plain).disabled(!row.hasChildren).accessibilityLabel(row.expanded ? "Collapse" : "Expand")
            Button(action: pick) {
                HStack(spacing: 6) {
                    Image(systemName: Self.icon(row.type)).font(.system(size: 10.5)).foregroundStyle(Theme.icon).frame(width: 14)
                    Text(row.name.isEmpty ? row.type.rawValue.capitalized : row.name).font(Theme.font(12.5)).lineLimit(1).truncationMode(.tail)
                    Spacer(minLength: 4)
                    if row.isLocal { Text("yours").font(Theme.font(10)).foregroundStyle(Theme.accent) }
                }
                .foregroundStyle(Theme.textStrong).contentShape(Rectangle())
            }.buttonStyle(.plain)
        }
        .padding(.horizontal, 4).frame(height: 24)
        .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(selected ? Theme.accent.opacity(0.18) : hover ? Theme.ink1 : .clear))
        .onHover { hover = $0 }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    static func icon(_ t: CanvasNodeType) -> String {
        switch t {
        case .frame: return "number"
        case .text: return "textformat"
        case .image: return "photo"
        case .rect: return "rectangle"
        case .vector: return "scribble.variable"
        case .group: return "square.on.square"
        case .unknown: return "questionmark.square"
        }
    }
}
