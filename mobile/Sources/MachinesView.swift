import SwiftUI

/// The probe's data: one `ServerProbeRow` per paired server, read from `GET /api/server` and `GET /api/machines` on each
/// (the server itself, not the active connection, so a server needing a re-pair shows up beside the working ones). It reads
/// on open and then every `interval`, but only while the page is on screen (`run` is the view's `.task`, cancelled when it goes).
@Observable
@MainActor
final class MachinesProbeStore {
    nonisolated static let interval: UInt64 = 15 * 1_000_000_000

    typealias Reader = @Sendable (Connection) async -> ServerProbeOutcome

    private(set) var rows: [ServerProbeRow] = []
    private(set) var loaded = false
    @ObservationIgnored private let read: Reader
    /// Fixtures never read.
    @ObservationIgnored private let fixture: Bool

    init(read: @escaping Reader = MachinesProbeStore.live) {
        self.read = read
        fixture = false
    }

    /// Made-up rows for the `-machinesFixture` screenshots: nothing is read.
    init(fixtureRows: [ServerProbeRow]) {
        read = { _ in .answered(nil, nil) }
        fixture = true
        rows = fixtureRows
        loaded = true
    }

    /// The real read: a client of its own for the server (its pin, its token), retired when done. A 404 on
    /// `/api/machines` (a server older than the page) still counts as reachable.
    nonisolated static let live: Reader = { c in
        let client = LanClient(c)
        defer { client.invalidate() }
        do {
            let info = try await client.server()
            do {
                return .answered(info, try await client.machines())
            } catch LanClient.Failure.http(404, _) {
                return .answered(info, nil)
            }
        } catch LanClient.Failure.unauthorized {
            return .failed(LanClient.Failure.unauthorized, unauthorized: true)
        } catch {
            return .failed(error, unauthorized: false)
        }
    }

    /// Reads now and every `interval` until the task is cancelled (the page left the screen).
    func run(_ connections: @MainActor () -> [Connection]) async {
        guard !fixture else { return }
        while !Task.isCancelled {
            await refresh(connections())
            try? await Task.sleep(nanoseconds: Self.interval)
        }
    }

    /// Reads every server concurrently and rebuilds the rows in the list's order.
    func refresh(_ connections: [Connection]) async {
        let read = self.read
        var outcomes: [String: ServerProbeOutcome] = [:]
        await withTaskGroup(of: (String, ServerProbeOutcome).self) { group in
            for c in connections { group.addTask { (c.id, await read(c)) } }
            for await (id, outcome) in group { outcomes[id] = outcome }
        }
        if Task.isCancelled { return }
        let now = Date()
        rows = connections.map {
            ServerProbe.row(id: $0.id, name: $0.displayName, address: ServerProbe.address(of: $0.url), expiresAt: $0.expiresAt,
                            outcome: outcomes[$0.id], now: now)
        }
        loaded = true
    }
}

