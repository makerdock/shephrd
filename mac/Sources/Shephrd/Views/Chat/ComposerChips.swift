import SwiftUI

/// The canvas chips above the composer: what the next message carries from the design workspace (a whole canvas, or the
/// nodes selected on it). A dashed chip adds one. The server resolves each against exactly its version.
struct CanvasChipStrip: View {
    @Environment(AppStore.self) private var store
    var workspaceId: String
    var chips: [ComposerChip]

    var body: some View {
        AttachmentFlow(spacing: 8) {
            ForEach(chips) { c in
                HStack(spacing: 6) {
                    Image(systemName: c.chip.nodeIds.isEmpty ? "square.on.square" : "cursorarrow.rays").font(.system(size: 11))
                    Text(c.label).font(Theme.font(12, .medium)).lineLimit(1)
                    Button { remove(c) } label: { Image(systemName: "xmark").font(.system(size: 8, weight: .bold)).frame(width: 18, height: 18).contentShape(Rectangle()) }
                        .buttonStyle(.plain).accessibilityLabel("Remove \(c.label)")
                }
                .foregroundStyle(Theme.textStrong)
                .padding(.horizontal, 10).frame(height: 28)
                .background(Capsule().fill(Theme.page))
                .overlay(Capsule().strokeBorder(Theme.line))
                .frame(maxWidth: 260)
                .motionTransition(Motion.item)
            }
            addMenu
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .motion(value: chips.map(\.id))
    }

    private var options: [ComposerChip] {
        var list: [ComposerChip] = []
        if let s = store.designSelection[workspaceId] { list.append(s) }
        for c in store.canvases[workspaceId] ?? [] {
            list.append(ComposerChip(chip: CanvasChip(canvasId: c.id, version: c.version, nodeIds: []), canvasName: c.name))
        }
        return list.filter { !chips.contains($0) }
    }

    private var addMenu: some View {
        Menu {
            ForEach(options) { o in
                Button(o.chip.nodeIds.isEmpty ? o.canvasName : "Selection: \(o.label)") { add(o) }
            }
        } label: {
            HStack(spacing: 4) {
                Image(systemName: "plus").font(.system(size: 10, weight: .semibold))
                Text("Canvas").font(Theme.font(12, .medium))
            }
            .foregroundStyle(Theme.text)
            .padding(.horizontal, 10).frame(height: 28)
            .overlay(Capsule().strokeBorder(Theme.line, style: StrokeStyle(lineWidth: 1, dash: [3, 3])))
        }
        .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden).fixedSize()
        .disabled(options.isEmpty)
        .help(options.isEmpty ? "No canvases in this Workspace" : "Attach a canvas or the selected layers")
    }

    private func add(_ c: ComposerChip) {
        store.composerChips[workspaceId] = ComposerChip.adding(c, to: store.composerChips[workspaceId] ?? [])
    }

    private func remove(_ c: ComposerChip) {
        store.composerChips[workspaceId]?.removeAll { $0 == c }
    }
}

/// The chips a sent message carried, under its bubble. With `onRemove` (a message the server did not take) each one can be dropped.
struct SentChipsRow: View {
    var chips: [ComposerChip]
    var failed = false
    var onRemove: ((ComposerChip) -> Void)?
    var body: some View {
        AttachmentFlow(spacing: 6) {
            ForEach(chips) { c in
                HStack(spacing: 5) {
                    Image(systemName: failed ? "exclamationmark.triangle.fill" : "square.on.square").font(.system(size: 10))
                        .foregroundStyle(failed ? Theme.warning : Theme.text)
                    Text(c.label).font(Theme.font(11.5, .medium)).lineLimit(1)
                    if let onRemove {
                        Button { onRemove(c) } label: { Image(systemName: "xmark").font(.system(size: 8, weight: .bold)).frame(width: 16, height: 16).contentShape(Rectangle()) }
                            .buttonStyle(.plain).accessibilityLabel("Remove \(c.label)")
                    }
                }
                .padding(.horizontal, 8).frame(height: 22)
                .background(Capsule().fill(Theme.page)).overlay(Capsule().strokeBorder(failed ? Theme.warning : Theme.line))
            }
        }
    }
}

/// `SentChipsRow` for a pending message, from what `AppStore.pendingChips` kept for it (nothing: no row). One that was not
/// delivered shows its chips as suspect, each removable.
struct PendingChipsRow: View {
    @Environment(AppStore.self) private var store
    var messageId: String
    var body: some View {
        if let chips = store.pendingChips[messageId], !chips.isEmpty {
            let failed = store.pendingFailed.contains(messageId)
            SentChipsRow(chips: chips, failed: failed, onRemove: failed ? { store.removePendingChip($0, from: messageId) } : nil)
        }
    }
}
