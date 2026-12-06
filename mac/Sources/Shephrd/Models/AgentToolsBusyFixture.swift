import Foundation

/// A busy agent for snapshots, simulator screenshots and tests (Foundation only; compiled into the iOS app). Made-up
/// names shaped like the user's real Workspace agent.
enum AgentToolsBusyFixture {
    /// The agent from the user's report (#150's popover screenshot): 22 MCP servers, 4 claude.ai connectors never
    /// connected, 2 servers that need sign-in, 4 that failed, and 306 skills across their own and 5 plugins.
    static func agent(workspaceId: String) -> AgentCapabilities {
        let connected = ["claude.ai Claude Docs", "composio", "figma", "granola", "lazyweb", "mobbin", "ledgerly",
                         "plugin:posthog:posthog", "railway", "shephrd", "wispr-flow", "wonder"]
        var mcps = connected.map { AgentMcp(name: $0, status: .connected, scope: $0.hasPrefix("claude.ai") ? .claudeai : .user) }
        mcps += ["claude.ai Appllama", "claude.ai Gmail", "claude.ai Google Calendar", "claude.ai Google Drive"]
            .map { AgentMcp(name: $0, status: .needsAuth, scope: .claudeai) }
        mcps += ["linear-server", "plugin:vercel:vercel"].map { AgentMcp(name: $0, status: .needsAuth, scope: .user) }
        mcps += ["compos", "gbrain", "nia", "solo"].map { AgentMcp(name: $0, status: .failed, scope: .user) }
        func many(_ prefix: String?, _ n: Int, _ seed: [String]) -> [AgentSkill] {
            (0..<n).map { i in
                let base = i < seed.count ? seed[i] : "\(seed[i % seed.count])-\(i / seed.count + 1)"
                return AgentSkill(name: prefix.map { "\($0):\(base)" } ?? base, scope: prefix == nil ? .user : .plugin, enabled: true)
            }
        }
        let skills = many(nil, 104, ["fleet-task", "fleet-dispatch", "swiftui-pro", "impeccable", "browse", "to-prd", "simplify"])
            + many("posthog", 150, ["investigating-error-issue", "creating-experiments", "exploring-llm-traces"])
            + many("vercel", 32, ["nextjs", "ai-sdk", "deploy", "env-vars"])
            + many("anthropic-skills", 15, ["pdf", "docx", "xlsx"])
            + many("composio", 2, ["composio-connect", "composio"])
            + many("wonder", 3, ["wonder-design"])
        return AgentCapabilities(paneId: "workspace-agent:\(workspaceId)", workspaceId: workspaceId, harness: .claude,
                                 mcps: mcps, skills: skills, pluginErrors: [],
                                 observedAt: Date().timeIntervalSince1970 * 1000, source: .live)
    }
}
