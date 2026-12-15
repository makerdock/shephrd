import Charts
import SwiftUI

// The bottom-right credit and quota status: one aggregate chip (the worst provider wins) that opens a popover with a row
// per provider: icon, "x of y used", the reset time and a sparkline, and a 24 h / 7 d chart switch. A provider with no
// key reads "Not connected" with its hint, quietly. No animation beyond the system popover; Reduce Motion is respected
// (`.motion`), and the tones use the theme's adaptive colours, so dark mode needs nothing extra.

extension CreditTone {
    var color: Color {
        switch self {
        case .ok: Theme.ok
        case .warn: Theme.warning
        case .over: Theme.destructive
        case .quiet: Theme.text
        }
    }
}

struct CreditsStatus: View {
    @Environment(AppStore.self) private var app
    @State private var store: CreditsStore?
    @State private var open = false

    var body: some View {
        Group {
            if let store, let r = store.response, !app.demo, !r.providers.isEmpty {
                CreditsChip(response: r, open: $open)
                    .popover(isPresented: $open, arrowEdge: .top) { CreditsPopover(store: store, response: r) }
            }
        }
        .task {
            if store == nil {
                let api = app.api
                store = CreditsStore { range, refresh in try await api.credits(range: range, refresh: refresh) }
            }
            store?.start()
        }
        .onDisappear { store?.stop() }
    }
}

struct CreditsChip: View {
    let response: CreditsResponse
    @Binding var open: Bool

    var body: some View {
        let chip = CreditsFormatting.chip(response)
        Button { open.toggle() } label: {
            HStack(spacing: 5) {
                Image(systemName: chip.symbol).font(.system(size: 11, weight: .semibold))
                Text(chip.text).font(.system(size: 11, weight: .medium))
            }
            .foregroundStyle(chip.tone.color)
            .padding(.horizontal, 9).padding(.vertical, 5)
            .background(Capsule().fill(Theme.surface))
            .overlay(Capsule().strokeBorder(Theme.line))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Credits and quota: \(chip.text)")
        .help("Credits and quota")
    }
}

struct CreditsPopover: View {
    @Bindable var store: CreditsStore
    let response: CreditsResponse

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Credits and quota").font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.textStrong)
                Spacer()
                Picker("Range", selection: $store.range) {
                    ForEach(CreditRange.allCases, id: \.self) { Text($0.label).tag($0) }
                }
                .pickerStyle(.segmented).labelsHidden().frame(width: 110)
            }
            ForEach(response.providers) { CreditRow(snapshot: $0, range: store.range) }
        }
        .padding(14)
        .frame(width: 340)
    }
}

struct CreditRow: View {
    let snapshot: CreditSnapshot
    let range: CreditRange

    var body: some View {
        let tone = CreditsFormatting.tone(snapshot.state)
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 6) {
                Image(systemName: snapshot.icon).font(.system(size: 11)).foregroundStyle(Theme.text).frame(width: 16)
                Text(snapshot.label).font(.system(size: 12, weight: .medium)).foregroundStyle(Theme.textStrong)
                Spacer()
                if snapshot.state == .warn || snapshot.state == .over {
                    Text(snapshot.state == .over ? "Over" : "Near limit").font(.system(size: 10, weight: .semibold)).foregroundStyle(tone.color)
                }
            }
            if snapshot.state == .notConnected {
                Text("Not connected").font(.system(size: 11)).foregroundStyle(Theme.text)
                if let hint = snapshot.hint { Text(hint).font(.system(size: 10)).foregroundStyle(Theme.text) }
            } else {
                HStack {
                    Text(CreditsFormatting.usage(snapshot)).font(.system(size: 11)).foregroundStyle(tone == .quiet ? Theme.text : tone.color)
                    if let left = CreditsFormatting.remaining(snapshot) { Text("· \(left)").font(.system(size: 11)).foregroundStyle(Theme.text) }
                    Spacer()
                    if let reset = CreditsFormatting.reset(snapshot) { Text(reset).font(.system(size: 10)).foregroundStyle(Theme.text) }
                }
                if let f = CreditsFormatting.fraction(snapshot) {
                    ProgressView(value: f).tint(tone.color).accessibilityLabel("\(Int(f * 100)) percent used")
                }
                if snapshot.state == .error, let e = snapshot.error { Text(e).font(.system(size: 10)).foregroundStyle(Theme.destructive).lineLimit(2) }
                if snapshot.stale { Text("Showing the last reading").font(.system(size: 10)).foregroundStyle(Theme.text) }
                CreditChart(snapshot: snapshot, tone: tone)
            }
        }
        .padding(10)
        .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Theme.ink1))
        .accessibilityElement(children: .contain)
    }
}

/// The history line, no animation, no axes beyond the time: readable at a glance.
struct CreditChart: View {
    let snapshot: CreditSnapshot
    let tone: CreditTone

    var body: some View {
        let points = snapshot.history.filter { $0.value != nil }
        if points.count >= 2 {
            Chart(points, id: \.t) {
                LineMark(x: .value("Time", $0.date), y: .value("Value", $0.value ?? 0)).interpolationMethod(.monotone)
                AreaMark(x: .value("Time", $0.date), y: .value("Value", $0.value ?? 0)).foregroundStyle(tone.color.opacity(0.12))
            }
            .foregroundStyle(tone.color)
            .chartYAxis(.hidden)
            .chartXAxis { AxisMarks(values: .automatic(desiredCount: 3)) { AxisValueLabel(format: .dateTime.hour().minute(), centered: false) } }
            .transaction { $0.animation = nil }
            .frame(height: 44)
            .accessibilityLabel(CreditsFormatting.chartSummary(snapshot))
        } else {
            Text("History builds up as it's read").font(.system(size: 10)).foregroundStyle(Theme.text)
        }
    }
}