/// ⋯ → Machines: every paired server with its state, then, for the active server, its paired devices, Instabox boxes and
/// NoMac. Read-mostly (decision D3): the only actions are Re-pair and Edit address on a server row; nothing is revoked,
/// stopped or deleted from the phone. The sections match the Mac's Machines page; costs are estimates and say so.
@MainActor
struct MachinesView: View {
    @Environment(MobileStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var probe: MachinesProbeStore
    /// A fixture scrolls to this section on appear (`-machinesFixture`).
    private let scrollTo: String?
    private let now: Date

    // `probe` is made inside the init, not as a default argument: a default argument is evaluated off the main actor.
    init(probe: MachinesProbeStore? = nil, scrollTo: String? = nil, now: Date = Date()) {
        _probe = State(initialValue: probe ?? MachinesProbeStore())
        self.scrollTo = scrollTo
        self.now = now
    }

    private var activeId: String? { store.connection?.id }
    private var active: ServerProbeRow? { probe.rows.first { $0.id == activeId } }

    var body: some View {
        let list = active?.list
        let serverName = active?.name ?? store.connection?.displayName ?? "this server"
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    serversSection.id("servers")
                    devicesSection(serverName: serverName, list: list)
                    cloudSection(serverName: serverName, list: list).id("cloud")
                    nomacSection(serverName: serverName, list: list).id("nomac")
                }
                .padding(.horizontal, Theme.Space.margin)
                .padding(.vertical, Theme.Space.l)
                // "Reading servers…" → the rows; a server that answers late, a box that stops: rows ease in and move.
                .motion(value: probe.rows.map(\.id))
                .motion(value: probe.loaded)
                .motion(value: list == nil)
            }
            .onAppear { if let scrollTo { proxy.scrollTo(scrollTo, anchor: .top) } }
        }
        .background(Theme.sheet)
        .navigationTitle("Machines")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
        }
        .task { await probe.run { store.servers.connections } }
    }

    // MARK: Servers

    private var serversSection: some View {
        MachinesGroup(title: "Servers") {
            if probe.rows.isEmpty {
                MachinesNote(probe.loaded ? "No servers." : "Reading servers…")
            }
            ForEach(probe.rows) { row in serverRow(row).motionTransition(Motion.item) }
        }
    }

    private func serverRow(_ row: ServerProbeRow) -> some View {
        let isActive = row.id == activeId
        let warn = !row.isReachable || row.expiry != nil
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                MachinesDot(color: row.problem == nil ? Theme.done : HomeTone.warning)
                Text(row.name).font(Theme.text(.subheadline, .semibold)).foregroundStyle(Theme.text).lineLimit(1)
                if isActive { MachinesTag("active") }
            }
            Text(Self.serverDetail(row)).font(Theme.text(.footnote)).foregroundStyle(Theme.text2)
            if let problem = row.problem {
                Text(problem.title(row.name)).font(Theme.text(.footnote, .medium)).foregroundStyle(HomeTone.warning)
                Text(problem.detail.replacingOccurrences(of: " Retrying…", with: ""))
                    .font(Theme.text(.caption)).foregroundStyle(Theme.text2).fixedSize(horizontal: false, vertical: true)
            } else if let expiry = row.expiry {
                Label(expiry.text + ": re-pair before it runs out", systemImage: "exclamationmark.triangle")
                    .font(Theme.text(.footnote)).foregroundStyle(HomeTone.warning)
            }
            HStack(spacing: 8) {
                if row.needsRepair || row.expiry != nil {
                    // Aqua: the fix is an ink capsule, the other an outlined one (they were the stock bordered styles).
                    Button("Re-pair") { act { store.startRepair(row.id) } }.buttonStyle(CapsuleButtonStyle(height: 32))
                    Button("Edit address") { act { store.startEditAddress(row.id) } }.buttonStyle(OutlineCapsuleButtonStyle(height: 32))
                } else if row.problem != nil {
                    Button("Edit address") { act { store.startEditAddress(row.id) } }.buttonStyle(CapsuleButtonStyle(height: 32))
                    Button("Re-pair") { act { store.startRepair(row.id) } }.buttonStyle(OutlineCapsuleButtonStyle(height: 32))
                } else {
                    Button("Re-pair") { act { store.startRepair(row.id) } }.buttonStyle(OutlineCapsuleButtonStyle(height: 32))
                    Button("Edit address") { act { store.startEditAddress(row.id) } }.buttonStyle(OutlineCapsuleButtonStyle(height: 32))
                }
            }
            .controlSize(.small)
            .tint(Theme.accent)
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .machinesCard(warn: warn)
        .accessibilityElement(children: .contain)
    }

    /// "10.0.0.2:4849 · load ok · 3 agents · paired until Dec 20".
    static func serverDetail(_ row: ServerProbeRow) -> String {
        var bits = [row.address]
        if row.isReachable {
            if let load = row.load, load != .unknown { bits.append("load \(load.rawValue)") }
            if let agents = row.agents { bits.append(Self.plural(agents, "agent")) }
        }
        if let until = row.pairedUntil {
            bits.append("paired until " + Date(timeIntervalSince1970: until / 1000).formatted(.dateTime.month(.abbreviated).day()))
        }
        return bits.joined(separator: " · ")
    }

    /// Re-pair and Edit address open sheets on the project list, so close this page first.
    private func act(_ action: @escaping @MainActor () -> Void) {
        dismiss()
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 400_000_000)
            action()
        }
    }

    // MARK: Paired devices

    private func devicesSection(serverName: String, list: MachineList?) -> some View {
        let devices = list?.machines.filter { $0.kind == .device } ?? []
        return MachinesGroup(title: "Paired devices", subtitle: serverName) {
            if devices.isEmpty { MachinesNote(list == nil ? "Not read from this server." : "No paired devices.") }
            ForEach(devices) { d in
                VStack(alignment: .leading, spacing: 3) {
                    Text(d.name).font(Theme.text(.subheadline, .semibold)).foregroundStyle(Theme.text)
                    Text(Self.deviceDetail(d, now: now)).font(Theme.text(.footnote)).foregroundStyle(d.status == .needsRepair ? HomeTone.warning : Theme.text2)
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .machinesCard(warn: d.status == .needsRepair)
            }
            if !devices.isEmpty { MachinesNote("Revoke a device from the Mac.") }
        }
    }

    /// "phone · last seen 2h ago · expires in 12 d".
    static func deviceDetail(_ d: Machine, now: Date) -> String {
        guard let info = d.device else { return d.detail }
        var bits = [info.scope == "full" ? "Mac (full)" : "phone"]
        if let seen = info.lastSeenAt {
            bits.append("last seen " + RelativeDateTimeFormatter().localizedString(for: Date(timeIntervalSince1970: seen / 1000), relativeTo: now))
        } else {
            bits.append("never connected")
        }
        let days = Int(((info.expiresAt / 1000 - now.timeIntervalSince1970) / 86_400).rounded(.down))
        bits.append(days < 0 ? "expired" : "expires in \(days) d")
        return bits.joined(separator: " · ")
    }

    // MARK: Cloud

    private func cloudSection(serverName: String, list: MachineList?) -> some View {
        let boxes = list?.machines.filter { $0.kind == .box } ?? []
        return MachinesGroup(title: Self.cloudTitle(list: list, boxes: boxes.count), subtitle: serverName) {
            if boxes.isEmpty { MachinesNote(list == nil ? "Not read from this server." : "No boxes.") }
            ForEach(boxes) { b in
                let orphan = b.box?.orphan == true
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(Self.shortId(b.id)).font(.system(.footnote, design: .monospaced).weight(.medium)).foregroundStyle(Theme.text)
                        Text(b.name).font(Theme.text(.footnote)).foregroundStyle(Theme.text2).lineLimit(1)
                        if orphan { MachinesTag("No Session — safe to delete?", warn: true) }
                    }
                    if let owner = b.owner {
                        Text(owner.headline).font(Theme.text(.footnote, .medium)).foregroundStyle(Theme.text).lineLimit(2)
                        Text(owner.caption()).font(Theme.text(.footnote)).foregroundStyle(Theme.text2).lineLimit(2)
                    }
                    Text(Self.boxDetail(b)).font(Theme.text(.footnote)).foregroundStyle(Theme.text2)
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .machinesCard(warn: orphan)
            }
        }
    }

    /// "Cloud · 3 boxes · $1.20 of $5.00 today (estimated)". The cap applies to the whole Instabox account (decision D5);
    /// Shephrd's own share shows beside it when the provider can split it out.
    static func cloudTitle(list: MachineList?, boxes: Int) -> String {
        var title = "Cloud · " + plural(boxes, "box", "boxes")
        if let spend = list?.spend {
            let spent = spend.instaboxAccountTodayUsd.map { "$" + String(format: "%.2f", $0) }
            let cap = spend.capUsd.map { "$" + String(format: "%.2f", $0) }
            let ours = spend.shephrdBoxesTodayUsd.map { ", Shephrd's boxes $" + String(format: "%.2f", $0) } ?? ""
            switch (spent, cap) {
            case let (s?, c?): title += " · \(s) of \(c) today (estimated\(ours))"
            case let (s?, nil): title += " · \(s) today (estimated\(ours))"
            case let (nil, c?): title += " · cap \(c) a day"
            default: break
            }
        }
        return title
    }

    /// The box's id without the list's `box:` prefix, shortened.
    static func shortId(_ id: String) -> String {
        let raw = id.hasPrefix("box:") ? String(id.dropFirst(4)) : id
        return String(raw.prefix(8))
    }

    /// "running · owned by wA:t2 · est. $0.12/h". The wire has no creation time, so there is no age.
    static func boxDetail(_ b: Machine) -> String {
        var bits = [b.box?.state ?? b.status.rawValue]
        if b.owner == nil, b.box?.worker == true { bits.append("a Session's Worker") }
        if b.owner == nil, b.box?.orphan == true, let ws = b.box?.workspaceName { bits.append("made for \(ws)") }
        if let per = b.cost?.perHourUsd { bits.append("est. $" + String(format: "%.2f", per) + "/h") }
        else if let spent = b.cost?.spentUsd { bits.append("est. $" + String(format: "%.2f", spent)) }
        return bits.joined(separator: " · ")
    }

    // MARK: NoMac

    private func nomacSection(serverName: String, list: MachineList?) -> some View {
        let mac = list?.machines.first { $0.kind == .nomac && $0.nomac?.mac == nil }
        let macs = list?.machines.filter { $0.kind == .nomac && $0.nomac?.mac != nil } ?? []
        return MachinesGroup(title: "NoMac", subtitle: serverName) {
            ForEach(macs) { m in
                VStack(alignment: .leading, spacing: 3) {
                    if let owner = m.owner {
                        Text(owner.headline).font(Theme.text(.footnote, .medium)).foregroundStyle(Theme.text).lineLimit(2)
                        Text(owner.caption(kind: "Mac")).font(Theme.text(.footnote)).foregroundStyle(Theme.text2).lineLimit(2)
                    } else {
                        Text("Session unknown").font(Theme.text(.footnote, .medium)).foregroundStyle(HomeTone.warning)
                    }
                    Text(m.nomac?.mac?.detail(now: now) ?? m.detail).font(Theme.text(.footnote)).foregroundStyle(Theme.text2)
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .machinesCard(warn: m.owner == nil)
            }
            if let mac {
                Text(Self.nomacDetail(mac)).font(Theme.text(.footnote)).foregroundStyle(mac.status == .ok ? Theme.text2 : HomeTone.warning)
                    .padding(14)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .machinesCard(warn: mac.status != .ok)
            } else {
                MachinesNote(list == nil ? "Not read from this server." : "NoMac isn't installed on this server.")
            }
        }
    }

    /// "A Mac is running · $8.23 credit left": whether one is running, and the credit.
    static func nomacDetail(_ m: Machine) -> String {
        guard m.status == .ok, let info = m.nomac else { return m.detail }
        var bits = [info.running ? "A Mac is running" : "No Mac running"]
        if let credit = info.creditUsd { bits.append("$" + String(format: "%.2f", credit) + " credit left") }
        return bits.joined(separator: " · ")
    }

    static func plural(_ n: Int, _ one: String, _ many: String? = nil) -> String {
        "\(n) " + (n == 1 ? one : (many ?? one + "s"))
    }
}

