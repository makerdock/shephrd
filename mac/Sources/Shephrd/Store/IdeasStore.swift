import AppKit
import Foundation

// Ideas (#77, the Mac side is #80): product ideas that are not a repo yet, from `GET /api/ideas` and the SSE `ideas`
// event (the whole list on every change). The sidebar's Ideas section lists them (`IdeasSection`), the main area shows
// one (`IdeaView`), and "New idea" makes one (`NewIdeaSheet`). The stored state is on `AppStore` (`ideas`,
// `selectedIdeaId`); the mirrors are `Models/Ideas.swift` (owned by #78).

extension APIClient {
    /// `GET /ideas`: every idea, sorted by id. `[]` while the ideas folder doesn't exist.
    func ideas() async throws -> [Idea] {
        try await send(DefaultEmpty<Idea>.self, "GET", "ideas").wrappedValue
    }

    /// `POST /ideas`: makes the idea folder and starts its planning agent. `agentError` says why the agent didn't start.
    func createIdea(_ req: NewIdeaRequest) async throws -> NewIdeaResult {
        try await send(NewIdeaResult.self, "POST", "ideas", body: req, timeout: APIClient.slowTimeout)
    }

    /// `POST /ideas/:id/agent`: starts (or, with `restart`, restarts) the idea's planning agent. 503 when herdr is down.
    func startIdeaAgent(id: String, restart: Bool = false) async throws -> StartIdeaAgentResult {
        try await send(StartIdeaAgentResult.self, "POST", "ideas/\(Self.pathSegment(id))/agent",
                       body: StartIdeaAgentRequest(restart: restart ? true : nil), timeout: APIClient.slowTimeout)
    }

    /// `GET /ideas/:id/graduate`: where graduating would move the idea, and whether it can now (the confirm sheet).
    func graduatePreview(id: String) async throws -> GraduateIdeaPreview {
        try await send(GraduateIdeaPreview.self, "GET", "ideas/\(Self.pathSegment(id))/graduate")
    }

    /// `POST /ideas/:id/graduate`: moves a finished idea (every item done) to its own repo folder and opens it as a Workspace (409 otherwise).
    func graduateIdea(id: String) async throws -> GraduateIdeaResult {
        try await send(GraduateIdeaResult.self, "POST", "ideas/\(Self.pathSegment(id))/graduate", timeout: APIClient.slowTimeout)
    }

    /// `POST /ideas/:id/archive`: archive the idea (hidden, never deleted; its idle agents stop) or bring it back.
    func setIdeaArchived(id: String, archived: Bool) async throws -> Idea {
        try await send(Idea.self, "POST", "ideas/\(Self.pathSegment(id))/archive", body: ArchiveIdeaRequest(archived: archived),
                       timeout: APIClient.slowTimeout)
    }

    /// `POST /ideas/:id/rename`: the idea's display name (IDEA.md's title, its agents' tab labels); never its folder.
    func renameIdea(id: String, name: String) async throws -> RenameIdeaResult {
        try await send(RenameIdeaResult.self, "POST", "ideas/\(Self.pathSegment(id))/rename", body: RenameIdeaRequest(name: name))
    }

    /// `POST /ideas/:id/suggest-name`: a name from the idea's description (one AI turn, ≤ 5 s; else its first words).
    func suggestIdeaName(id: String) async throws -> IdeaNameSuggestion {
        try await send(IdeaNameSuggestion.self, "POST", "ideas/\(Self.pathSegment(id))/suggest-name", timeout: APIClient.slowTimeout)
    }

    /// `POST /ideas/notes` (#96): a note idea, a title and a line with no folder or agent.
    func jotIdea(_ req: IdeaNoteRequest) async throws -> Idea {
        try await send(Idea.self, "POST", "ideas/notes", body: req)
    }

    /// `PATCH /ideas/:id`: a note idea's title or note (409 for an idea with a folder).
    func updateIdeaNote(id: String, _ req: IdeaNoteRequest) async throws -> Idea {
        try await send(Idea.self, "PATCH", "ideas/\(Self.pathSegment(id))", body: req)
    }

    /// `DELETE /ideas/:id`: deletes a note idea; never a folder (409).
    func deleteIdeaNote(id: String) async throws {
        _ = try await send(IdeaOk.self, "DELETE", "ideas/\(Self.pathSegment(id))")
    }

