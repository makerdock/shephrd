import SwiftUI

/// The Workspace agent's status row at the end of its chat while a turn runs, with the Mac's words and behaviour
/// (`AgentActivityRow` in mac/…/Views/Chat/ChatView.swift): "Working…" ("Starting…" while it starts), "· N queued" when
/// inputs wait, and Stop, which ends the current turn (`MobileStore.interruptAgent`; a refusal shows where every failed
/// request does, `ConnectionErrorView`). The chat shows the row only while the agent runs, so an idle agent has no Stop.
/// Other chats (a Session, the Supervisor) keep the plain "Working…": the phone can't stop those.
struct AgentActivityRow: View {
    @Environment(MobileStore.self) private var store
    let workspaceId: String
    let state: WorkspaceAgentState
    /// Opens the queue's sheet (`queuedInputsSheet`, on the chat: the lazy stack may drop this row).
    let showQueue: () -> Void
    /// The Stop request is on its way: a second tap would only send it again.
    @State private var stopping = false

    var body: some View {
        let queued = state.queued ?? 0
        HStack(spacing: 8) {
            AppMarkTile(size: 20)
            ProgressView().controlSize(.small)
            Text(state.status == .starting ? "Starting…" : "Working…")
                .font(.footnote).foregroundStyle(Theme.text2).lineLimit(1)
                .contentTransition(.opacity)
            if queued > 0 {
                QueuedCount(count: queued, expandable: !(state.queue ?? []).isEmpty, action: showQueue)
            }
            Button(action: stop) {
                HStack(spacing: 5) {
                    Image(systemName: "stop.fill").font(.system(size: 10))
                    Text("Stop").font(.footnote.weight(.semibold))
                }
                .foregroundStyle(stopping ? Theme.text3 : Theme.text)
                .padding(.horizontal, 13).frame(minHeight: 32)
                .overlay(Capsule().strokeBorder(Theme.line, lineWidth: 1))
                // The capsule is 32pt like the row; what takes the tap is 44.
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .fixedSize()
            .disabled(stopping)
            .accessibilityLabel("Stop the Workspace agent")
            .accessibilityHint("Ends the turn that is running")
        }
    }

    private func stop() {
        stopping = true
        Task {
            await store.interruptAgent(workspaceId)
            stopping = false
        }
    }
}

/// "· 3 queued ›": quiet text that opens the list. A plain count when the server sent none (an older one).
private struct QueuedCount: View {
    let count: Int
    let expandable: Bool
    let action: () -> Void

    var body: some View {
        if expandable {
            Button(action: action) {
                HStack(spacing: 4) {
                    Text("· \(count) queued").font(.footnote).lineLimit(1)
                    Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold))
                }
                .foregroundStyle(Theme.text2)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(count) queued")
            .accessibilityHint("Shows what is queued")
        } else {
            Text("· \(count) queued").font(.footnote).foregroundStyle(Theme.text3).lineLimit(1)
        }
    }
}

/// What the Workspace agent has queued, as the Mac's `QueuedInputsList` (which is built on the Mac's own theme and hover,
/// so it isn't compiled in): the server's order, numbered and none marked as in flight, who sent each and its text (two
/// lines; tap for all of it), and "In this turn" on a message that joined the running turn (`QueuedInput.joined`).
/// Read-only: the agent's inbox can't take an input back. The server lists at most 50, so `total` can be larger.
struct QueuedInputsList: View {
    @Environment(\.dismiss) private var dismiss
    let queue: [QueuedInput]
    let total: Int
    @State private var expanded: Set<String> = []

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(queue.enumerated()), id: \.element.id) { i, item in
                        if i > 0 { Divider().overlay(Theme.line).padding(.leading, 44) }
                        row(item, number: i + 1)
                    }
                }
                .card(radius: Theme.Radius.card)
                if total > queue.count {
                    Text("+\(total - queue.count) more not shown").font(.caption).foregroundStyle(Theme.text3)
                        .padding(.horizontal, 14)
                }
            }
            .padding(Theme.Space.margin)
            .motion(value: queue.map(\.id))
        }
        .background(Theme.sheet)
        .navigationTitle("\(total) queued")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
        }
        // Items leave as turns end: forget the ones that are gone.
        .onChange(of: queue.map(\.id)) { _, ids in expanded.formIntersection(ids) }
    }

    private func row(_ item: QueuedInput, number: Int) -> some View {
        let open = expanded.contains(item.id)
        let joined = item.joined == true
        return Button {
            if open { expanded.remove(item.id) } else { expanded.insert(item.id) }
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Text("\(number)").font(.caption.monospacedDigit()).foregroundStyle(Theme.text3)
                    .frame(width: 20, alignment: .trailing)
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 8) {
                        Text(item.kind.label).font(.caption.weight(.semibold)).foregroundStyle(Theme.text2)
                        if joined {
                            Spacer(minLength: 0)
                            Text("In this turn").font(.caption).foregroundStyle(Theme.text3)
                        }
                    }
                    Text(item.text.isEmpty ? "(empty)" : item.text)
                        .font(.subheadline).foregroundStyle(Theme.text)
                        .lineLimit(open ? nil : 2)
                        .multilineTextAlignment(.leading)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .padding(.horizontal, 14).padding(.vertical, 10)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(joined ? "\(item.kind.label), in this turn: \(item.text)" : "\(item.kind.label): \(item.text)")
    }
}