// MARK: - Pieces

private struct MachinesGroup<Content: View>: View {
    var title: String
    var subtitle: String?
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            VStack(alignment: .leading, spacing: 1) {
                // Aqua: a sentence-case ink section head (it was a small uppercase label).
                Text(title).font(Theme.text(.headline, .bold)).tracking(-0.3).foregroundStyle(Theme.text)
                    .accessibilityAddTraits(.isHeader)
                if let subtitle { Text("on \(subtitle)").font(Theme.text(.caption)).foregroundStyle(Theme.text3) }
            }
            content
        }
    }
}

private struct MachinesNote: View {
    var text: String
    init(_ text: String) { self.text = text }
    var body: some View { Text(text).font(Theme.text(.footnote)).foregroundStyle(Theme.text3).motionTransition(Motion.item) }
}

private struct MachinesDot: View {
    var color: Color
    var body: some View { Circle().fill(color).frame(width: 9, height: 9).accessibilityHidden(true) }
}

private struct MachinesTag: View {
    var text: String
    var warn = false
    init(_ text: String, warn: Bool = false) { self.text = text; self.warn = warn }

    var body: some View {
        Text(text).font(Theme.text(.caption2, .semibold))
            .foregroundStyle(warn ? HomeTone.warning : Theme.done)
            .padding(.horizontal, 6).padding(.vertical, 2)
            .background(Capsule().fill((warn ? HomeTone.warning : Theme.done).opacity(0.15)))
    }
}

