import AppKit
import SwiftUI

/// `--render-archive-cards <dir>`: the demo sidebar with one Workspace archived by hand and an open Needs-you card in
/// it, as `Workspaces` and `Archived` lists (`activeWorkspaces` / `archivedWorkspaces`), off screen. `archive.png`.
@MainActor
enum ArchiveCardsSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.archivedWorkspaceKeys = []
        for i in store.state!.workspaces.indices {
            for j in store.state!.workspaces[i].orchestrators.indices { store.state!.workspaces[i].orchestrators[j].status = .working }
        }
        store.selectedWorkspaceId = store.state!.workspaces.first?.id
        let target = store.state!.workspaces[1]
        store.archivedWorkspaceKeys = [AppStore.archiveKey(target)]
        store.attention[target.id] = [AttentionItem(id: "c1", workspaceId: target.id, kind: .approval, title: "Approve the vault migration",
                                                    summary: "s", at: 1, orchestratorId: nil, paneId: nil, requestId: nil, pr: nil,
                                                    options: [], actions: ["dismiss"])]
        let view = VStack(alignment: .leading, spacing: 0) {
            SectionLabel(title: "Workspaces", count: store.activeWorkspaces.count)
            VStack(spacing: 2) { ForEach(store.activeWorkspaces) { WorkspaceRow(workspace: $0) } }.padding(.horizontal, 10)
            SectionLabel(title: "Archived", count: store.archivedWorkspaces.count).padding(.top, 12)
            VStack(spacing: 2) { ForEach(store.archivedWorkspaces) { WorkspaceRow(workspace: $0) } }.padding(.horizontal, 10)
        }
        .padding(.vertical, 12).frame(width: 280).background(Theme.canvas)
        let r = ImageRenderer(content: view.environment(store).environment(\.renderingSnapshot, true).environment(\.colorScheme, .dark))
        r.scale = 2
        r.proposedSize = ProposedViewSize(width: 280, height: nil)
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { exit(1) }
        try? png.write(to: out.appendingPathComponent("archive.png"))
        exit(0)
    }
}
