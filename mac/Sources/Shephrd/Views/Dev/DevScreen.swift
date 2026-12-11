import AppKit
import SwiftUI

/// Settings → General's Developer mode switch (`UserDefaults`), which shows Developer Tools in the View menu.
enum DevMode {
    static let key = "devMode"
}

/// The Developer Tools window's content: the server of the window used last, like Settings.
struct DevRoot: View {
    @Environment(StoreRegistry.self) private var registry

    var body: some View {
        if registry.needsOnboarding {
            Text("Connect to a server first.").foregroundStyle(Theme.textFaint).frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            let id = registry.lastServer
            DevScreen(store: registry.store(for: id))
                .id(id)
                .appAppearance()
        }
    }
}

/// Dev mode: this app's log, its HTTP calls to the server, and the server's own log, with the request id tying a failed
/// call to the server's lines. Dense and monospaced; colour by level; nothing here holds a body or a secret.
///
/// Aqua redesign: paper ground, capsule tabs (the picked one ink) in place of the segmented control, hairline search
/// fields, quiet text buttons. Switching tabs swaps the page (`Motion.pageSwap`). The log lines themselves do not
/// animate: they stream.
struct DevScreen: View {
    let store: AppStore
    var trace: DevTrace = .shared
    @State var tail = ServerLogTail()
    @State var tab: DevTab = .app
    /// The request id the Server logs tab is narrowed to.
    @State var focus: String?
    @Environment(\.renderingSnapshot) private var rendering

