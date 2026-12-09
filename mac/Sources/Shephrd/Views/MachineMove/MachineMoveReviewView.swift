import SwiftUI

/// Review: what each project brings, what stays behind and why, what blocks it, and whether the destination has room.
/// Nothing is written to the destination before Start.
/// Aqua redesign: hairline cards; Start is the ink capsule; a card's scan result swaps in through `Motion`.
struct MoveReviewStage: View {
    var store: MachineMoveStore

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("From \(store.sourceName) to \(store.destinationName). \(store.sourceName) stays as it is until \(store.destinationName) has verified a project. Uncommitted work arrives unstaged. Sessions and reminders still on \(store.sourceName) keep running there after the move.")
                .font(Theme.font(14)).foregroundStyle(Theme.text).lineSpacing(2).fixedSize(horizontal: false, vertical: true)
            ForEach(store.reviewing) { p in MoveReviewCard(store: store, project: p).motionTransition(Motion.item) }
            if store.reviewing.isEmpty { Text("Nothing to review.").font(Theme.font(14)).foregroundStyle(Theme.text).motionTransition(Motion.item) }
            MoveSpaceCard(disk: store.disk, destination: store.destinationName, source: store.sourceName)
            HStack(spacing: 10) {
                Button("Back") { store.stage = store.projects.contains { $0.phase != .review } ? .progress : .select }.buttonStyle(FolioButtonStyle())
                Spacer()
                Text(why).font(Theme.font(12)).foregroundStyle(store.disk.isShort ? Theme.destructive : Theme.text)
                    .contentTransition(.numericText()).motion(Motion.quick, value: why)
                Button("Start") { store.start() }.buttonStyle(FolioButtonStyle(kind: .ink)).moveEnabled(store.canStart)
            }
        }
        // Projects removed from the review, and each one's scan finishing.
        .motion(Motion.standard, value: store.reviewing.map(\.id))
        .motion(Motion.standard, value: store.reviewing.map(\.isScanning))
    }

    private var why: String {
        if store.isScanning { return "Scanning…" }
        if store.ready.isEmpty { return "Nothing here can move yet" }
        if store.disk.isShort { return "Not enough space. Go back and pick fewer" }
        let left = store.reviewing.count - store.ready.count
        return "\(MoveWords.count(store.ready.count, "project")) will move" + (left > 0 ? ", \(left) won't" : "")
    }
}

private struct MoveReviewCard: View {
    var store: MachineMoveStore
    var project: MoveProject

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                if scanning { Spinner(size: 12) } else {
                    Image(systemName: project.isReady ? "checkmark.circle.fill" : "exclamationmark.triangle.fill").font(.system(size: 12))
                        .foregroundStyle(project.isReady ? Theme.ok : Theme.warning)
                }
                Text(project.name).font(Theme.font(16, .bold)).tracking(-0.3).foregroundStyle(Theme.textStrong).lineLimit(1)
                if let repo = project.export?.repo { Text("\(repo.owner)/\(repo.repo)").font(Theme.mono(11.5)).foregroundStyle(Theme.text) }
                Spacer(minLength: 8)
                Text(scanning ? "Scanning…" : (MoveWords.scanned(project) ?? "")).font(Theme.font(12)).foregroundStyle(Theme.textFaint)
                if !scanning { Button("Scan again") { Task { await store.scanAgain(project.id) } }.buttonStyle(FolioButtonStyle(height: 26)) }
                Button("Remove") { Task { await store.perform(.cancel, on: project.id) } }
                    .buttonStyle(FolioButtonStyle(kind: .ghost, height: 26))
            }
            if project.isReady, let export = project.export {
                line("Moves", moves(export))
                if let usage = export.estimate?.sourceUsageBytes {
                    Text(MoveDisk.usageWords(usage, on: store.sourceName)).font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
                }
            }
            if let problem = project.scanProblem { MoveNote(text: problem) }
            ForEach(Array((project.export?.state == "blocked" ? project.export?.blockers ?? [] : []).enumerated()), id: \.offset) { _, b in
                VStack(alignment: .leading, spacing: 4) {
                    Text(b.message).font(Theme.font(12, .medium)).foregroundStyle(Theme.textStrong).fixedSize(horizontal: false, vertical: true)
                    ForEach(b.paths.prefix(20), id: \.self) { Text($0).font(Theme.mono(11.5)).foregroundStyle(Theme.text).textSelection(.enabled) }
                }
            }
            if !project.exclusions.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Stays on \(store.sourceName)").font(Theme.font(12, .medium)).foregroundStyle(Theme.textStrong)
                    ForEach(Array(project.exclusions.enumerated()), id: \.offset) { _, x in
                        Text("\(x.what) (\(x.count)): \(x.reason)").font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            if let notice = project.notice { MoveNote(text: notice) }
        }
        .moveCard()
    }

    private var scanning: Bool { project.isScanning }

    private func line(_ title: String, _ text: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(title).font(Theme.font(12, .medium)).foregroundStyle(Theme.textStrong)
            Text(text).font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
        }
    }

    private func moves(_ e: MigrationExport) -> String {
        let size = e.estimate.map { ", about \(MoveDisk.text(max(0, $0.requiredBytes))) on the other side (estimate)" } ?? ""
        return "plans, memory and other records, \(MoveWords.count(e.blobCount, "file")), and the commits, stashes and uncommitted work GitHub doesn't have: \(MoveDisk.text(max(0, e.manifestBytes + (e.estimate?.blobBytes ?? 0)))) to send\(size)"
    }
}
