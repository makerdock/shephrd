import AppKit
import SwiftUI

/// `--render-logo-sheet <sheet.json> <out.png>`: a contact sheet of Workspace logos from `server/scripts/fetch-logos.ts
/// --sheet`: each Workspace's name, its pick (or monogram) at sidebar size and at 64 pt on a dark and a light ground (so
/// a transparent dark-on-dark logo shows up as invisible), the source path, and the scan's top candidates.
@MainActor
enum LogoSheetSnapshot {
    struct Entry: Decodable, Identifiable {
        var id: String
        var name: String
        var root: String?
        var status: String?
        var ground: String?
        var kind: String?
        var source: String?
        var png: String?
        var candidates: [String]
    }

    static func renderAndExit(sheet: String, to out: String) -> Never {
        guard let data = FileManager.default.contents(atPath: sheet),
              let entries = try? JSONDecoder().decode([Entry].self, from: data) else {
            FileHandle.standardError.write(Data("render-logo-sheet: can't read \(sheet)\n".utf8))
            exit(1)
        }
        let view = VStack(alignment: .leading, spacing: 0) {
            ForEach(entries) { SheetRow(entry: $0) }
        }
        .frame(width: 1100)
        .background(Theme.canvas)
        let r = ImageRenderer(content: view.environment(\.colorScheme, .dark))
        r.scale = 2
        r.proposedSize = ProposedViewSize(width: 1100, height: nil)
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { exit(1) }
        try? png.write(to: URL(fileURLWithPath: out))
        print("\(out)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        exit(0)
    }

    private struct SheetRow: View {
        var entry: Entry

        var body: some View {
            let image = entry.png.flatMap { NSImage(contentsOfFile: $0) }
            let monogram = Monogram(name: entry.root.map { URL(fileURLWithPath: $0).lastPathComponent } ?? entry.name)
            HStack(alignment: .top, spacing: 16) {
                // As the app draws it (on the ground the server picked), then on a plain dark and a plain light ground.
                tile(image, monogram, 20, Theme.canvas, logoGround: entry.ground)
                tile(image, monogram, 64, Theme.canvas, logoGround: entry.ground)
                tile(image, monogram, 64, Color(white: 0.12))
                tile(image, monogram, 64, Color(white: 0.96))
                VStack(alignment: .leading, spacing: 4) {
                    Text("\(entry.name)  ·  \(entry.id)").font(Theme.font(15, .semibold)).foregroundStyle(Theme.textStrong)
                    Text(image == nil ? "monogram (\(entry.status ?? "no record"))" : "\(entry.kind ?? "?") · \(entry.source ?? "?")\(entry.ground.map { " · needs a \($0) ground" } ?? "")")
                        .font(Theme.font(12.5, .medium)).foregroundStyle(image == nil ? Theme.warning : Theme.accent)
                    Text(entry.root ?? "no root").font(Theme.font(11)).foregroundStyle(Theme.text)
                    ForEach(entry.candidates, id: \.self) { Text("· \($0)").font(Theme.font(11)).foregroundStyle(Theme.text) }
                }
                Spacer(minLength: 0)
            }
            .padding(14)
            .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
        }

        @ViewBuilder
        private func tile(_ image: NSImage?, _ m: Monogram, _ size: CGFloat, _ ground: Color, logoGround: String?? = nil) -> some View {
            ZStack {
                if let image {
                    if let logoGround { WorkspaceLogoView.ground(logoGround) }
                    Image(nsImage: image).resizable().interpolation(.high).aspectRatio(contentMode: .fit)
                } else {
                    MonogramTile(monogram: m, size: size)
                }
            }
            .frame(width: size, height: size)
            .clipShape(RoundedRectangle(cornerRadius: size * 0.24, style: .continuous))
            .padding(10)
            .background(ground, in: RoundedRectangle(cornerRadius: 8))
        }
    }
}