    var body: some View {
        VStack(spacing: 0) {
            header
            Rectangle().fill(Theme.line).frame(height: 1)
            ZStack {
                switch tab {
                case .app: AppLogsTab(trace: trace).motionTransition(Motion.pageSwap)
                case .requests: RequestsTab(trace: trace) { id in focus = id; tab = .server }.motionTransition(Motion.pageSwap)
                case .server: ServerLogsTab(tail: tail, focus: $focus).motionTransition(Motion.pageSwap)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .motion(Motion.page, value: tab)
        }
        .background(Theme.page)
        .frame(minWidth: 640, minHeight: 360)
        .task(id: tab) {
            guard !rendering else { return }
            if tab == .server { tail.start(api: store.api) } else { tail.stop() }
        }
        .onDisappear { tail.stop() }
    }

    private var header: some View {
        HStack(spacing: 12) {
            // (Was a segmented `Picker`; capsule tabs now, the picked one ink.)
            DevTabs(tab: $tab)
            Spacer()
            Text(store.serverName)
                .font(Theme.mono(11))
                .foregroundStyle(Theme.textFaint)
                .lineLimit(1)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
    }
}

/// "App logs | Requests | Server logs" as capsule tabs; the ink capsule slides to the tab picked.
private struct DevTabs: View {
    @Binding var tab: DevTab
    @Namespace private var pill

    var body: some View {
        HStack(spacing: 4) {
            ForEach(DevTab.allCases) { t in
                let selected = tab == t
                Button { tab = t } label: {
                    HoverWrap { hovering in
                        Text(t.rawValue).font(Theme.font(13, .medium))
                            .foregroundStyle(selected ? Theme.onInk : hovering ? Theme.textStrong : Theme.text)
                            .padding(.horizontal, 12).frame(height: 26)
                            .background {
                                if selected { Capsule().fill(Theme.ink).matchedGeometryEffect(id: "tab", in: pill) }
                            }
                            .contentShape(Capsule())
                            .motion(Motion.quick, value: hovering)
                    }
                }
                .buttonStyle(.plain)
                .accessibilityLabel(t.rawValue)
                .accessibilityAddTraits(selected ? .isSelected : [])
            }
        }
        .motion(Motion.standard, value: tab)
    }
}

// MARK: Shared pieces

private enum DevStyle {
    static let time: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "HH:mm:ss.SSS"
        return f
    }()

    static func color(_ level: DevLogLevel) -> Color {
        switch level {
        case .debug: Theme.textFaint
        case .info: Theme.text
        case .warn: Theme.warning
        case .error: Theme.destructive
        }
    }

    static func color(status: Int?) -> Color {
        guard let status else { return Theme.destructive }
        switch status {
        case 500...: return Theme.destructive
        case 400..<500: return Theme.warning
        default: return Theme.ok
        }
    }

    /// The newest lines shown at once: a view of the ring's tail, so a full ring (or a burst of errors) stays smooth.
    static let window = 1500
}

/// Level menu, search and the buttons every tab has.
private struct DevBar<Extra: View>: View {
    @Binding var minimum: DevLogLevel?
    @Binding var query: String
    let count: Int
    let total: Int
    @ViewBuilder var extra: Extra

    var body: some View {
        HStack(spacing: 8) {
            Menu {
                Button("All levels") { minimum = nil }
                ForEach(DevLogLevel.allCases, id: \.self) { l in Button("\(l.rawValue.capitalized) and up") { minimum = l } }
            } label: {
                Text(minimum.map { "\($0.rawValue)+" } ?? "all")
                    .font(Theme.mono(11, .medium))
                    .foregroundStyle(minimum.map { DevStyle.color($0) } ?? Theme.text)
            }
            .menuStyle(.borderlessButton)
            .fixedSize()
            .accessibilityLabel("Level filter")
            TextField("Search", text: $query)
                .textFieldStyle(.plain)
                .font(Theme.mono(12))
                .padding(.horizontal, 11).frame(height: 26)
                .overlay(Capsule().strokeBorder(Theme.line))
            extra
            Text(count == total ? "\(total)" : "\(count) of \(total)")
                .font(Theme.mono(11))
                .foregroundStyle(Theme.textFaint)
        }
        .padding(.horizontal, 12).padding(.vertical, 6)
    }
}

/// "Copy all": every line the tab shows now (after its filter and search, and past the newest `DevStyle.window` the list
/// draws), as plain text (`DevText`). ⇧⌘C does the same. Says "Copied" for a moment.
private struct DevCopyAll: View {
    let count: Int
    let lines: () -> [String]
    @State private var copied = false

    var body: some View {
        Button(copied ? "Copied" : "Copy all") {
            DevText.copy(lines())
            copied = true
            Task {
                try? await Task.sleep(for: .seconds(1.4))
                copied = false
            }
        }
        .buttonStyle(FolioButtonStyle(kind: .ghost, height: 22))
        .keyboardShortcut("c", modifiers: [.command, .shift])
        .disabled(count == 0)
        .help("Copy all \(count) \(count == 1 ? "line" : "lines") shown (⇧⌘C)")
        .motion(Motion.quick, value: copied)
    }
}

/// A row's right-click menu: that line, or everything shown.
private struct DevCopyMenu: ViewModifier {
    let line: () -> String
    let all: () -> [String]

    func body(content: Content) -> some View {
        content.contextMenu {
            Button("Copy line") { DevText.copy([line()]) }
            Button("Copy all lines") { DevText.copy(all()) }
        }
    }
}

/// One log line: time, level, text (selectable, four lines until you click it).
private struct DevLogRow: View {
    let at: String
    let level: DevLogLevel
    let text: String
    var requestId: String?
    var onRequest: ((String) -> Void)?
    @State private var expanded = false

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(at).foregroundStyle(Theme.textFaint)
            Text(level.tag).foregroundStyle(DevStyle.color(level)).frame(width: 34, alignment: .leading)
            Text(text)
                .foregroundStyle(level >= .warn ? DevStyle.color(level) : Theme.text)
                .lineLimit(expanded ? nil : 4)
                .truncationMode(.tail)
                .frame(maxWidth: .infinity, alignment: .leading)
                .textSelection(.enabled)
                .onTapGesture { expanded.toggle() }
            if let requestId, let onRequest {
                Button(requestId) { onRequest(requestId) }
                    .buttonStyle(.plain)
                    .foregroundStyle(Theme.accent)
                    .help("Show only the lines of this request")
            }
        }
        .font(Theme.mono(11.5))
        .padding(.horizontal, 12).padding(.vertical, 1.5)
        .background(level == .error ? Theme.destructive.opacity(0.08) : .clear)
    }
}

