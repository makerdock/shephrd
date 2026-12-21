import AppKit
import SwiftUI

/// The Figma design workspace over the page area (`RootView`, like the canvas viewer, but the side chat stays): a toolbar, then a tab
/// strip (Files, one tab per open page, "+", Update) over the Files grid or the open page's canvas.
struct FigmaDesignView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.openSettings) private var openSettings
    @Environment(\.renderingSnapshot) private var rendering
    var ref: FigmaRef
    var onClose: () -> Void
    @State private var model: FigmaDesignModel
    /// The canvas models of the open page tabs, owned here so the file panel can read the layers of the one shown.
    @State private var canvases = CanvasModelCache()
    /// A close, an Update or a Back that would drop edits the server doesn't have: asks first.
    @State private var unsavedAsk: UnsavedAsk?

    private struct UnsavedAsk: Identifiable { let id = UUID(); var names: [String]; var proceed: () -> Void; var cancel: () -> Void }

    /// Runs `action` once every open page's edits are stored; when some can't be (offline, a conflict), asks first.
    /// "Keep editing" runs `cancel` (the store undoes the navigation that asked).
    private func guarded(keys: Set<String>? = nil, cancel: @escaping () -> Void = {}, _ action: @escaping () -> Void) {
        canvases.leave(keys, action) { names, proceed in unsavedAsk = UnsavedAsk(names: names, proceed: proceed, cancel: cancel) }
    }

    /// The cache key of an open page tab.
    private func canvasKey(_ id: String) -> String? {
        model.page(id)?.canvasId.map { "\($0)#\(model.pageRevision[id] ?? 0)" }
    }

    init(ref: FigmaRef, api: APIClient, onClose: @escaping () -> Void) {
        self.ref = ref
        self.onClose = onClose
        _model = State(initialValue: FigmaDesignModel(workspaceId: ref.workspaceId, service: api))
    }

    /// Off-screen renders and tests: a model built by the caller.
    init(model: FigmaDesignModel, ref: FigmaRef, onClose: @escaping () -> Void = {}) {
        self.ref = ref
        self.onClose = onClose
        _model = State(initialValue: model)
    }

    var body: some View {
        VStack(spacing: 0) {
            toolbar
            Rectangle().fill(Theme.line).frame(height: 1)
            HStack(spacing: 0) {
                if model.file != nil {
                    FigmaFilePanel(model: model, canvas: currentCanvas)
                    Rectangle().fill(Theme.line).frame(width: 1)
                }
                VStack(spacing: 0) {
                    tabStrip
                    Rectangle().fill(Theme.line).frame(height: 1)
                    content
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
                .frame(minWidth: ChatSlotMetrics.canvasFloor)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.surface)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Figma design workspace")
        .task {
            guard !rendering else { return }
            await model.load()
            if let key = ref.fileKey { await model.open(key: key, pageId: ref.pageId) }
        }
        .confirmationDialog("Discard unsaved changes?", isPresented: Binding(get: { unsavedAsk != nil }, set: { if !$0 { unsavedAsk = nil } }), titleVisibility: .visible, presenting: unsavedAsk) { ask in
            Button("Discard changes", role: .destructive) { ask.proceed() }
            Button("Keep editing", role: .cancel) { ask.cancel() }
        } message: { ask in
            Text("Not stored on the server yet: \(ask.names.map { Self.clip($0, 40) }.joined(separator: ", ")).")
        }
        .onChange(of: openCanvasKeys) { _, keys in canvases.retain(keys) }
        .onAppear { store.figmaLeaveGuard = { proceed, cancel in guarded(cancel: cancel, proceed) } }
        .onDisappear { if store.viewingFigma == nil { store.figmaLeaveGuard = nil }; canvases.removeAll(); store.designSelection[model.workspaceId] = nil }
        .onChange(of: model.tab) { _, tab in if tab == .files { store.designSelection[model.workspaceId] = nil } }
        .background {
            Button("") { guarded(onClose) }.keyboardShortcut("[", modifiers: .command).disabled(store.showPalette)
                .buttonStyle(.plain).frame(width: 0, height: 0).opacity(0).accessibilityHidden(true)
        }
    }

    /// The cache keys of the open page tabs (a closed tab, or a page that was updated, loses its model).
    private var openCanvasKeys: Set<String> {
        Set(model.openPages.compactMap { id in model.page(id)?.canvasId.map { "\($0)#\(model.pageRevision[id] ?? 0)" } })
    }

    /// The canvas model of the selected page, if it has one.
    private var currentCanvas: CanvasViewerModel? {
        guard case .page(let id) = model.tab, let p = model.page(id), let cid = p.canvasId, !model.importing.contains(id), model.importErrors[id] == nil else { return nil }
        return canvases.model("\(cid)#\(model.pageRevision[id] ?? 0)") { canvasModel(cid, p.name) }
    }

    private func canvasModel(_ cid: String, _ name: String) -> CanvasViewerModel {
        let m = CanvasViewerModel(ref: CanvasRef(workspaceId: model.workspaceId, id: cid, name: name), service: store.api)
        m.onSaved = { store.noteCanvasSaved($0) }
        return m
    }

    private func showKeys() {
        AppUpdate.shared.settingsTab = .keys
        openSettings()
    }

    // MARK: Toolbar

    private var toolbar: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            ViewerBackButton(help: "Back (⌘[)", action: { guarded(onClose) })
            VStack(alignment: .leading, spacing: 2) {
                Text(model.file?.name ?? "Figma").font(Theme.font(15, .bold)).tracking(-0.3).foregroundStyle(Theme.textStrong)
                    .lineLimit(1).truncationMode(.middle)
                Text(subtitle).font(Theme.font(11.5)).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.tail)
            }
            .frame(minWidth: 170, alignment: .leading)
            .layoutPriority(1)
            Spacer(minLength: 12)
            connectionChip.fixedSize().layoutPriority(2)
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
    }

    private var subtitle: String {
        guard let f = model.file else { return "Design files linked to this Workspace" }
        var parts = ["\(f.livePages.count) page\(f.livePages.count == 1 ? "" : "s")"]
        if let o = f.owner, !o.isEmpty { parts.append(o) }
        return parts.joined(separator: "  ·  ")
    }

    @ViewBuilder private var connectionChip: some View {
        let c = Self.connection(model.status)
        HStack(spacing: 6) {
            Circle().fill(c.color).frame(width: 7, height: 7)
            Text(c.text).font(Theme.font(12, .medium)).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.tail)
        }
        .help(c.help)
        .accessibilityElement(children: .combine)
    }

    /// What the connection chip says for the server's Figma status (pure, for tests).
    static func connection(_ s: FigmaStatus?) -> (text: String, color: Color, help: String) {
        guard let s else { return ("Figma", Theme.textFaint, "Reading the connection") }
        switch s.state {
        case .ok: return (s.user.map { "Connected · \(String($0.handle.prefix(40)))" } ?? "Connected", Theme.ok, "Figma accepted the token")
        case .unknown: return ("Token set", Theme.textFaint, "Not used yet")
        case .unconfigured: return ("Not connected", Theme.warning, "Add a token in Settings → Keys & secrets")
        case .invalid: return ("Token refused", Theme.warning, "Figma refused the token")
        case .limited: return ("Rate limited", Theme.warning, "Figma is rate limiting this server")
        case .other: return ("Figma", Theme.textFaint, "")
        }
    }

    // MARK: Tabs

    private var tabStrip: some View {
        HStack(spacing: 6) {
            FigmaTab(title: "Files", icon: "square.grid.2x2", selected: model.tab == .files, closable: false, action: { model.tab = .files }, close: {})
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 4) {
                    ForEach(model.openPages, id: \.self) { id in
                        FigmaTab(title: model.page(id)?.name ?? id, icon: nil, selected: model.tab == .page(id), closable: true,
                                 action: { model.tab = .page(id) }, close: { guarded(keys: canvasKey(id).map { [$0] } ?? []) { model.closeTab(id) } })
                            .motionTransition(Motion.item)
                    }
                }
                .padding(.vertical, 2)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            addMenu
            Spacer(minLength: 0).frame(width: 0)
            updateButton
        }
        .padding(.horizontal, 12).padding(.vertical, 6)
        .motion(Motion.standard, value: model.openPages)
    }

    @ViewBuilder private var addMenu: some View {
        let pages = model.closedPages
        let allOpen = model.file != nil && pages.isEmpty && !model.openPages.isEmpty
        Menu {
            ForEach(pages) { p in Button(String(p.name.prefix(80))) { model.openPage(p.id) } }
        } label: {
            Image(systemName: "plus").font(.system(size: 12, weight: .semibold)).frame(width: 26, height: 26).contentShape(Rectangle())
        }
        .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
        .disabled(pages.isEmpty)
        .help(model.file == nil ? "Open a file first" : (model.file?.livePages.isEmpty ?? true) ? "This file has no pages" : allOpen ? "Every page is open" : pages.isEmpty ? "No other pages to open" : "Open another page")
        .accessibilityLabel("Open another page")
    }

    @ViewBuilder private var updateButton: some View {
        // Ticks every second while a wait is on (the label counts down), and once a minute otherwise.
        if model.limitedUntil != nil {
            TimelineView(.periodic(from: .now, by: 1)) { ctx in updateLabelButton(ctx.date) }
        } else {
            TimelineView(.everyMinute) { ctx in updateLabelButton(ctx.date) }
        }
    }

    private func updateLabelButton(_ date: Date) -> some View {
        let l = model.updateLabel(at: date)
        let warn: Bool = { if case .failed = model.update { return true }; if case .partial = model.update { return true }; return model.limitedUntil != nil }()
        return Button { guarded { Task { await model.updateFile() } } } label: {
            HStack(spacing: 6) {
                if model.update == .checking { ProgressView().controlSize(.small).scaleEffect(0.6).frame(width: 12, height: 12) }
                else { Image(systemName: warn ? "exclamationmark.triangle.fill" : "arrow.triangle.2.circlepath").font(.system(size: 11, weight: .semibold)) }
                Text(l.title).lineLimit(1).monospacedDigit().contentTransition(.numericText())
            }
        }
        .buttonStyle(OutlineCapsuleButtonStyle(size: 12, foreground: warn ? Theme.warning : Theme.textStrong, horizontal: 11, height: 26))
        .disabled(!model.canUpdate)
        .help(l.detail ?? "")
        .accessibilityLabel("Update from Figma")
        .accessibilityValue(l.title)
    }

    // MARK: Content

    @ViewBuilder private var content: some View {
        switch model.tab {
        case .files:
            if let f = model.file, f.livePages.isEmpty {
                state(spinner: false, "“\(Self.clip(f.name))” has no pages", "Figma lists no pages in this file. Update to check again, or pick another file.",
                      action: ("Back to Files", { model.closeFile() }))
            } else {
                FigmaFilesGrid(model: model, openSettings: showKeys)
            }
        case .page(let id):
            pageContent(id)
        }
    }

    @ViewBuilder private func pageContent(_ id: String) -> some View {
        if let p = model.page(id) {
            if model.importing.contains(id) {
                state(spinner: true, "Importing “\(Self.clip(p.name))”", "Reading the page from Figma and bringing its images. A big page takes a minute.")
            } else if let e = model.importErrors[id] {
                state(spinner: false, "Couldn't import this page", e, action: ("Try again", { Task { await model.importPage(id) } }))
            } else if let cid = p.canvasId {
                VStack(spacing: 0) {
                    if p.removed == true { banner("Figma no longer lists this page. This is the last copy that was imported.") }
                    else if p.truncated { banner("This page is larger than the 20,000-node limit, so part of it is left out.") }
                    let key = "\(cid)#\(model.pageRevision[id] ?? 0)"
                    CanvasViewer(model: canvases.model(key) { canvasModel(cid, p.name) }, embedded: true)
                        .id(key)
                }
            } else {
                state(spinner: false, "“\(Self.clip(p.name))” is not imported yet", "Import it to open it here as a canvas.", action: ("Import page", { Task { await model.importPage(id) } }))
            }
        } else {
            state(spinner: false, "That page is gone", "Figma no longer lists it.", action: ("Back to Files", { model.tab = .files }))
        }
    }

    private func banner(_ text: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "info.circle.fill").foregroundStyle(Theme.warning)
            Text(text).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(2)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 16).padding(.vertical, 8)
        .background(Theme.warning.opacity(0.10))
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
    }

    private func state(spinner: Bool, _ title: String, _ text: String, action: (String, () -> Void)? = nil) -> some View {
        VStack(spacing: 10) {
            if spinner { ProgressView().controlSize(.small) } else { Image(systemName: "square.dashed").font(.system(size: 24, weight: .light)).foregroundStyle(Theme.iconFaint) }
            Text(title).font(Theme.font(14, .semibold)).foregroundStyle(Theme.textStrong).lineLimit(2).multilineTextAlignment(.center)
            Text(text).font(Theme.font(12.5)).foregroundStyle(Theme.text).multilineTextAlignment(.center).frame(maxWidth: 420)
            if let action { Button(action.0, action: action.1).buttonStyle(OutlineCapsuleButtonStyle()) }
        }
        .padding(28)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    static func clip(_ s: String, _ n: Int = 60) -> String { s.count > n ? String(s.prefix(n)) + "…" : s }
}