private extension View {
    /// The row card; a warning row gets an amber edge.
    /// Aqua: a hairline card; a warning row is marked by its amber dot, tag and words, and a thin amber edge.
    func machinesCard(warn: Bool) -> some View {
        card(radius: Theme.Radius.card)
            .overlay(RoundedRectangle(cornerRadius: Theme.Radius.card, style: .continuous).stroke(warn ? HomeTone.warning.opacity(0.55) : .clear, lineWidth: 1))
    }
}

#if DEBUG
/// `-machinesFixture [servers|cloud|nomac]`: the Machines page on made-up servers (one needing a re-pair, one about to
/// expire, one unreachable), boxes with an orphan and NoMac, scrolled to that section. No server, nothing sent.
struct MachinesFixtureScreen: View {
    @State private var store = MobileStore()
    private let now = Date()

    var body: some View {
        let args = ProcessInfo.processInfo.arguments
        let mode = args.firstIndex(of: "-machinesFixture").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } ?? "servers"
        NavigationStack {
            MachinesView(probe: MachinesProbeStore(fixtureRows: Self.rows(now: now)), scrollTo: mode == "servers" ? nil : mode, now: now)
        }
        .environment(store)
        .task { store.seedMachinesFixture(activeId: "fx-studio") }
    }

    static func rows(now: Date) -> [ServerProbeRow] {
        let t = now.timeIntervalSince1970
        func ms(_ days: Double) -> Double { (t + days * 86_400) * 1000 }
        let list = try? JSONDecoder().decode(MachineList.self, from: Data(json(now: now).utf8))
        let studio = ServerProbe.row(id: "fx-studio", name: "studio", address: "100.64.0.8:4849", expiresAt: ms(21),
                                     outcome: .answered(nil, list), now: now)
        let prod = ServerProbe.row(id: "fx-prod", name: "box-prod", address: "100.101.102.103:4849", expiresAt: ms(-1),
                                   outcome: .failed(URLError(.userAuthenticationRequired), unauthorized: true), now: now)
        let spare = ServerProbe.row(id: "fx-spare", name: "spare", address: "10.0.0.9:4849", expiresAt: ms(2),
                                    outcome: .answered(nil, nil), now: now)
        let gone = ServerProbe.row(id: "fx-gone", name: "lab", address: "10.0.0.14:4849", expiresAt: ms(30),
                                   outcome: .failed(URLError(.timedOut), unauthorized: false), now: now)
        return [studio, prod, spare, gone]
    }

    static func json(now: Date) -> String {
        let t = now.timeIntervalSince1970 * 1000
        return """
        {"serverId": "fx-studio", "serverName": "studio", "generatedAt": \(t),
         "machines": [
          {"id": "fx-studio", "kind": "server", "name": "studio", "status": "ok", "detail": "load 0.4×/core", "sessions": ["wA:t1", "wA:t2", "wA:t3"], "actions": [],
           "server": {"herdrConnected": true, "load": {"level": "ok", "perCore": 0.4, "cores": 10, "manualPause": false}, "disk": {"freeBytes": 128849018880, "totalBytes": 536870912000}, "memory": "normal"}},
          {"id": "device:aa", "kind": "device", "name": "Priya's iPhone", "status": "ok", "detail": "", "sessions": [], "actions": ["revoke"],
           "device": {"scope": "phone", "lastSeenAt": \(t - 120_000), "expiresAt": \(t + 12 * 86_400_000)}},
          {"id": "device:bb", "kind": "device", "name": "MacBook Air", "status": "ok", "detail": "", "sessions": [], "actions": ["revoke"],
           "device": {"scope": "full", "lastSeenAt": \(t - 7_200_000), "expiresAt": \(t + 25 * 86_400_000)}},
          {"id": "box:b1c2d3e4f5", "kind": "box", "name": "shephrd-m5-phone", "status": "ok", "detail": "running · wA:t2", "sessions": [], "actions": [],
           "cost": {"perHourUsd": 0.12, "estimated": true}, "box": {"state": "running", "ownerSessionId": "wA:t2", "orphan": false, "worker": false},
           "owner": {"sessionId": "wA:t2", "workspaceName": "shephrd", "sessionTitle": "Chat bubbles show image thumbnails, not paths", "branch": "feat/chat-bubble-thumbnails", "role": "session", "sessionTodayUsd": 0.36}},
          {"id": "box:9f8e7d6c5b", "kind": "box", "name": "shephrd-old", "status": "paused", "detail": "paused · orphan: no Session owns it", "sessions": [], "actions": [],
           "box": {"state": "paused", "ownerSessionId": null, "orphan": true, "worker": false}},
          {"id": "nomac", "kind": "nomac", "name": "NoMac", "status": "ok", "detail": "", "sessions": [], "actions": [],
           "nomac": {"running": true, "creditUsd": 6.4}}
         ],
         "spend": {"capUsd": 5, "instaboxAccountTodayUsd": 1.2}, "notes": []}
        """
    }
}
#endif