/// The queue's sheet, live from `MobileStore.agents`; it closes by itself when the queue has drained.
private struct QueuedInputsSheet: ViewModifier {
    @Environment(MobileStore.self) private var store
    let workspaceId: String
    @Binding var isPresented: Bool

    func body(content: Content) -> some View {
        let agent = store.agents[workspaceId]
        let queue = agent?.queue ?? []
        content
            .sheet(isPresented: $isPresented) {
                NavigationStack { QueuedInputsList(queue: queue, total: max(agent?.queued ?? 0, queue.count)) }
                    .presentationBackground(Theme.sheet)
                    .presentationDetents([.medium, .large])
                    .escapeDismisses()
            }
            .onChange(of: queue.isEmpty) { _, empty in if empty { isPresented = false } }
    }
}

extension View {
    /// What `workspaceId`'s agent has queued, in a sheet (`AgentActivityRow`'s "· N queued").
    func queuedInputsSheet(workspaceId: String, isPresented: Binding<Bool>) -> some View {
        modifier(QueuedInputsSheet(workspaceId: workspaceId, isPresented: isPresented))
    }
}

#if DEBUG
/// `-agentActivityFixture [old-server|no-list] -selectedWorkspace fx0`: the real home on `HomeFixtures`' projects with
/// the first one's agent working and four inputs queued, no server. `old-server`: after a Stop a server from before the
/// route refused. `no-list`: a server that sends the count alone.
struct AgentActivityFixtureScreen: View {
    @Environment(MobileStore.self) private var store

    var body: some View {
        // Seeded before the home is built, so it restores `-selectedWorkspace` instead of opening on the Overview.
        if store.state == nil {
            Color.clear.onAppear {
                let args = ProcessInfo.processInfo.arguments
                store.seedFixture(HomeFixtures.state, chats: HomeFixtures.chats)
                store.fixtureAgent(AgentActivityFixtures.agent(list: !args.contains("no-list")))
                if args.contains("old-server") {
                    store.error = MobileStore.stopFailure(LanClient.Failure.http(404, "not available over Wi-Fi"))
                }
            }
        } else {
            ProjectsHome()
        }
    }
}

enum AgentActivityFixtures {
    static func agent(list: Bool) -> WorkspaceAgentState {
        let at = 1_764_000_000_000.0
        let queue = [
            QueuedInput(id: "q1", kind: .message, text: "Use the slimmer chart build, not the full one.", at: at, joined: true),
            QueuedInput(id: "q2", kind: .report, text: "Session \"fix login redirect\" finished its turn: the PR is up with green checks, and it asks whether the old redirect table can go in the same change or should wait for the next release.", at: at + 1000),
            QueuedInput(id: "q3", kind: .reminder, text: "Check the nightly e2e run", at: at + 2000),
            QueuedInput(id: "q4", kind: .supervisor, text: "Summarise what is blocking orbit-web.", at: at + 3000),
        ]
        return WorkspaceAgentState(workspaceId: "fx0", sessionId: nil, status: .working, approval: nil, queued: queue.count,
                                   error: nil, lastActivityAt: at, harness: "eve", queue: list ? queue : nil)
    }
}
#endif
