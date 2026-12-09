import AppKit
import SwiftUI

/// Progress: one card per project with its step, its problem in plain words and what can be done about it.
/// Aqua redesign: hairline cards; each card's step, bar and actions change through `Motion`; Done is the ink capsule.
struct MoveProgressStage: View {
    var store: MachineMoveStore
    @State private var repairingPhones = false

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(alignment: .firstTextBaseline) {
                Text("\(store.sourceName) to \(store.destinationName)").font(Theme.font(20, .bold)).tracking(-0.6).foregroundStyle(Theme.textStrong)
                    .lineLimit(1)
                Spacer()
                Text(tally).font(Theme.font(13, .medium)).foregroundStyle(Theme.text)
                    .contentTransition(.numericText()).motion(Motion.standard, value: tally)
            }
            if store.restored {
                Text("This move was started earlier. Nothing is sent until you resume it.").font(Theme.font(12)).foregroundStyle(Theme.text)
            }
            ForEach(store.projects) { p in MoveProgressCard(store: store, project: p).motionTransition(Motion.item) }
            if store.isUnfinished { MoveSpaceCard(disk: store.disk, destination: store.destinationName).motionTransition(Motion.item) }
            if store.projects.contains(where: { $0.phase == .moved }) { summary.motionTransition(Motion.item) }
            HStack(spacing: 10) {
                Button("Move more projects") { Task { await store.openSource(adding: true) } }.buttonStyle(FolioButtonStyle()).moveEnabled(!store.busy)
                Spacer()
                if store.isUnfinished && !store.isMoving {
                    Button("Put aside") { store.putAside() }.buttonStyle(FolioButtonStyle(kind: .ghost))
                        .help("Both machines keep what they have. Pick them again to get this move back.")
                }
                if !store.isUnfinished { Button("Done") { store.finishMove() }.buttonStyle(FolioButtonStyle(kind: .ink)).motionTransition(Motion.item) }
            }
        }
        // Cards arriving and leaving, and every step a project takes.
        .motion(Motion.standard, value: store.projects.map(\.id))
        .motion(Motion.standard, value: store.projects.map { MoveProgressText.title($0) })
        .motion(Motion.standard, value: store.isUnfinished)
        .sheet(isPresented: $repairingPhones) {
            RepairPhonesSheet(serverName: store.destinationName, start: { try await store.startPhonePairing() }, onClose: { repairingPhones = false })
        }
    }

    private var tally: String {
        let moved = store.projects.filter { $0.phase == .moved }.count
        return "\(moved) of \(store.projects.count) moved"
    }

    /// What is different on the destination, for everything that moved.
    private var summary: some View {
        let renamed = store.projects.filter { $0.phase == .moved }.flatMap { p in (p.job?.renamedBranches ?? []).map { (p.name, $0) } }
        return VStack(alignment: .leading, spacing: 5) {
            Text("On \(store.destinationName) now").font(Theme.font(14, .semibold)).foregroundStyle(Theme.textStrong)
            Text("Open Sessions arrived closed with a handoff. Open one there to carry on.").font(Theme.font(12)).foregroundStyle(Theme.text)
            Text("Reminders arrived paused.").font(Theme.font(12)).foregroundStyle(Theme.text)
            ForEach(Array(renamed.enumerated()), id: \.offset) { _, r in
                (Text("\(r.0): ").font(Theme.font(12)) + Text(r.1.from).font(Theme.mono(11.5)) + Text(" already existed there, so it was kept as ").font(Theme.font(12))
                    + Text(r.1.to).font(Theme.mono(11.5))).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
            }
            Text("Files, Sessions and reminders on \(store.sourceName) are still there, and what was running still runs.").font(Theme.font(12)).foregroundStyle(Theme.text)
            Text("Phones paired with \(store.sourceName) don't follow a move: they pair once more with \(store.destinationName).").font(Theme.font(12)).foregroundStyle(Theme.text)
            Button("Re-pair phones on \(store.destinationName)") { repairingPhones = true }.buttonStyle(FolioButtonStyle()).moveEnabled(!store.busy)
        }
        .moveCard()
    }
}

