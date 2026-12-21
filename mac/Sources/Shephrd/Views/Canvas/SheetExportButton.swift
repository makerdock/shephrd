import SwiftUI

/// The canvas toolbar's export control: one menu (Save as HTML file…, Copy HTML), and a quiet line after it says what happened.
/// Not animated beyond the status text's fade: a rare action, and the menu is the system's.
struct SheetExportButton: View {
    var model: SheetExportModel

    var body: some View {
        HStack(spacing: 8) {
            status
            Menu {
                Button("Save as HTML file…") { Task { await model.run(.saveFile) } }
                Button("Copy HTML") { Task { await model.run(.copyHTML) } }
            } label: {
                HStack(spacing: 5) {
                    if model.isWorking { ProgressView().controlSize(.small).scaleEffect(0.6).frame(width: 12, height: 12) }
                    else { Image(systemName: "square.and.arrow.up").font(.system(size: 11, weight: .semibold)) }
                    Text("Export for Sheet").font(Theme.font(12, .medium)).lineLimit(1)
                }
                .foregroundStyle(Theme.textStrong)
                .padding(.horizontal, 10).frame(height: 24)
                .overlay(Capsule().strokeBorder(Theme.line))
                .contentShape(Capsule())
            }
            .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden).fixedSize()
            .disabled(model.isWorking)
            .help("Export this canvas as an HTML file Sheet imports (one-way: Figma nodes become copies)")
            .accessibilityLabel("Export for Sheet")
        }
    }

    @ViewBuilder private var status: some View {
        switch model.phase {
        case .done(let what, let note):
            Button { model.dismiss() } label: {
                HStack(spacing: 5) {
                    Image(systemName: "checkmark").font(.system(size: 10, weight: .bold))
                    Text(what + (note.map { " · \($0)" } ?? "")).font(Theme.font(11.5)).lineLimit(1)
                }.foregroundStyle(Theme.text)
            }.buttonStyle(.plain).help("Dismiss").transition(.opacity)
        case .failed(let why):
            Button { model.dismiss() } label: {
                HStack(spacing: 5) {
                    Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 10))
                    Text(why).font(Theme.font(11.5)).lineLimit(1)
                }.foregroundStyle(Theme.warning)
            }.buttonStyle(.plain).help(why).transition(.opacity)
        default:
            EmptyView()
        }
    }
}
