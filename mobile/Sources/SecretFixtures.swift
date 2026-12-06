import SwiftUI

#if DEBUG
/// `-secretFixture [steps|worst]`: a `request_secret` card (SecretRequestCard.swift) with its `howTo` steps and links on
/// made-up requests, no server. `steps` is a typical card; `worst` has a very long URL, long wrapped steps and a long key name.
struct SecretFixtureScreen: View {
    @State private var store = MobileStore()

    private var which: String {
        let args = ProcessInfo.processInfo.arguments
        return args.firstIndex(of: "-secretFixture").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } ?? "steps"
    }

    private var request: SecretRequest {
        if which == "worst" {
            return SecretRequest(
                id: "fx-worst", name: "GOOGLE_APPLICATION_CREDENTIALS_SERVICE_ACCOUNT_KEY",
                why: "To deploy the build artifacts from the release script; see https://console.cloud.example-provider.com/iam/service-accounts/shephrd-production-deploy-bot@acme-internal-platform-prod",
                howTo: """
                1. Open https://console.cloud.example-provider.com/iam/service-accounts/shephrd-production-deploy-bot@acme-internal-platform-prod.iam.gserviceaccount.com/keys/create?project=acme-internal-platform-prod&scopes=roles%2Fstorage.objectAdmin%2Croles%2Fcloudbuild.builds.editor&expiry=90d
                2. Choose [Add key → Create new key](https://console.cloud.example-provider.com/iam/keys) and pick the **JSON** type; Storage Object Admin on the bucket acme-prod-artifacts only, nothing project-wide, and an expiry no longer than 90 days from today.
                3. Paste the whole value, including the closing brace.
                """,
                target: "/Users/me/work/shephrd/.env", who: "The release Session for the payments platform team",
                paneId: nil, orchestratorId: nil, workspaceId: "wA", createdAt: 0, expiresAt: 1)
        }
        return SecretRequest(
            id: "fx-steps", name: "GH_UPLOAD_TOKEN",
            why: "To upload QA screenshots to the PR. Docs: https://docs.github.com/authentication",
            howTo: """
            1. Open [the classic token page, prefilled](https://github.com/settings/tokens/new?scopes=repo&description=Shephrd).
            2. Under **Select scopes** keep only `repo`, and set **Expiration** to 90 days.
            3. Click **Generate token**, copy the `ghp_…` value and paste it below.
            """,
            target: "/Users/me/work/shephrd/.env", who: "Shephrd release Session",
            paneId: nil, orchestratorId: nil, workspaceId: "wA", createdAt: 0, expiresAt: 1)
    }

    var body: some View {
        ScrollView {
            SecretRequestCard(request: request)
                .padding(16)
                .background(Theme.surface1, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .padding(16)
        }
        .background(Theme.bg)
        .environment(store)
    }
}
#endif
