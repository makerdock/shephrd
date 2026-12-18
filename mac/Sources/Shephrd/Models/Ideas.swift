import Foundation

// Ideas (#77): mirrors of `packages/shared/src/ideas.ts`. An idea is a direct child folder of the ideas folder with an
// `IDEA.md`; `GET /api/ideas` lists them and the SSE `ideas` event re-sends the whole list when one changes.
// Compiled into the iPhone app as well (mobile/project.yml), so both decode exactly the same.

/// The things an idea needs before it graduates (`IdeaItemId`), in order: Research → PRD → User flows → Screens →
/// Landing page → Brand & design system. An idea made before Research and Landing page has only its four.
/// `unknown`: one this build doesn't know.
enum IdeaItemId: String, LenientEnum {
    case research, prd, flows, screens, landing, brand, unknown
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
    /// "Research" · "PRD" · "User flows" · "Screens" · "Landing page" · "Brand & design system" ("Logo & branding" on an
    /// older idea).
    var label: String
    var status: IdeaItemStatus
    @DefaultEmpty var files: [String]
    var artifactId: String?
    var detail: String?
    var progress: IdeaProgress?
    /// The pane of the agent working on it now, kept once it is done (its transcript still opens).
    var paneId: String?
    @DefaultEmpty var media: [String]
    /// The step's preview image (`IdeaItem.preview`, a `/api/ideas/:id/files/…` URL): its visual proof — a doc step's
    /// diagram or summary card, the design-system sheet, else its first image. Nil until there is one.
    var preview: String? = nil
    /// Its agent is stuck on a terminal prompt (`Idea.needsYou`): show "Needs you", not "Working".
    var needsYou: Bool? = nil
    /// ISO 8601: when its current or last run was asked for, i.e. where in `paneId`'s chat it began (`IdeaItem.startedAt`).
    var startedAt: String? = nil
    /// Which agent `paneId` is: `planning` (Claude Code) or `codex` (the brand's logo tab).
    var agent: String? = nil
    /// The idea-relative file it produced that exists now (`IdeaItem.output`); nil when never written or deleted.
    var output: String? = nil
    /// The step made no progress and what it waits on is not there (`IdeaItem.stuck`): the output it expected and the
    /// real files it found. Its `status` is `failed`; "Re-check" (`recheck`) completes it from those files.
    var stuck: IdeaStuck? = nil
}

/// What a stuck step expected and found (`IdeaStuck`).
struct IdeaStuck: Codable, Hashable, Sendable {
    var expected: String
    @DefaultEmpty var found: [String]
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

/// An idea (`Idea`). `items` is its checklist in order (six, or an older idea's four); `done` is how many are done.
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
    /// ISO 8601: its last activity (IDEA.md, its item files, an agent turn, a note's edit), which the 5-day rule uses.
    var lastActivityAt: String? = nil
    /// Set while archived: hidden from the Ideas list, shown under "N archived" and in ⌘K. Never deleted.
    var archived: IdeaArchive? = nil
    /// ISO 8601: when it was last unarchived (the server leaves it for 5 days from then).
    var unarchivedAt: String? = nil

    /// How many items its checklist has: six, or an older idea's four (and four from a server that sent none).
    var checklistTotal: Int { max(items.count, 4) }

    /// Every item of its checklist is done (6/6, or 4/4 for an older idea): it can graduate.
    var isFinished: Bool { !items.isEmpty && done >= items.count }
}

/// Why an idea was archived (`IdeaArchiveReason`).
enum IdeaArchiveReason: String, LenientEnum {
    case graduated, stale, manual, unknown
    static let unknownCase = IdeaArchiveReason.unknown
}

/// `Idea.archived` (`IdeaArchive`).
struct IdeaArchive: Codable, Hashable, Sendable {
    /// ISO 8601.
    var at: String
    var reason: IdeaArchiveReason
}

/// `POST /api/ideas/:id/archive` (`ArchiveIdeaRequest`).
struct ArchiveIdeaRequest: Codable, Hashable, Sendable {
    var archived: Bool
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

    /// Archived (graduated, 5 days quiet, or by hand): out of the Ideas list, still in "N archived" and ⌘K.
    var isArchived: Bool { archived != nil }

    /// Why it is archived, for its row: "Graduated" · "No activity for 5 days" · "Archived".
    var archiveLabel: String? {
        switch archived?.reason {
        case nil: return nil
        case .graduated: return "Graduated"
        case .stale: return "No activity for 5 days"
        case .manual, .unknown: return "Archived"
        }
    }

    /// The archived ideas of `ideas`, most recently archived first (the "N archived" footers, Mac and iPhone).
    static func archivedOnly(_ ideas: [Idea]) -> [Idea] {
        ideas.filter(\.isArchived).sorted { a, b in
            let x = a.archived?.at ?? "", y = b.archived?.at ?? ""
            return x != y ? x > y : a.id < b.id
        }
    }

    /// The idea page's line: "Archived · Graduated" · "Archived · No activity for 5 days" · "Archived".
    var archiveDetail: String? {
        guard let label = archiveLabel else { return nil }
        return archived?.reason == .graduated || archived?.reason == .stale ? "Archived · \(label)" : label
    }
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
