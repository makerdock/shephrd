import SwiftUI

/// The Machines page (the sidebar header's server name, ⌘⇧M): the starting place for machine management. Servers this Mac holds,
/// then, for the server this window shows (named in every heading), its paired devices, Instabox boxes and NoMac, and a
/// footer to add one. Data and polling are `MachinesStore`'s; the page polls only while it is on screen. The Settings
/// sheets (Phone, Instabox, Setup) stay the detail views behind these rows. Costs are estimates and say so.
///
/// Aqua redesign (`design/redesign/mock/app-machines.html`): the huge "Machines" title with a status sentence and the
/// "Pair a server" capsule, then hairline sections in two columns when the page is wide (Servers, Paired devices and
/// NoMac on the left; Instabox, with the large spend figure and its segmented meter, on the right). Status is a small
/// dot plus words. A row that needs you gets the aqua dot and its one action is the aqua button; destructive actions
/// are quiet text. Rows enter, leave and reorder through `Motion`; the spend figure rolls (`numericText`).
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
    /// The folded "Lapsed (n)" group under Paired devices.
    @State private var showLapsed = false
    /// Past the first `lapsedPreview` rows of the expanded group.
    @State private var showAllLapsed = false
    static let lapsedPreview = 5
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
        .background(Theme.page)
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
                    Button("Done") { sheet = nil }.keyboardShortcut(.defaultAction).buttonStyle(FolioButtonStyle(kind: .ink))
                }
                .padding([.top, .horizontal], 14)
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
        // (Was one 760 pt column of filled cards; now the mock's page: a head, then two columns when there is room.)
        return VStack(alignment: .leading, spacing: 0) {
            head(list: list)
            ViewThatFits(in: .horizontal) {
                // `idealWidth` is what `ViewThatFits` measures: two columns from 980 pt of page, one below that.
                HStack(alignment: .top, spacing: 48) {
                    VStack(alignment: .leading, spacing: 34) {
                        serversSection
                        devicesSection(serverName: serverName, list: list)
                        nomacSection(serverName: serverName, list: list)
                    }
                    .frame(minWidth: 0, maxWidth: .infinity, alignment: .topLeading)
                    VStack(alignment: .leading, spacing: 34) {
                        instaboxSection(serverName: serverName, list: list)
                    }
                    .frame(minWidth: 0, maxWidth: .infinity, alignment: .topLeading)
                }
                .frame(minWidth: 900, idealWidth: 900, maxWidth: .infinity, alignment: .topLeading)
                VStack(alignment: .leading, spacing: 34) {
                    serversSection
                    devicesSection(serverName: serverName, list: list)
                    instaboxSection(serverName: serverName, list: list)
                    nomacSection(serverName: serverName, list: list)
                }
            }
            footer.padding(.top, 26)
        }
        .padding(.horizontal, 40)
        .padding(.bottom, 32)
        .frame(maxWidth: 1240, alignment: .leading)
        .frame(maxWidth: .infinity, alignment: .leading)
        // Rows and whole sections arriving, leaving and changing order as the servers answer.
        .motion(Motion.standard, value: machines.rows.map(\.id))
        .motion(Motion.standard, value: list?.machines.map(\.id))
        .motion(Motion.standard, value: machines.busy)
    }

    // MARK: Head

    /// "Machines", "2 servers, 3 paired devices, 3 cloud boxes. 1 needs you.", and "Pair a server".
    private func head(list: MachineList?) -> some View {
        let needs = Self.needsYou(rows: machines.rows, list: list, now: now)
        return FolioHead(title: "Machines") {
            (FolioSentence.strong(Self.summary(rows: machines.rows, list: list, now: now))
                + (needs > 0 ? FolioSentence.need("  \(needs) need\(needs == 1 ? "s" : "") you.") : Text("")))
                .lineLimit(2)
                .contentTransition(.numericText())
                .motion(Motion.standard, value: needs)
        } action: {
            Button("Pair a server") { repairing = nil; showPair = true }
                .buttonStyle(FolioButtonStyle())
                .help("Pair this Mac with another Shephrd server")
        }
        .padding(.top, 34)
        .padding(.bottom, 22)
    }

    /// "2 servers, 3 paired devices, 12 lapsed, 3 cloud boxes." (devices and boxes of the server this window shows; a
    /// lapsed device is counted apart, never as paired).
    static func summary(rows: [MachineServerRow], list: MachineList?, now: Date = Date()) -> String {
        var bits = [Fmt.plural(rows.count, "server")]
        if let list {
            let devices = list.machines.filter { $0.kind == .device }
            let lapsed = devices.filter { isLapsed($0, now: now) }.count
            bits.append(Fmt.plural(devices.count - lapsed, "paired device"))
            if lapsed > 0 { bits.append("\(lapsed) lapsed") }
            bits.append(Fmt.plural(list.machines.filter { $0.kind == .box }.count, "cloud box", "cloud boxes"))
        }
        return bits.joined(separator: ", ") + "."
    }

    /// What waits on you here: a server that can't be reached or must be paired again, a device that must be.
    /// A device that lapsed after 90 idle days is tucked away and never counts: nobody is waiting on it.
    static func needsYou(rows: [MachineServerRow], list: MachineList?, now: Date = Date()) -> Int {
        rows.filter { !$0.isReachable || $0.needsRepair }.count
            + (list?.machines.filter { $0.kind == .device && $0.status == .needsRepair && !isLapsed($0, now: now) }.count ?? 0)
    }

    /// A device the server let lapse (unused for 90 days): its `expiresAt` is the server's, read fresh with the list.
    static func isLapsed(_ d: Machine, now: Date) -> Bool {
        guard let info = d.device else { return false }
        // The server's own verdict first (no clock skew); an older server only sends `expiresAt`.
        return info.lapsed ?? (info.expiresAt <= now.timeIntervalSince1970 * 1000)
    }

    // MARK: Servers

    private var serversSection: some View {
        MachinesSection(title: "Servers", count: machines.rows.isEmpty ? nil : machines.rows.count) {
            if store.connections.includesThisMac == false {
                MachinesNote("This Mac: client only, no local server")
            }
            if machines.rows.isEmpty {
                if machines.loaded { MachinesNote("No servers.") } else {
                    // Still reading: skeleton rows, with the words for VoiceOver.
                    FolioSkeleton(lines: 2).padding(.vertical, 14)
                        .accessibilityElement().accessibilityLabel("Reading servers…")
                        .motionTransition(Motion.item)
                }
            }
            ForEach(machines.rows) { row in serverRow(row).motionTransition(Motion.item) }
        }
    }

    private func serverRow(_ row: MachineServerRow) -> some View {
        let isActive = row.id == machines.activeId
        // Needs you: it can't be reached, or its pairing lapsed or was revoked.
        let needs = !row.isReachable || row.needsRepair
        return MachinesRow(dot: needs ? .need : .ok) {
            VStack(alignment: .leading, spacing: 2) {
                Text(row.name).font(Theme.font(14, .semibold)).tracking(-0.14).foregroundStyle(Theme.textStrong).lineLimit(1)
                Text(Self.serverDetail(row, now: now)).font(Theme.font(12)).foregroundStyle(Theme.text)
                    .lineLimit(2).fixedSize(horizontal: false, vertical: true)
                if isActive, let m = machines.activeList?.machines.first(where: { $0.kind == .server }) { MachineCapChips(machine: m) }
            }
        } actions: {
            if isActive { MachinesTag("This window").help("Active in this window") }
            if row.needsRepair, row.isRemote {
                Button("Re-pair…") { repairing = store.connections.connection(row.id); showPair = true }
                    .buttonStyle(FolioButtonStyle(kind: .need))
            }
            if !isActive { Button("Open") { open(row.id) } }
            else if !row.isReachable { Button("Reconnect") { reconnect(row.id) }.buttonStyle(FolioButtonStyle(kind: .need)) }
        }
    }

    /// "host:port · load ok · 3 agents", or the reason when it can't be read.
    static func serverDetail(_ row: MachineServerRow, now: Date = Date()) -> String {
        if let reason = row.reason { return "\(row.address) · \(reason)" }
        var bits = [row.address]
        if let load = row.load, load != .unknown { bits.append("load \(load.rawValue)") }
        if let agents = row.agents { bits.append(Fmt.plural(agents, "agent")) }
        return bits.joined(separator: " · ")
    }

    // MARK: Devices

    private func devicesSection(serverName: String, list: MachineList?) -> some View {
        let devices = list?.machines.filter { $0.kind == .device } ?? []
        let live = devices.filter { !Self.isLapsed($0, now: now) }
        let lapsed = devices.filter { Self.isLapsed($0, now: now) }
        // (The heading was "Paired devices (server)"; the server is now the quiet note beside it.)
        return MachinesSection(title: "Paired devices", subtitle: serverName) {
            if devices.isEmpty {
                MachinesNote(list == nil ? "Not read from this server." : "No paired devices.")
            }
            ForEach(live) { d in deviceRow(d, lapsed: false) }
            if !lapsed.isEmpty {
                lapsedGroup(lapsed)
            }
            if let error = machines.revokeError { MachinesNote(error, tone: Theme.destructive) }
        }
    }

    /// Devices the server let lapse (unused for 90 days), folded away: the server deletes them 30 days later.
    @ViewBuilder
    private func lapsedGroup(_ lapsed: [Machine]) -> some View {
        Button {
            showLapsed.toggle()
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold))
                    .rotationEffect(.degrees(showLapsed || snapshot ? 90 : 0))
                Text("Lapsed (\(lapsed.count))").font(Theme.font(12.5, .medium))
                Text("unused for 90 days").font(Theme.font(12))
            }
            .foregroundStyle(Theme.text)
            .padding(.vertical, 10)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Lapsed devices, \(lapsed.count)")
        .accessibilityValue(showLapsed ? "shown" : "hidden")
        if showLapsed || snapshot {
            ForEach(showAllLapsed ? lapsed : Array(lapsed.prefix(Self.lapsedPreview))) { d in deviceRow(d, lapsed: true) }
            if lapsed.count > Self.lapsedPreview {
                Button(showAllLapsed ? "Show fewer" : "Show all (\(lapsed.count))") { showAllLapsed.toggle() }
                    .buttonStyle(FolioButtonStyle(kind: .ghost))
                    .padding(.vertical, 8)
            }
        }
    }

    private func deviceRow(_ d: Machine, lapsed: Bool) -> some View {
        MachinesRow(dot: lapsed ? .off : d.status == .needsRepair ? .need : .ok) {
            FolioRowText(title: d.name, detail: Self.deviceDetail(d, now: now))
        } actions: {
            if lapsed {
                // One tap to a new code, for a phone; a Mac re-pairs from its own side ("Pair a server").
                if d.device?.scope != "full" {
                    Button("Re-pair phone") { repairPhonesOn = machines.activeId }
                        .buttonStyle(FolioButtonStyle())
                }
                if d.actions.contains(.revoke) {
                    Button("Remove", role: .destructive) { revoke(d) }.buttonStyle(FolioButtonStyle(kind: .ghost))
                }
            } else {
                if d.status == .needsRepair, d.device?.scope != "full", d.actions.contains(.revoke) {
                    Button("Re-pair phones") { repairPhonesOn = machines.activeId }
                        .buttonStyle(FolioButtonStyle(kind: .need))
                }
                if d.actions.contains(.revoke) {
                    // Quiet text: it is destructive. No "…": it revokes at once, as before.
                    Button("Revoke", role: .destructive) { revoke(d) }.buttonStyle(FolioButtonStyle(kind: .ghost))
                }
            }
        }
        .motionTransition(Motion.item)
    }

    /// "phone · last seen 2h ago"; a lapsed device says so, in the server's words.
    static func deviceDetail(_ d: Machine, now: Date = Date()) -> String {
        guard let info = d.device else { return d.detail }
        if d.status == .needsRepair, d.detail.contains("address changed") { return d.detail }
        var bits = [info.scope == "full" ? "Mac (full)" : "phone"]
        if let seen = info.lastSeenAt {
            bits.append("last seen " + RelativeDateTimeFormatter().localizedString(for: Date(timeIntervalSince1970: seen / 1000), relativeTo: now))
        } else {
            bits.append("never connected")
        }
        if isLapsed(d, now: now) { bits.append("lapsed") }
        return bits.joined(separator: " · ")
    }

    // MARK: Instabox

    private func instaboxSection(serverName: String, list: MachineList?) -> some View {
        let boxes = list?.machines.filter { $0.kind == .box } ?? []
        let level = Self.capLevel(list: list)
        // (The heading carried the whole spend sentence, `instaboxTitle`; that is now the spend block under it, and the
        // sentence stays as the block's VoiceOver label.)
        return MachinesSection(title: "Instabox", subtitle: serverName, tone: level == .over ? Theme.destructive : Theme.warning, tag: Self.capTag(level), note: "cloud boxes", end: list?.spend == nil ? nil : "estimated cost") {
            if let spend = list?.spend {
                MachinesSpend(spend: spend, level: level)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(Self.instaboxTitle(list: list, boxes: boxes.count) + (Self.capTag(level).map { ", \($0)" } ?? ""))
                    .motionTransition(Motion.item)
            }
            if boxes.isEmpty {
                MachinesNote(list == nil ? "Not read from this server." : "No boxes.")
            }
            ForEach(boxes) { b in
                // An orphan is the dashed dot (nothing runs for anyone); a paused box is dim; a running one is ink.
                MachinesRow(dot: b.box?.orphan == true ? .off : b.status == .ok ? .ok : .idle) {
                    VStack(alignment: .leading, spacing: 2) {
                        ownerLines(b.owner, kind: "box", orphan: b.box?.orphan == true, workspaceName: b.box?.workspaceName, workerWithoutOwner: b.box?.worker == true)
                        HStack(spacing: 6) {
                            Text(Self.shortId(b.id)).font(Theme.mono(12, .medium)).foregroundStyle(Theme.text)
                            Text(b.name).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1)
                        }
                        Text(Self.boxDetail(b)).font(Theme.font(12)).foregroundStyle(Theme.text)
                        MachineCapChips(machine: b)
                        if let why = b.box?.ownerSessionId.flatMap({ store.orchestrator($0) })?.execution?.whyLine { Text(why).font(Theme.font(12)).foregroundStyle(Theme.textFaint) }
                    }
                    .contentShape(Rectangle())
                    .onTapGesture { if let id = b.owner?.sessionId ?? b.box?.ownerSessionId { store.openSession(id) } }
                } actions: {
                    if machines.busy.contains(b.id) { Spinner(size: 12).motionTransition(Motion.item) }
                    if let owner = b.owner?.sessionId ?? b.box?.ownerSessionId { Button("Open Session") { store.openSession(owner) } }
                    if b.actions.contains(.resume) { Button("Resume") { run(b, .resume) } }
                    // Both ask first (the confirm below), hence the "…"; quiet text, as destructive actions are.
                    if b.actions.contains(.stop) { Button("Stop…") { confirming = Confirm(machine: b, action: .stop) }.buttonStyle(FolioButtonStyle(kind: .ghost)) }
                    if b.actions.contains(.delete) { Button("Delete…", role: .destructive) { confirming = Confirm(machine: b, action: .delete) }.buttonStyle(FolioButtonStyle(kind: .ghost)) }
                }
                .disabled(machines.busy.contains(b.id))
                .motionTransition(Motion.item)
            }
            if let error = machines.actionError { MachinesNote(error, tone: Theme.destructive) }
            if !boxes.isEmpty { MachinesNote("Stopping or deleting a box asks first and names any unpushed work.") }
        }
    }

    /// Who uses it, in words: the Workspace and Session title, then role · branch · the Session's cost today. A box nobody
    /// owns says so, and says it can probably go; a Mac nobody recorded says "unknown" rather than guess.
    @ViewBuilder
    private func ownerLines(_ owner: MachineOwner?, kind: String, orphan: Bool = false, workspaceName: String? = nil, workerWithoutOwner: Bool = false) -> some View {
        if let owner {
            Text(owner.headline).font(Theme.font(14, .semibold)).tracking(-0.14).foregroundStyle(Theme.textStrong).lineLimit(2)
            Text(owner.caption(kind: kind)).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.middle)
        } else if orphan {
            HStack(spacing: 6) {
                MachinesTag("No Session — safe to delete?", warn: true)
                if let workspaceName { Text("made for \(workspaceName)").font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1) }
            }
        } else if workerWithoutOwner {
            Text("A Worker's box (its Session isn't listed)").font(Theme.font(14, .semibold)).tracking(-0.14).foregroundStyle(Theme.textStrong)
        } else {
            Text("Session unknown").font(Theme.font(14, .semibold)).tracking(-0.14).foregroundStyle(Theme.warning)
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
        // Written as plain statements with named types: as one `??` chain of interpolated strings, the release
        // runner's compiler gave up ("unable to type-check this expression in reasonable time", v0.3.0's first build).
        let who: String
        if let owner = c.machine.owner {
            let worker: String = owner.role == .worker ? " (a Worker)" : ""
            who = "It runs " + owner.headline + worker + "."
        } else if let session = c.machine.box?.ownerSessionId {
            who = "It runs Session " + session + "."
        } else if c.machine.box?.worker == true {
            who = "It is a Session's Worker."
        } else {
            who = "No Session owns it."
        }
        let loss: String
        if c.action == .delete {
            loss = "Deleting it loses its disk, including anything not pushed to GitHub."
        } else {
            loss = "Stopping it ends the agent running in it (its disk stays)."
        }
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
        return MachinesSection(title: "NoMac", subtitle: serverName, note: "cloud Mac for builds") {
            if let mac {
                let over = Self.nomacOverCap(mac)
                let off = mac.status != .ok || over
                MachinesRow(dot: mac.nomac?.running == true ? .ok : .idle, tone: off ? Theme.warning : nil) {
                    // The server's sentence leads with the state ("A Mac is running · $6.40 credit left · …"): that part
                    // is the row's name, the rest its quiet line.
                    let parts = mac.detail.components(separatedBy: " · ")
                    VStack(alignment: .leading, spacing: 2) {
                        Text(parts.first ?? mac.detail)
                            .font(Theme.font(14, .semibold)).tracking(-0.14).foregroundStyle(Theme.textStrong)
                            .fixedSize(horizontal: false, vertical: true)
                        if parts.count > 1 {
                            Text(parts.dropFirst().joined(separator: " · ")).font(Theme.font(12)).foregroundStyle(off ? Theme.warning : Theme.text)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        MachineCapChips(machine: mac)
                        if over { Text("At today's NoMac cap: new boxes don't get NoMac until tomorrow (UTC).").font(Theme.font(12)).foregroundStyle(Theme.warning).fixedSize(horizontal: false, vertical: true) }
                    }
                } actions: {
                    if machines.busy.contains("nomac") { Spinner(size: 12).motionTransition(Motion.item) }
                    // Asks first (the confirm below), hence the "…".
                    if mac.actions.contains(.stop) { Button("Stop…", role: .destructive) { confirming = Confirm(machine: mac, action: .stop) }.buttonStyle(FolioButtonStyle(kind: .ghost)) }
                }
                .disabled(machines.busy.contains("nomac"))
                ForEach(macs) { m in
                    MachinesRow(dot: .ok, tone: m.owner == nil ? Theme.warning : nil) {
                        VStack(alignment: .leading, spacing: 2) {
                            ownerLines(m.owner, kind: "Mac")
                            Text(m.nomac?.mac?.detail(now: now) ?? m.detail).font(Theme.font(12)).foregroundStyle(Theme.text)
                            if m.owner == nil { Text("Nobody recorded who ran nomac start (started by hand, or elsewhere).").font(Theme.font(12)).foregroundStyle(Theme.textFaint).fixedSize(horizontal: false, vertical: true) }
                        }
                        .contentShape(Rectangle())
                        .onTapGesture { if let id = m.owner?.sessionId { store.openSession(id) } }
                    } actions: {
                        if let owner = m.owner?.sessionId { Button("Open Session") { store.openSession(owner) } }
                    }
                    .motionTransition(Motion.item)
                }
            } else {
                MachinesNote(list == nil ? "Not read from this server." : "NoMac isn't installed on this server.")
            }
        }
    }

    static func nomacOverCap(_ m: Machine) -> Bool {
        guard let cap = m.nomac?.capUsd, let spent = m.nomac?.spentTodayUsd else { return false }
        return spent >= cap
    }

    // MARK: Footer

    private var footer: some View {
        // (Were blue links; now outlined capsules. "Pair a server" is also the head's button.)
        HStack(spacing: 8) {
            Text("Add").font(Theme.font(13, .medium)).foregroundStyle(Theme.text).padding(.trailing, 4)
            Button("Pair a server…") { repairing = nil; showPair = true }
            Button("Sign in to Instabox…") { sheet = .instabox }
            Button("Sign in to NoMac…") { sheet = .nomac }
        }
        .buttonStyle(FolioButtonStyle())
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

/// A section of the page: its name over a 1.5 pt ink rule (`FolioSectionHead`), then its rows.
/// `subtitle` is the server it belongs to ("on studio"); `note` what it is ("cloud boxes"); `end` a word at the far end.
struct MachinesSection<Content: View>: View {
    var title: String
    var subtitle: String?
    /// The heading's warning tone (Instabox at 80% of its daily cap), and the tag beside it.
    var tone: Color?
    var tag: String?
    /// How many rows, beside the name ("Servers 2").
    var count: Int?
    var note: String?
    var end: String?
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            FolioSectionHead(title: title, note: headNote) {
                if let tag { FolioTag(tag, tone: tone ?? Theme.warning).motionTransition(Motion.item) }
                if let end { Text(end).font(Theme.font(13, .medium)).foregroundStyle(Theme.text) }
            }
            content
        }
    }

    private var headNote: String? {
        let bits = [count.map(String.init), note, subtitle.map { "on \($0)" }].compactMap { $0 }
        return bits.isEmpty ? nil : bits.joined(separator: " · ")
    }
}