private struct MoveProgressCard: View {
    var store: MachineMoveStore
    var project: MoveProject

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                mark
                Text(project.name).font(Theme.font(16, .bold)).tracking(-0.3).foregroundStyle(Theme.textStrong).lineLimit(1)
                Spacer(minLength: 8)
                Text(MoveProgressText.title(project)).font(Theme.font(12, .medium)).foregroundStyle(tint)
            }
            if let fraction = MoveProgressText.fraction(project) {
                CloneBar(fraction: fraction).accessibilityLabel("Progress")
                    .motion(Motion.standard, value: fraction)
                    .motionTransition(Motion.item)
            }
            if let detail = MoveProgressText.detail(project, source: store.sourceName, destination: store.destinationName) {
                Text(detail).font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            }
            if let guidance = MoveProgressText.guidance(project, source: store.sourceName, destination: store.destinationName) {
                Text(guidance).font(Theme.font(12)).foregroundStyle(Theme.textStrong).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            }
            if case .stopped(let problem) = project.phase, let command = problem.command, !command.isEmpty {
                VStack(alignment: .leading, spacing: 5) {
                    Text(MoveProgressText.commandLead(problem.message, destination: store.destinationName)).font(Theme.font(12)).foregroundStyle(Theme.text)
                    HStack(spacing: 8) {
                        Text(command).font(Theme.mono(12)).foregroundStyle(Theme.textStrong).textSelection(.enabled)
                        Spacer(minLength: 8)
                        Button("Copy") {
                            NSPasteboard.general.clearContents()
                            NSPasteboard.general.setString(command, forType: .string)
                        }
                        .buttonStyle(FolioButtonStyle(height: 26))
                    }
                    .padding(.horizontal, 10).padding(.vertical, 7)
                    .background(RoundedRectangle(cornerRadius: Theme.radiusLg).fill(Theme.ink2))
                }
            }
            if let assist = project.job?.assist, project.job?.state != "done" {
                HStack(spacing: 6) {
                    if ["starting", "working", "checking"].contains(assist.state) { Spinner(size: 11) }
                    Text(MoveProgressText.assist(assist)).font(Theme.font(12)).foregroundStyle(Theme.textStrong).fixedSize(horizontal: false, vertical: true)
                }
            }
            if let notice = project.notice { MoveNote(text: notice) }
            let actions = MoveAction.available(for: project)
            if !actions.isEmpty {
                HStack(spacing: 8) {
                    ForEach(actions, id: \.self) { a in
                        Button(a.label(for: project)) { Task { await store.perform(a, on: project.id) } }
                            .buttonStyle(FolioButtonStyle(kind: a == .cancel ? .ghost : .outline, height: 26))
                            .moveEnabled(MoveAction.isEnabled(a, for: project, storage: store.storage))
                    }
                }
            }
        }
        .moveCard()
    }

    @ViewBuilder private var mark: some View {
        switch project.phase {
        case .moved: Image(systemName: "checkmark.circle.fill").font(.system(size: 12)).foregroundStyle(Theme.ok)
        case .stopped, .unarchived, .changed: Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 12)).foregroundStyle(Theme.warning)
        case .paused: Image(systemName: "pause.circle").font(.system(size: 12)).foregroundStyle(Theme.icon)
        case .queued, .review: Image(systemName: "circle.dotted").font(.system(size: 12)).foregroundStyle(Theme.icon)
        case .cancelled: Image(systemName: "xmark.circle").font(.system(size: 12)).foregroundStyle(Theme.icon)
        default: Spinner(size: 12)
        }
    }

    private var tint: Color {
        switch project.phase {
        case .moved: return Theme.ok
        case .stopped, .unarchived, .changed: return Theme.warning
        default: return Theme.text
        }
    }
}

