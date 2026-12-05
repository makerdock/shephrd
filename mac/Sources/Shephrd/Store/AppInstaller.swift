import CryptoKit
import Foundation

/// Putting a downloaded release in place of the running app (`AppUpdate.install` drives it): the checksum, the unpacked
/// bundle's checks, the swap with its way back, and the helper that relaunches and rolls back when the new one doesn't
/// start. Everything here is plain and takes its file system, so tests run it on fakes or throwaway folders.
struct InstallProblem: LocalizedError {
    var message: String
    var errorDescription: String? { message }
}

enum Checksum {
    /// The SHA-256 of a file, read in 1 MB pieces.
    static func sha256(of file: URL) throws -> String {
        let handle = try FileHandle(forReadingFrom: file)
        defer { try? handle.close() }
        var hasher = SHA256()
        while let chunk = try handle.read(upToCount: 1 << 20), !chunk.isEmpty { hasher.update(data: chunk) }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    /// The hash in a `.sha256` file: `<64 hex>  <name>` (what `shasum -a 256` writes), or the bare hash. Lines for another file are skipped.
    static func parse(_ text: String, for name: String) -> String? {
        for line in text.split(whereSeparator: \.isNewline) {
            let parts = line.split(separator: " ", omittingEmptySubsequences: true)
            guard let hash = parts.first, hash.count == 64, hash.allSatisfy(\.isHexDigit) else { continue }
            if parts.count == 1 { return hash.lowercased() }
            if parts.last.map({ $0.trimmingCharacters(in: CharacterSet(charactersIn: "*")) == name }) == true { return hash.lowercased() }
        }
        return nil
    }

    static func verify(_ file: URL, expected: String) throws {
        let actual = try sha256(of: file)
        guard actual == expected.lowercased() else {
            throw InstallProblem(message: "The download is damaged (its checksum doesn't match the release's), so it wasn't installed.")
        }
    }
}

/// The few file operations the swap needs.
protocol InstallFileSystem {
    func exists(_ url: URL) -> Bool
    func move(_ from: URL, to: URL) throws
    func remove(_ url: URL) throws
    func isWritable(_ dir: URL) -> Bool
}

struct DiskFileSystem: InstallFileSystem {
    func exists(_ url: URL) -> Bool { FileManager.default.fileExists(atPath: url.path) }
    func move(_ from: URL, to: URL) throws { try FileManager.default.moveItem(at: from, to: to) }
    func remove(_ url: URL) throws { try FileManager.default.removeItem(at: url) }
    func isWritable(_ dir: URL) -> Bool { FileManager.default.isWritableFile(atPath: dir.path) }
}

enum BundleSwap {
    /// `current` → `previous`, then `staged` → `current`: two renames on one volume. The old `previous` is dropped first. When the
    /// second one fails the first is undone, so there is always an app at `current`.
    static func swap(current: URL, staged: URL, previous: URL, fs: InstallFileSystem = DiskFileSystem()) throws {
        guard fs.exists(staged) else { throw InstallProblem(message: "The new app is missing from the staging folder.") }
        guard fs.exists(current) else { throw InstallProblem(message: "The running app isn't where it was, so it can't be replaced.") }
        if fs.exists(previous) { try fs.remove(previous) }
        do { try fs.move(current, to: previous) } catch {
            throw InstallProblem(message: "Couldn't move the current app aside (\(error.localizedDescription)); nothing was changed.")
        }
        do { try fs.move(staged, to: current) } catch {
            // Put the old one back: the only thing between "no app" and "the app" is this rename.
            try? fs.move(previous, to: current)
            throw InstallProblem(message: "Couldn't put the new app in place (\(error.localizedDescription)); the current one was kept.")
        }
    }

    /// The reverse, for a new app that won't start: `previous` becomes `current` again.
    static func rollback(current: URL, previous: URL, fs: InstallFileSystem = DiskFileSystem()) throws {
        guard fs.exists(previous) else { throw InstallProblem(message: "There is no previous version to go back to.") }
        let failed = current.appendingPathExtension("failed")
        if fs.exists(failed) { try fs.remove(failed) }
        if fs.exists(current) { try fs.move(current, to: failed) }
        try fs.move(previous, to: current)
        try? fs.remove(failed)
    }

    static func previous(of app: URL) -> URL { app.appendingPathExtension("previous") }

    /// Whether the app can be replaced where it is: its folder takes new entries (a root-owned /Applications may not).
    static func checkWritable(_ app: URL, fs: InstallFileSystem = DiskFileSystem()) throws {
        let dir = app.deletingLastPathComponent()
        guard fs.isWritable(dir) else {
            throw InstallProblem(message: "Shephrd can't replace itself in \(dir.path): that folder isn't writable for this account. Move Shephrd.app to ~/Applications (or fix the folder's permissions), then try again.")
        }
    }
}

enum AppInstaller {
    static let bundleId = "dev.shephrd.mac"

