import Foundation
import os

/// Logs main-thread stalls over 250 ms with what the app was doing: the last store event it applied and the last view
/// that reported a body (`RenderProbe.hit`). The hang reports so far had no app frames, so this gives the next one a name.
///
/// On in DEBUG builds, and in any build with `SHEPHRD_HANG_WATCHDOG=1` or `defaults write dev.shephrd.Shephrd hangWatchdog -bool YES`.
/// A background thread asks the main queue to answer every 50 ms; when the answer is late it writes one line to
/// `~/Library/Logs/Shephrd/hangs.log` (and the unified log, subsystem `dev.shephrd`, category `hang`) when the stall ends.
enum HangWatchdog {
    static let threshold: TimeInterval = 0.25

    /// What the main thread did last. Written on main only, read by the watchdog thread: a stale or torn read only
    /// makes a log line less exact.
    nonisolated(unsafe) static var lastEvent = "-"
    nonisolated(unsafe) static var lastView = "-"
    nonisolated(unsafe) static var lastEventAt = Date()
    private nonisolated(unsafe) static var started = false
    private static let log = Logger(subsystem: "dev.shephrd", category: "hang")

    /// Read once: `RenderProbe.hit` asks on every body.
    static let isEnabled: Bool = {
        #if DEBUG
        return true
        #else
        return ProcessInfo.processInfo.environment["SHEPHRD_HANG_WATCHDOG"] == "1"
            || UserDefaults.standard.bool(forKey: "hangWatchdog")
        #endif
    }()

    /// `type` of the event the store is about to apply (`AppStore.receive`).
    static func note(event type: String) {
        lastEvent = type
        lastEventAt = Date()
    }

    static func start() {
        guard isEnabled, !started else { return }
        started = true
        let beat = HeartBeat()
        let thread = Thread {
            while true {
                let sent = Date()
                beat.reset()
                DispatchQueue.main.async { beat.answer() }
                // Wait for the answer, polling; a stall is reported once, when it ends.
                var reported = false
                while !beat.answered {
                    Thread.sleep(forTimeInterval: 0.025)
                    if !reported, Date().timeIntervalSince(sent) > threshold {
                        reported = true
                        // Snapshot now: by the time the stall ends, the main thread has moved on.
                        beat.during = (lastEvent, lastView, Date().timeIntervalSince(lastEventAt))
                    }
                }
                if reported {
                    let stall = Date().timeIntervalSince(sent)
                    let d = beat.during
                    write(String(format: "main thread stalled %.0f ms; last event: %@ (%.0f ms before the stall was seen); last view: %@",
                                 stall * 1000, d.event, d.age * 1000, d.view))
                }
                Thread.sleep(forTimeInterval: 0.05)
            }
        }
        thread.name = "dev.shephrd.hang-watchdog"
        thread.qualityOfService = .utility
        thread.start()
    }

    private static func write(_ line: String) {
        log.error("\(line, privacy: .public)")
        let entry = "\(ISO8601DateFormatter().string(from: Date())) \(line)\n"
        FileHandle.standardError.write(Data(("[shephrd] " + entry).utf8))
        let dir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/Shephrd")
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let file = dir.appendingPathComponent("hangs.log")
        if let h = try? FileHandle(forWritingTo: file) {
            defer { try? h.close() }
            _ = try? h.seekToEnd()
            try? h.write(contentsOf: Data(entry.utf8))
        } else {
            try? Data(entry.utf8).write(to: file)
        }
    }

    private final class HeartBeat: @unchecked Sendable {
        private let lock = NSLock()
        private var flag = false
        var during: (event: String, view: String, age: TimeInterval) = ("-", "-", 0)
        var answered: Bool { lock.lock(); defer { lock.unlock() }; return flag }
        func reset() { lock.lock(); flag = false; lock.unlock() }
        func answer() { lock.lock(); flag = true; lock.unlock() }
    }
}
