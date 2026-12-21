import Foundation

/// One open design workspace: the Files grid, the open file, its page tabs, Update and the page imports. Everything is a call to
/// the server through `FigmaService`; the model keeps what the views draw and never holds the token.
@MainActor
@Observable
final class FigmaDesignModel {
    enum Tab: Hashable { case files, page(String) }

    /// What the Update button says. `limited` carries the time Figma's limit ends: the button counts down to it.
    enum UpdateState: Equatable {
        case idle
        case checking
        case upToDate(Date)
        case updated(pages: Int, Date)
        case partial(done: Int, until: Date)
        case limited(until: Date)
        case failed(String)
    }

    let workspaceId: String
    @ObservationIgnored private let service: any FigmaService
    @ObservationIgnored private let now: () -> Date

    private(set) var status: FigmaStatus?
    /// Recent: most recently opened first.
    private(set) var files: [FigmaFile] = []
    private(set) var loaded = false
    private(set) var loadError: String?
    /// The open file; nil shows the Files grid only.
    private(set) var file: FigmaFile?
    /// Page ids open as tabs, in order. `tab` is what shows.
    private(set) var openPages: [String] = []
    var tab: Tab = .files
    private(set) var update: UpdateState = .idle
    private(set) var importing: Set<String> = []
    private(set) var importErrors: [String: String] = [:]
    /// Bumped for a page an Update changed, so its canvas reloads.
    private(set) var pageRevision: [String: Int] = [:]

    var linkText = ""
    private(set) var linking = false
    private(set) var linkError: String?

    init(workspaceId: String, service: any FigmaService, now: @escaping () -> Date = Date.init) {
        self.workspaceId = workspaceId
        self.service = service
        self.now = now
    }

    /// Off-screen renders: a model in a given state.
    func showForSnapshot(status: FigmaStatus?, files: [FigmaFile], file: FigmaFile? = nil, openPages: [String] = [], tab: Tab = .files, update: UpdateState = .idle,
                         importing: Set<String> = [], importErrors: [String: String] = [:], loadError: String? = nil, linkError: String? = nil) {
        self.status = status; self.files = files; self.file = file; self.openPages = openPages; self.tab = tab; self.update = update
        self.importing = importing; self.importErrors = importErrors; self.loadError = loadError; self.linkError = linkError; loaded = true
    }

    // MARK: Derived

    /// Figma needs a token before anything else works (an `invalid` one included).
    var needsToken: Bool { status.map { $0.state == .unconfigured || $0.state == .invalid } ?? false }

    var limitedUntil: Date? {
        if let t = status?.limitedUntil, t > now() { return t }
        if case .limited(let until) = update, until > now() { return until }
        if case .partial(_, let until) = update, until > now() { return until }
        return nil
    }

    /// The Update button can be pressed: a file is open, a token works, no Update is running, Figma is not holding us back.
    var canUpdate: Bool {
        guard file != nil, !needsToken, limitedUntil == nil else { return false }
        return update != .checking
    }