/// One machine: a status dot, what it is, and its buttons (outlined capsules unless a button says otherwise), over a
/// hairline. `warn` is kept for callers that only know "something is off": it draws the aqua dot.
struct MachinesRow<Detail: View, Actions: View>: View {
    var warn = false
    var dot: FolioDot.Kind = .ok
    /// A status colour for the dot (a warning), in place of ink.
    var tone: Color?
    @ViewBuilder var detail: Detail
    @ViewBuilder var actions: Actions

    var body: some View {
        FolioRow {
            FolioDot(kind: warn ? .need : dot, tone: tone)
        } detail: {
            detail
        } end: {
            actions
        }
    }
}

/// The capability chips under a row (`Machine.capChips`): os/arch, Xcode, Simulator, NoMac, logins, slots, load, $/h.
struct MachineCapChips: View {
    var machine: Machine

    var body: some View {
        let chips = machine.capChips
        if !chips.isEmpty {
            HStack(spacing: 4) {
                ForEach(chips, id: \.self) { chip in
                    FolioTag(chip, tone: chip == "busy" ? Theme.warning : chip == "overloaded" ? Theme.destructive : nil)
                }
            }
            .padding(.top, 2)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Capabilities: " + chips.joined(separator: ", "))
        }
    }
}

/// A small label on a row: grey; `warn` writes it in the warning colour (a status colour, used small).
struct MachinesTag: View {
    var text: String
    var warn = false
    init(_ text: String, warn: Bool = false) { self.text = text; self.warn = warn }

