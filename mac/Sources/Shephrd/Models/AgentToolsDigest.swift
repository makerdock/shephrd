import Foundation

/// How the Agent tools list is laid out, on the Mac popover and the iPhone sheet alike. Pure and Foundation-only (compiled
/// into the iOS app; tested in `AgentToolsDigestTests`), so both apps show the same thing:
///
/// - **Quiet by default.** Servers that failed or need sign-in fold into one line ("4 need sign-in · 4 failed"), open on
///   demand; working servers are the list; servers this Workspace turned off sit in their own folded group. A claude.ai
///   connector that needs sign-in is not a problem (T3 Code skips those too: Claude Code lists every connector on the
///   account, connected or not); it folds into "Not connected".
/// - **Skills in proportion.** Grouped by where they come from (a plugin's `plugin:skill` prefix, else your own or the
///   project's), each group folded, biggest plugins after your own.
/// - **One search** over servers and skills; a search opens every group that has a match.
struct AgentToolsDigest: Equatable {
    /// Servers that failed or need sign-in: folded behind `problemLine`.
    var problems: [AgentMcp]
    /// claude.ai connectors the user never connected: folded, not counted as a problem.
    var notConnected: [AgentMcp]
    /// Servers that work (connected, starting, configured).
    var active: [AgentMcp]
    /// Servers off for this agent (the Workspace's policy, or sensitive and not opted in).
    var off: [AgentMcp]
    var skillGroups: [SkillGroup]
    /// Plugin load errors that match the search.
    var pluginErrors: [String]

    struct SkillGroup: Equatable, Identifiable {
        /// The plugin name, or `SkillGroup.personal` / `.project`.
        var id: String
        var title: String
        var skills: [AgentSkill]
        var enabledCount: Int { skills.filter(\.enabled).count }

        static let personal = "~personal"
        static let project = "~project"
    }

    init(_ caps: AgentCapabilities, query: String = "") {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        func matches(_ name: String) -> Bool { q.isEmpty || name.localizedCaseInsensitiveContains(q) }
        let mcps = caps.mcps.filter { matches($0.name) }.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
        problems = mcps.filter(\.isProblem)
        notConnected = mcps.filter(\.isUnconnectedConnector)
        off = mcps.filter { $0.status == .denied }
        active = mcps.filter { !$0.isProblem && !$0.isUnconnectedConnector && $0.status != .denied }
        skillGroups = Self.group(caps.skills.filter { matches($0.name) })
        pluginErrors = caps.pluginErrors.filter { q.isEmpty || $0.localizedCaseInsensitiveContains(q) }
    }

    /// "4 need sign-in · 4 failed · 1 plugin error", or nil when nothing is wrong.
    var problemLine: String? { Self.problemLine(problems, pluginErrors: pluginErrors.count) }

    static func problemLine(_ problems: [AgentMcp], pluginErrors: Int) -> String? {
        let auth = problems.filter { $0.status == .needsAuth }.count
        let failed = problems.filter { $0.status == .failed }.count
        var parts: [String] = []
        if auth > 0 { parts.append("\(auth) need\(auth == 1 ? "s" : "") sign-in") }
        if failed > 0 { parts.append("\(failed) failed") }
        if pluginErrors > 0 { parts.append("\(pluginErrors) plugin error\(pluginErrors == 1 ? "" : "s")") }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    var isEmpty: Bool {
        problems.isEmpty && notConnected.isEmpty && active.isEmpty && off.isEmpty && skillGroups.isEmpty && pluginErrors.isEmpty
    }

    var mcpCount: Int { problems.count + notConnected.count + active.count + off.count }

    /// The "MCP servers" section has rows (problems sit above it, in their own fold).
    var hasServerSection: Bool { !(active.isEmpty && notConnected.isEmpty && off.isEmpty) }

    var skillCount: Int { skillGroups.reduce(0) { $0 + $1.skills.count } }

    /// Your own skills first, then the project's, then each plugin's, biggest first (by name on a tie).
    static func group(_ skills: [AgentSkill]) -> [SkillGroup] {
        var byKey: [String: [AgentSkill]] = [:]
        for s in skills { byKey[groupKey(s), default: []].append(s) }
        let groups = byKey.map { key, list in
            SkillGroup(id: key, title: groupTitle(key),
                       skills: list.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending })
        }
        func rank(_ g: SkillGroup) -> Int { g.id == SkillGroup.personal ? 0 : g.id == SkillGroup.project ? 1 : 2 }
        return groups.sorted {
            (rank($0), -$0.skills.count, $0.title.lowercased()) < (rank($1), -$1.skills.count, $1.title.lowercased())
        }
    }

