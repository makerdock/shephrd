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
struct Idea: Codable, Hashable, Sendable, Identifiable {
    /// The folder name.
    var id: String
    var name: String
    var pitch: String
    var root: String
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
}

/// `POST /api/ideas` (`NewIdeaRequest`): `attachments` are `UploadedImage.path`s from `POST /api/ideas/uploads`.
struct NewIdeaRequest: Codable, Hashable, Sendable {
    var description: String
    var name: String?
    var attachments: [String]?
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