    var body: some View {
        FolioTag(text, tone: warn ? Theme.warning : nil)
    }
}

/// A quiet line inside a section: nothing here, not read yet, or an error (`tone`).
struct MachinesNote: View {
    var text: String
    var tone: Color = Theme.text
    init(_ text: String, tone: Color = Theme.text) { self.text = text; self.tone = tone }

    var body: some View {
        Text(text).font(Theme.font(13)).foregroundStyle(tone)
            .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            .padding(.vertical, 14).padding(.horizontal, 2)
            .motionTransition(Motion.item)
    }
}

/// Instabox's spend today: the figure, large, with "of $20 today" and Shephrd's own share beside it, over a ten-segment
/// meter of the daily cap. The meter stays ink (a status colour is never a large fill); the cap warning is the tag in
/// the section's head ("80% of the daily cap"), its words in the warning colour, or the destructive one at the cap.
struct MachinesSpend: View {
    var spend: MachineList.Spend
    var level: MachinesView.CapLevel

    var body: some View {
        let spent = spend.instaboxAccountTodayUsd
        VStack(alignment: .leading, spacing: 14) {
            HStack(alignment: .lastTextBaseline, spacing: 16) {
                Text(spent.map { "$" + String(format: "%.2f", $0) } ?? "—")
                    .font(Theme.font(64, .bold)).tracking(-3.5).monospacedDigit()
                    .foregroundStyle(Theme.textStrong)
                    .lineLimit(1).fixedSize()
                    .padding(.leading, -3)
                    .contentTransition(.numericText())
                    .motion(Motion.standard, value: spent)
                VStack(alignment: .leading, spacing: 2) {
                    Text(spend.capUsd.map { "of $" + String(format: "%.2f", $0) + " today" } ?? "today")
                        .font(Theme.font(14, .semibold)).foregroundStyle(Theme.textStrong)
                    if let ours = spend.shephrdBoxesTodayUsd {
                        Text("$" + String(format: "%.2f", ours) + " from Shephrd's boxes").font(Theme.font(14)).foregroundStyle(Theme.text)
                            .contentTransition(.numericText())
                    }
                }
                .lineLimit(1).fixedSize()
                Spacer(minLength: 0)
            }
            if let spent, let cap = spend.capUsd, cap > 0 {
                FolioMeter(fraction: spent / cap)
            }
        }
        .padding(.top, 18).padding(.bottom, 14).padding(.horizontal, 2)
        .motion(Motion.standard, value: level)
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
