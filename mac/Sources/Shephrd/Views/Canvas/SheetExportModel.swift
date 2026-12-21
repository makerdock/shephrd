import AppKit
import Foundation

/// The route behind "Export for Sheet" (`docs/API.md` "Export for Sheet"); `APIClient` is the real one, tests bring a fake.
@MainActor
protocol SheetExportService {
    func sheetExport(workspaceId: String, id: String, version: Int?) async throws -> SheetExport
}

extension APIClient: SheetExportService {
    func sheetExport(workspaceId: String, id: String, version: Int?) async throws -> SheetExport {
        let v = version.map { "&version=\($0)" } ?? ""
        return try await send(SheetExport.self, "GET", "workspaces/\(workspaceId)/canvases/\(id)/export?format=html\(v)")
    }
}

/// "Export for Sheet" on the canvas toolbar: fetches the HTML file Sheet imports, then saves it or copies it. One-way.
@MainActor
@Observable
final class SheetExportModel {
    enum Phase: Equatable {
        case idle
        case working
        /// `what` is what the user did ("Saved Home.html", "Copied the HTML"), `note` what to know about it.
        case done(what: String, note: String?)
        case failed(String)
    }

    let ref: CanvasRef
    private(set) var phase: Phase = .idle
    private let service: SheetExportService
    /// Where the file goes: the save panel in the app, a fake in tests. Returns the saved name, nil when cancelled.
    var save: (SheetExport) throws -> String? = SheetExportModel.saveWithPanel
    var copy: (String) -> Void = { text in
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }

    init(ref: CanvasRef, service: SheetExportService) {
        self.ref = ref
        self.service = service
    }

    var isWorking: Bool { phase == .working }

    enum Action { case saveFile, copyHTML }

    func run(_ action: Action) async {
        guard !isWorking else { return }
        phase = .working
        do {
            let e = try await service.sheetExport(workspaceId: ref.workspaceId, id: ref.id, version: nil)
            switch action {
            case .saveFile:
                guard let name = try save(e) else { phase = .idle; return }
                phase = .done(what: "Saved \(name)", note: Self.note(e))
            case .copyHTML:
                copy(e.html)
                phase = .done(what: "Copied the HTML", note: Self.note(e))
            }
        } catch {
            phase = .failed("Couldn't export: \(error.localizedDescription)")
        }
    }

    func dismiss() { if !isWorking { phase = .idle } }

    /// What the user should know: Figma nodes are copies, and what could not be exported.
    static func note(_ e: SheetExport) -> String? {
        var parts: [String] = []
        if e.stats.readOnly > 0 { parts.append("\(e.stats.readOnly) Figma \(e.stats.readOnly == 1 ? "node is a copy" : "nodes are copies")") }
        if e.stats.missingImages > 0 { parts.append("\(e.stats.missingImages) \(e.stats.missingImages == 1 ? "image" : "images") missing") }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private static func saveWithPanel(_ e: SheetExport) throws -> String? {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = e.fileName
        panel.allowedContentTypes = [.html]
        panel.message = "Import this file in Sheet with File → Import HTML…"
        guard panel.runModal() == .OK, let url = panel.url else { return nil }
        try Data(e.html.utf8).write(to: url, options: .atomic)
        return url.lastPathComponent
    }
}

/// Off-screen renders: no server.
struct OfflineSheetExport: SheetExportService {
    func sheetExport(workspaceId: String, id: String, version: Int?) async throws -> SheetExport { throw URLError(.cancelled) }
}

extension SheetExportModel {
    /// Off-screen renders only.
    func showForSnapshot(_ p: Phase) { phase = p }
}