/// A scrolling list that follows the newest line until you scroll away from the bottom (the Follow switch).
private struct DevFollow<Row: Identifiable, Content: View>: View where Row.ID: Hashable {
    let rows: [Row]
    @Binding var follow: Bool
    @ViewBuilder var content: (Row) -> Content

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(rows) { row in content(row).id(row.id) }
                }
                .padding(.vertical, 4)
            }
            .onChange(of: rows.last?.id) { _, id in
                if follow, let id { proxy.scrollTo(id, anchor: .bottom) }
            }
            .onAppear { if let id = rows.last?.id { proxy.scrollTo(id, anchor: .bottom) } }
        }
    }
}

private struct DevEmpty: View {
    let text: String
    var body: some View {
        Text(text).font(Theme.font(14)).foregroundStyle(Theme.text).multilineTextAlignment(.center)
            .frame(maxWidth: .infinity, maxHeight: .infinity).padding(24)
    }
}

// MARK: App logs

struct AppLogsTab: View {
    let trace: DevTrace
    @State private var minimum: DevLogLevel?
    @State private var query = ""
    @State private var follow = true

    private var shown: [DevTrace.Line] {
        trace.lines.filter { DevFilter.matches(level: $0.level, text: $0.text, minimum: minimum, query: query) }
    }

    private static func text(_ l: DevTrace.Line) -> String { DevText.line(at: l.at, level: l.level, text: l.text) }

    var body: some View {
        let rows = shown
        VStack(spacing: 0) {
            DevBar(minimum: $minimum, query: $query, count: rows.count, total: trace.lines.count) {
                Toggle("Follow", isOn: $follow).toggleStyle(.checkbox).font(Theme.font(11))
                DevCopyAll(count: rows.count) { rows.map(Self.text) }
                Button("Clear") { trace.clear() }.buttonStyle(FolioButtonStyle(kind: .ghost, height: 22))
            }
            if rows.isEmpty {
                DevEmpty(text: trace.lines.isEmpty ? "Nothing logged yet." : "No line matches.")
            } else {
                DevFollow(rows: Array(rows.suffix(DevStyle.window)), follow: $follow) { l in
                    DevLogRow(at: DevStyle.time.string(from: l.at), level: l.level, text: l.text)
                        .modifier(DevCopyMenu(line: { Self.text(l) }, all: { rows.map(Self.text) }))
                }
            }
        }
    }
}

// MARK: Requests

struct RequestsTab: View {
    let trace: DevTrace
    var onTrace: (String) -> Void
    @State private var query = ""
    @State private var failuresOnly = false
    @State private var follow = true

    var body: some View {
        let rows = trace.requests.filter { DevFilter.matches($0, failuresOnly: failuresOnly, query: query) }
        let failures = trace.requests.filter(\.failed).count
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                TextField("Search method, path, status, id", text: $query)
                    .textFieldStyle(.plain).font(Theme.mono(12))
                    .padding(.horizontal, 11).frame(height: 26)
                    .overlay(Capsule().strokeBorder(Theme.line))
                Toggle("Failures only (\(failures))", isOn: $failuresOnly).toggleStyle(.checkbox).font(Theme.font(11))
                Toggle("Follow", isOn: $follow).toggleStyle(.checkbox).font(Theme.font(11))
                DevCopyAll(count: rows.count) { rows.map(DevText.line) }
            }
            .padding(.horizontal, 12).padding(.vertical, 6)
            if rows.isEmpty {
                DevEmpty(text: trace.requests.isEmpty ? "No calls yet." : "No call matches.")
            } else {
                DevFollow(rows: Array(rows.suffix(DevStyle.window)), follow: $follow) { r in
                    DevRequestRow(request: r, onTrace: onTrace)
                        .modifier(DevCopyMenu(line: { DevText.line(r) }, all: { rows.map(DevText.line) }))
                }
            }
        }
    }
}

