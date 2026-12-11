import SwiftUI

/// The server is updating itself or restarting (`MobileStore.serverNotice`, the rule is `ServerAbsence.notice` in the
/// Mac's Updates.swift): a spinner and what it is doing, in place of "Can't reach …" for an absence it announced. The
/// Mac's banner of the same name, at phone width. A silent absence, and one that outlasts its grace, stays
/// `ConnectionProblemBanner`'s, with Re-pair and Edit address.
struct ServerNoticeBanner: View {
    var notice: ServerNotice
    var server: String
    /// The project page's compact line under the mode switch, like `ConnectionErrorView`'s.
    var compact = false

    private var title: String {
        switch notice {
        case .updating: return "Updating \(server)"
        case .restarting: return "\(server) is restarting"
        }
    }

    private var detail: String {
        switch notice {
        case .updating(let step): return "\(step.map { "\($0). " } ?? "")It restarts when this is done, and is away for a few seconds."
        case .restarting: return "It will be back in a few seconds. Reconnecting…"
        }
    }

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            ProgressView().controlSize(.small).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font((compact ? Font.footnote : .subheadline).weight(.semibold)).foregroundStyle(Theme.text)
                Text(detail).font(compact ? .caption : .footnote).foregroundStyle(Theme.text2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
        }
        .padding(compact ? 10 : 14)
        // Aqua: a quiet note on the tinted ground, as `ConnectionProblemBanner`.
        .background(Theme.surface2, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .motion(value: notice)
        .accessibilityElement(children: .combine)
    }
}

#if DEBUG
/// `-serverNoticeFixture [updating|restarting|overdue]`: the real home on `HomeFixtures`' projects, paired to a made-up
/// "box-prod" that is updating, has gone to restart, or said it would restart and is past the grace (the unreachable
/// error with its repair actions again). No Keychain, no server. `-selectedWorkspace fx0` opens a project page, where the
/// notice is compact; without it, the Overview.
enum ServerNoticeFixture: String {
    case updating, restarting, overdue

    static func launchArgument() -> ServerNoticeFixture? {
        let args = ProcessInfo.processInfo.arguments
        guard let i = args.firstIndex(of: "-serverNoticeFixture") else { return nil }
        return i + 1 < args.count ? ServerNoticeFixture(rawValue: args[i + 1]) ?? .updating : .updating
    }

    @MainActor
    func seed(_ store: MobileStore) {
        // The pairing, and for an absence the failure the stream loop would have reported.
        ConnectionProblemFixture.offline.seed(store)
        store.seedFixture(HomeFixtures.state, chats: HomeFixtures.chats)
        var absence = ServerAbsence()
        switch self {
        case .updating:
            absence.heard(ServerLifecycle(phase: "updating", step: "Installing dependencies"))
        case .restarting:
            absence.heard(ServerLifecycle(phase: "restarting", step: nil))
        case .overdue:
            absence.heard(ServerLifecycle(phase: "restarting", step: nil), now: Date(timeIntervalSinceNow: -ServerAbsence.grace - 1))
        }
        store.seedNoticeFixture(absence, live: self == .updating)
    }
}
#endif
