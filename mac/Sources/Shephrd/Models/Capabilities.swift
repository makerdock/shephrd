import Foundation

// Swift mirrors of packages/shared/src/capabilities.ts: the MCP servers and skills each harness gives an orchestrator,
// the per-Workspace policy over them, and what each running agent has (docs/API.md "Agent tools").
// Compiled into both the Mac app and the iOS app (mobile/project.yml), like Composio.swift: keep it Foundation-only.
// Names only: none of these ever carry an env value, a header, a URL query string or an argument.

/// A harness Shephrd reads MCP/skill config for. `opencode` only appears on `AgentCapabilities.harness`.
enum CapabilityHarness: String, LenientEnum {
    case claude, codex, devin, opencode, unknown
    static let unknownCase = CapabilityHarness.unknown
}

/// Where an MCP server or skill comes from. `claudeai`: a claude.ai connector from the user's Claude account.
enum CapabilityScope: String, LenientEnum {
    case user, project, plugin, shephrd, composio, claudeai, unknown
    static let unknownCase = CapabilityScope.unknown
}

/// How a harness talks to an MCP server.
enum McpTransport: String, LenientEnum {
    case stdio, http, sse, unknown
    static let unknownCase = McpTransport.unknown
}

/// Why an MCP server is in the sensitive (opt-in) class.
enum SensitiveReason: String, LenientEnum {
    case privateData = "private-data"
    case externalWrite = "external-write"
    case holdsSecrets = "holds-secrets"
    case unknown
    static let unknownCase = SensitiveReason.unknown
}

/// `Partial<Record<CapabilityHarness, T>>`: one value per harness that has it.
struct PerHarness<T: Codable & Hashable & Sendable>: Codable, Hashable, Sendable {
    var claude: T?
    var codex: T?
    var devin: T?

    /// The harnesses that have a value, in a fixed order.
    var present: [(harness: CapabilityHarness, value: T)] {
        [(CapabilityHarness.claude, claude), (.codex, codex), (.devin, devin)].compactMap { h, v in v.map { (h, $0) } }
    }
}

/// One harness's view of one MCP server.
struct McpHarnessEntry: Codable, Hashable, Sendable {
    var present: Bool
    /// Listed and not switched off in that harness's own config.
    var enabled: Bool
    var scope: CapabilityScope
    var transport: McpTransport
    /// stdio only: the command's basename (`npx`, `uvx`), never its path or arguments.
    var command: String?
}

/// One MCP server, by name, across every harness.
struct McpInventoryEntry: Codable, Hashable, Identifiable, Sendable {
    var name: String
    var harnesses: PerHarness<McpHarnessEntry>
    /// Off for Sessions until the Workspace opts in.
    var sensitive: Bool
    @DefaultEmpty var sensitiveReasons: [SensitiveReason] = []

    var id: String { name }
}

/// One skill, by name, across every harness.
struct SkillInventoryEntry: Codable, Hashable, Identifiable, Sendable {
    var name: String
    var harnesses: PerHarness<CapabilityScope>

    var id: String { name }
}

/// `GET /api/capabilities`: what every harness is configured with on this machine.
struct CapabilityInventory: Codable, Hashable, Sendable {
    @DefaultEmpty var mcps: [McpInventoryEntry] = []
    @DefaultEmpty var skills: [SkillInventoryEntry] = []
    /// Harness configs that couldn't be read or parsed, in words.
    @DefaultEmpty var errors: [String] = []
    var builtAt: Double
}

/// One Workspace's policy (`GET/PUT /api/workspaces/:id/capabilities`). All empty is "inherit".
struct WorkspaceCapabilityPolicy: Codable, Hashable, Sendable {
    struct Mcp: Codable, Hashable, Sendable {
        /// Hidden from every orchestrator in the Workspace.
        @DefaultEmpty var deny: [String] = []
        /// Sensitive servers this Workspace's Sessions may use.
        @DefaultEmpty var optIn: [String] = []
    }

    struct Skills: Codable, Hashable, Sendable {
        @DefaultEmpty var deny: [String] = []
    }

    var mcp = Mcp()
    var skills = Skills()
}

/// `GET /api/workspaces/:id/capabilities`: the policy, with the inventory it applies to.
struct WorkspaceCapabilities: Codable, Hashable, Sendable {
    var workspaceId: String
    var policy: WorkspaceCapabilityPolicy
    var inventory: CapabilityInventory
}

/// What one agent has of one MCP server.
enum AgentMcpStatus: String, LenientEnum {
    case connected, failed, pending, denied, configured, unknown
    case needsAuth = "needs-auth"
    static let unknownCase = AgentMcpStatus.unknown
}

struct AgentMcp: Codable, Hashable, Identifiable, Sendable {
    var name: String
    var status: AgentMcpStatus
    var scope: CapabilityScope
    /// Denied because it is sensitive and the Workspace hasn't opted in (as opposed to named in `deny`).
    var sensitive: Bool?

    var id: String { name }
}

struct AgentSkill: Codable, Hashable, Identifiable, Sendable {
    var name: String
    var scope: CapabilityScope
    /// False when the Workspace's policy hides it (hidden, not blocked).
    var enabled: Bool

    var id: String { name }
}

/// `GET /api/agents/:paneId/capabilities` and the SSE `capabilities` event: what one agent has.
struct AgentCapabilities: Codable, Hashable, Sendable {
    enum Source: String, LenientEnum {
        case live, config, unknown
        static let unknownCase = Source.unknown
    }

    /// The Session's lead pane id, or `workspace-agent:<workspaceId>`.
    var paneId: String
    var workspaceId: String
    var harness: CapabilityHarness
    @DefaultEmpty var mcps: [AgentMcp] = []
    @DefaultEmpty var skills: [AgentSkill] = []
    /// Plugin load errors the agent reported, in words.
    @DefaultEmpty var pluginErrors: [String] = []
    var observedAt: Double
    var source: Source
}

/// One link the skills link would make, or made.
struct SkillLinkEntry: Codable, Hashable, Identifiable, Sendable {
    var name: String
    /// `~/.agents/skills/<name>`.
    var target: String
    /// `~/.claude/skills/<name>`.
    var source: String

    var id: String { name }
}

/// `GET/POST/DELETE /api/capabilities/skills-link`: the one-time link of Claude skills into `~/.agents/skills`.
struct SkillLinkStatus: Codable, Hashable, Sendable {
    var linked: Bool
    @DefaultEmpty var toLink: [SkillLinkEntry] = []
    @DefaultEmpty var skipped: [String] = []
    @DefaultEmpty var made: [SkillLinkEntry] = []
}
