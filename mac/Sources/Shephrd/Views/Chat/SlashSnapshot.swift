import AppKit
import SwiftUI

/// `--render-slash <dir>`: the composer's `/` list off screen (a borderless window that is never shown) over a stand-in box,
/// on made-up skills: typing `/re` in a Workspace with a mixed set, the first rows of the full list (200 skills with
/// 100-character names and long descriptions, "N more"), a built-in commands group, and the side panel's narrow box.
/// No match shows no list at all (`slash-no-match.png` is the box alone). Nothing is read from a server.
/// - `slash-typing.png`, `slash-worst.png`, `slash-commands.png`, `slash-narrow.png`, `slash-no-match.png`.
@MainActor
enum SlashSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let list = typical()
        var ok = true
        ok = write(typed: "/re", in: list, highlighted: 1, width: 560, to: url.appendingPathComponent("slash-typing.png")) && ok
        ok = write(typed: "/", in: worst(), highlighted: 0, width: 560, to: url.appendingPathComponent("slash-worst.png")) && ok
        var withCommands = list
        withCommands.commands = [ComposerCommand(name: "clear", description: "Start a fresh conversation"), ComposerCommand(name: "compact", description: "Summarize the conversation so far")]
        ok = write(typed: "/c", in: withCommands, highlighted: 2, width: 560, to: url.appendingPathComponent("slash-commands.png")) && ok
        ok = write(typed: "/re", in: list, highlighted: 0, width: 320, compact: true, to: url.appendingPathComponent("slash-narrow.png")) && ok
        ok = write(typed: "/zzz", in: list, highlighted: 0, width: 560, to: url.appendingPathComponent("slash-no-match.png")) && ok
        exit(ok ? 0 : 1)
    }

    private static func typical() -> ComposerSkills {
        ComposerSkills(skills: [
            ComposerSkill(name: "release-notes", description: "Draft the weekly release notes from merged PRs", source: .taught),
            ComposerSkill(name: "review-pr", description: "Review a pull request for correctness before it merges", source: .project),
            ComposerSkill(name: "shephrd:shephrd-workspace", description: "Act as the Workspace agent for one repo folder", source: .plugin),
            ComposerSkill(name: "fleet-task", description: "Implement one ticket end to end and deliver a PR", source: .user),
            ComposerSkill(name: "fleet-dispatch", description: "Run a plan as parallel agents", source: .user),
            ComposerSkill(name: "write-swift", description: "How to write modern Swift well", source: .user),
            ComposerSkill(name: "standup", description: "When the user asks for the standup summary", source: .taught),
            ComposerSkill(name: "recap", description: "", source: .project),
        ], commands: [], version: "fixture")
    }

    private static func worst() -> ComposerSkills {
        let sources: [ComposerSkillSource] = [.project, .user, .plugin, .taught]
        let skills = (0..<200).map { i -> ComposerSkill in
            let long = i % 5 == 0
            let name = long ? "plugin-with-an-extremely-long-name:a-skill-whose-name-keeps-going-and-going-for-a-hundred-characters-\(i)" : "skill-\(i)"
            let text = long ? "A very long description that explains in far too many words exactly what this skill is for and when you should reach for it, which no row should ever wrap to show" : "Short line \(i)"
            return ComposerSkill(name: name, description: text, source: sources[i % 4])
        }
        return ComposerSkills(skills: skills, commands: [], version: "fixture")
    }

    private static func write(typed: String, in list: ComposerSkills, highlighted: Int, width: CGFloat, compact: Bool = false, to file: URL) -> Bool {
        let query = SlashSuggest.query(in: typed) ?? ""
        let result = SlashSuggest.results(for: query, in: list)
        let view = VStack(alignment: .leading, spacing: 10) {
            if !result.isEmpty { SlashList(result: result, highlighted: highlighted, compact: compact) }
            Text(typed).font(Theme.font(15)).foregroundStyle(Theme.textStrong)
                .padding(.horizontal, 20).frame(maxWidth: .infinity, minHeight: 54, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: 27).fill(Theme.page))
                .overlay(RoundedRectangle(cornerRadius: 27).strokeBorder(Theme.ink, lineWidth: 1.5))
        }
        .padding(16)
        .frame(width: width, alignment: .topLeading)
        .background(Theme.canvas)
        .environment(\.renderingSnapshot, true)
        .environment(\.colorScheme, ChatRenderAppearance.scheme)
        let host = NSHostingView(rootView: view)
        host.appearance = ChatRenderAppearance.ns
        host.frame = NSRect(origin: .zero, size: NSSize(width: width, height: host.fittingSize.height))
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = ChatRenderAppearance.ns
        window.contentView = host
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.3))
        host.frame.size.height = host.fittingSize.height
        host.layoutSubtreeIfNeeded()
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { return false }
        host.cacheDisplay(in: host.bounds, to: rep)
        guard let png = rep.representation(using: .png, properties: [:]) else { return false }
        try? png.write(to: file)
        print("\(file.path)  \(Int(host.bounds.width))×\(Int(host.bounds.height)) pt")
        return true
    }
}