/// The words of a progress card.
enum MoveProgressText {
    static func title(_ p: MoveProject) -> String {
        switch p.phase {
        case .review: return p.export?.state == "scanning" ? "Scanning again" : "Waiting for your review"
        case .queued: return "Waiting its turn"
        case .preparing: return "Getting ready"
        case .sending: return "Sending"
        case .rechecking: return "Checking the source once more"
        case .working: return step(p.job?.step ?? "")
        case .archiving: return "Archiving the source"
        case .moved: return "Moved"
        case .unarchived: return "Verified on destination, source not archived"
        case .paused: return "Paused"
        case .stopped(let problem):
            switch problem.code {
            case "disk": return "Paused: not enough space"
            case "auth": return "Blocked: needs a sign-in"
            case "network": return "Connection problem"
            case "checksum": return "A file didn't arrive whole"
            case "verify": return "Not verified"
            default: return p.job?.state == "blocked" ? "Blocked" : "Failed: \(step(p.job?.step ?? "").lowercased())"
            }
        case .changed: return "Changed since the scan"
        case .cancelling: return "Cancelling"
        case .cancelled: return "Cancelled"
        }
    }

    static func step(_ step: String) -> String {
        switch step {
        case "preflight": return "Checking the destination"
        case "transfer": return "Receiving files"
        case "clone": return "Cloning the repo"
        case "restore": return "Restoring unpushed work"
        case "import": return "Importing records"
        case "verify": return "Verifying"
        case "receipt": return "Confirming"
        default: return step.isEmpty ? "Working" : step.prefix(1).uppercased() + step.dropFirst()
        }
    }

    private static let steps = ["preflight", "transfer", "clone", "restore", "import", "verify", "receipt"]

    /// 0–1 of what is running now; nil when nothing is, or how far it is isn't known.
    static func fraction(_ p: MoveProject) -> Double? {
        switch p.phase {
        case .sending: return p.total > 0 ? min(1, Double(p.sent) / Double(p.total)) : nil
        case .working: return p.job?.progress.map { min(1, max(0, $0)) }
        case .paused, .stopped: return p.total > 0 && p.sent < p.total ? Double(p.sent) / Double(p.total) : nil
        default: return nil
        }
    }

    /// The line above a command to run: "there" when the problem already names the machine.
    static func commandLead(_ message: String, destination: String) -> String {
        message.contains(destination) ? "Run this there:" : "Run this on \(destination):"
    }

    static func detail(_ p: MoveProject, source: String, destination: String) -> String? {
        switch p.phase {
        case .sending: return p.total > 0 ? "\(MoveDisk.text(p.sent)) of \(MoveDisk.text(p.total))" : nil
        case .working:
            guard let i = steps.firstIndex(of: p.job?.step ?? "") else { return nil }
            return "Step \(i + 1) of \(steps.count) on \(destination)"
        case .moved: return "Verified on \(destination). \(source)'s records are archived and its files are untouched."
        case .unarchived(let why, _):
            // The server's sentence names the source already; say the machines only when it doesn't.
            let both = why.contains(source) ? "" : ", \(source) and \(destination)"
            return "This project is now live on both machines\(both)." + (why.isEmpty ? "" : " \(why)")
        case .paused(let why): return why == "Paused." ? nil : why
        case .stopped(let problem): return problem.message
        case .changed(let why): return why
        case .cancelled: return "\(source) is exactly as it was."
        default: return nil
        }
    }

    /// What to do while both copies are live.
    static func guidance(_ p: MoveProject, source: String, destination: String) -> String? {
        guard case .unarchived(_, let hold) = p.phase else { return nil }
        switch hold {
        case .notAsked: return "Finish archives the copy on \(source)."
        case .unreachable: return "Try again once this Mac can reach \(source)."
        case .pairAgain: return "Pair \(source) with this Mac again, then try again."
        case .agentWorking: return "Try again once the agent on \(source) is done."
        case .changed: return "Bring the later work from \(source) to \(destination) with git, keep using one copy, and archive the one on \(source) by hand."
        }
    }

    static func assist(_ a: MigrationAssist) -> String {
        let tries = "attempt \(a.attempts) of \(a.maxAttempts)"
        let note = a.note.map { " \($0)" } ?? ""
        switch a.state {
        case "starting": return "Starting an agent, \(tries)."
        case "working": return "An agent is working on it, \(tries).\(note)"
        case "checking": return "Checking the agent's fix, \(tries).\(note)"
        case "solved": return "An agent fixed it.\(note)"
        case "gave-up": return "The agent couldn't fix it after \(MoveWords.count(a.attempts, "attempt")).\(note)"
        default: return "Agent: \(a.state), \(tries).\(note)"
        }
    }
}
