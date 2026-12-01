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
                Text(owner.kind == .user ? "\(owner.login) (you)" : owner.login).font(Theme.font(12, selected ? .semibold : .regular))
                    .foregroundStyle(selected ? Theme.textStrong : Theme.text).lineLimit(1)
                if !owner.canList {
                    Image(systemName: "lock.trianglebadge.exclamationmark").font(.system(size: 10)).foregroundStyle(Theme.warning)
                        .help(owner.accessHint ?? "Needs access")
                }
            }
            .padding(.leading, 4).padding(.trailing, 9).padding(.vertical, 4)
            .background(Capsule().fill(selected ? Theme.ink5 : Theme.ink2))
            .overlay(Capsule().strokeBorder(selected ? Theme.accent.opacity(0.6) : Theme.line))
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
                    Text(repo.name).font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong).lineLimit(1)
                    if repo.private { RepoBadge(text: "Private", icon: "lock.fill") }
                    if repo.fork { RepoBadge(text: "Fork", icon: "tuningfork") }
                    if repo.archived { RepoBadge(text: "Archived", icon: "archivebox", tint: Theme.warning) }
                }
                if let d = repo.description {
                    Text(d).font(Theme.font(11.5)).foregroundStyle(Theme.text).lineLimit(1)
                }
                Text(AddWorkspaceGitHub.pushed(repo.pushedAt)).font(Theme.font(11)).foregroundStyle(Theme.textFaint)
            }
            Spacer(minLength: 8)
            if let ws = repo.workspace {
                Button(opening ? "Opening…" : "Open", action: open).disabled(disabled && !opening)
                    .help(ws.state == .open ? "Already a Workspace: go to it" : "Had a Workspace: reopen it")
            } else {
                Button("Add", action: add).disabled(disabled)
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.lineFaint).frame(height: 1) }
    }
}

/// The clone's progress: a plain drawn bar (a linear `ProgressView` draws nothing off screen), with a sliver at 0%.
struct CloneBar: View {
    var fraction: Double

    var body: some View {
        Capsule().fill(Theme.ink3).frame(height: 6)
            .overlay(alignment: .leading) {
                GeometryReader { g in
                    Capsule().fill(Theme.accent).frame(width: max(6, g.size.width * fraction))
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
                    .font(Theme.font(12, .medium)).foregroundStyle(Theme.textStrong)
            }
        } else if let job = clone.job, job.state == .failed {
            problem("\(AddWorkspaceGitHub.title(job)). \(job.error ?? "The clone didn’t finish.")")
        } else if let error = clone.error {
            problem(error)
        }
    }

    private func problem(_ text: String) -> some View {
        Label(text, systemImage: "exclamationmark.triangle").font(Theme.font(12)).foregroundStyle(Theme.warning)
            .fixedSize(horizontal: false, vertical: true)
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
        .padding(.horizontal, 6).padding(.vertical, 1.5)
        .background(Capsule().fill(Theme.ink2))
        .overlay(Capsule().strokeBorder(Theme.line))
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
            .frame(width: size, height: size).background(Theme.ink4)
    }
}
