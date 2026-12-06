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
                .preferredColorScheme(.dark)
        }
    }
}

/// Dev mode: this app's log, its HTTP calls to the server, and the server's own log, with the request id tying a failed
/// call to the server's lines. Dense and monospaced; colour by level; nothing here holds a body or a secret.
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
            Divider().overlay(Theme.line)
            switch tab {
            case .app: AppLogsTab(trace: trace)
            case .requests: RequestsTab(trace: trace) { id in focus = id; tab = .server }
            case .server: ServerLogsTab(tail: tail, focus: $focus)
            }
        }
        .background(Theme.canvas)
        .frame(minWidth: 640, minHeight: 360)
        .task(id: tab) {
            guard !rendering else { return }
            if tab == .server { tail.start(api: store.api) } else { tail.stop() }
        }
        .onDisappear { tail.stop() }
    }

    private var header: some View {
        HStack(spacing: 12) {
            Picker("", selection: $tab) {
                ForEach(DevTab.allCases) { Text($0.rawValue).tag($0) }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .frame(maxWidth: 380)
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
                .padding(.horizontal, 8).padding(.vertical, 4)
                .background(Theme.ink1, in: RoundedRectangle(cornerRadius: Theme.radiusSm))
            extra
            Text(count == total ? "\(total)" : "\(count) of \(total)")
                .font(Theme.mono(11))
                .foregroundStyle(Theme.textFaint)
        }
        .padding(.horizontal, 12).padding(.vertical, 6)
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
        Text(text).font(Theme.font(12)).foregroundStyle(Theme.textFaint).multilineTextAlignment(.center)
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

    var body: some View {
        let rows = shown
        VStack(spacing: 0) {
            DevBar(minimum: $minimum, query: $query, count: rows.count, total: trace.lines.count) {
                Toggle("Follow", isOn: $follow).toggleStyle(.checkbox).font(Theme.font(11))
                Button("Clear") { trace.clear() }.buttonStyle(.plain).font(Theme.font(11)).foregroundStyle(Theme.textFaint)
            }
            if rows.isEmpty {
                DevEmpty(text: trace.lines.isEmpty ? "Nothing logged yet." : "No line matches.")
            } else {
                DevFollow(rows: Array(rows.suffix(DevStyle.window)), follow: $follow) { l in
                    DevLogRow(at: DevStyle.time.string(from: l.at), level: l.level, text: l.text)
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
                    .padding(.horizontal, 8).padding(.vertical, 4)
                    .background(Theme.ink1, in: RoundedRectangle(cornerRadius: Theme.radiusSm))
                Toggle("Failures only (\(failures))", isOn: $failuresOnly).toggleStyle(.checkbox).font(Theme.font(11))
                Toggle("Follow", isOn: $follow).toggleStyle(.checkbox).font(Theme.font(11))
            }
            .padding(.horizontal, 12).padding(.vertical, 6)
            if rows.isEmpty {
                DevEmpty(text: trace.requests.isEmpty ? "No calls yet." : "No call matches.")
            } else {
                DevFollow(rows: Array(rows.suffix(DevStyle.window)), follow: $follow) { r in
                    DevRequestRow(request: r, onTrace: onTrace)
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
                }
                Toggle("Follow", isOn: $follow).toggleStyle(.checkbox).font(Theme.font(11))
                Button(tail.paused ? "Resume" : "Pause") { tail.paused.toggle() }
                    .buttonStyle(.plain).font(Theme.font(11, .medium)).foregroundStyle(tail.paused ? Theme.warning : Theme.accent)
            }
            if tail.restarts > 0 || tail.gap {
                Text(tail.restarts > 0 ? "The server restarted \(tail.restarts)× while this was open; the log starts over each time." : "Some lines were dropped before this caught up.")
                    .font(Theme.font(11)).foregroundStyle(Theme.warning)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 12).padding(.bottom, 4)
            }
            if let error = tail.error {
                Text(error).font(Theme.font(11)).foregroundStyle(Theme.destructive)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 12).padding(.bottom, 4)
            }
            if rows.isEmpty {
                DevEmpty(text: tail.entries.isEmpty ? (tail.error == nil ? "Waiting for the server's log…" : "") : "No line matches.")
            } else {
                DevFollow(rows: Array(rows.suffix(DevStyle.window)), follow: $follow) { e in
                    DevLogRow(at: DevStyle.time.string(from: Date(timeIntervalSince1970: e.ts / 1000)), level: e.level, text: e.text,
                           requestId: e.requestId, onRequest: { focus = $0 })
                }
            }
        }
    }
}
