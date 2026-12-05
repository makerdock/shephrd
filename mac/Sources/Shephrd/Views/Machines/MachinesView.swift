import SwiftUI

/// The Machines page (sidebar "Machines", ⌘⇧M): the starting place for machine management. Servers this Mac holds,
/// then, for the server this window shows (named in every heading), its paired devices, Instabox boxes and NoMac, and a
/// footer to add one. Data and polling are `MachinesStore`'s; the page polls only while it is on screen. The Settings
/// sheets (Phone, Instabox, Setup) stay the detail views behind these rows. Costs are estimates and say so.
struct MachinesView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.windowServer) private var windowServer
    @State private var machines: MachinesStore
    @State private var showPair = false
    @State private var repairing: ServerConnection?
    @State private var sheet: Sheet?
    /// Off-screen renders draw plain stacks (no ScrollView, Menu or `.task`).
    private let snapshot: Bool
    private let now: Date

    enum Sheet: String, Identifiable {
        case instabox, nomac
        var id: String { rawValue }
    }

    init(machines: MachinesStore, snapshot: Bool = false, now: Date = Date()) {
        _machines = State(initialValue: machines)
        self.snapshot = snapshot
        self.now = now
    }

    var body: some View {
        let _ = RenderProbe.hit("machinesView")
        Group {
            if snapshot { content } else { ScrollView { content } }
        }
        .frame(maxWidth: .infinity, maxHeight: snapshot ? nil : .infinity, alignment: .top)
        .background(Theme.canvas)
        .task(id: store.serverId) {
            guard !snapshot, !store.demo else { return }
            machines.activeId = store.serverId
            machines.start()
        }
        .onDisappear { if !snapshot { machines.stop() } }
        .sheet(isPresented: $showPair) { PairServerSheet(replacing: repairing) }
        .sheet(item: $sheet) { which in
            VStack(spacing: 0) {
                HStack {
                    Spacer()
                    Button("Done") { sheet = nil }.keyboardShortcut(.defaultAction)
                }
                .padding([.top, .horizontal], 12)
                switch which {
                case .instabox: InstaboxSettingsView()
                case .nomac: SetupSettingsView()
                }
            }
        }
    }

    private var content: some View {
        let active = machines.active
        let serverName = active?.name ?? store.serverName
        let list = machines.activeList
        return VStack(alignment: .leading, spacing: 26) {
            serversSection
            devicesSection(serverName: serverName, list: list)
            instaboxSection(serverName: serverName, list: list)
            nomacSection(serverName: serverName, list: list)
            footer
        }
        .padding(.horizontal, 28)
        .padding(.vertical, 24)
        .frame(maxWidth: 760, alignment: .leading)
        .frame(maxWidth: .infinity, alignment: .center)
    }

    // MARK: Servers

    private var serversSection: some View {
        MachinesSection(title: "Servers") {
            if store.connections.includesThisMac == false {
                Text("This Mac: client only, no local server").font(Theme.font(12.5)).foregroundStyle(Theme.text)
            }
            if machines.rows.isEmpty {
                Text(machines.loaded ? "No servers." : "Reading servers…").font(Theme.font(12.5)).foregroundStyle(Theme.text)
            }
            ForEach(machines.rows) { row in serverRow(row) }
        }
    }

    private func serverRow(_ row: MachineServerRow) -> some View {
        let isActive = row.id == machines.activeId
        return MachinesRow(warn: !row.isReachable || row.expiry != nil) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(row.name).font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong)
                    if isActive { MachinesTag("active in this window") }
                }
                Text(Self.serverDetail(row, now: now)).font(Theme.font(12)).foregroundStyle(row.isReachable ? Theme.text : Theme.warning)
                if let warning = Self.serverWarning(row) {
                    Text(warning).font(Theme.font(12)).foregroundStyle(Theme.warning)
                }
            }
        } actions: {
            if row.needsRepair, row.isRemote {
                Button("Re-pair…") { repairing = store.connections.connection(row.id); showPair = true }
            }
            if !isActive { Button("Open") { open(row.id) } }
            else if !row.isReachable { Button("Reconnect") { reconnect(row.id) } }
        }
    }

    /// "host:port · load ok · 3 agents · paired until Dec 20", or the reason when it can't be read.
    static func serverDetail(_ row: MachineServerRow, now: Date = Date()) -> String {
        if let reason = row.reason { return "\(row.address) · \(reason)" }
        var bits = [row.address]
        if let load = row.load, load != .unknown { bits.append("load \(load.rawValue)") }
        if let agents = row.agents { bits.append(Fmt.plural(agents, "agent")) }
        if let until = row.pairedUntil {
            bits.append("paired until " + Date(timeIntervalSince1970: until / 1000).formatted(.dateTime.month(.abbreviated).day()))
        }
        return bits.joined(separator: " · ")
    }

    /// The M1 expiry warning, when the pairing is about to run out and the server still answers.
    static func serverWarning(_ row: MachineServerRow) -> String? {
        guard row.reason == nil else { return nil }
        return row.expiry?.text
    }

    // MARK: Devices

    private func devicesSection(serverName: String, list: MachineList?) -> some View {
        let devices = list?.machines.filter { $0.kind == .device } ?? []
        return MachinesSection(title: "Paired devices (\(serverName))") {
            if devices.isEmpty {
                Text(list == nil ? "Not read from this server." : "No paired devices.").font(Theme.font(12.5)).foregroundStyle(Theme.text)
            }
            ForEach(devices) { d in
                MachinesRow(warn: d.status == .needsRepair) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(d.name).font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong)
                        Text(Self.deviceDetail(d, now: now)).font(Theme.font(12)).foregroundStyle(Theme.text)
                    }
                } actions: {
                    if d.actions.contains(.revoke) {
                        Button("Revoke", role: .destructive) { revoke(d) }
                    }
                }
            }
            if let error = machines.revokeError { Text(error).font(Theme.font(12)).foregroundStyle(Theme.destructive) }
        }
    }

    /// "phone · seen 2h ago · expires in 12 d".
    static func deviceDetail(_ d: Machine, now: Date = Date()) -> String {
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

    // MARK: Instabox

    private func instaboxSection(serverName: String, list: MachineList?) -> some View {
        let boxes = list?.machines.filter { $0.kind == .box } ?? []
        return MachinesSection(title: Self.instaboxTitle(list: list, boxes: boxes.count), subtitle: serverName) {
            if boxes.isEmpty {
                Text(list == nil ? "Not read from this server." : "No boxes.").font(Theme.font(12.5)).foregroundStyle(Theme.text)
            }
            ForEach(boxes) { b in
                MachinesRow(warn: b.box?.orphan == true) {
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 6) {
                            Text(Self.shortId(b.id)).font(.system(size: 12.5, weight: .medium, design: .monospaced)).foregroundStyle(Theme.textStrong)
                            Text(b.name).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1)
                            if b.box?.orphan == true { MachinesTag("no Session owns it", warn: true) }
                        }
                        Text(Self.boxDetail(b)).font(Theme.font(12)).foregroundStyle(Theme.text)
                    }
                } actions: {
                    if let owner = b.box?.ownerSessionId { Button("Open Session") { store.openSession(owner) } }
                }
            }
        }
    }

    /// "Instabox · $1.20 of $5.00 today (estimated, Shephrd's boxes $0.80) · 3 boxes". The cap applies to the account total
    /// (decision D5); Shephrd's own share shows beside it when the provider can split it out.
    static func instaboxTitle(list: MachineList?, boxes: Int) -> String {
        var title = "Instabox"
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
        return title + " · " + Fmt.plural(boxes, "box", "boxes")
    }

    /// The box's id without the list's `box:` prefix, shortened.
    static func shortId(_ id: String) -> String {
        let raw = id.hasPrefix("box:") ? String(id.dropFirst(4)) : id
        return raw.count > 8 ? String(raw.prefix(8)) : raw
    }

    /// "running · owned by wA:t2 · est. $0.12/h".
    static func boxDetail(_ b: Machine) -> String {
        var bits = [b.box?.state ?? b.status.rawValue]
        if let owner = b.box?.ownerSessionId { bits.append("owned by \(owner)") }
        else if b.box?.worker == true { bits.append("a Session's Worker") }
        if let per = b.cost?.perHourUsd { bits.append("est. $" + String(format: "%.2f", per) + "/h") }
        else if let spent = b.cost?.spentUsd { bits.append("est. $" + String(format: "%.2f", spent)) }
        return bits.joined(separator: " · ")
    }

    // MARK: NoMac

    private func nomacSection(serverName: String, list: MachineList?) -> some View {
        let mac = list?.machines.first { $0.kind == .nomac }
        return MachinesSection(title: "NoMac", subtitle: serverName) {
            if let mac {
                MachinesRow(warn: mac.status != .ok) {
                    Text(mac.detail).font(Theme.font(12.5)).foregroundStyle(mac.status == .ok ? Theme.text : Theme.warning)
                } actions: { EmptyView() }
            } else {
                Text(list == nil ? "Not read from this server." : "NoMac isn't installed on this server.")
                    .font(Theme.font(12.5)).foregroundStyle(Theme.text)
            }
        }
    }

    // MARK: Footer

    private var footer: some View {
        HStack(spacing: 14) {
            Text("+ Add:").font(Theme.font(12.5)).foregroundStyle(Theme.text)
            Button("Pair a server…") { repairing = nil; showPair = true }
            Button("Sign in to Instabox…") { sheet = .instabox }
            Button("Sign in to NoMac…") { sheet = .nomac }
        }
        .buttonStyle(.link)
        .font(Theme.font(12.5))
    }

    // MARK: Actions

    private func open(_ id: String) {
        if let windowServer { windowServer.switchTo(id) } else { store.switchServer(to: id) }
    }

    private func reconnect(_ id: String) {
        store.switchServer(to: id, force: true)
        Task { await machines.refresh() }
    }

    private func revoke(_ d: Machine) {
        let server = machines.activeId
        Task { await machines.revoke(machineId: d.id, on: server) }
    }
}

