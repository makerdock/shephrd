import SwiftUI

/// Level → words, symbol and colour, shared by the indicator and the popover.
enum LoadStyle {
    /// `machine`: whose load it is, "Mac" for This Mac or a remote server's name (`machineName`).
    static func title(_ l: SystemLoad, machine: String = "Mac") -> String {
        if l.manualPause { return "Agents paused" }
        switch l.level {
        case .ok: return "\(machine) load is fine"
        case .busy: return "\(machine) is busy"
        case .overloaded: return "\(machine) is overloaded"
        case .unknown: return "\(machine) load"
        }
    }

    /// The indicator's first line.
    static func short(_ l: SystemLoad, machine: String = "Mac") -> String {
        if l.manualPause { return "Agents paused" }
        switch l.level {
        case .ok, .unknown: return "\(machine) load OK"
        case .busy: return "\(machine) busy"
        case .overloaded: return "\(machine) overloaded"
        }
    }

    /// Whose load a window reads: "Mac" on This Mac, the server's name on a remote one ("box-prod load OK").
    static func machine(remote: Bool, name: String) -> String { remote ? name : "Mac" }

    /// The indicator's tooltip with nothing to explain: "This Mac's load" / "box-prod's load".
    static func whose(remote: Bool, name: String) -> String { remote ? "\(name)'s load" : "This Mac's load" }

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
