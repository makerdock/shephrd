import SwiftUI

/// ⋯ → Unpair, and Servers → Unpair a server: the confirmation ("Revoke and unpair": the server revokes this phone's token,
/// `MobileStore.revokeAndUnpair`), then, when the server can't be reached, "Forget anyway" with the note that the token stays
/// valid until its expiry (`UnpairProblem`).
private struct UnpairDialogs: ViewModifier {
    @Environment(MobileStore.self) private var store

    func body(content: Content) -> some View {
        content
            .confirmationDialog(
                "Unpair \(store.unpairRequest?.displayName ?? "this server")?",
                isPresented: Binding(get: { store.unpairRequest != nil }, set: { if !$0 { store.unpairRequest = nil } }),
                titleVisibility: .visible,
                presenting: store.unpairRequest
            ) { c in
                Button("Revoke and unpair", role: .destructive) { Task { await store.revokeAndUnpair(c) } }
                Button("Cancel", role: .cancel) {}
            } message: { c in
                Text(store.servers.connections.count > 1
                     ? "This asks \(c.displayName) to revoke this phone's token, then forgets the server here. Pair again with a new code to come back."
                     : "This asks \(c.displayName) to revoke this phone's token, then forgets it here and returns to the pair screen. Pair again with a new code to come back.")
            }
            .confirmationDialog(
                store.unpairProblem?.title ?? "Couldn't reach the server",
                isPresented: Binding(get: { store.unpairProblem != nil }, set: { if !$0 { store.dismissUnpairProblem() } }),
                titleVisibility: .visible,
                presenting: store.unpairProblem
            ) { p in
                Button("Forget anyway", role: .destructive) { store.forgetAnyway(p) }
                Button("Cancel", role: .cancel) { store.dismissUnpairProblem() }
            } message: { p in
                Text(p.message)
            }
    }
}

extension View {
    func unpairDialogs() -> some View { modifier(UnpairDialogs()) }
}

#if DEBUG
/// `-unpairFixture [confirm|unreachable]`: the Unpair confirmation, or the "Forget anyway" dialog, over a plain page (no
/// server, nothing sent), for screenshots.
struct UnpairFixtureScreen: View {
    @State private var store = MobileStore()

    var body: some View {
        let args = ProcessInfo.processInfo.arguments
        let mode = args.firstIndex(of: "-unpairFixture").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } ?? "confirm"
        let server = Connection(url: URL(string: "https://100.101.102.103:4849")!, fingerprint: nil, token: "fixture", deviceId: "d1",
                                expiresAt: (Date().timeIntervalSince1970 + 21 * 86_400) * 1000, server: nil, name: "shephrd-standin")
        VStack(spacing: 8) {
            Image(systemName: "ellipsis.circle").font(Theme.text(.largeTitle)).foregroundStyle(Theme.text)
            Text("⋯ → Unpair").foregroundStyle(Theme.text)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.bg)
        .unpairDialogs()
        .environment(store)
        .task {
            try? await Task.sleep(nanoseconds: 400_000_000)
            if mode == "unreachable" {
                store.unpairProblem = UnpairProblem(id: server.id, name: server.displayName, expiresAt: server.expiresAt,
                                                    reason: "Couldn't reach \(server.url.host ?? "the server")")
            } else {
                store.unpairRequest = server
            }
        }
    }
}
#endif