    var canLink: Bool { !needsToken && !linking && Self.linkProblem(linkText) == nil && !linkText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    /// Pages that can still be opened as a tab (the "+" menu).
    var closedPages: [FigmaPageRef] { (file?.livePages ?? []).filter { !openPages.contains($0.id) } }

    func page(_ id: String) -> FigmaPageRef? { file?.pages.first { $0.id == id } }

    /// A pasted link that cannot be one, before any call. Anything figma.com is the server's to judge.
    static func linkProblem(_ raw: String) -> String? {
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.isEmpty { return nil }
        if s.count > 2048 { return "That link is too long." }
        guard let u = URL(string: s), let host = u.host?.lowercased(), u.scheme?.lowercased() == "https" else { return "Paste an https://www.figma.com link." }
        guard host == "figma.com" || host.hasSuffix(".figma.com") else { return "That is not a figma.com link." }
        return nil
    }

    // MARK: Load

    func load() async {
        loadError = nil
        async let st = try? service.figmaStatus(check: false)
        do {
            files = try await service.figmaFiles(workspaceId: workspaceId)
        } catch {
            loadError = error.localizedDescription
        }
        status = await st
        loaded = true
    }

    /// Re-reads the token's state with one Figma call (`/v1/me`): after the person set it in Settings.
    func recheckStatus() async {
        if let s = try? await service.figmaStatus(check: true) { status = s }
    }

    // MARK: Files

    func link() async {
        let url = linkText.trimmingCharacters(in: .whitespacesAndNewlines)
        if let p = Self.linkProblem(url) { linkError = p; return }
        guard !url.isEmpty, !linking else { return }
        linking = true; linkError = nil
        defer { linking = false }
        do {
            let f = try await service.linkFigmaFile(workspaceId: workspaceId, url: url)
            linkText = ""
            show(f)
        } catch let e as FigmaRateLimited {
            noteLimited(e.retryAfterSec)
            linkError = "Figma is rate limiting this server. Try again in \(Self.duration(e.retryAfterSec))."
        } catch {
            linkError = error.localizedDescription
        }
    }

    /// Opens a file from the grid (or straight into a page).
    func open(key: String, pageId: String? = nil) async {
        do {
            let f = try await service.figmaFile(workspaceId: workspaceId, key: key)
            show(f, pageId: pageId)
        } catch {
            loadError = error.localizedDescription
        }
    }

    private func show(_ f: FigmaFile, pageId: String? = nil) {
        file = f
        files.removeAll { $0.key == f.key }
        files.insert(f, at: 0)
        update = .idle
        openPages = []
        importErrors = [:]
        let first = pageId.flatMap { id in f.livePages.first { $0.id == id } } ?? f.livePages.first { $0.isImported } ?? f.livePages.first
        if let first { openPage(first.id) } else { tab = .files }
    }

    func closeFile() { file = nil; openPages = []; tab = .files; update = .idle }

    // MARK: Pages

    func openPage(_ id: String) {
        guard let p = page(id) else { return }
        if !openPages.contains(id) { openPages.append(id) }
        tab = .page(id)
        if !p.isImported, !importing.contains(id) { Task { await importPage(id) } }
    }

    func closeTab(_ id: String) {
        guard let i = openPages.firstIndex(of: id) else { return }
        openPages.remove(at: i)
        if tab == .page(id) { tab = openPages.isEmpty ? .files : .page(openPages[min(i, openPages.count - 1)]) }
    }

    func importPage(_ id: String) async {
        guard let f = file, !importing.contains(id) else { return }
        importing.insert(id); importErrors[id] = nil
        defer { importing.remove(id) }
        do {
            let r = try await service.importFigmaPage(workspaceId: workspaceId, key: f.key, pageId: id)
            if file?.key == r.file.key { file = r.file }
            if let i = files.firstIndex(where: { $0.key == r.file.key }) { files[i] = r.file }
            pageRevision[id, default: 0] += 1
        } catch let e as FigmaRateLimited {
            noteLimited(e.retryAfterSec)
            importErrors[id] = "Figma is rate limiting this server. Try again in \(Self.duration(e.retryAfterSec))."
        } catch {
            importErrors[id] = error.localizedDescription
        }
    }

    // MARK: Update

    func updateFile() async {
        guard canUpdate, let f = file else { return }
        update = .checking
        do {
            let r = try await service.updateFigmaFile(workspaceId: workspaceId, key: f.key)
            file = r.file
            if let i = files.firstIndex(where: { $0.key == r.file.key }) { files[i] = r.file }
            for p in r.pages where p.result == .updated { pageRevision[p.id, default: 0] += 1 }
            let changed = r.pages.filter { $0.result == .updated }.count
            let at = Date(timeIntervalSince1970: r.checkedAt / 1000)
            switch r.status {
            case .upToDate: update = .upToDate(at)
            case .updated, .other: update = .updated(pages: changed, at)
            case .limited:
                let until = now().addingTimeInterval(Double(r.retryAfterSec ?? 60))
                update = .partial(done: r.pages.filter { $0.result == .updated || $0.result == .unchanged }.count, until: until)
            }
            openPages.removeAll { id in r.file.pages.first { $0.id == id } == nil }
            if case .page(let id) = tab, !openPages.contains(id) { tab = openPages.first.map { .page($0) } ?? .files }
        } catch let e as FigmaRateLimited {
            noteLimited(e.retryAfterSec)
        } catch {
            update = .failed(error.localizedDescription)
        }
    }

    private func noteLimited(_ sec: Int) { update = .limited(until: now().addingTimeInterval(Double(sec))) }

    // MARK: Text

    /// "45 s", "3 min", "1 h 5 min": what a wait says (seconds while under a minute, so a short wait visibly counts down).
    static func duration(_ seconds: Int) -> String {
        if seconds < 60 { return "\(max(1, seconds)) s" }
        if seconds < 3600 { return "\((seconds + 30) / 60) min" }
        let h = seconds / 3600, m = (seconds % 3600 + 30) / 60
        return m == 0 ? "\(h) h" : "\(h) h \(m) min"
    }

    /// What the Update button's tooltip and label say, for each state (pure, for tests).
    func updateLabel(at date: Date) -> (title: String, detail: String?) {
        if needsToken { return ("Update", "Add a Figma token in Settings first.") }
        if let until = limitedUntil {
            let left = max(1, Int(until.timeIntervalSince(date).rounded(.up)))
            return ("Update in \(Self.duration(left))", "Figma is rate limiting this server.")
        }
        switch update {
        case .idle: return ("Update", "Check Figma for changes to this file.")
        case .checking: return ("Checking…", nil)
        case .upToDate: return ("Up to date", "Figma has nothing newer than this file.")
        case .updated(let n, _): return (n == 0 ? "Checked" : "Updated \(n) page\(n == 1 ? "" : "s")", nil)
        case .partial(let done, _): return ("Partly updated", "\(done) page\(done == 1 ? "" : "s") checked before Figma's limit; the next Update continues.")
        case .limited: return ("Update", nil)
        case .failed(let why): return ("Update failed", why)
        }
    }
}