/// A tab: an icon or the page's name (one line, truncated in the middle so "…v2 final" stays visible), a close button on pages.
struct FigmaTab: View {
    var title: String
    var icon: String?
    var selected: Bool
    var closable: Bool
    var action: () -> Void
    var close: () -> Void
    @State private var hover = false

    var body: some View {
        HStack(spacing: 6) {
            Button(action: action) {
                HStack(spacing: 6) {
                    if let icon { Image(systemName: icon).font(.system(size: 11, weight: .medium)) }
                    Text(title).font(Theme.font(12.5, selected ? .semibold : .medium)).lineLimit(1).truncationMode(.middle).frame(maxWidth: 170, alignment: .leading).fixedSize(horizontal: true, vertical: false)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(title)
            if closable {
                Button(action: close) { Image(systemName: "xmark").font(.system(size: 9, weight: .bold)).frame(width: 16, height: 16).contentShape(Rectangle()) }
                    .buttonStyle(.plain).opacity(selected || hover ? 0.7 : 0).accessibilityLabel("Close \(title)")
            }
        }
        .foregroundStyle(selected ? Theme.textStrong : Theme.text)
        .padding(.horizontal, 10).frame(height: 26)
        .background(Capsule().fill(selected ? Theme.ink3 : hover ? Theme.ink1 : .clear))
        .onHover { hover = $0 }
        .motion(Motion.quick, value: hover)
        .motion(Motion.quick, value: selected)
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

private struct FigmaSnapshotModelKey: EnvironmentKey { static let defaultValue: FigmaDesignModel? = nil }
extension EnvironmentValues {
    var figmaSnapshotModel: FigmaDesignModel? {
        get { self[FigmaSnapshotModelKey.self] }
        set { self[FigmaSnapshotModelKey.self] = newValue }
    }
}

/// `RootView`'s Figma layer, a modifier of its own to keep `RootView.body` cheap to type-check: the design workspace over the page area
/// while `store.viewingFigma` is set. The side chat stays beside it, on its left (`ChatSlotLayout`).
struct FigmaDesignOverlay: ViewModifier {
    var store: AppStore
    /// Off-screen renders of the whole window (`--render-chat-left`): the design view on a model the caller built.
    @Environment(\.figmaSnapshotModel) private var snapshotModel

    func body(content: Content) -> some View {
        content
            .overlay {
                if let f = store.viewingFigma {
                    Group {
                        if let m = snapshotModel { FigmaDesignView(model: m, ref: f, onClose: { store.closeFigma(force: true) }) }
                        else { FigmaDesignView(ref: f, api: store.api, onClose: { store.closeFigma(force: true) }) }
                    }
                        .id(f.id)
                        .motionTransition(Motion.overlay)
                }
            }
            .motion(Motion.standard, value: store.viewingFigma?.id)
            // Picking another page (tab, Workspace, Overview, idea) or opening another reader leaves it, as the other readers do.
            .onChange(of: ShellRoute.of(store)) { old, new in if !ShellRoute.samePage(old, new) { store.closeFigma() } }
            .onChange(of: store.viewingArtifact?.id) { if store.viewingArtifact != nil { store.closeFigma() } }
            .onChange(of: store.viewingPR?.id) { if store.viewingPR != nil { store.closeFigma() } }
            .onChange(of: store.viewingCanvas?.id) { if store.viewingCanvas != nil { store.closeFigma() } }
    }
}

/// One canvas model per open page tab: coming back to a tab shows the same model (no new download, no lost unsaved edit).
/// `retain` drops the models of tabs that were closed or refreshed. A model with edits the server doesn't have yet is saved
/// first (and torn down after), never dropped under them; `settleAll` is how the view asks before a user-made close.
@MainActor
final class CanvasModelCache {
    private(set) var models: [String: CanvasViewerModel] = [:]

    func model(_ key: String, make: () -> CanvasViewerModel) -> CanvasViewerModel {
        if let m = models[key] { return m }
        let m = make()
        models[key] = m
        return m
    }

    func existing(_ key: String) -> CanvasViewerModel? { models[key] }

    /// The names of the pages with edits the server doesn't have (of `keys` only, when given).
    func unsavedNames(in keys: Set<String>? = nil) -> [String] {
        models.filter { keys?.contains($0.key) ?? true }.values.filter(\.hasUnsaved).map(\.ref.name).sorted()
    }

    /// Saves the pending edits of `keys` (all pages when nil); the names of the pages that still have unsaved ones (a failed save, a conflict).
    func settleAll(_ keys: Set<String>? = nil) async -> [String] {
        for (k, m) in Array(models) where m.hasUnsaved && (keys?.contains(k) ?? true) { _ = await m.settle() }
        return unsavedNames(in: keys)
    }

    /// Runs `proceed` once the edits of `keys` (all pages when nil) are stored; when some can't be, `ask` gets the page names and a
    /// `proceed` that also approves dropping them. Only the pages that are closing are asked about.
    func leave(_ keys: Set<String>? = nil, _ proceed: @escaping () -> Void, ask: @escaping ([String], @escaping () -> Void) -> Void) {
        Task {
            let names = await settleAll(keys)
            if names.isEmpty { proceed(); return }
            // The pages the answer is about: those that still have edits among the ones asked about.
            let asked = models.filter { ($0.value.hasUnsaved) && (keys?.contains($0.key) ?? true) }.map(\.key)
            ask(names) { [weak self] in
                let until = Date().addingTimeInterval(5)
                for k in asked { self?.discardApprovedUntil[k] = until }
                proceed()
            }
        }
    }

    func retain(_ keys: Set<String>) {
        for (k, m) in models where !keys.contains(k) { models[k] = nil; release(k, m) }
    }

    func removeAll() { retain([]) }

    /// Set per page (its cache key) when the user answered "Discard changes" for it: only then is that page's model with an unstored
    /// edit torn down. One page's answer never covers another page torn down a moment later, which gets its own prompt.
    private(set) var discardApprovedUntil: [String: Date] = [:]
    private func discardApproved(_ key: String) -> Bool { discardApprovedUntil[key].map { Date() < $0 } ?? false }
    /// Models whose edit could not be stored and was not discarded: kept alive (and asked about again) instead of dropped.
    private(set) var parked: [CanvasViewerModel] = []

    /// Torn down once its last edit is stored. An edit that can't be stored is never dropped silently: the model is parked.
    private func release(_ key: String, _ m: CanvasViewerModel) {
        defer { discardApprovedUntil[key] = nil }
        guard m.hasUnsaved, !discardApproved(key) else { m.tearDown(); return }
        Task { [weak self] in
            _ = await m.settle()
            if m.hasUnsaved { self?.parked.append(m) } else { m.tearDown() }
        }
    }
}
