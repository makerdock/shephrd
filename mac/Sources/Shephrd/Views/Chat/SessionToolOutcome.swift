import Foundation

/// What a Workspace-agent Session tool call came to, read from the tool's result (`ToolCall.result`): where its chat row
/// leads, or why it failed.
enum SessionToolOutcome: Equatable {
    /// No result yet: the row isn't clickable.
    case pending
    /// The Session it started, messaged or reopened (its tab id).
    case opens(String)
    /// `spawn_session` held back by the load guard or the local-agent limit: the row shows the queue.
    case queued
    /// `close_session` closed it: the closed Session's record id (its history).
    case closed(String)
    /// The tool refused or failed: the message, in plain text.
    case failed(String)
    /// Finished, with nothing to open (`read_session`, a result this app doesn't know).
    case none

    static func parse(tool: String, state: ToolState?, result: String?) -> SessionToolOutcome {
        let text = result?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if state == .pending { return .pending }
        if state == .error { return .failed(text.isEmpty ? "The call failed." : text) }
        if text.isEmpty { return .none }
        guard let data = text.data(using: .utf8), let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            // "No Session "x". Call list_sessions." and the like: the tools answer a refusal in plain text.
            return tool == "read_session" ? .none : .failed(text)
        }
        if let e = obj["error"] as? String { return .failed(e) }
        if obj["closed"] as? Bool == false { return .failed((obj["reason"] as? String) ?? "It was not closed.") }
        if obj["queued"] as? Bool == true { return .queued }
        switch tool {
        case "spawn_session": return (obj["orchestratorId"] as? String).map { .opens($0) } ?? .none
        case "send_to_session": return (obj["sent"] as? String).map { .opens($0) } ?? .none
        case "reopen_session": return (obj["tabId"] as? String).map { .opens($0) } ?? .none
        case "close_session": return (obj["closedId"] as? String).map { .closed($0) } ?? .none
        default: return .none
        }
    }
}

/// Where a Session row's click goes.
enum SessionRowAction: Equatable {
    case tab(String)
    case closed(String)
    case queue
}

extension AppStore {
    /// The click for a Session row, nil when there is nowhere to go: no result yet, a failure, or a closed Session this
    /// app has no history for.
    func sessionRowAction(_ outcome: SessionToolOutcome) -> SessionRowAction? {
        switch outcome {
        case .opens(let id):
            if workspace(of: id) != nil { return .tab(id) }
            // It closed since: its history, when the app has it.
            return workspaces.lazy.flatMap(\.closedSessions).first { $0.orchestratorId == id }.map { .closed($0.id) }
        case .closed(let id): return closedSession(id) == nil ? nil : .closed(id)
        case .queued: return .queue
        case .pending, .failed, .none: return nil
        }
    }

    func perform(_ action: SessionRowAction) {
        switch action {
        case .tab(let id): jump(to: id)
        case .closed(let id): if let c = closedSession(id) { openClosed(c) }
        case .queue: showLoadDetails = true
        }
    }
}
