import Foundation
import SwiftUI

/// What a stage row on an idea's page opens (Supervisor item M): the agent that worked on the stage, at the message
/// where the stage began, and the file it produced. Pure, so the four row states are testable without a view.
enum IdeaStageLink {
    /// Where a started stage's row goes.
    enum Target: Equatable {
        /// The idea page's own right column, which already shows this pane: scroll it to the stage's start.
        case planningChat(pane: String, at: Double?)
        /// Any other pane (a Codex tab, or the planning agent before it was restarted): its chat in a sheet.
        case sheet(pane: String, at: Double?)

        var pane: String {
            switch self {
            case .planningChat(let p, _), .sheet(let p, _): return p
            }
        }

        var at: Double? {
            switch self {
            case .planningChat(_, let t), .sheet(_, let t): return t
            }
        }
    }

    /// Nil for a stage that has not started, and for one whose agent is unknown (nothing to open).
    static func target(_ item: IdeaItem, agentPaneId: String?) -> Target? {
        guard item.status != .todo, let pane = item.paneId, !pane.isEmpty else { return nil }
        let at = startedAt(item)
        return pane == agentPaneId ? .planningChat(pane: pane, at: at) : .sheet(pane: pane, at: at)
    }

    /// `IdeaItem.startedAt` (ISO 8601) in the milliseconds `ChatMessage.ts` uses.
    static func startedAt(_ item: IdeaItem) -> Double? {
        guard let s = item.startedAt, !s.isEmpty else { return nil }
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        guard let date = fractional.date(from: s) ?? ISO8601DateFormatter().date(from: s) else { return nil }
        return date.timeIntervalSince1970 * 1000
    }

    /// The prompt that began the stage: the first message of yours at or after `at` (a few seconds of slack, since the
    /// run is stamped just before its prompt is typed). Nil when the loaded part of the chat has none.
    static func startMessageId(in messages: [ChatMessage], at: Double?) -> String? {
        guard let at else { return nil }
        return messages.first { $0.role == .user && !$0.isLocal && $0.ts >= at - 5000 }?.id
    }

    /// The produced file a done stage links.
    static func outputFile(_ item: IdeaItem) -> String? {
        item.status == .done ? item.output : nil
    }

    /// A done stage whose file is not there (deleted, or checked off in IDEA.md without one): what to say.
    static func missingOutputNote(_ item: IdeaItem) -> String? {
        guard item.status == .done, item.output == nil else { return nil }
        let name: String
        switch item.id {
        case .research: name = "RESEARCH.md"
        case .prd: name = "PRD.md"
        case .flows: name = "FLOWS.md"
        case .screens: name = "SCREENS.md"
        case .landing: name = "LANDING.md"
        case .brand: name = "DESIGN.md"
        case .unknown: return nil
        }
        return "\(name) is not in the folder any more."
    }

    /// The row's hover help.
    static func help(_ item: IdeaItem, target: Target?) -> String {
        guard let target else { return item.status == .todo ? "It has not started" : "Its agent is gone" }
        let who = item.agent == "codex" ? "Codex tab" : "planning agent"
        switch target {
        case .planningChat: return "Show the \(who)'s chat where \(item.label) began"
        case .sheet: return "Open the \(who)'s chat where \(item.label) began"
        }
    }
}

/// A stage's agent chat in a sheet.
struct IdeaStageChatRef: Identifiable, Hashable {
    var paneId: String
    var title: String
    /// `IdeaItem.agent`.
    var agent: String?
    var id: String { paneId + "|" + title }
}

extension AppStore {
    /// Scrolls a stage's agent chat to where the stage began: its prompt when the chat has it loaded, else its time (the
    /// chat pages older messages in until it finds the place, or says it is too far back).
    func focusIdeaStage(_ target: IdeaStageLink.Target) {
        guard let at = target.at else { return }
        let id = IdeaStageLink.startMessageId(in: messages(for: target.pane), at: at)
        chatFocus[target.pane] = ChatFocus(messageId: id, at: at)
    }
}

/// The chat of an agent that is not the idea page's own planning agent (a Codex tab, or the planning agent before it was
/// restarted), read-only: a finished pane is served from Shephrd's persisted copy.
struct IdeaStageChatSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    var ref: IdeaStageChatRef

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(ref.title).font(Theme.font(16, .bold)).tracking(-0.3).foregroundStyle(Theme.textStrong).lineLimit(1)
                    Text(ref.agent == "codex" ? "Codex tab" : "Planning agent").font(Theme.font(12)).foregroundStyle(Theme.text)
                }
                Spacer()
                Button("Done") { dismiss() }.buttonStyle(PageCapsuleStyle(kind: .ink)).keyboardShortcut(.cancelAction)
            }
            .padding(.horizontal, 22).padding(.vertical, 12)
            .overlay(alignment: .bottom) { Hairline() }
            ChatView(
                paneId: ref.paneId, orchestrator: nil, placeholder: "", hint: "",
                maxWidth: .infinity, horizontalPadding: 20,
                footer: AnyView(
                    Text("Read-only: this is where \(ref.title) ran. Message the idea's planning agent in the chat beside the checklist.")
                        .font(Theme.font(12)).foregroundStyle(Theme.text).padding(.horizontal, 20).padding(.vertical, 12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                )
            )
        }
        .frame(minWidth: 560, idealWidth: 640, minHeight: 520, idealHeight: 680)
        .background(Theme.page)
    }
}
