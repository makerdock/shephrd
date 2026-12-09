import AppKit
import SwiftUI

/// `--render-workspace-standup <dir>`: the Workspace tab's Standup quick action off screen with `ImageRenderer`, on the
/// demo fixtures and the Overview's standup fixtures (`OverviewSnapshot.standups()`), then exits. No window, no server.
/// A popover can't be rendered, so each image draws the Workspace header with the popover's content under its button.
/// - `workspace-standup.png`: lumen-app (needs you, three PRs) with its standup open.
/// - `workspace-standup-quiet.png`: levanto-sage, a facts-only standup with only Done and Next.
/// - `workspace-standup-empty.png`: a Workspace with nothing to report.
@MainActor
enum WorkspaceStandupSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.connection = .demo
        store.state?.workspaces += OverviewSnapshot.moreWorkspaces()
        var ok = true
        for (id, name) in [("wA", "workspace-standup.png"), ("wC", "workspace-standup-quiet.png")] {
            guard let ws = store.workspaces.first(where: { $0.id == id }) else { continue }
            ok = write(ws, store: store, to: url.appendingPathComponent(name)) && ok
        }
        if let ws = store.workspaces.first(where: { $0.id == "wE" }) {
            store.standups[ws.id] = nil
            ok = write(ws, store: store, to: url.appendingPathComponent("workspace-standup-empty.png")) && ok
        }
        exit(ok ? 0 : 1)
    }

    static let width: CGFloat = 1180

    private static func write(_ ws: Workspace, store: AppStore, to file: URL) -> Bool {
        let view = VStack(alignment: .leading, spacing: 0) {
            WorkspaceHeader(workspace: ws, inVoice: false)
            HStack {
                Spacer()
                WorkspaceStandupPopover(workspace: ws)
                    .clipShape(RoundedRectangle(cornerRadius: Theme.radiusLg))
                    .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg).strokeBorder(Theme.line))
                    .shadow(color: .black.opacity(0.45), radius: 24, y: 10)
            }
            .padding(.trailing, 120)
            .padding(.bottom, 40)
        }
        .frame(width: width, alignment: .topLeading)
        .background(Theme.surface)
        let r = ImageRenderer(content: view
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, RenderAppearance.scheme))
        r.scale = 2
        r.proposedSize = ProposedViewSize(width: width, height: nil)
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { return false }
        try? png.write(to: file)
        print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        return true
    }
}