    /// `POST /ideas/:id/start`: makes the note a real idea (its folder, its planning agent) and starts its checklist.
    /// The result's idea has its new id (the folder name).
    func startIdeaNote(id: String) async throws -> NewIdeaResult {
        try await send(NewIdeaResult.self, "POST", "ideas/\(Self.pathSegment(id))/start", timeout: APIClient.slowTimeout)
    }

    /// `POST /ideas/uploads`: one image for a new idea, as raw bytes; the same checks and cleaning as a Workspace upload.
    func uploadIdeaImage(data: Data, contentType: String) async throws -> UploadedImage {
        var req = request("POST", "ideas/uploads", timeout: APIClient.slowTimeout)
        req.setValue(contentType, forHTTPHeaderField: "Content-Type")
        if APIClient.readOnly { throw URLError(.cancelled) }
        let (body, response) = try await session.upload(for: req, from: data)
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            let message = (try? JSONDecoder().decode([String: String].self, from: body))?["error"] ?? String(decoding: body, as: UTF8.self)
            throw APIError.http(status: http.statusCode, body: message)
        }
        return try JSONDecoder().decode(UploadedImage.self, from: body)
    }

    /// The same-origin URL `GET /api/ideas/:id/files/<path>` serves an idea-relative file at (the server's `ideaFileUrl`).
    static func ideaFilePath(ideaId: String, file: String) -> String {
        "/api/ideas/\(pathSegment(ideaId))/files/" + file.split(separator: "/").map { pathSegment(String($0)) }.joined(separator: "/")
    }

    /// One path segment, percent-encoded like `encodeURIComponent`.
    static func pathSegment(_ s: String) -> String {
        s.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_.!~*'()"))) ?? s
    }
}

/// `{ok}` from `DELETE /ideas/:id`.
struct IdeaOk: Codable, Hashable, Sendable { var ok: Bool? }

/// What the sidebar row and the idea page say about an idea's progress. Pure, so `IdeasTests` pins it.
enum IdeaProgressSummary {
    /// How many items its checklist has: six, or an older idea's four (and four from a server that sent none).
    static func total(_ idea: Idea) -> Int { idea.checklistTotal }

    /// "0/6" … "6/6" (an older idea's "0/4" … "4/4"): done items over its checklist.
    static func label(_ idea: Idea) -> String { "\(idea.done)/\(total(idea))" }

    /// 0…1, for the ring.
    static func fraction(_ idea: Idea) -> Double {
        min(max(Double(idea.done) / Double(total(idea)), 0), 1)
    }

    /// Something is running on it: its planning agent working on an item, or an item's own run.
    static func isWorking(_ idea: Idea) -> Bool { idea.items.contains { $0.status == .working } }

    /// An item is waiting for your review.
    static func needsReview(_ idea: Idea) -> Bool { idea.items.contains { $0.status == .review } }

    /// The sidebar row's second line for an idea still being shaped: an agent stuck on a terminal prompt wins, then
    /// something waiting on your review, then a run.
    enum RowState: Equatable {
        case needsYou, review, working, planning
        var label: String {
            switch self {
            case .needsYou: return "Needs you"
            case .review: return "Ready for review"
            case .working: return "Working…"
            case .planning: return "Planning"
            }
        }
    }

    static func rowState(_ idea: Idea) -> RowState {
        if idea.needsYou != nil { return .needsYou }
        if needsReview(idea) { return .review }
        if isWorking(idea) { return .working }
        return .planning
    }

    /// "Drafting · 2/5 Onboarding": an item's live run, when it has one.
    static func itemProgress(_ item: IdeaItem) -> String? {
        guard let p = item.progress else { return nil }
        return "\(p.done)/\(p.total)" + (p.current.map { " · \($0)" } ?? "")
    }

    /// The Ideas list: archived ideas left out (they sit under "N archived" and in ⌘K).
    static func visible(_ ideas: [Idea]) -> [Idea] { sorted(ideas.filter { !$0.isArchived }) }

    /// The archived ones, most recently archived first (`Idea.archivedOnly`, shared with the iPhone).
    static func archived(_ ideas: [Idea]) -> [Idea] { Idea.archivedOnly(ideas) }

    /// The sidebar order: ideas still being shaped first (notes among them; most recently changed first), graduated
    /// ones last.
    static func sorted(_ ideas: [Idea]) -> [Idea] {
        ideas.sorted { a, b in
            if (a.graduatedTo == nil) != (b.graduatedTo == nil) { return a.graduatedTo == nil }
            if a.updatedAt != b.updatedAt { return a.updatedAt > b.updatedAt }
            return a.id < b.id
        }
    }
}

