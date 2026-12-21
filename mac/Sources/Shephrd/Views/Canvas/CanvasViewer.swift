import AppKit
import SwiftUI

/// The in-app design canvas viewer: full size over the page area (`RootView`, like `PullRequestViewer`), covering the chat and
/// the right column with the side chat hidden; the page underneath stays mounted but can't be reached. A toolbar (Back, the
/// canvas's name and `v3 · 12 nodes`, the save status), a "changed elsewhere" bar when the server has a newer version (Reload
/// / Keep mine), and the page below. Back or ⌘[ closes it, so does picking another page. Esc is the page's own (it ends a text
/// edit and clears the selection), so it does not close the viewer.
struct CanvasViewer: View {
    @Environment(AppStore.self) private var store
    @Environment(\.colorScheme) private var scheme
    var onClose: () -> Void
    /// Inside the Figma design workspace: no toolbar or Back of its own (that view has them); the save status floats at the corner.
    var embedded = false
    @State private var model: CanvasViewerModel
    @State private var sheetExport: SheetExportModel
    /// Back with a change the server never stored: asks before dropping it.
    @State private var confirmClose = false

    init(ref: CanvasRef, api: APIClient, embedded: Bool = false, onSaved: ((DesignCanvas) -> Void)? = nil, onClose: @escaping () -> Void) {
        self.onClose = onClose
        self.embedded = embedded
        let model = CanvasViewerModel(ref: ref, service: api)
        model.onSaved = onSaved
        _model = State(initialValue: model)
        _sheetExport = State(initialValue: SheetExportModel(ref: ref, service: api))
    }

    /// Off-screen renders and tests: a model built by the caller.
    init(model: CanvasViewerModel, embedded: Bool = false, onClose: @escaping () -> Void = {}) {
        self.onClose = onClose
        self.embedded = embedded
        _model = State(initialValue: model)
        _sheetExport = State(initialValue: SheetExportModel(ref: model.ref, service: OfflineSheetExport()))
    }

