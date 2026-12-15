#if DEBUG
import SwiftUI

/// `-slashFixture [typical|worst|none]`: the chat composer's `/` suggestion list over the field, on made-up
/// skills, no server, for screenshots. `typical` is `/re` on a mixed set, `worst` is a bare `/` on 200 skills with 100-character
/// names and long descriptions, `none` a `/zzz` that matches nothing (no list, the field alone).
struct SlashFixtureScreen: View {
    private var mode: String {
        let args = ProcessInfo.processInfo.arguments
        return ["worst", "none"].first(where: args.contains) ?? "typical"
    }

    private var list: ComposerSkills {
        if mode == "worst" {
            let sources: [ComposerSkillSource] = [.project, .user, .plugin, .taught]
            let skills = (0..<200).map { i -> ComposerSkill in
                let long = i % 5 == 0
                return ComposerSkill(
                    name: long ? "plugin-with-an-extremely-long-name:a-skill-whose-name-keeps-going-and-going-for-a-hundred-characters-\(i)" : "skill-\(i)",
                    description: long ? "A very long description that explains in far too many words exactly what this skill is for and when you should reach for it" : "Short line \(i)",
                    source: sources[i % 4])
            }
            return ComposerSkills(skills: skills, commands: [], version: "fixture")
        }
        return ComposerSkills(skills: [
            ComposerSkill(name: "release-notes", description: "Draft the weekly release notes from merged PRs", source: .taught),
            ComposerSkill(name: "review-pr", description: "Review a pull request for correctness before it merges", source: .project),
            ComposerSkill(name: "shephrd:shephrd-workspace", description: "Act as the Workspace agent for one repo folder", source: .plugin),
            ComposerSkill(name: "recap", description: "", source: .project),
            ComposerSkill(name: "fleet-task", description: "Implement one ticket end to end and deliver a PR", source: .user),
        ], commands: [], version: "fixture")
    }

    var body: some View {
        let typed = mode == "worst" ? "/" : mode == "none" ? "/zzz" : "/re"
        let result = SlashSuggest.results(for: SlashSuggest.query(in: typed) ?? "", in: list, limit: 5)
        VStack {
            Spacer()
            if !result.isEmpty { SlashSuggestionList(result: result) { _ in }.padding(.horizontal, 16).padding(.top, 6) }
            HStack(spacing: 4) {
                Image(systemName: "plus").font(.system(size: 17, weight: .semibold)).foregroundStyle(Theme.text2).frame(width: 36, height: 36)
                Text(typed).font(.callout).foregroundStyle(Theme.text)
                Spacer()
                Image(systemName: "arrow.up").font(.system(size: 17, weight: .heavy)).foregroundStyle(Theme.onAccent)
                    .frame(width: 36, height: 36).background(Theme.accent, in: Circle())
            }
            .padding(.vertical, 4).padding(.horizontal, 4)
            .background(Theme.bg, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 22, style: .continuous).strokeBorder(Theme.text, lineWidth: 1.5))
            .padding(.horizontal, 16).padding(.top, 6).padding(.bottom, 24)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.bg)
    }
}
#endif