private struct DevRequestRow: View {
    let request: DevTrace.Request
    var onTrace: (String) -> Void

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(DevStyle.time.string(from: request.at)).foregroundStyle(Theme.textFaint)
            Text(request.method).frame(width: 44, alignment: .leading).foregroundStyle(Theme.textStrong)
            Text(request.path)
                .lineLimit(1).truncationMode(.middle)
                .frame(maxWidth: .infinity, alignment: .leading)
                .foregroundStyle(request.failed ? Theme.textStrong : Theme.text)
                .help(request.path)
            if let error = request.error {
                Text(error).lineLimit(1).truncationMode(.tail).foregroundStyle(Theme.destructive).frame(maxWidth: 220, alignment: .trailing).help(error)
            }
            Text(request.status.map(String.init) ?? "—")
                .foregroundStyle(DevStyle.color(status: request.status))
                .frame(width: 32, alignment: .trailing)
            Text(request.isStream ? "stream" : "\(Int(request.ms)) ms")
                .foregroundStyle(request.ms > 1000 ? Theme.warning : Theme.textFaint)
                .lineLimit(1)
                .frame(width: 76, alignment: .trailing)
            Button(request.id) { onTrace(request.id) }
                .buttonStyle(.plain).foregroundStyle(Theme.accent)
                .help("Show the server's log lines for this request")
        }
        .font(Theme.mono(11.5))
        .padding(.horizontal, 12).padding(.vertical, 2)
        .background(request.failed ? Theme.destructive.opacity(0.10) : .clear)
    }
}

// MARK: Server logs

struct ServerLogsTab: View {
    let tail: ServerLogTail
    @Binding var focus: String?
    @State private var minimum: DevLogLevel?
    @State private var query = ""
    @State private var follow = true

    private static func text(_ e: DevLogEntry) -> String {
        DevText.line(at: Date(timeIntervalSince1970: e.ts / 1000), level: e.level, text: e.text, requestId: e.requestId)
    }

    var body: some View {
        let rows = tail.entries.filter {
            DevFilter.matches(level: $0.level, text: $0.text, requestId: $0.requestId, minimum: minimum, query: query, request: focus)
        }
        VStack(spacing: 0) {
            DevBar(minimum: $minimum, query: $query, count: rows.count, total: tail.entries.count) {
                if let focus {
                    Button { self.focus = nil } label: {
                        Label(focus, systemImage: "xmark.circle.fill").font(Theme.mono(11))
                    }
                    .buttonStyle(.plain).foregroundStyle(Theme.accent)
                    .help("Showing one request. Click to show everything.")
                    .motionTransition(Motion.item)
                }
                Toggle("Follow", isOn: $follow).toggleStyle(.checkbox).font(Theme.font(11))
                DevCopyAll(count: rows.count) { rows.map(Self.text) }
                // Paused is the state that wants you back: the outlined capsule turns ink while it holds the log.
                Button(tail.paused ? "Resume" : "Pause") { tail.paused.toggle() }
                    .buttonStyle(FolioButtonStyle(kind: tail.paused ? .ink : .outline, height: 22))
                    .motion(Motion.quick, value: tail.paused)
            }
            .motion(Motion.standard, value: focus)
            if tail.restarts > 0 || tail.gap {
                Text(tail.restarts > 0 ? "The server restarted \(tail.restarts)× while this was open; the log starts over each time." : "Some lines were dropped before this caught up.")
                    .font(Theme.font(11)).foregroundStyle(Theme.warning)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 12).padding(.bottom, 4)
                    .motionTransition(Motion.item)
            }
            if let error = tail.error {
                Text(error).font(Theme.font(11)).foregroundStyle(Theme.destructive)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 12).padding(.bottom, 4)
                    .motionTransition(Motion.item)
            }
            if rows.isEmpty {
                DevEmpty(text: tail.entries.isEmpty ? (tail.error == nil ? "Waiting for the server's log…" : "") : "No line matches.")
                    .motionTransition(Motion.item)
            } else {
                DevFollow(rows: Array(rows.suffix(DevStyle.window)), follow: $follow) { e in
                    DevLogRow(at: DevStyle.time.string(from: Date(timeIntervalSince1970: e.ts / 1000)), level: e.level, text: e.text,
                           requestId: e.requestId, onRequest: { focus = $0 })
                        .modifier(DevCopyMenu(line: { Self.text(e) }, all: { rows.map(Self.text) }))
                }
            }
        }
    }
}