    var body: some View {
        VStack(spacing: 0) {
            if !embedded {
                toolbar
                Rectangle().fill(Theme.line).frame(height: 1)
            }
            if case .conflict = model.status {
                ConflictBar(reload: { Task { await model.reloadTheirs() } }, keepMine: { Task { await model.keepMine() } })
                    .motionTransition(Motion.item)
            }
            ZStack {
                CanvasWebView(webView: model.browser.webView)
                    .opacity(model.status == .loading ? 0 : 1)
                overlay
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .overlay(alignment: .topTrailing) {
                if embedded, !Self.chip(model.status).text.isEmpty { statusChip.padding(.horizontal, 10).padding(.vertical, 5).background(.thinMaterial, in: Capsule()).padding(10) }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.surface)
        .motion(Motion.standard, value: model.status)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Design canvas: \(model.ref.name)")
        .task { model.setDark(scheme == .dark); await model.loadIfNeeded() }
        .onChange(of: scheme) { model.setDark(scheme == .dark) }
        // An embedded page (a design workspace tab) stays alive in its cache while its tab is away; the cache tears it down.
        .onDisappear { if !embedded { model.tearDown() } }
        .background {
            if !embedded {
                Button("") { close() }.keyboardShortcut("[", modifiers: .command).disabled(store.showPalette || confirmClose)
                    .buttonStyle(.plain).frame(width: 0, height: 0).opacity(0).accessibilityHidden(true)
            }
        }
        .confirmationDialog("Close without saving?", isPresented: $confirmClose, titleVisibility: .visible) {
            Button("Discard changes", role: .destructive) { onClose() }
            Button("Keep editing", role: .cancel) {}
        } message: {
            Text("The latest edits are not stored on the server.")
        }
    }

    /// Back: straight away when everything is stored; after the save in flight lands; asks when a save is stuck.
    private func close() {
        switch model.status {
        case .conflict, .saveFailed:
            if model.unsaved != nil { confirmClose = true } else { onClose() }
        default:
            guard model.unsaved != nil || model.status == .saving else { onClose(); return }
            Task { await model.flush(); if model.unsaved == nil { onClose() } else { confirmClose = true } }
        }
    }

    // MARK: Toolbar

    private var toolbar: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            ViewerBackButton { close() }
            VStack(alignment: .leading, spacing: 2) {
                Text(model.ref.name).font(Theme.font(15, .bold)).tracking(-0.3).foregroundStyle(Theme.textStrong)
                    .lineLimit(1).truncationMode(.tail)
                subtitle.font(Theme.font(11.5)).foregroundStyle(Theme.text).lineLimit(1)
            }
            .frame(minWidth: 170, alignment: .leading)
            .layoutPriority(1)
            Spacer(minLength: 12)
            SheetExportButton(model: sheetExport)
            statusChip
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
    }

    private var subtitle: Text {
        var parts = [Text(model.version > 0 ? "v\(model.version)" : "—").monospacedDigit()]
        if model.selectionCount > 0 { parts.append(Text("\(model.selectionCount) selected").monospacedDigit()) }
        return parts.dropFirst().reduce(parts[0]) { $0 + Text("  ·  ").foregroundColor(Theme.textFaint) + $1 }
    }

    @ViewBuilder private var statusChip: some View {
        let s = Self.chip(model.status)
        HStack(spacing: 6) {
            if model.status == .saving { ProgressView().controlSize(.small).scaleEffect(0.6).frame(width: 12, height: 12) }
            else if let icon = s.icon { Image(systemName: icon).font(.system(size: 11, weight: .semibold)) }
            Text(s.text).font(Theme.font(12, .medium)).lineLimit(1)
            if case .saveFailed = model.status {
                Button("Retry") { model.retrySave() }.buttonStyle(OutlineCapsuleButtonStyle(size: 11.5, horizontal: 9, height: 22))
            }
        }
        .foregroundStyle(s.warn ? Theme.warning : Theme.text)
        .contentTransition(.opacity)
        .help(s.help)
        .accessibilityElement(children: .combine)
    }

    /// What the chip says for a status (pure, for tests).
    static func chip(_ status: CanvasViewerModel.Status) -> (text: String, icon: String?, warn: Bool, help: String) {
        switch status {
        case .loading: return ("Loading…", nil, false, "Reading the canvas from the server")
        case .ready: return ("", nil, false, "")
        case .saving: return ("Saving…", nil, false, "Storing your edits")
        case .saved: return ("Saved", "checkmark", false, "Every edit is stored on the server")
        case .conflict: return ("Changed elsewhere", "exclamationmark.triangle.fill", true, "The server has a newer version than this page")
        case .saveFailed(let why): return ("Not saved", "exclamationmark.triangle.fill", true, why)
        case .loadFailed: return ("Couldn't load", "exclamationmark.triangle.fill", true, "")
        }
    }

    // MARK: Failure / loading

    @ViewBuilder private var overlay: some View {
        if let f = model.browser.failure {
            failure("Couldn't open the canvas", f, retry: { model.reloadPage() })
        } else if case .loadFailed(let why) = model.status {
            failure("Couldn't load this canvas", why, retry: { Task { await model.load() } })
        } else if model.status == .loading {
            ProgressView().controlSize(.small)
        }
    }

    private func failure(_ title: String, _ text: String, retry: @escaping () -> Void) -> some View {
        VStack(spacing: 10) {
            Image(systemName: "exclamationmark.triangle").font(.system(size: 22)).foregroundStyle(Theme.warning)
            Text(title).font(Theme.font(14, .semibold)).foregroundStyle(Theme.textStrong)
            Text(text).font(Theme.font(12.5)).foregroundStyle(Theme.text).multilineTextAlignment(.center).frame(maxWidth: 420)
            Button("Try again", action: retry).buttonStyle(OutlineCapsuleButtonStyle())
        }
        .padding(28)
        .background(Theme.sheet, in: RoundedRectangle(cornerRadius: Theme.radiusCard, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusCard, style: .continuous).strokeBorder(Theme.line))
    }
}

/// "This canvas changed elsewhere": the server has a version this page has not seen; autosave waits for a choice.
struct ConflictBar: View {
    var reload: () -> Void
    var keepMine: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(Theme.warning)
            VStack(alignment: .leading, spacing: 1) {
                Text("This canvas changed elsewhere").font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
                Text("Reload shows the newer version and drops your edits. Keep mine saves yours on top of it.")
                    .font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(2)
            }
            Spacer(minLength: 12)
            Button("Reload", action: reload).buttonStyle(OutlineCapsuleButtonStyle())
            Button("Keep mine", action: keepMine).buttonStyle(InkCapsuleButtonStyle())
        }
        .padding(.horizontal, 16).padding(.vertical, 10)
        .background(Theme.warning.opacity(0.10))
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
    }
}

/// `RootView`'s canvas layer, a modifier of its own to keep `RootView.body` cheap to type-check: the viewer over the page
/// area while `store.viewingCanvas` is set. Its `CanvasViewer` (and so its web view) is built when a canvas is opened.
struct CanvasReaderOverlay: ViewModifier {
    var store: AppStore

    func body(content: Content) -> some View {
        content
            .overlay {
                if let c = store.viewingCanvas {
                    CanvasViewer(ref: c, api: store.api, onSaved: { store.noteCanvasSaved($0) }, onClose: { store.closeCanvas() })
                        .id(c.id)
                        .motionTransition(Motion.overlay)
                }
            }
            .motion(Motion.standard, value: store.viewingCanvas?.id)
    }
}

/// The composer takes focus back when the canvas viewer closes; another reader opening over it (a link, a notification)
/// closes it, so it never sits hidden behind.
struct CanvasReaderRouting: ViewModifier {
    var store: AppStore

    func body(content: Content) -> some View {
        content
            .onChange(of: store.viewingCanvas?.id) { if !store.readerOpen { store.requestComposerFocus(force: true) } }
            .onChange(of: store.viewingArtifact?.id) { if store.viewingArtifact != nil { store.closeCanvas() } }
            .onChange(of: store.viewingPR?.id) { if store.viewingPR != nil { store.closeCanvas() } }
            // Picking another page (tab, Workspace, Overview, idea) leaves the canvas viewer, as it does the other readers.
            .onChange(of: ShellRoute.of(store)) { old, new in if !ShellRoute.samePage(old, new) { store.closeCanvas() } }
    }
}
