import AppKit
import SwiftUI

/// `--render-recovery <dir> [--wire <attention.json>]`: agent recovery on the Needs-you column, off screen with
/// `ImageRenderer`, then exits. No window, no server.
/// - `recovery-fixing.png`: nothing needs you; two cards under "Agents fixing" (one being fixed, one waiting on checks).
/// - `recovery-needs-you.png`: the attempt failed and came back with what was tried and what to do.
/// - `recovery-user-dependency.png`: an approving review, yours from the start.
/// - `recovery-other-repo.png`: a PR of a repo no open Workspace owns: no Merge.
/// - `recovery-fixed.png`: fixed and checked; Merge is yours to press.
/// `--wire`: an `attention` event's `{items, recovering}` as a real server sent it, drawn as `recovery-wire.png`.
@MainActor
enum RecoverySnapshot {
    static let now = Date().timeIntervalSince1970 * 1000

    static func pr(_ n: Int, repo: String = "makerdock/shephrd", checks: String? = "passing", mergeable: Bool? = true) -> AttentionPr {
        AttentionPr(url: "https://github.com/\(repo)/pull/\(n)", number: n, repo: repo, title: "chore(deps): align viem, zod and typescript to one version each",
                    additions: 675, deletions: 2958, author: "Utkarshbhimte", state: "open", checks: checks, reviewDecision: nil, mergeable: mergeable, base: "main")
    }

    static func recovery(_ status: AttentionRecovery.Status, _ code: String, _ headline: String, tried: String? = nil, step: String? = nil) -> AttentionRecovery {
        AttentionRecovery(id: "rec_\(code)", status: status, code: code, headline: headline, reason: status == .needsYou ? headline : nil, tried: tried, userAction: step,
                          orchestratorId: "wA:coinbase", sessionName: "Align dependency versions", requestId: nil, repo: "makerdock/shephrd", attempts: 1,
                          startedAt: now - 4 * 60_000, updatedAt: now, deadline: nil)
    }

    static func card(_ n: Int, _ pr: AttentionPr, _ r: AttentionRecovery, blocker: String? = nil, merge: Bool = false, title: String = "Review chore(deps): align viem, zod and typescript to one version each") -> AttentionItem {
        var i = AttentionItem(id: "pr:\(pr.url)", workspaceId: "wA", kind: .pr, title: title,
                              summary: "PR #\(n) makes the app use one version each of viem, zod and TypeScript.", at: now - 12 * 60_000,
                              orchestratorId: "wA:coinbase", paneId: "wA:coinbase.lead", requestId: nil, pr: pr, options: [],
                              actions: (merge ? ["merge"] : []) + ["open", "dismiss"])
        i.mergeBlocker = blocker
        i.recovery = r
        return i
    }

    static func renderAndExit(to dir: String, wire: String?) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.connection = .demo
        var ok = true
        func shot(_ name: String, items: [AttentionItem], recovering: [AttentionItem] = []) {
            store.attention["wA"] = items
            store.attentionRecovering["wA"] = recovering
            let view = NeedsYouView(scope: "wA").padding(12).frame(width: 380).background(Theme.surface)
                .environment(store).environment(\.renderingSnapshot, true).environment(\.colorScheme, RenderAppearance.scheme)
            let r = ImageRenderer(content: view)
            r.scale = 2
            guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
                  let png = rep.representation(using: .png, properties: [:]) else { ok = false; return }
            try? png.write(to: url.appendingPathComponent(name))
            print("\(name)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        }
        if let wire {
            struct Wire: Decodable { var items: [AttentionItem]; var recovering: [AttentionItem] }
            guard let data = FileManager.default.contents(atPath: wire), let w = try? JSONDecoder().decode(Wire.self, from: data) else {
                print("render-recovery: can't decode \(wire)"); exit(1)
            }
            for (n, item) in w.items.enumerated() { shot("recovery-wire-\(n).png", items: [item], recovering: n == 0 ? w.recovering : []) }
            if w.items.isEmpty { shot("recovery-wire-0.png", items: [], recovering: w.recovering) }
            exit(ok ? 0 : 1)
        }
        shot("recovery-fixing.png", items: [], recovering: [
            card(2633, pr(2633, mergeable: false), recovery(.fixing, "conflicts", "Align dependency versions is resolving the conflicts"), blocker: "conflicts"),
            card(224, pr(224, checks: "pending"), recovery(.waiting, "checks-pending", "Waiting for checks to finish"), title: "Review Paste large text as a file"),
        ])
        shot("recovery-needs-you.png", items: [
            card(2633, pr(2633, mergeable: false),
                 recovery(.needsYou, "conflicts", "Choose whether the lockfile keeps zod 3 or moves to zod 4",
                          tried: "Merged main and resolved 14 of 15 files. pnpm-lock.yaml needs zod 4 on main and zod 3 in the mobile app.",
                          step: "Pick zod 3 or zod 4 in the Session's chat."), blocker: "conflicts"),
        ])
        shot("recovery-user-dependency.png", items: [
            card(2633, pr(2633), recovery(.needsYou, "review", "Can't merge: it needs an approving review.", step: "Approve the PR on GitHub, or ask someone who can."), merge: true),
        ])
        shot("recovery-other-repo.png", items: [
            card(2633, pr(2633, repo: "lumen/lumen-app"),
                 recovery(.needsYou, "foreign-repo", "Align dependency versions tried, but the PR is still listed in the wrong Workspace.",
                          tried: "The PR is mine and belongs in lumen-app; that folder isn't open in Shephrd.",
                          step: "Open lumen/lumen-app's folder as a Workspace and merge it there, or merge it on GitHub."), blocker: "other repo"),
        ])
        shot("recovery-fixed.png", items: [
            card(2633, pr(2633), recovery(.fixed, "conflicts", "Align dependency versions resolved the conflicts. Checked on GitHub."), merge: true),
        ])
        exit(ok ? 0 : 1)
    }
}
