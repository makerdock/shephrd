import AppKit
import SwiftUI

/// `--render-sidebar <dir> [--logos <dir>]`: renders every Workspace as the sidebar row, and each one's Workspace agent
/// tab and header, off screen with `ImageRenderer`, from the live `GET /api/state`. Logos the server reports are fetched
/// first (an `ImageRenderer` frame can't wait for an async load). `--logos <dir>` takes `<workspaceId>-256.png` files
/// from that folder instead (the output of `server/scripts/fetch-logos.ts`), for a server that predates logos.
/// - `sidebar.png`: the "Workspaces" section, one row per Workspace (archived ones too), logo or monogram.
/// - `headers.png`: the Workspace agent tab and header of each Workspace.
@MainActor
enum SidebarSnapshot {
    static func renderAndExit(to dir: String, logos: String?) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let store = AppStore(demo: false)
        let loaded = load()
        if let e = loaded.error { FileHandle.standardError.write(Data("render-sidebar: \(e)\n".utf8)) }
        guard var state = loaded.state else { exit(1) }
        for i in state.workspaces.indices {
            let ws = state.workspaces[i]
            if let logos, let image = NSImage(contentsOfFile: "\(logos)/\(ws.id)-256.png") {
                let url = "snapshot:\(ws.id)"
                state.workspaces[i].logo = WorkspaceLogo(status: "found", url: url, kind: nil, source: nil)
                store.logoImages[url] = image
            } else if logos != nil {
                state.workspaces[i].logo = nil
            } else if let url = ws.logo?.url, ws.logo?.isFound == true, let data = loaded.logos[url], let image = NSImage(data: data) {
                store.logoImages[url] = image
            }
        }
        store.state = state
        store.connection = .online
        store.selectedWorkspaceId = state.workspaces.first?.id
        let workspaces = state.workspaces

        let sidebar = VStack(alignment: .leading, spacing: 0) {
            SectionLabel(title: "Workspaces", count: workspaces.count)
            VStack(spacing: 2) { ForEach(workspaces) { WorkspaceRow(workspace: $0) } }.padding(.horizontal, 10)
        }
        .padding(.vertical, 12)
        .frame(width: 280)
        .background(Theme.canvas)
        var ok = write(sidebar, width: 280, store: store, to: out.appendingPathComponent("sidebar.png"))

        let headers = VStack(alignment: .leading, spacing: 0) {
            ForEach(workspaces) { ws in
                VStack(alignment: .leading, spacing: 0) {
                    WorkspaceAgentTab(workspace: ws, selected: true) {}.padding(.leading, 12).padding(.top, 8)
                    WorkspaceHeader(workspace: ws, inVoice: false).background(Theme.surface)
                }
                Rectangle().fill(Theme.line).frame(height: 1)
            }
        }
        .frame(width: 900)
        .background(Theme.canvas)
        ok = write(headers, width: 900, store: store, to: out.appendingPathComponent("headers.png")) && ok
        exit(ok ? 0 : 1)
    }

    private static func write<V: View>(_ view: V, width: CGFloat, store: AppStore, to file: URL) -> Bool {
        let r = ImageRenderer(content: view
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, .dark))
        r.scale = 2
        r.proposedSize = ProposedViewSize(width: width, height: nil)
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { return false }
        try? png.write(to: file)
        print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        return true
    }

    private struct Loaded: @unchecked Sendable {
        var state: FleetState?
        var logos: [String: Data] = [:]
        var error: String?
    }

    private static func load() -> Loaded {
        let done = DispatchSemaphore(value: 0)
        var out = Loaded()
        Task.detached {
            let api = APIClient()
            do {
                let state = try await api.state()
                out.state = state
                for ws in state.workspaces {
                    if let url = ws.logo?.url, ws.logo?.isFound == true { out.logos[url] = try? await api.logo(url) }
                }
            } catch { out.error = error.localizedDescription }
            done.signal()
        }
        done.wait()
        return out
    }
}
