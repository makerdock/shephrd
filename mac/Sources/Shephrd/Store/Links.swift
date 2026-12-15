import AppKit
import Foundation

/// Inner links. Everything clickable in the app, plus URLs from outside (the herdr plugin's "Open in Shephrd"), goes
/// through `AppStore.open(_:)`:
/// - `shephrd://workspace/<id>`, `shephrd://orchestrator/<tabId>`, `shephrd://agent/<paneId>` (its tab, or the Workers
///   sheet for a Worker), `shephrd://alignment/<id>` (voice mode), `shephrd://meeting/<id>` (its tab; Join when live)
/// - `shephrd://attention?id=<cardId>&workspace=<id>`: a Needs-you card on top of its Workspace agent tab (notifications)
/// - `shephrd://file?path=<abs>&line=<n>`: opens the file in the chosen editor at that line (This Mac only: on a remote
///   server the file is on that box, so it says so instead; `applyLinks` doesn't make paths into links there)
/// - `shephrd://idea/<id>`: the idea's page (a note idea's too, #96)
/// - `shephrd://pair?url&code&fp&name`: pairs this Mac with a remote server and switches to it (`ServerPairing`)
/// - anything else (https PR links, …) opens in the default browser.
enum Links {
    static func workspace(_ id: String) -> URL { url("workspace", id) }
    static func orchestrator(_ id: String) -> URL { url("orchestrator", id) }
    /// `shephrd://artifact/<id>`: opens the artifact in the in-app viewer.
    static func artifact(_ id: String) -> URL { url("artifact", id) }
    static func agent(_ paneId: String) -> URL { url("agent", paneId) }
    /// `shephrd://idea/<id>`: the idea's page.
    static func idea(_ id: String) -> URL { url("idea", id) }

    /// `shephrd://attention?id=<cardId>&workspace=<id>`: a Needs-you card (a notification click). Query items, since a
    /// card id can hold `/` (`pr:https://…`).
    static func attention(cardId: String, workspaceId: String) -> URL {
        var c = URLComponents()
        c.scheme = "shephrd"
        c.host = "attention"
        c.queryItems = [URLQueryItem(name: "id", value: cardId), URLQueryItem(name: "workspace", value: workspaceId)]
        return c.url!
    }

    static func file(_ path: String, line: Int?) -> URL {
        var c = URLComponents()
        c.scheme = "shephrd"
        c.host = "file"
        c.queryItems = [URLQueryItem(name: "path", value: path)] + (line.map { [URLQueryItem(name: "line", value: String($0))] } ?? [])
        return c.url!
    }

    private static func url(_ kind: String, _ id: String) -> URL {
        var c = URLComponents()
        c.scheme = "shephrd"
        c.host = kind
        c.path = "/" + id
        return c.url!
    }

    // MARK: Editor

    /// The editor file links open in. Set in Settings (⌘,); stored in UserDefaults under `editor`.
    enum Editor: String, CaseIterable, Identifiable {
        case auto, vscode, cursor, finder
        var id: String { rawValue }
        var label: String {
            switch self {
            case .auto: return "Automatic (VS Code, then Cursor)"
            case .vscode: return "VS Code"
            case .cursor: return "Cursor"
            case .finder: return "Default app (open)"
            }
        }
    }

    static var editor: Editor {
        Editor(rawValue: UserDefaults.standard.string(forKey: "editor") ?? "") ?? .auto
    }

    static func installed(_ scheme: String) -> Bool {
        guard let u = URL(string: "\(scheme)://file/") else { return false }
        return NSWorkspace.shared.urlForApplication(toOpen: u) != nil
    }

    /// `vscode://file/<path>:<line>` / `cursor://file/<path>:<line>` when that editor is installed, else `open <path>`.
    static func openFile(_ path: String, line: Int?) {
        let expanded = (path as NSString).expandingTildeInPath
        let scheme: String? = {
            switch editor {
            case .vscode: return installed("vscode") ? "vscode" : nil
            case .cursor: return installed("cursor") ? "cursor" : nil
            case .finder: return nil
            case .auto: return installed("vscode") ? "vscode" : (installed("cursor") ? "cursor" : nil)
            }
        }()
        if let scheme, let u = URL(string: "\(scheme)://file\(expanded.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? expanded)\(line.map { ":\($0)" } ?? "")") {
            NSWorkspace.shared.open(u)
        } else {
            NSWorkspace.shared.open(URL(fileURLWithPath: expanded))
        }
    }