/// The New idea sheet's rules (`NewIdeaRequest`, checked again by the server). Pure, so `IdeasTests` pins it.
enum NewIdeaForm {
    static let maxDescription = 20_000
    static let maxName = 120
    static let maxAttachments = 5

    /// Why Create is off, or nil when the request can go.
    static func problem(name: String, description: String, attachments: Int) -> String? {
        let d = description.trimmingCharacters(in: .whitespacesAndNewlines)
        let n = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if d.isEmpty { return "Describe the idea." }
        if d.count > maxDescription { return "The description is over \(maxDescription) characters." }
        if n.count > maxName { return "The name is over \(maxName) characters." }
        if n.contains("/") || n.contains("\\") || n.contains("..") || n.contains("\0") {
            return "The name can't contain /, \\ or .."
        }
        if attachments > maxAttachments { return "At most \(maxAttachments) images." }
        return nil
    }

    static func request(name: String, description: String, attachments: [String]) -> NewIdeaRequest {
        let n = name.trimmingCharacters(in: .whitespacesAndNewlines)
        return NewIdeaRequest(description: description.trimmingCharacters(in: .whitespacesAndNewlines),
                              name: n.isEmpty ? nil : n,
                              attachments: attachments.isEmpty ? nil : attachments)
    }
}

extension AppStore {
    var selectedIdea: Idea? { selectedIdeaId.flatMap { id in ideas.first { $0.id == id } } }

    /// The sidebar's Ideas section, in its order (`IdeaProgressSummary.visible`): archived ideas left out.
    var sidebarIdeas: [Idea] { IdeaProgressSummary.visible(ideas) }

    /// The archived ideas, for the section's "N archived" footer.
    var archivedIdeas: [Idea] { IdeaProgressSummary.archived(ideas) }

    /// Opens an idea's page in the main area (leaves the Overview; the selected Workspace stays selected underneath).
    func openIdea(_ id: String) {
        showOverview = false
        voice = nil
        selectedIdeaId = id
        showSidebarTab(.ideas)
    }

    /// `GET /ideas` on every (re)connect: the `ideas` event fires only when something changes.
    func loadIdeas() async {
        guard !demo else { return }
        let generation = serverGeneration
        do {
            let list = try await api.ideas()
            guard generation == serverGeneration else { return }
            recordSkipped(type: "GET /ideas")
            setIdeas(list)
        } catch {
            // An older server has no /api/ideas (404), or it is offline: the section stays as it was.
        }
    }

    /// A new list (`GET /ideas` or the SSE `ideas` event). Unchanged lists are dropped so views don't redraw.
    func setIdeas(_ list: [Idea]) {
        if list != ideas { ideas = list }
    }

    /// Puts a just-made idea in the list before its `ideas` event arrives, so selecting it shows its page at once.
    func upsertIdea(_ idea: Idea) {
        if let i = ideas.firstIndex(where: { $0.id == idea.id }) { ideas[i] = idea } else { ideas.append(idea) }
    }

    /// The quick-add field (#96): jots a note idea. Returns the error text, or nil.
    func jotIdea(_ text: String) async -> String? {
        guard let req = IdeaQuickAdd.request(text) else { return "Type the idea first." }
        if demo { toast = "Jotted \(req.title ?? "") (demo)"; return nil }
        do {
            upsertIdea(try await api.jotIdea(req))
            return nil
        } catch {
            return AddWorkspaceSheet.message(error)
        }
    }

    /// Saves a note idea's title or note. Returns the error text, or nil.
    func updateIdeaNote(_ idea: Idea, title: String? = nil, note: String? = nil) async -> String? {
        if demo { return nil }
        do {
            upsertIdea(try await api.updateIdeaNote(id: idea.id, IdeaNoteRequest(title: title, note: note)))
            return nil
        } catch {
            return AddWorkspaceSheet.message(error)
        }
    }

    /// Deletes a note idea (never a folder idea: the server refuses those). Returns the error text, or nil.
    func deleteIdeaNote(_ idea: Idea) async -> String? {
        if demo { toast = "Deleted \(idea.name) (demo)"; return nil }
        do {
            try await api.deleteIdeaNote(id: idea.id)
            ideas.removeAll { $0.id == idea.id }
            if selectedIdeaId == idea.id { selectedIdeaId = nil }
            return nil
        } catch {
            return AddWorkspaceSheet.message(error)
        }
    }

