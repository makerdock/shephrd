import Foundation

// Ideas (#77): mirrors of `packages/shared/src/ideas.ts`. An idea is a direct child folder of the ideas folder with an
// `IDEA.md`; `GET /api/ideas` lists them and the SSE `ideas` event re-sends the whole list when one changes.
// Compiled into the iPhone app as well (mobile/project.yml), so both decode exactly the same.

/// The four things an idea needs before it graduates (`IdeaItemId`), in order. `unknown`: one this build doesn't know.
enum IdeaItemId: String, LenientEnum {
    case prd, flows, screens, brand, unknown
    static let unknownCase = IdeaItemId.unknown
}

/// `done` ⇔ checked in IDEA.md; `working` / `review` / `failed` come from Shephrd's store (`IdeaItemStatus`).
enum IdeaItemStatus: String, LenientEnum {
    case todo, working, review, done, failed, unknown
    static let unknownCase = IdeaItemStatus.unknown
}

/// How far an item's run is (`IdeaProgress`).
struct IdeaProgress: Codable, Hashable, Sendable {
    var done: Int
    var total: Int
    var current: String?
}

/// One checklist item (`IdeaItem`). `files` are idea-relative; `media` are `/api/ideas/:id/files/…` image URLs.
struct IdeaItem: Codable, Hashable, Sendable, Identifiable {
    var id: IdeaItemId
    /// "PRD" · "User flows" · "Screens" · "Logo & branding".
    var label: String
    var status: IdeaItemStatus
    @DefaultEmpty var files: [String]
    var artifactId: String?
    var detail: String?
    var progress: IdeaProgress?
    /// The pane of the agent working on it now.
    var paneId: String?
    @DefaultEmpty var media: [String]
    /// Its agent is stuck on a terminal prompt (`Idea.needsYou`): show "Needs you", not "Working".
    var needsYou: Bool? = nil
}

/// A brand colour (`IdeaBrandOption.palette`).
struct IdeaPaletteColor: Codable, Hashable, Sendable {
    var name: String
    var hex: String
}

/// One logo and branding direction (`IdeaBrandOption`); `n` is 1-based.
struct IdeaBrandOption: Codable, Hashable, Sendable, Identifiable {
    var n: Int
    var name: String
    var tagline: String
    var logoUrl: String?
    @DefaultEmpty var palette: [IdeaPaletteColor]
    var id: Int { n }
}

/// What the visual items will take before they start (`IdeaEstimate`). `billing`: `chatgpt-plan` or `api-key`.
struct IdeaEstimate: Codable, Hashable, Sendable {
    var logos: Int
    var screens: Int
    var images: Int
    var secondsPerImage: Double
    var usdPerImageApi: Double
    var billing: String
}

/// Where an idea graduated to (`Idea.graduatedTo`).
struct IdeaGraduation: Codable, Hashable, Sendable {
    var workspaceId: String?
    var root: String
    /// ISO 8601.
    var at: String
}

/// An idea (`Idea`). `items` are always the four, in order; `done` is how many are done (0…4).
/// Where an idea is (`IdeaStage`, #96): a `note` (a title and a line, no folder or agent yet), `active` (its folder and
/// checklist), `graduated` (a Workspace now). Older servers send none: `Idea.stageOrDefault` reads that as active.
enum IdeaStage: String, LenientEnum {
    case note, active, graduated, unknown
    static let unknownCase = IdeaStage.unknown
}

struct Idea: Codable, Hashable, Sendable, Identifiable {
    /// The folder name; a note's is `note-<8 hex>`.
    var id: String
    var name: String
    /// For a note: the note itself (may be empty).
    var pitch: String
    /// The idea folder; nil for a note, which has no folder yet.
    var root: String?
    var stage: IdeaStage?
    @DefaultEmpty var items: [IdeaItem]
    var done: Int
    /// Its planning agent's pane (its chat), while it runs.
    var agentPaneId: String?
    @DefaultEmpty var brandOptions: [IdeaBrandOption]
    var brandChoice: Int?
    var estimate: IdeaEstimate?
    var graduatedTo: IdeaGraduation?
    /// ISO 8601.
    var createdAt: String
    var updatedAt: String
    /// One of its agents is stuck on a terminal prompt (also its `stuck:` card): the idea shows "Needs you".
    var needsYou: ScreenPrompt? = nil
}

/// `POST /api/ideas` (`NewIdeaRequest`): `attachments` are `UploadedImage.path`s from `POST /api/ideas/uploads`.
struct NewIdeaRequest: Codable, Hashable, Sendable {
    var description: String
    var name: String?
    var attachments: [String]?
}

extension Idea {
    /// `stage`, else what an older server's idea is: graduated when it has `graduatedTo`, else active.
    var stageOrDefault: IdeaStage {
        if let stage, stage != .unknown { return stage }
        return graduatedTo == nil ? .active : .graduated
    }

    /// A note idea (#96): no folder, no agent, no checklist running.
    var isNote: Bool { stageOrDefault == .note }
}

/// `POST /api/ideas/notes` (`NewIdeaNoteRequest`); `PATCH /api/ideas/:id` (`UpdateIdeaNoteRequest`) sends either field.
struct IdeaNoteRequest: Codable, Hashable, Sendable {
    var title: String?
    var note: String?
}

/// The quick-add field's rules (#96, the Mac sidebar and the iPhone Ideas list): the first line is the title (at most
/// 120 characters, the server's limit), the rest the note. Pure, so `IdeaNotesTests` pins it.
enum IdeaQuickAdd {
    static let maxTitle = 120

    /// The note request for what was typed, or nil when there is no title.
    static func request(_ text: String) -> IdeaNoteRequest? {
        let lines = text.trimmingCharacters(in: .whitespacesAndNewlines).components(separatedBy: .newlines)
        guard let first = lines.first?.trimmingCharacters(in: .whitespaces), !first.isEmpty else { return nil }
        let rest = lines.dropFirst().joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        return IdeaNoteRequest(title: String(first.prefix(maxTitle)), note: rest.isEmpty ? nil : rest)
    }
}

/// `POST /api/ideas` → `NewIdeaResult`. `agentError`: why its planning agent didn't start (the idea was made anyway).
struct NewIdeaResult: Codable, Hashable, Sendable {
    var idea: Idea
    var agentError: String?
}

/// `POST /api/ideas/:id/agent` (`StartIdeaAgentRequest`).
struct StartIdeaAgentRequest: Codable, Hashable, Sendable {
    var restart: Bool?
}

/// `POST /api/ideas/:id/agent` → `StartIdeaAgentResult`. `started` is false when it was already running.
struct StartIdeaAgentResult: Codable, Hashable, Sendable {
    var paneId: String
    var tabId: String
    var started: Bool
}

/// `GET /api/ideas/:id/graduate` → `GraduateIdeaPreview`: the folder it would move to, and why it can't yet (`reason`).
struct GraduateIdeaPreview: Codable, Hashable, Sendable {
    var destination: String
    var ready: Bool
    var reason: String?
}

/// `POST /api/ideas/:id/graduate` → `GraduateIdeaResult`: moved to `root`, opened as Workspace `workspaceId`, the
/// GitHub decision `card`. `error`: a step after the move that failed (posting again retries it).
struct GraduateIdeaResult: Codable, Hashable, Sendable {
    var idea: Idea
    var root: String
    var workspaceId: String?
    var card: String?
    var error: String?
}