// MARK: - Pieces

struct MachinesSection<Content: View>: View {
    var title: String
    var subtitle: String?
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text(title).font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
                if let subtitle { Text("on \(subtitle)").font(Theme.font(12)).foregroundStyle(Theme.text) }
            }
            VStack(alignment: .leading, spacing: 6) { content }
        }
    }
}

struct MachinesRow<Detail: View, Actions: View>: View {
    var warn = false
    @ViewBuilder var detail: Detail
    @ViewBuilder var actions: Actions

    var body: some View {
        HStack(alignment: .center, spacing: 10) {
            detail
            Spacer(minLength: 8)
            actions.buttonStyle(.bordered).controlSize(.small)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(RoundedRectangle(cornerRadius: Theme.radiusMd).fill(Theme.ink1))
        .overlay(RoundedRectangle(cornerRadius: Theme.radiusMd).stroke(warn ? Theme.warning.opacity(0.5) : Theme.line, lineWidth: 1))
    }
}

struct MachinesTag: View {
    var text: String
    var warn = false
    init(_ text: String, warn: Bool = false) { self.text = text; self.warn = warn }

    var body: some View {
        Text(text).font(Theme.font(11, .medium))
            .foregroundStyle(warn ? Theme.warning : Theme.ok)
            .padding(.horizontal, 6).padding(.vertical, 2)
            .background(Capsule().fill((warn ? Theme.warning : Theme.ok).opacity(0.14)))
    }
}

/// The main area's Machines page: makes the store for this window's connections once, on first show.
struct MachinesPage: View {
    @Environment(AppStore.self) private var store
    @State private var machines: MachinesStore?

    var body: some View {
        if let machines {
            MachinesView(machines: machines)
        } else {
            Color.clear.onAppear { machines = MachinesStore(connections: store.connections) }
        }
    }
}