    /// "Start checklist" on a note: it becomes a real idea (a new id) and its page opens. Returns the error text, the
    /// server's note when its agent didn't start, or nil.
    func startIdeaNote(_ idea: Idea) async -> String? {
        if demo { toast = "Starting \(idea.name)'s checklist (demo)"; return nil }
        do {
            let r = try await api.startIdeaNote(id: idea.id)
            ideas.removeAll { $0.id == idea.id }
            upsertIdea(r.idea)
            openIdea(r.idea.id)
            return r.agentError
        } catch {
            return AddWorkspaceSheet.message(error)
        }
    }

    /// Archive / Unarchive (an idea row's menu, the idea page, ⌘K). Returns the error text, or nil.
    @discardableResult
    func setIdeaArchived(_ idea: Idea, _ archived: Bool) async -> String? {
        if demo {
            if let i = ideas.firstIndex(where: { $0.id == idea.id }) {
                let now = ISO8601DateFormatter().string(from: Date())
                ideas[i].archived = archived ? IdeaArchive(at: now, reason: .manual) : nil
                if !archived { ideas[i].unarchivedAt = now }
            }
            return nil
        }
        do {
            upsertIdea(try await api.setIdeaArchived(id: idea.id, archived: archived))
            return nil
        } catch {
            return AddWorkspaceSheet.message(error)
        }
    }

    /// Rename (the idea page, its row's menu). Success carries the server's note when a tab kept its old label.
    func renameIdea(_ idea: Idea, to name: String) async -> Result<String?, IdeaRequestError> {
        let name = IdeaRenameForm.cleaned(name)
        if demo {
            if let i = ideas.firstIndex(where: { $0.id == idea.id }) { ideas[i].name = name }
            return .success(nil)
        }
        do {
            let r = try await api.renameIdea(id: idea.id, name: name)
            upsertIdea(r.idea)
            return .success(r.tabError)
        } catch {
            return .failure(IdeaRequestError(message: AddWorkspaceSheet.message(error)))
        }
    }

    /// "Suggest a name": the server's suggestion (never saved), or the error text when the request itself failed.
    func suggestIdeaName(_ idea: Idea) async -> Result<IdeaNameSuggestion, IdeaRequestError> {
        if demo { return .success(IdeaNameSuggestion(name: "Tilt Maze", source: "ai")) }
        do {
            return .success(try await api.suggestIdeaName(id: idea.id))
        } catch {
            return .failure(IdeaRequestError(message: AddWorkspaceSheet.message(error)))
        }
    }

    /// Opens an idea from ⌘K: an archived one is brought back first (5 more days in the list), then its page opens.
    func openIdeaFromPalette(_ idea: Idea) {
        openIdea(idea.id)
        guard idea.isArchived else { return }
        Task {
            toast = await setIdeaArchived(idea, false) ?? "Unarchived \(idea.name)"
        }
    }

    /// "Start agent" on an idea page with no live planning agent. The pane arrives with the next `ideas` event.
    func startIdeaAgent(_ idea: Idea, restart: Bool = false) async -> String? {
        if demo { toast = "Starting \(idea.name)'s agent (demo)"; return nil }
        do {
            let r = try await api.startIdeaAgent(id: idea.id, restart: restart)
            if let i = ideas.firstIndex(where: { $0.id == idea.id }) { ideas[i].agentPaneId = r.paneId }
            return nil
        } catch {
            return AddWorkspaceSheet.message(error)
        }
    }

    /// "Graduate" (`IdeaGraduateSlot`): the idea becomes a Workspace, which is then selected. Returns the error text, or
    /// the server's note on a step that failed after the move (the idea is graduated either way).
    func graduateIdea(_ idea: Idea) async -> String? {
        if demo { toast = "Graduating \(idea.name) (demo)"; return nil }
        do {
            let r = try await api.graduateIdea(id: idea.id)
            upsertIdea(r.idea)
            if let ws = r.workspaceId { select(workspace: ws) }
            return r.error
        } catch {
            return AddWorkspaceSheet.message(error)
        }
    }

    /// An idea's image (a logo, a mockup) from its same-origin `/api/ideas/:id/files/…` URL, loaded once into the
    /// shared image cache (`logoImages`, keyed by URL). Nil while it loads, or when it failed.
    func ideaImage(_ url: String) -> NSImage? {
        if let image = logoImages[url] { return image }
        guard !demo, !logoLoads.contains(url) else { return nil }
        logoLoads.insert(url)
        Task {
            // `api.logo` is the plain same-origin fetch (the token and pinned session on a remote server).
            guard let data = try? await api.logo(url), let image = NSImage(data: data) else { return }
            logoImages[url] = image
        }
        return nil
    }
}
