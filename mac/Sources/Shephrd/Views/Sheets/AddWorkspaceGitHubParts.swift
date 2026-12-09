import AppKit
import SwiftUI

// The GitHub tab's pieces (`AddWorkspaceGitHub`): an owner chip, a repo row, the clone bar, badges and avatars.

/// One owner in the picker: avatar, login ("(you)" for the user), and a lock when the login can't list its repos.
struct GithubOwnerChip: View {
    let owner: GithubOwner
    let selected: Bool
    var avatar: NSImage?
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                GithubAvatar(url: owner.avatarUrl, name: owner.login, round: owner.kind == .user, image: avatar)
                Text(owner.kind == .user ? "\(owner.login) (you)" : owner.login).font(Theme.font(12.5, .medium))
                    .foregroundStyle(selected ? Theme.onInk : Theme.textStrong).lineLimit(1)
                if !owner.canList {
                    // An org that needs access waits on you: the aqua dot (ringed, so it shows on the ink chip too).
                    Circle().fill(Theme.field).frame(width: 7, height: 7)
                        .help(owner.accessHint ?? "Needs access")
                }
            }
            .padding(.leading, 4).padding(.trailing, 10).padding(.vertical, 4)
            // Aqua redesign: the selected owner is an ink capsule, the others outlined.
            .background(Capsule().fill(selected ? Theme.ink : Color.clear))
            .overlay(SettingsCapsuleEdge().strokeBorder(selected ? Color.clear : Theme.line))
            .contentShape(Capsule())
            .animation(Motion.quick, value: selected)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(owner.canList ? owner.login : "\(owner.login), needs access")
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

/// A repo: name, Private / Fork / Archived badges, description, last push, and Add (or Open when it's already a Workspace).
struct GithubRepoRow: View {
    let repo: GithubRepo
    let opening: Bool
    let disabled: Bool
    let add: () -> Void
    let open: () -> Void

    var body: some View {
        HStack(alignment: .center, spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(repo.name).font(Theme.font(14, .semibold)).tracking(-0.14).foregroundStyle(Theme.textStrong).lineLimit(1)
                    if repo.private { RepoBadge(text: "Private", icon: "lock.fill") }
                    if repo.fork { RepoBadge(text: "Fork", icon: "tuningfork") }
                    if repo.archived { RepoBadge(text: "Archived", icon: "archivebox", tint: Theme.warning) }
                }
                if let d = repo.description {
                    Text(d).font(Theme.font(11.5)).foregroundStyle(Theme.text).lineLimit(1)
                }
                Text(AddWorkspaceGitHub.pushed(repo.pushedAt)).font(Theme.font(11)).foregroundStyle(Theme.text)
            }
            Spacer(minLength: 8)
            if let ws = repo.workspace {
                Button(opening ? "Opening…" : "Open", action: open).disabled(disabled && !opening)
                    .help(ws.state == .open ? "Already a Workspace: go to it" : "Had a Workspace: reopen it")
            } else {
                Button("Add", action: add).disabled(disabled)
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 9)
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
        .motionTransition(.opacity)
    }
}

/// The clone's progress: a plain drawn bar (a linear `ProgressView` draws nothing off screen), with a sliver at 0%.
struct CloneBar: View {
    var fraction: Double

    var body: some View {
        Capsule().fill(Theme.ink3).frame(height: 6)
            .overlay(alignment: .leading) {
                GeometryReader { g in
                    Capsule().fill(Theme.ink).frame(width: max(6, g.size.width * fraction))
                        .animation(Motion.standard, value: fraction)
                }
            }
            .accessibilityElement()
            .accessibilityLabel("Clone progress")
            .accessibilityValue("\(Int((fraction * 100).rounded())) percent")
    }
}

/// The GitHub tab's clone as the Folder or URL tab shows it: progress in one line, or why it failed.
struct GithubCloneLine: View {
    let clone: GithubCloneFlow

    var body: some View {
        if let job = clone.job, clone.running {
            HStack(spacing: 8) {
                Spinner(size: 14)
                Text(AddWorkspaceGitHub.title(job) + (job.percent.map { " \(Int($0.rounded()))%" } ?? ""))
                    .font(Theme.font(12, .medium)).foregroundStyle(Theme.textStrong).contentTransition(.numericText())
            }
            .motionTransition(Motion.item)
        } else if let job = clone.job, job.state == .failed {
            problem("\(AddWorkspaceGitHub.title(job)). \(job.error ?? "The clone didn’t finish.")")
        } else if let error = clone.error {
            problem(error)
        }
    }

    private func problem(_ text: String) -> some View {
        SettingsNotice(text: text)
    }
}

/// Private / Fork / Archived on a repo row.
struct RepoBadge: View {
    var text: String
    var icon: String
    var tint: Color = Theme.text

    var body: some View {
        HStack(spacing: 3) {
            Image(systemName: icon).font(.system(size: 8.5))
            Text(text).font(Theme.font(10.5, .medium))
        }
        .foregroundStyle(tint)
        .padding(.horizontal, 7).frame(height: 18)
        .background(Capsule().fill(Theme.ink3))
    }
}

/// A GitHub avatar: round for a person, rounded square for an org (as GitHub draws them), initials until it loads.
struct GithubAvatar: View {
    let url: String?
    let name: String
    var round: Bool
    var image: NSImage?
    private let size: CGFloat = 20

    var body: some View {
        Group {
            if let image {
                Image(nsImage: image).resizable().scaledToFill()
            } else if let url, let u = URL(string: url), u.scheme == "https" {
                AsyncImage(url: u) { phase in
                    if let img = phase.image { img.resizable().scaledToFill() } else { monogram }
                }
            } else {
                monogram
            }
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: round ? size / 2 : 5))
        .accessibilityHidden(true)
    }

    private var monogram: some View {
        Text(String(name.prefix(1)).uppercased()).font(.system(size: 10, weight: .semibold)).foregroundStyle(Theme.textStrong)
            // Over the sheet's own ground, so the tile also shows on the selected owner's ink chip.
            .frame(width: size, height: size).background(Theme.ink4).background(Theme.sheet)
    }
}
