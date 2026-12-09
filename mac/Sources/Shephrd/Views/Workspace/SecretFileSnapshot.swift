import AppKit
import SwiftUI

/// `--render-secret-file <dir>`: the `file` flavour of a `request_secret` card (`SecretFileForm`), off screen with
/// `ImageRenderer` on the demo fixtures, then exits. No window, no server.
/// - `secret-file-empty.png`: the drop target at rest (type, size cap, Choose file…).
/// - `secret-file-dragging.png`: a file held over it (accent border and tint, "Drop to attach").
/// - `secret-file-attached.png`: a `.p8` attached, ready to Upload.
/// - `secret-file-wrong-type.png`, `secret-file-too-big.png`, `secret-file-network-error.png`: the refusals (a `.txt`, a 3 MB
///   file, the server unreachable).
/// - `secret-file-long-name.png`: a very long file name truncates in the middle and the card keeps its width.
@MainActor
enum SecretFileSnapshot {
    static func request(accept: [String] = [".p8"]) -> SecretRequest {
        SecretRequest(id: "sec-file", name: "APNS_AUTH_KEY", why: "To sign Apple push notifications from the server.",
                      target: NSHomeDirectory() + "/.shephrd/secrets/APNS_AUTH_KEY.p8", who: "iPhone push on TestFlight",
                      paneId: nil, orchestratorId: nil, workspaceId: "wA", createdAt: 0, kind: .file, accept: accept)
    }

    static func states() -> [(String, SecretFileForm)] {
        let r = request()
        let p8 = PickedSecretFile(name: "AuthKey_7Q3X9K2L4M.p8", size: 257, data: Data())
        return [
            ("empty", SecretFileForm(request: r)),
            ("dragging", SecretFileForm(request: r, targeted: true)),
            ("attached", SecretFileForm(request: r, picked: p8)),
            ("wrong-type", SecretFileForm(request: r, error: r.problem(filename: "notes.txt", size: 120))),
            ("too-big", SecretFileForm(request: r, error: r.problem(filename: "AuthKey_big.p8", size: 3 * 1_048_576))),
            ("network-error", SecretFileForm(request: r, picked: p8, error: "The request timed out.")),
            ("long-name", SecretFileForm(request: r, picked: PickedSecretFile(name: "AuthKey_7Q3X9K2L4M_production_push_signing_key_2026_final_v2.p8", size: 257, data: Data()))),
        ]
    }

    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        var ok = true
        for (name, form) in states() {
            let r = ImageRenderer(content: form.frame(width: 360).padding(12).background(Theme.surface)
                .environment(store)
                .environment(\.renderingSnapshot, true)
                .environment(\.colorScheme, RenderAppearance.scheme))
            r.scale = 2
            r.proposedSize = ProposedViewSize(width: 384, height: nil)
            let file = url.appendingPathComponent("secret-file-\(name).png")
            guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
                  let png = rep.representation(using: .png, properties: [:]) else { ok = false; continue }
            try? png.write(to: file)
            print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        }
        exit(ok ? 0 : 1)
    }
}