    // MARK: Finding links in text

    /// Absolute or home-relative paths with at least two segments, optionally with `:line` (and `:col`):
    /// `/a/b.ts:12`, `~/x/y.swift`, `/Users/me/code/repo`.
    static let pathPattern = try! NSRegularExpression(pattern: #"(?<![\w/.:~])(~?/(?:[\w.@+\-]+/)+[\w.@+\-]*[\w])(?::(\d+))?(?::\d+)?"#)
    static let urlPattern = try! NSRegularExpression(pattern: #"https?://[^\s<>()\[\]`"']+[^\s<>()\[\]`"'.,;:!?]"#)
    static let mentionPattern = try! NSRegularExpression(pattern: #"(?<![\w@])@([A-Za-z0-9][\w\-.]*[\w])"#)
    static let prPattern = try! NSRegularExpression(pattern: #"https://github\.com/[\w.\-]+/[\w.\-]+/pull/\d+"#)

    static func prURLs(in text: String) -> [String] {
        let ns = text as NSString
        var seen = Set<String>(), out: [String] = []
        for m in prPattern.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            let u = ns.substring(with: m.range)
            if seen.insert(u).inserted { out.append(u) }
        }
        return out
    }

    /// An absolute image path as pasted from a screenshot tool, spaces allowed
    /// (`/Users/me/Library/Application Support/CleanShot/media/x/CleanShot 2026-11-22 at 03.29.08@2x.png`): from a `/` or
    /// `~/` at a word start to the nearest image extension. Same rule as the server's `imagePathsIn` (tabs/new-tab.ts).
    static let imagePathPattern = try! NSRegularExpression(
        pattern: #"(?:^|(?<=[\s"'(]))((?:~/|/)[^\n"'<>]*?\.(?:png|jpe?g|gif|webp|heic|tiff?))(?=$|[\s"'),;:!?]|\.(?:\s|$))"#,
        options: [.caseInsensitive, .anchorsMatchLines])

    /// Image files a message names that exist on disk, each once, with the ranges they take in the text.
    static func imagePaths(in text: String) -> [(path: String, range: NSRange)] {
        let ns = text as NSString
        var out: [(path: String, range: NSRange)] = []
        for m in imagePathPattern.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            let raw = ns.substring(with: m.range(at: 1))
            let path = (raw as NSString).expandingTildeInPath
            guard FileManager.default.fileExists(atPath: path), !out.contains(where: { $0.path == path }) else { continue }
            out.append((path, m.range(at: 1)))
        }
        return out
    }

    /// The text with the given image paths taken out (their previews show instead), whitespace tidied.
    static func removingImagePaths(_ text: String, _ found: [(path: String, range: NSRange)]) -> String {
        let ns = NSMutableString(string: text)
        for f in found.sorted(by: { $0.range.location > $1.range.location }) { ns.replaceCharacters(in: f.range, with: "") }
        return (ns as String).replacingOccurrences(of: #"[ \t]{2,}"#, with: " ", options: .regularExpression)
            .replacingOccurrences(of: #"\s*:\s*$"#, with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// A project's mention slug: "Feed ranking v2" → "feed-ranking-v2".
    static func slug(_ name: String) -> String {
        name.lowercased().map { $0.isLetter || $0.isNumber ? String($0) : "-" }.joined()
            .split(separator: "-").joined(separator: "-")
    }
}

extension AppStore {
    /// Routes any link. Returns false when it isn't ours (the caller then lets the system open it).
    @discardableResult
    func open(_ url: URL) -> Bool {
        guard url.scheme == "shephrd" else {
            // A GitHub PR link (chat text, a card) opens in the in-app viewer; `showPR` hands anything it can't read to
            // the browser. Every "Open on GitHub" calls NSWorkspace itself, never this.
            if PRRef.parse(url.absoluteString) != nil, state != nil || demo {
                showPR(url: url.absoluteString, workspaceId: nil, orchestratorId: nil)
                return true
            }
            NSWorkspace.shared.open(url)
            return true
        }
        // `shephrd://pair?url&code&fp&name`: pair a remote server (Connections.swift). Needs no fleet, so it isn't queued.
        if url.host?.lowercased() == "pair" {
            guard let link = ServerPairLink(url) else {
                toast = ServerPairing.Failure.badLink.errorDescription
                return true
            }
            toast = "Pairing with \(link.name ?? link.url.host ?? "the server")…"
            Task { if let problem = await pair(link) { toast = problem } }
            return true
        }
        guard state != nil || demo else {
            // Opened from outside before the first state: handle it once the fleet is known.
            pendingURL = url
            return true
        }
        let id = url.path.hasPrefix("/") ? String(url.path.dropFirst()) : url.path
        switch url.host ?? "" {
        case "workspace":
            if workspaces.contains(where: { $0.id == id }) { select(workspace: id) } else { toast = "No workspace \(id)" }
        case "orchestrator", "tab":
            if orchestrator(id) != nil { jump(to: id) } else { toast = "No tab \(id)" }
        case "agent":
            openAgent(paneId: id)
        case "alignment":
            if let a = alignments[id] {
                jump(to: a.orchestratorId)
                voice = VoiceSession(orchestratorId: a.orchestratorId, alignmentId: a.id, topic: a.topic)
            } else {
                Task {
                    if let a = try? await api.send(Alignment.self, "GET", "alignments/\(id)") {
                        alignments[a.id] = a
                        jump(to: a.orchestratorId)
                        voice = VoiceSession(orchestratorId: a.orchestratorId, alignmentId: a.id, topic: a.topic)
                    } else { toast = "No alignment \(id)" }
                }
            }
        case "meeting":
            if let m = meetings.first(where: { $0.id == id || $0.id.hasPrefix(id + "@") }) {
                if m.status == .live { join(m) } else if let o = m.orchestratorId { jump(to: o) } else { openWorkspaceAgent(m.workspaceId) }
            } else { toast = "No meeting \(id) today" }
        case "file":
            let q = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            if let path = q.first(where: { $0.name == "path" })?.value {
                // The path names a file on the remote box, not here.
                if isRemote { toast = "That file is on \(serverName), not this Mac"; return true }
                Links.openFile(path, line: q.first(where: { $0.name == "line" })?.value.flatMap(Int.init))
            }
        case "pr":
            openPR(url)
        case "artifact":
            openArtifact(id)
        case "idea":
            openIdeaLink(id)
        case "attention":
            openAttentionLink(url)
        case "mention":
            if let o = mentionTarget(id) { jump(to: o.id) } else { toast = "No project @\(id)" }
        default:
            toast = "Unknown link \(url.absoluteString)"
        }
        return true
    }

    /// `shephrd://idea/<id>`: the idea's page, once the ideas list has it (it is loaded first when it doesn't yet).
    func openIdeaLink(_ id: String) {
        if ideas.contains(where: { $0.id == id }) { return openIdea(id) }
        Task {
            await loadIdeas()
            if ideas.contains(where: { $0.id == id }) { openIdea(id) } else { toast = "No idea \(id)" }
        }
    }

    /// A Lead or Co-located agent opens its tab with its chat selected; a Worker opens the Workers sheet on it.
    func openAgent(paneId: String) {
        for ws in workspaces {
            for o in ws.orchestrators {
                if o.agents.contains(where: { $0.paneId == paneId }) {
                    jump(to: o.id)
                    chatPaneByOrchestrator[o.id] = paneId
                    return
                }
                if o.spawned.contains(where: { $0.paneId == paneId }) || plan(for: o)?.allTodos.contains(where: { $0.paneId == paneId }) == true {
                    jump(to: o.id)
                    subagentSelection = paneId
                    subagentsFor = o.id
                    return
                }
            }
        }
        toast = "No agent \(paneId) in the fleet"
    }

    /// `@feed-ranking-v2`, `@tC3` or an agent handle → the Project it names, searching the selected Workspace first.
    func mentionTarget(_ token: String) -> Orchestrator? {
        let t = token.lowercased()
        let ordered = (selectedWorkspace.map { [$0] } ?? []) + workspaces.filter { $0.id != selectedWorkspace?.id }
        for ws in ordered {
            for o in ws.orchestrators {
                let slug = Links.slug(title(of: o))
                if o.id.lowercased() == t || slug == t || (t.count >= 4 && slug.hasPrefix(t)) { return o }
            }
        }
        return nil
    }

    func title(of o: Orchestrator) -> String { plan(for: o)?.title ?? o.displayName }

    /// Turns plain text into an AttributedString with markdown, links file paths, bare URLs and `@project` mentions,
    /// and draws Session and PR references as tinted runs. Chat messages use `chatSegments` + `ChipText` instead, which
    /// draw those references as real chips.
    func linkified(_ text: String) -> AttributedString {
        var out = AttributedString()
        for s in chatSegments(text) {
            switch s {
            case .text(let a): out += a
            case .chip(let c):
                var a = ChipText.chipString(c, size: 14.5)
                a.backgroundColor = Theme.ink4
                out += a
            }
        }
        return out
    }

    /// Links file paths, bare URLs and `@project` mentions in markdown-parsed text, outside `excluding` (chips).
    /// `mention` resolves an `@mention` to a tab id; `mentionTarget` when nil.
    func applyLinks(_ attr: inout AttributedString, plain: String, excluding: [NSRange], mention: ((String) -> String?)? = nil) {
        let ns = plain as NSString
        let full = NSRange(location: 0, length: ns.length)

        func apply(_ range: NSRange, _ url: URL) {
            if excluding.contains(where: { NSIntersectionRange($0, range).length > 0 }) { return }
            guard let r = Range(range, in: plain),
                  let lower = AttributedString.Index(r.lowerBound, within: attr),
                  let upper = AttributedString.Index(r.upperBound, within: attr) else { return }
            // Keep links markdown already made.
            if attr[lower..<upper].runs.contains(where: { $0.link != nil }) { return }
            attr[lower..<upper].link = url
        }

        for m in Links.urlPattern.matches(in: plain, range: full) {
            if let u = URL(string: ns.substring(with: m.range)) { apply(m.range, u) }
        }
        // A remote server's paths are on that box: no editor link (they stay plain text).
        for m in isRemote ? [] : Links.pathPattern.matches(in: plain, range: full) {
            let path = ns.substring(with: m.range(at: 1))
            // Skip the path part of a URL ("https://x/y.ts" already matched above).
            if m.range.location >= 3, ns.substring(with: NSRange(location: m.range.location - 3, length: 3)) == "://" { continue }
            let line = m.range(at: 2).location != NSNotFound ? Int(ns.substring(with: m.range(at: 2))) : nil
            apply(m.range, Links.file(path, line: line))
        }
        for m in Links.mentionPattern.matches(in: plain, range: full) {
            let token = ns.substring(with: m.range(at: 1))
            if let id = mention.map({ $0(token) }) ?? mentionTarget(token)?.id { apply(m.range, Links.orchestrator(id)) }
        }
        // Tab and pane ids become chips (`chatSegments`, `ChatRefs.sessionIdPattern`), not links.
    }

    /// The name and link for a herdr tab id (its Project) or pane id (its agent, or a Worker), if it is in the fleet.
    func herdrTarget(_ id: String) -> (String, URL)? {
        for ws in workspaces {
            for o in ws.orchestrators {
                if o.id == id { return (title(of: o), Links.orchestrator(o.id)) }
                if o.agents.contains(where: { $0.paneId == id }) { return (title(of: o), Links.agent(id)) }
                if let w = o.spawned.first(where: { $0.paneId == id }) { return (w.topic ?? "\(w.kind) Worker", Links.agent(id)) }
            }
        }
        return nil
    }
}
