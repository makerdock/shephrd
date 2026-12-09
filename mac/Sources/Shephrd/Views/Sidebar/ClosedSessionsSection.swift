import SwiftUI

/// The sidebar's "Closed & archived" section, pinned at its bottom above the fleet summary: the selected Workspace's
/// closed Sessions and archived items, collapsed by default. #177 took the Projects list out of the Workspace agent
/// tab's right column, and that list was the only way back to these; live Sessions stay on the tab strip and ⌘K.
/// A row opens the closed Session's read-only transcript (or an archived live one's tab); Reopen / Restore act in place.
struct ClosedSessionsSection: View {
    @Environment(AppStore.self) private var store
    @AppStorage("closedSessionsExpanded") private var expanded = false
    @State private var error: String?

    /// The list's height cap; longer lists scroll inside it so the sidebar above keeps its room.
    private static let rowHeight: CGFloat = 46
    private static let maxRows = 5

    var body: some View {
        if let ws = store.selectedWorkspace {
            let entries = ClosedArchived.entries(in: ws, projects: store.projects(in: ws))
            if !entries.isEmpty {
                let open = expanded
                VStack(alignment: .leading, spacing: 0) {
                    // Aqua redesign (the mock's "Closed and archived   100"): a sidebar row, the count in mono; the
                    // chevron trails the title and the list opens and closes with `Motion.standard`.
                    Button { withAnimation(Motion.standard) { expanded.toggle() } } label: {
                        HStack(spacing: 6) {
                            Text("Closed and archived").font(Theme.font(13)).foregroundStyle(Theme.text).lineLimit(1)
                            Image(systemName: "chevron.right").font(.system(size: 8, weight: .semibold))
                                .foregroundStyle(Theme.icon)
                                .rotationEffect(.degrees(open ? 90 : 0))
                            Spacer()
                            Text("\(entries.count)").font(Theme.mono(11.5)).foregroundStyle(Theme.text)
                                .contentTransition(.numericText())
                        }
                        .padding(.horizontal, 10).padding(.vertical, 8)
                    }
                    .buttonStyle(RowButtonStyle())
                    .padding(.horizontal, 10)
                    .help(open ? "Hide closed and archived Sessions" : "Closed and archived Sessions in \(ws.displayName): reopen or restore them")
                    .accessibilityLabel("Closed and archived, \(entries.count)")

                    if open {
                        ScrollView {
                            VStack(spacing: 2) {
                                ForEach(entries) { e in
                                    ClosedSessionRow(entry: e, act: act).frame(height: Self.rowHeight)
                                        .motionTransition(Motion.item)
                                }
                            }
                            .padding(.horizontal, 10)
                            .motion(value: entries.map(\.id))
                        }
                        .scrollIndicators(.never)
                        .frame(height: CGFloat(min(entries.count, Self.maxRows)) * (Self.rowHeight + 2))
                        .motionTransition(Motion.item)
                        if let error {
                            Text(error).font(Theme.font(11.5)).foregroundStyle(Theme.destructive).lineLimit(2)
                                .padding(.horizontal, 20).padding(.top, 4)
                                .motionTransition(Motion.item)
                        }
                    }
                }
                .padding(.top, 6)
                .overlay(alignment: .top) { Rectangle().fill(Theme.line).frame(height: 1).padding(.horizontal, 10) }
                .motion(value: error)
            }
        }
    }

    /// Run a server action, showing its failure under the list.
    private func act(_ work: @escaping () async throws -> Void) {
        error = nil
        Task {
            do { try await work() } catch { self.error = error.localizedDescription }
        }
    }
}
