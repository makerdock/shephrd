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
    /// "Re-pair phones" for the shown server: its id, while the QR sheet is open.
    @State private var repairPhonesOn: String?
    /// A box stop / delete, or NoMac's Stop, waiting for the first confirm (the server may still refuse and ask again).
    @State private var confirming: Confirm?
    /// Off-screen renders draw plain stacks (no ScrollView, Menu or `.task`).
    private let snapshot: Bool
    private let now: Date

    struct Confirm: Identifiable {
        var machine: Machine
        var action: MachineAction
        var id: String { "\(machine.id):\(action.rawValue)" }
    }

    /// Where today's spend stands against the daily cap (80% warns, the cap is at 100%).
    enum CapLevel: Equatable { case ok, warn, over }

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
        .confirmationDialog(Self.confirmTitle(confirming), isPresented: Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } }), presenting: confirming) { c in
            Button(Self.confirmButton(c), role: .destructive) { run(c.machine, c.action) }
            Button("Cancel", role: .cancel) {}
        } message: { c in
            Text(Self.confirmMessage(c))
        }
        .confirmationDialog(machines.prompt.map { "\($0.action == .delete ? "Delete" : "Stop") \($0.name) anyway?" } ?? "",
                            isPresented: Binding(get: { machines.prompt != nil }, set: { if !$0 { machines.prompt = nil } }), presenting: machines.prompt) { p in
            Button(p.action == .delete ? "Delete anyway" : "Stop anyway", role: .destructive) { force(p) }
            Button("Cancel", role: .cancel) {}
        } message: { p in
            Text(Self.refusalMessage(p))
        }
        .sheet(isPresented: $showPair) { PairServerSheet(replacing: repairing) }
        .sheet(isPresented: Binding(get: { repairPhonesOn != nil }, set: { if !$0 { repairPhonesOn = nil } })) {
            if let id = repairPhonesOn {
                RepairPhonesSheet(serverName: machines.active?.name ?? store.serverName,
                                  start: { try await machines.startPhonePairing(on: id) }, onClose: { repairPhonesOn = nil })
            }
        }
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
                    if d.status == .needsRepair, d.device?.scope != "full", d.actions.contains(.revoke) {
                        Button("Re-pair phones") { repairPhonesOn = machines.activeId }
                    }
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
        if d.status == .needsRepair, d.detail.contains("address changed") { return d.detail }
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
        let level = Self.capLevel(list: list)
        return MachinesSection(title: Self.instaboxTitle(list: list, boxes: boxes.count), subtitle: serverName, tone: level == .ok ? nil : Theme.warning, tag: Self.capTag(level)) {
            if boxes.isEmpty {
                Text(list == nil ? "Not read from this server." : "No boxes.").font(Theme.font(12.5)).foregroundStyle(Theme.text)
            }
            ForEach(boxes) { b in
                MachinesRow(warn: b.box?.orphan == true) {
                    VStack(alignment: .leading, spacing: 3) {
                        ownerLines(b.owner, kind: "box", orphan: b.box?.orphan == true, workspaceName: b.box?.workspaceName, workerWithoutOwner: b.box?.worker == true)
                        HStack(spacing: 6) {
                            Text(Self.shortId(b.id)).font(.system(size: 12, weight: .medium, design: .monospaced)).foregroundStyle(Theme.text)
                            Text(b.name).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1)
                        }
                        Text(Self.boxDetail(b)).font(Theme.font(12)).foregroundStyle(Theme.text)
                        if let why = b.box?.ownerSessionId.flatMap({ store.orchestrator($0) })?.execution?.whyLine { Text(why).font(Theme.font(11.5)).foregroundStyle(Theme.textFaint) }
                    }
                    .contentShape(Rectangle())
                    .onTapGesture { if let id = b.owner?.sessionId ?? b.box?.ownerSessionId { store.openSession(id) } }
                } actions: {
                    if let owner = b.owner?.sessionId ?? b.box?.ownerSessionId { Button("Open Session") { store.openSession(owner) } }
                    if b.actions.contains(.resume) { Button("Resume") { run(b, .resume) } }
                    if b.actions.contains(.stop) { Button("Stop") { confirming = Confirm(machine: b, action: .stop) } }
                    if b.actions.contains(.delete) { Button("Delete…", role: .destructive) { confirming = Confirm(machine: b, action: .delete) } }
                }
                .disabled(machines.busy.contains(b.id))
            }
            if let error = machines.actionError { Text(error).font(Theme.font(12)).foregroundStyle(Theme.destructive) }
        }
    }

    /// Who uses it, in words: the Workspace and Session title, then role · branch · the Session's cost today. A box nobody
    /// owns says so, and says it can probably go; a Mac nobody recorded says "unknown" rather than guess.
    @ViewBuilder
    private func ownerLines(_ owner: MachineOwner?, kind: String, orphan: Bool = false, workspaceName: String? = nil, workerWithoutOwner: Bool = false) -> some View {
        if let owner {
            Text(owner.headline).font(Theme.font(13, .medium)).foregroundStyle(Theme.textStrong).lineLimit(2)
            Text(owner.caption(kind: kind)).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.middle)
        } else if orphan {
            HStack(spacing: 6) {
                MachinesTag("No Session — safe to delete?", warn: true)
                if let workspaceName { Text("made for \(workspaceName)").font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1) }
            }
        } else if workerWithoutOwner {
            Text("A Worker's box (its Session isn't listed)").font(Theme.font(12.5, .medium)).foregroundStyle(Theme.textStrong)
        } else {
            Text("Session unknown").font(Theme.font(13, .medium)).foregroundStyle(Theme.warning)
        }
    }

    /// The account's spend against the daily cap (decision D5: the cap stays on the account total).
    static func capLevel(list: MachineList?) -> CapLevel {
        guard let spend = list?.spend, let spent = spend.instaboxAccountTodayUsd, let cap = spend.capUsd, cap > 0 else { return .ok }
        return spent >= cap ? .over : spent >= cap * 0.8 ? .warn : .ok
    }

    static func capTag(_ level: CapLevel) -> String? {
        switch level {
        case .ok: nil
        case .warn: "80% of the daily cap"
        case .over: "at the daily cap"
        }
    }

    // MARK: Confirm text

    static func confirmTitle(_ c: Confirm?) -> String {
        guard let c else { return "" }
        switch (c.machine.kind, c.action) {
        case (.nomac, _): return "Stop the NoMac Mac?"
        case (_, .delete): return "Delete \(c.machine.name)?"
        default: return "Stop \(c.machine.name)?"
        }
    }

    static func confirmButton(_ c: Confirm) -> String {
        c.machine.kind == .nomac ? "Stop the Mac" : c.action == .delete ? "Delete box" : "Stop box"
    }

    /// Names the box and its Session, and says what would be lost; the server checks and says exactly what it found.
    static func confirmMessage(_ c: Confirm) -> String {
        if c.machine.kind == .nomac { return "Billing stops. Anything running on the Mac, such as a build or a simulator, ends." }
        let who = c.machine.owner.map { "It runs \($0.headline)\($0.role == .worker ? " (a Worker)" : "")." }
            ?? c.machine.box?.ownerSessionId.map { "It runs Session \($0)." }
            ?? (c.machine.box?.worker == true ? "It is a Session's Worker." : "No Session owns it.")
        let loss = c.action == .delete
            ? "Deleting it loses its disk, including anything not pushed to GitHub."
            : "Stopping it ends the agent running in it (its disk stays)."
        return "\(who) \(loss) Shephrd checks for unpushed work first and tells you what it finds."
    }

    static func refusalMessage(_ p: BoxActionPrompt) -> String {
        let who = p.session.map { " (Session \($0))" } ?? ""
        let what = p.lost.isEmpty ? p.message : p.lost.joined(separator: ", ")
        return "\(p.name)\(who) has: \(what). \(p.action == .delete ? "Deleting" : "Stopping") it anyway can lose that work."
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

    /// "running · est. $0.12/h": the box's own state and cost (the owner has its own lines above).
    static func boxDetail(_ b: Machine) -> String {
        var bits = [b.box?.state ?? b.status.rawValue]
        if let per = b.cost?.perHourUsd { bits.append("est. $" + String(format: "%.2f", per) + "/h") }
        else if let spent = b.cost?.spentUsd { bits.append("est. $" + String(format: "%.2f", spent)) }
        return bits.joined(separator: " · ")
    }

    // MARK: NoMac

    private func nomacSection(serverName: String, list: MachineList?) -> some View {
        let mac = list?.machines.first { $0.kind == .nomac && $0.nomac?.mac == nil }
        let macs = list?.machines.filter { $0.kind == .nomac && $0.nomac?.mac != nil } ?? []
        return MachinesSection(title: "NoMac", subtitle: serverName) {
            if let mac {
                let over = Self.nomacOverCap(mac)
                MachinesRow(warn: mac.status != .ok || over) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(mac.detail).font(Theme.font(12.5)).foregroundStyle(mac.status == .ok && !over ? Theme.text : Theme.warning)
                        if over { Text("At today's NoMac cap: new boxes don't get NoMac until tomorrow (UTC).").font(Theme.font(12)).foregroundStyle(Theme.warning) }
                    }
                } actions: {
                    if mac.actions.contains(.stop) { Button("Stop", role: .destructive) { confirming = Confirm(machine: mac, action: .stop) } }
                }
                .disabled(machines.busy.contains("nomac"))
                ForEach(macs) { m in
                    MachinesRow(warn: m.owner == nil) {
                        VStack(alignment: .leading, spacing: 3) {
                            ownerLines(m.owner, kind: "Mac")
                            Text(m.nomac?.mac?.detail(now: now) ?? m.detail).font(Theme.font(12)).foregroundStyle(Theme.text)
                            if m.owner == nil { Text("Nobody recorded who ran nomac start (started by hand, or elsewhere).").font(Theme.font(11.5)).foregroundStyle(Theme.textFaint) }
                        }
                        .contentShape(Rectangle())
                        .onTapGesture { if let id = m.owner?.sessionId { store.openSession(id) } }
                    } actions: {
                        if let owner = m.owner?.sessionId { Button("Open Session") { store.openSession(owner) } }
                    }
                }
            } else {
                Text(list == nil ? "Not read from this server." : "NoMac isn't installed on this server.")
                    .font(Theme.font(12.5)).foregroundStyle(Theme.text)
            }
        }
    }

    static func nomacOverCap(_ m: Machine) -> Bool {
        guard let cap = m.nomac?.capUsd, let spent = m.nomac?.spentTodayUsd else { return false }
        return spent >= cap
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

    private func run(_ m: Machine, _ action: MachineAction) {
        let server = machines.activeId
        if m.kind == .nomac { Task { await machines.stopNomac(on: server) } }
        else { Task { await machines.boxAction(m, action, on: server) } }
    }

    private func force(_ p: BoxActionPrompt) {
        let server = machines.activeId
        guard let m = machines.activeList?.machines.first(where: { $0.id == p.machineId }) else { return }
        Task { await machines.boxAction(m, p.action, force: true, on: server) }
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
    /// The heading's warning tone (Instabox at 80% of its daily cap), and the tag beside it.
    var tone: Color?
    var tag: String?
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text(title).font(Theme.font(13, .semibold)).foregroundStyle(tone ?? Theme.textStrong)
                if let tag { MachinesTag(tag, warn: true) }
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
            detail.frame(maxWidth: .infinity, alignment: .leading)
            actions.buttonStyle(.bordered).controlSize(.small).fixedSize()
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