    /// Runs a tool with fixed arguments (never through a shell); the output is for the error message.
    @discardableResult
    nonisolated static func run(_ tool: String, _ args: [String]) -> (ok: Bool, output: String) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: tool)
        p.arguments = args
        let pipe = Pipe()
        p.standardOutput = pipe
        p.standardError = pipe
        do { try p.run() } catch { return (false, error.localizedDescription) }
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit()
        return (p.terminationStatus == 0, String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines))
    }

    /// The Team ID a signed bundle says (`codesign -dv`), nil for an ad-hoc or unsigned one.
    nonisolated static func teamIdentifier(_ app: URL) -> String? {
        let r = run("/usr/bin/codesign", ["-dv", app.path])
        guard let line = r.output.split(separator: "\n").first(where: { $0.hasPrefix("TeamIdentifier=") }) else { return nil }
        let team = String(line.dropFirst("TeamIdentifier=".count))
        return team == "not set" ? nil : team
    }

    /// Unpacks `zip` into `staging` (`ditto -x -k`, so the bundle's signature and symlinks survive) and checks what came out:
    /// this app, this version, an intact signature, and the same Team ID as the running app when it has one. The staging
    /// folder has to be on the app's volume so the swap is a rename. Returns the bundle.
    nonisolated static func unpack(_ zip: URL, into staging: URL, version: String, running: URL) throws -> URL {
        let fm = FileManager.default
        try? fm.removeItem(at: staging)
        try fm.createDirectory(at: staging, withIntermediateDirectories: true)
        guard run("/usr/bin/ditto", ["-x", "-k", zip.path, staging.path]).ok else {
            try? fm.removeItem(at: staging)
            throw InstallProblem(message: "Couldn't unpack the download.")
        }
        let app = staging.appending(path: "Shephrd.app")
        do {
            let info = NSDictionary(contentsOf: app.appending(path: "Contents/Info.plist"))
            guard info?["CFBundleIdentifier"] as? String == bundleId else { throw InstallProblem(message: "The download isn't Shephrd, so it wasn't installed.") }
            guard info?["CFBundleShortVersionString"] as? String == version else {
                throw InstallProblem(message: "The download is a different version than the release says, so it wasn't installed.")
            }
            let verify = run("/usr/bin/codesign", ["--verify", "--deep", "--strict", app.path])
            guard verify.ok else { throw InstallProblem(message: "The new app's signature doesn't check out, so it wasn't installed.") }
            if let team = teamIdentifier(running), teamIdentifier(app) != team {
                throw InstallProblem(message: "The new app isn't signed by the same developer as this one, so it wasn't installed.")
            }
            // Downloaded files may carry the quarantine flag; Gatekeeper would then ask about an app the user already trusts.
            run("/usr/bin/xattr", ["-dr", "com.apple.quarantine", app.path])
            return app
        } catch {
            try? fm.removeItem(at: staging)
            throw error
        }
    }

    // MARK: Relaunch

    /// `~/.shephrd/update`: the marker the new app writes when it is up, and the result a rollback leaves.
    static var stateDir: URL { FileManager.default.homeDirectoryForCurrentUser.appending(path: ".shephrd/update") }
    static var startedMarker: URL { stateDir.appending(path: "started") }
    static var resultFile: URL { stateDir.appending(path: "result") }

    /// Waits for the old process to quit, opens the new app, and waits for it to write `want` (its version) to the marker.
    /// If that doesn't happen in `limit` half-seconds it stops the new one, puts `previous` back, records `rolled-back <want>`
    /// and opens that. Arguments, not text in the script: a path can't become shell.
    /// 1 pid · 2 app · 3 previous · 4 marker · 5 result · 6 want · 7 limit · 8 the tool that opens an app.
    static let relaunchScript = """
    pid="$1"; app="$2"; prev="$3"; marker="$4"; result="$5"; want="$6"; limit="$7"; opener="$8"
    while /bin/kill -0 "$pid" 2>/dev/null; do /bin/sleep 0.2; done
    /bin/rm -f "$marker" "$result"
    "$opener" "$app"
    i=0
    while [ "$i" -lt "$limit" ]; do
      [ "$(/bin/cat "$marker" 2>/dev/null)" = "$want" ] && exit 0
      /bin/sleep 0.5; i=$((i+1))
    done
    /usr/bin/pkill -f "$app/Contents/MacOS/" 2>/dev/null
    /bin/sleep 1
    if [ -d "$prev" ] && /bin/rm -rf "$app.failed" && /bin/mv "$app" "$app.failed" && /bin/mv "$prev" "$app"; then
      /bin/rm -rf "$app.failed"
      printf 'rolled-back %s' "$want" > "$result"
    else
      printf 'failed %s' "$want" > "$result"
    fi
    "$opener" "$app"
    """

    static func relaunchArguments(pid: Int32, app: URL, version: String, limit: Int = 60, opener: String = "/usr/bin/open") -> [String] {
        ["-c", relaunchScript, "sh", String(pid), app.path, BundleSwap.previous(of: app).path, startedMarker.path, resultFile.path, version, String(limit), opener]
    }

    /// Called as the app starts: says it is up (the relaunch helper waits for this), and reads what a rollback left.
    static func confirmLaunch(version: String) -> String? {
        let fm = FileManager.default
        try? fm.createDirectory(at: stateDir, withIntermediateDirectories: true)
        try? Data(version.utf8).write(to: startedMarker, options: .atomic)
        guard let text = try? String(contentsOf: resultFile, encoding: .utf8) else { return nil }
        try? fm.removeItem(at: resultFile)
        return explain(result: text, running: version)
    }

    static func explain(result: String, running: String) -> String? {
        let parts = result.split(separator: " ", maxSplits: 1).map(String.init)
        guard parts.count == 2 else { return nil }
        switch parts[0] {
        case "rolled-back": return "Version \(parts[1]) didn't start, so Shephrd went back to \(running)."
        case "failed": return "Version \(parts[1]) didn't start, and the previous version couldn't be put back. Shephrd.app.previous is next to the app."
        default: return nil
        }
    }

    /// Starts the helper; the caller quits right after.
    static func relaunch(_ app: URL, version: String) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/sh")
        p.arguments = relaunchArguments(pid: ProcessInfo.processInfo.processIdentifier, app: app, version: version)
        try? p.run()
    }
}
