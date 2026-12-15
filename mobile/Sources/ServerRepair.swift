import SwiftUI

/// Why the active server can't be used, and the fix (`MobileStore.problem`, `ConnectionProblem` in PairHealth.swift):
/// an expired or revoked token or a changed certificate leads with "Re-pair" (a new code, swapped into this server's
/// entry); an unreachable server leads with "Edit address" (the box may only have moved). Both are always offered.
/// Falls back to the plain error line when the error isn't a connection problem (a failed request).
/// While the server updates or restarts (`MobileStore.serverNotice`) that comes first (ServerNoticeBanner.swift), and
/// a restart it announced stands in for the unreachable error until it is back or the grace runs out.
struct ConnectionErrorView: View {
    @Environment(MobileStore.self) private var store
    /// The project page's compact line under the mode switch, or the empty home's full banner.
    var compact = false

    var body: some View {
        let notice = store.serverNotice
        if let notice {
            ServerNoticeBanner(notice: notice, server: store.connection?.displayName ?? "the server", compact: compact)
        }
        if notice == .restarting {
            // Every request fails while it is away: the notice says why.
        } else if let problem = store.problem {
            ConnectionProblemBanner(problem: problem, server: store.connection?.displayName ?? "the server", compact: compact)
        } else if let error = store.error {
            Label(error, systemImage: "wifi.exclamationmark").foregroundStyle(Theme.needsText)
                .font(compact ? .caption : .footnote)
                .frame(maxWidth: compact ? .infinity : nil, alignment: .leading)
        }
    }
}

struct ConnectionProblemBanner: View {
    @Environment(MobileStore.self) private var store
    var problem: ConnectionProblem
    var server: String
    var compact = false

    private var symbol: String {
        switch problem {
        case .expired: return "clock.badge.exclamationmark"
        case .revoked: return "person.crop.circle.badge.xmark"
        case .certificateChanged: return "lock.trianglebadge.exclamationmark"
        case .unreachable: return "wifi.exclamationmark"
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: compact ? 6 : 10) {
            Label {
                VStack(alignment: .leading, spacing: 2) {
                    Text(problem.title(server)).font((compact ? Font.footnote : .subheadline).weight(.semibold)).foregroundStyle(Theme.text)
                    Text(problem.detail).font(compact ? .caption : .footnote).foregroundStyle(Theme.text2)
                        .fixedSize(horizontal: false, vertical: true)
                }
            } icon: {
                Image(systemName: symbol).foregroundStyle(Theme.needsText)
            }
            // Aqua: the fix that leads is the one button that answers (the aqua fill); the other is an outlined capsule.
            HStack(spacing: 8) {
                if problem.needsRepair {
                    Button("Re-pair") { store.startRepair() }.buttonStyle(NeedsButtonStyle(answers: true, height: compact ? 30 : 36))
                    Button("Edit address") { store.editingAddress = true }.buttonStyle(NeedsButtonStyle(answers: false, height: compact ? 30 : 36))
                } else {
                    Button("Edit address") { store.editingAddress = true }.buttonStyle(NeedsButtonStyle(answers: true, height: compact ? 30 : 36))
                    Button("Re-pair") { store.startRepair() }.buttonStyle(NeedsButtonStyle(answers: false, height: compact ? 30 : 36))
                }
            }
            .controlSize(compact ? .small : .regular)
            .tint(Theme.accent)
        }
        .padding(compact ? 10 : 14)
        .frame(maxWidth: .infinity, alignment: .leading)
        // Aqua: a quiet note on the tinted ground (the mock's `.note`).
        .background(Theme.surface2, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .motionTransition(Motion.item)
        .accessibilityElement(children: .contain)
    }
}

/// "Edit address": the active server's address, for a box that moved (a new IP or hostname). The pinned certificate
/// and the token stay, so a box that was reinstalled still needs "Re-pair" (its certificate changed).
struct EditAddressSheet: View {
    @Environment(MobileStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""

    private var url: URL? {
        guard let u = URL(string: text.trimmingCharacters(in: .whitespacesAndNewlines)),
              u.scheme == "https" || u.scheme == "http", u.host?.isEmpty == false else { return nil }
        return u
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("https://192.168.1.5:4849", text: $text)
                        .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                        .font(.callout.monospaced())
                } header: {
                    Text(store.connection?.displayName ?? "Server")
                } footer: {
                    Text(url == nil && !text.isEmpty
                         ? "An address looks like https://192.168.1.5:4849."
                         : "The same pairing at a new address: the certificate pin and the token stay. If the server was reinstalled, re-pair instead.")
                }
                .listRowBackground(Theme.surface2)
            }
            .scrollContentBackground(.hidden)
            .background(Theme.sheet)
            .tint(Theme.accent)
            .navigationTitle("Edit address")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { if let url { store.setAddress(url) } }.disabled(url == nil || url == store.connection?.url)
                }
            }
            .onAppear { text = store.connection?.url.absoluteString ?? "" }
        }
    }
}

#if DEBUG
/// `-connectionProblemFixture [expired|revoked|cert|offline|repair]`: a made-up pairing to "box-prod" in that state
/// (`MobileStore.seedProblemFixture`), no Keychain and no server, for screenshots of the error with its reason and
/// Re-pair / Edit address. `repair` opens the pair screen re-pairing it.
enum ConnectionProblemFixture: String {
    case expired, revoked, cert, offline, repair

    static func launchArgument() -> ConnectionProblemFixture? {
        let args = ProcessInfo.processInfo.arguments
        guard let i = args.firstIndex(of: "-connectionProblemFixture") else { return nil }
        return i + 1 < args.count ? ConnectionProblemFixture(rawValue: args[i + 1]) ?? .expired : .expired
    }

    @MainActor
    func seed(_ store: MobileStore) {
        let now = Date().timeIntervalSince1970 * 1000
        let info = ServerInfo(id: "fixture-box", name: "box-prod", hostname: "box-prod", os: "linux", version: "0.1.0", herdrVersion: "0.9.5")
        let c = Connection(url: URL(string: "https://100.101.102.103:4849")!, fingerprint: String(repeating: "ab", count: 32),
                           token: "fixture", deviceId: "fixture",
                           expiresAt: self == .expired ? now - 3_600_000 : now + 2 * 86_400_000 + 600_000, server: info, name: "box-prod")
        let problem: ConnectionProblem
        switch self {
        case .expired, .repair: problem = .expired
        case .revoked: problem = .revoked
        case .cert: problem = .certificateChanged
        case .offline: problem = .unreachable(detail: "The request timed out.")
        }
        store.seedProblemFixture(ConnectionList(connections: [c], activeId: c.id), problem: problem, repairing: self == .repair)
    }
}
#endif
