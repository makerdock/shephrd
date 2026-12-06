#if DEBUG
import SwiftUI
import UIKit

/// `-attachmentsFixture [mixed|worst]`: the composer's attachment strip on made-up attachments, no server, for screenshots:
/// `mixed` is five images and files; `worst` adds long names, a failed and an uploading item, and eight attachments
/// wrapping onto rows.
struct AttachmentsFixtureScreen: View {
    @State private var tray = AttachmentTray()

    var body: some View {
        VStack {
            Spacer()
            VStack(alignment: .leading, spacing: 0) {
                AttachmentStrip(tray: tray) { _ in }.padding(.leading, 12).padding(.trailing, 4)
                HStack(spacing: 4) {
                    Image(systemName: "plus").font(.system(size: 17, weight: .semibold)).foregroundStyle(Theme.text2).frame(width: 36, height: 36)
                    Text("Message the Workspace agent").font(.callout).foregroundStyle(Theme.text3)
                    Spacer()
                    Image(systemName: "arrow.up").font(.system(size: 17, weight: .heavy)).foregroundStyle(Theme.onAccent)
                        .frame(width: 36, height: 36).background(Theme.accent, in: Circle())
                }
                .padding(.vertical, 4)
            }
            .padding(.horizontal, 4)
            .background(Theme.surface1, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 22, style: .continuous).strokeBorder(Theme.line, lineWidth: Theme.hairline))
            .padding(.horizontal, 16).padding(.bottom, 24)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.bg)
        .onAppear {
            let worst = ProcessInfo.processInfo.arguments.contains("worst")
            tray.seed(worst ? Self.items + Self.extras : Self.items)
        }
    }

    private static func image(_ hue: CGFloat, _ name: String, tall: Bool, phase: ComposerAttachment.Phase = .uploaded(.fixture)) -> ComposerAttachment {
        var a = ComposerAttachment()
        a.name = name
        a.contentType = "image/png"
        a.phase = phase
        let size = CGSize(width: 240, height: tall ? 240 : 150)
        a.thumbnail = UIGraphicsImageRenderer(size: size).image { ctx in
            let colors = [UIColor(hue: hue, saturation: 0.6, brightness: 0.9, alpha: 1).cgColor, UIColor(hue: hue + 0.15, saturation: 0.7, brightness: 0.4, alpha: 1).cgColor]
            let g = CGGradient(colorsSpace: nil, colors: colors as CFArray, locations: nil)!
            ctx.cgContext.drawLinearGradient(g, start: .zero, end: CGPoint(x: size.width, y: size.height), options: [])
        }
        return a
    }

    private static func file(_ name: String, bytes: Int, type: String, phase: ComposerAttachment.Phase = .uploaded(.fixture)) -> ComposerAttachment {
        var a = ComposerAttachment()
        a.name = name
        a.contentType = type
        a.data = bytes > 0 ? Data(count: bytes) : nil
        a.phase = phase
        return a
    }

    static let items = [
        image(0.08, "Screenshot.png", tall: false),
        file("Quarterly report.pdf", bytes: 2_400_000, type: "application/pdf"),
        image(0.34, "IMG_4021.png", tall: true),
        file("notes.txt", bytes: 1_200, type: "text/plain"),
        image(0.6, "diagram.png", tall: false),
    ]

    static let extras = [
        file("a-very-long-name-for-a-design-review-export-final-v7-really-final.pdf", bytes: 14_000_000, type: "application/pdf", phase: .failed("Couldn't reach your Mac")),
        file("huge-log.txt", bytes: 0, type: "text/plain", phase: .failed("Too large (15 MB at most)")),
        file("uploading.pdf", bytes: 8_000_000, type: "application/pdf", phase: .uploading(0.45)),
    ]
}

private extension UploadedImage {
    static let fixture = UploadedImage(id: "f", path: "/x", url: "", contentType: "image/png", bytes: 1, width: nil, height: nil)
}
#endif
