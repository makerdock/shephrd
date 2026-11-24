import Foundation

// Screen prompts: mirrors of `ScreenPrompt` and its answer in `packages/shared/src/shephrd.ts`. An agent stuck on an
// interactive terminal prompt (a `❯` menu, a y/n question, or a screen the server can't read as a choice), read off its
// screen by the server (server/src/prompts/screen.ts) and answered with `POST /api/screen-prompts/:id/answer`.
// Compiled into the iPhone app as well (mobile/project.yml), so both decode exactly the same.

/// `menu`: options picked with arrows + Enter; `yesno`: `y`/`n` + Enter; `unknown`: the screen and a reply box.
enum ScreenPromptKind: String, LenientEnum {
    case menu, yesno, unknown
    static let unknownCase = ScreenPromptKind.unknown
}

/// The prompt a stuck agent is waiting on (`AttentionItem.screenPrompt`, `Idea.needsYou`).
struct ScreenPrompt: Codable, Hashable, Sendable, Identifiable {
    /// `sp_<12 hex>`: changes when the prompt on screen does, not when its cursor moves.
    var id: String
    var paneId: String
    var kind: ScreenPromptKind
    /// What is asked, in plain words; nil for `unknown`.
    var question: String?
    /// The exact thing at stake: a command, a folder, a package. Shown monospaced under the question.
    var detail: String?
    /// In screen order.
    var options: [PromptOption]
    /// Takes typed text (an `unknown` screen).
    var freeText: Bool
    /// Deleting, force, credentials, permission to run commands or to trust a folder: no option gets a default look,
    /// and `reason` says why.
    var destructive: Bool
    var reason: String?
    /// The screen's last lines, as the agent shows them.
    var screen: String
    /// Which agent asks ("Planning agent · Tide clock").
    var agent: String?
    /// First seen, ms.
    var at: Double
}

/// `POST /api/screen-prompts/:id/answer`: one of `option` (0-based) or `text`.
struct ScreenPromptAnswer: Codable, Hashable, Sendable {
    var option: Int?
    var text: String?
}

/// The answer was typed; `movedOn` says whether the prompt left the screen a moment later.
struct ScreenPromptAnswerResult: Codable, Hashable, Sendable {
    var ok: Bool
    @DefaultEmpty var keys: [String]
    var movedOn: Bool
    var prompt: ScreenPrompt?
}
