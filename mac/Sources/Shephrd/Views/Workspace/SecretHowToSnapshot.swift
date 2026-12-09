import AppKit
import SwiftUI

/// `--render-secret-howto <dir>`: a `request_secret` card with its `howTo` steps and links (`SecretRequestView`), off screen
/// with `ImageRenderer` on fixtures, then exits. No window, no server.
/// - `secret-howto-steps.png`: a paste card with numbered steps, a prefilled link and a bare URL in the `why`.
/// - `secret-howto-worst.png`: the worst case: a very long URL, long wrapped steps, a long key name and `who`.
/// - `secret-howto-file.png`: the file flavour with steps.
@MainActor
enum SecretHowToSnapshot {
    static let steps = """
    1. Open [the classic token page, prefilled](https://github.com/settings/tokens/new?scopes=repo&description=Shephrd).
    2. Under **Select scopes** keep only `repo`, and set **Expiration** to 90 days.
    3. Click **Generate token**, copy the `ghp_…` value and paste it below.
    """

    static let worst = """
    1. Open https://console.cloud.example-provider.com/iam/service-accounts/shephrd-production-deploy-bot@acme-internal-platform-prod.iam.gserviceaccount.com/keys/create?project=acme-internal-platform-prod&scopes=roles%2Fstorage.objectAdmin%2Croles%2Fcloudbuild.builds.editor&expiry=90d
    2. Choose [Add key → Create new key](https://console.cloud.example-provider.com/iam/keys) and pick the **JSON** type; Storage Object Admin on the bucket acme-prod-artifacts only, nothing project-wide, and an expiry no longer than 90 days from today.
    3. Paste the whole value, including the closing brace.
    """

    static func request(name: String, why: String, howTo: String, who: String = "Shephrd release Session", file: Bool = false) -> SecretRequest {
        SecretRequest(id: "sec-howto", name: name, why: why, howTo: howTo,
                      target: NSHomeDirectory() + "/work/shephrd/.env", who: who,
                      paneId: nil, orchestratorId: nil, workspaceId: "wA", createdAt: 0,
                      kind: file ? .file : .text, accept: file ? [".json"] : [])
    }

    static func cards() -> [(String, SecretRequest)] {
        [
            ("steps", request(name: "GH_UPLOAD_TOKEN", why: "To upload QA screenshots to the PR. Docs: https://docs.github.com/authentication", howTo: steps)),
            ("worst", request(name: "GOOGLE_APPLICATION_CREDENTIALS_SERVICE_ACCOUNT_KEY", why: "To deploy the build artifacts from the release script; see https://console.cloud.example-provider.com/iam/service-accounts/shephrd-production-deploy-bot@acme-internal-platform-prod", howTo: worst, who: "The release Session for the payments platform team")),
            ("file", request(name: "GOOGLE_SA", why: "Service-account key for the deploy.", howTo: "1. Open [Service accounts](https://console.cloud.google.com/iam-admin/serviceaccounts).\n2. **Keys → Add key → JSON**, then drop the downloaded file here.", file: true)),
        ]
    }

    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        var ok = true
        for (name, req) in cards() {
            let r = ImageRenderer(content: SecretRequestView(request: req).frame(width: 360).padding(12).background(Theme.surface)
                .environment(store)
                .environment(\.renderingSnapshot, true)
                .environment(\.colorScheme, RenderAppearance.scheme))
            r.scale = 2
            r.proposedSize = ProposedViewSize(width: 384, height: nil)
            let file = url.appendingPathComponent("secret-howto-\(name).png")
            guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
                  let png = rep.representation(using: .png, properties: [:]) else { ok = false; continue }
            try? png.write(to: file)
            print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        }
        exit(ok ? 0 : 1)
    }
}