    /// A plugin's skill is `plugin:skill`; anything else is yours (user, bundled) or the project's.
    static func groupKey(_ s: AgentSkill) -> String {
        if let colon = s.name.firstIndex(of: ":"), colon != s.name.startIndex { return String(s.name[..<colon]) }
        return s.scope == .project ? SkillGroup.project : SkillGroup.personal
    }

    static func groupTitle(_ key: String) -> String {
        switch key {
        case SkillGroup.personal: return "Your skills"
        case SkillGroup.project: return "This project"
        default: return key
        }
    }

    /// A skill's name without its plugin prefix, for a row inside that plugin's group.
    static func shortName(_ s: AgentSkill) -> String {
        guard let colon = s.name.firstIndex(of: ":"), colon != s.name.startIndex else { return s.name }
        return String(s.name[s.name.index(after: colon)...])
    }
}

/// The on/off switches over one Workspace's `WorkspaceCapabilityPolicy`, shared by the Mac popover and the iPhone sheet.
/// A switch shows the policy (what the agent gets on its next start), not what it loaded: the agent's live status only
/// changes once it restarts, so `pendingRestart` says when the two differ.
enum AgentToolsSwitch {
    /// The server is on in this policy: not denied, and, if it is off for being sensitive, opted in.
    static func isOn(_ m: AgentMcp, _ p: WorkspaceCapabilityPolicy) -> Bool {
        if p.mcp.deny.contains(m.name) { return false }
        if m.sensitive == true { return p.mcp.optIn.contains(m.name) }
        return true
    }

    /// The policy with `m` switched `on`: off denies it; on lifts the deny and opts a sensitive one in for Sessions.
    static func setting(_ m: AgentMcp, on: Bool, in p: WorkspaceCapabilityPolicy) -> WorkspaceCapabilityPolicy {
        var p = p
        p.mcp.deny = toggled(p.mcp.deny, m.name, present: !on)
        if on && m.sensitive == true { p.mcp.optIn = toggled(p.mcp.optIn, m.name, present: true) }
        return p
    }

    static func isOn(_ s: AgentSkill, _ p: WorkspaceCapabilityPolicy) -> Bool { !p.skills.deny.contains(s.name) }

    /// The policy with every skill in `skills` shown (`on`) or hidden.
    static func setting(_ skills: [AgentSkill], on: Bool, in p: WorkspaceCapabilityPolicy) -> WorkspaceCapabilityPolicy {
        var p = p
        var deny = Set(p.skills.deny)
        for s in skills { if on { deny.remove(s.name) } else { deny.insert(s.name) } }
        p.skills.deny = deny.sorted()
        return p
    }

    /// A group's switch: on while any of its skills is shown.
    static func isOn(_ g: AgentToolsDigest.SkillGroup, _ p: WorkspaceCapabilityPolicy) -> Bool { g.skills.contains { isOn($0, p) } }

    /// The policy says something the agent hasn't loaded yet (it takes effect on the agent's next start).
    static func pendingRestart(_ caps: AgentCapabilities, _ p: WorkspaceCapabilityPolicy) -> Bool {
        caps.mcps.contains { isOn($0, p) == ($0.status == .denied) } || caps.skills.contains { isOn($0, p) != $0.enabled }
    }

    private static func toggled(_ list: [String], _ name: String, present: Bool) -> [String] {
        var s = Set(list)
        if present { s.insert(name) } else { s.remove(name) }
        return s.sorted()
    }
}

extension AgentMcp {
    /// A claude.ai connector from the user's Claude account (scope `claudeai`; an older server says `user`, so the name
    /// prefix Claude Code gives them counts too).
    var isClaudeAiConnector: Bool { scope == .claudeai || name.hasPrefix("claude.ai ") }

    /// A claude.ai connector that needs sign-in: one the user most likely never connected. Not a problem.
    var isUnconnectedConnector: Bool { status == .needsAuth && isClaudeAiConnector }

    /// Failed, or needs sign-in for a server the user set up: worth a warning.
    var isProblem: Bool { status == .failed || (status == .needsAuth && !isClaudeAiConnector) }
}
