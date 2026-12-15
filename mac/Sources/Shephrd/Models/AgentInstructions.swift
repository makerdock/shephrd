import Foundation

// Mirrors packages/shared/src/agent-instructions.ts: what a Workspace's agents are told and can use, read-only
// (`GET /workspaces/:id/agent-instructions`, `…/agent-skills`, `…/agent-skills/:source/:name`). The Workspace header's ⋯ menu.

struct InstructionFile: Codable, Hashable, Sendable, Identifiable {
    var path: String
    var name: String
    var nested: Bool
    var bytes: Int
    var content: String
    var truncated: Bool
    var id: String { path }
}

struct InstructionPlaybook: Codable, Hashable, Sendable {
    var global: String
    var workspace: String?
    var effective: String
}

struct BriefSection: Codable, Hashable, Sendable, Identifiable {
    var id: String
    var title: String
    var text: String
}

struct AgentInstructions: Codable, Hashable, Sendable {
    var workspaceId: String
    var hasRepo: Bool
    var files: [InstructionFile]
    var filesCapped: Bool
    var playbook: InstructionPlaybook
    var brief: [BriefSection]
}

enum AgentSkillSource: String, Codable, Hashable, Sendable {
    case project, user, plugin, builtin, taught
}

struct AgentSkillEntry: Codable, Hashable, Sendable, Identifiable {
    var name: String
    var description: String
    var source: AgentSkillSource
    var location: String
    var id: String { "\(source.rawValue)/\(name)" }
}

struct AgentSkillList: Codable, Hashable, Sendable {
    var workspaceId: String
    var hasRepo: Bool
    var skills: [AgentSkillEntry]
    /// The Agent tools chip's skill count: the entries that are not taught.
    var chipCount: Int
}

struct AgentSkillContent: Codable, Hashable, Sendable {
    var name: String
    var source: AgentSkillSource
    var location: String
    var content: String
    var truncated: Bool
}

extension APIClient {
    func agentInstructions(workspaceId: String) async throws -> AgentInstructions {
        try await send(AgentInstructions.self, "GET", "workspaces/\(workspaceId)/agent-instructions", timeout: APIClient.slowTimeout)
    }

    func agentSkills(workspaceId: String) async throws -> AgentSkillList {
        try await send(AgentSkillList.self, "GET", "workspaces/\(workspaceId)/agent-skills", timeout: APIClient.slowTimeout)
    }

    func agentSkillContent(workspaceId: String, source: AgentSkillSource, name: String) async throws -> AgentSkillContent {
        try await send(AgentSkillContent.self, "GET", "workspaces/\(workspaceId)/agent-skills/\(source.rawValue)/\(name)")
    }
}

/// One thing in the "Rules and instructions" list: what it is, where it comes from, and its text.
struct InstructionDoc: Identifiable, Hashable, Sendable {
    enum Group: String, CaseIterable, Sendable {
        case repo = "Repository", playbook = "Playbook", brief = "Session brief"
    }
    var id: String
    var group: Group
    var title: String
    /// The source label under the title ("Repo root", "Global playbook", "Added to every Session").
    var source: String
    /// A path or where it lives; shown beside the source.
    var path: String
    var text: String
    /// The server cut the file at its cap.
    var truncated = false
    /// Render as markdown (the brief is plain prompt text).
    var markdown = true
}

enum AgentInstructionsLogic {
    /// The viewer's list, in order: the repo's files (root first), the Workspace playbook, the global playbook, the brief.
    static func docs(_ i: AgentInstructions) -> [InstructionDoc] {
        var out: [InstructionDoc] = i.files.map {
            InstructionDoc(id: "file:\($0.path)", group: .repo, title: $0.path, source: $0.nested ? "Repo, nested" : "Repo root",
                           path: $0.path, text: $0.content, truncated: $0.truncated)
        }
        if let ws = i.playbook.workspace?.trimmingCharacters(in: .whitespacesAndNewlines), !ws.isEmpty {
            out.append(InstructionDoc(id: "playbook:workspace", group: .playbook, title: "This Workspace's playbook", source: "Workspace playbook",
                                      path: "Playbook · Workspace", text: ws))
        }
        out.append(InstructionDoc(id: "playbook:global", group: .playbook, title: "Global playbook", source: "Global playbook",
                                  path: "Playbook · Global", text: i.playbook.global))
        out += i.brief.map {
            InstructionDoc(id: "brief:\($0.id)", group: .brief, title: $0.title, source: "Added by Shephrd to every Session",
                           path: "server/src/workspace-agent/sessions.ts", text: $0.text, markdown: false)
        }
        return out
    }

    /// Skills matching the search box (name, description, source), by name.
    static func filter(_ skills: [AgentSkillEntry], query: String) -> [AgentSkillEntry] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return skills }
        return skills.filter { [$0.name, $0.description, $0.location].contains { $0.lowercased().contains(q) } }
    }

    static func sourceLabel(_ s: AgentSkillSource) -> String {
        switch s {
        case .project: return "Project"
        case .user: return "Personal"
        case .plugin: return "Plugin"
        case .builtin: return "Built in"
        case .taught: return "Taught"
        }
    }

    static func size(_ bytes: Int) -> String {
        bytes < 1024 ? "\(bytes) B" : String(format: "%.0f KB", Double(bytes) / 1024)
    }
}
