import SwiftUI

/// Level → words, symbol and colour, shared by the indicator and the popover.
enum LoadStyle {
    static func title(_ l: SystemLoad) -> String {
        if l.manualPause { return "Agents paused" }
        switch l.level {
        case .ok: return "Mac load is fine"
        case .busy: return "Mac is busy"
        case .overloaded: return "Mac is overloaded"
        case .unknown: return "Mac load"
        }
    }

    /// The indicator's first line.
    static func short(_ l: SystemLoad) -> String {
        if l.manualPause { return "Agents paused" }
        switch l.level {
        case .ok, .unknown: return "Mac load OK"
        case .busy: return "Mac busy"
        case .overloaded: return "Mac overloaded"
        }
    }

    /// "CPU 4.0× · Thermal OK · Disk 2.3 GB".
    static func stats(_ l: SystemLoad) -> String {
        "CPU \(l.cpuLabel) · Thermal \(l.thermalLabel) · Disk \(l.diskLabel)"
    }

    static func symbol(_ l: SystemLoad) -> String {
        if l.manualPause { return "pause.circle.fill" }
        switch l.level {
        case .overloaded: return "flame.fill"
        case .busy: return "gauge.with.dots.needle.67percent"
        case .ok, .unknown: return "gauge.with.dots.needle.33percent"
        }
    }

    static func color(_ l: SystemLoad) -> Color {
        if l.manualPause { return Theme.warning }
        switch l.level {
        case .overloaded: return Theme.destructive
        case .busy: return Theme.warning
        case .ok: return Theme.ok
        case .unknown: return Theme.text
        }
    }
}
