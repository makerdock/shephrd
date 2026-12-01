import XCTest
@testable import Shephrd

/// Installing a built app over the running one (`AppUpdate.install`), on throwaway bundles.
@MainActor
final class UpdatesTests: XCTestCase {
    private var dir: URL!

    override func setUp() async throws {
        dir = FileManager.default.temporaryDirectory.appending(path: "shephrd-upd-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    }

    override func tearDown() async throws { try? FileManager.default.removeItem(at: dir) }

    private func bundle(_ name: String, commit: String, id: String = "dev.shephrd.mac") throws -> URL {
        let app = dir.appending(path: name)
        let bin = app.appending(path: "Contents/MacOS")
        try FileManager.default.createDirectory(at: bin, withIntermediateDirectories: true)
        try FileManager.default.copyItem(atPath: "/usr/bin/true", toPath: bin.appending(path: "Shephrd").path)
        let info: NSDictionary = ["CFBundleIdentifier": id, "CFBundleExecutable": "Shephrd", "CFBundlePackageType": "APPL", "ShephrdCommit": commit]
        try info.write(to: app.appending(path: "Contents/Info.plist"))
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/codesign")
        p.arguments = ["--force", "--sign", "-", app.path]
        p.standardError = FileHandle.nullDevice
        try p.run()
        p.waitUntilExit()
        XCTAssertEqual(p.terminationStatus, 0)
        return app
    }

    private func commit(_ app: URL) -> String? { NSDictionary(contentsOf: app.appending(path: "Contents/Info.plist"))?["ShephrdCommit"] as? String }

    func testSwapsInTheNewAppAndKeepsTheOldOne() async throws {
        let current = try bundle("Shephrd.app", commit: "old"), built = try bundle("built.app", commit: "new")
        let backups = dir.appending(path: "backup")
        try await AppUpdate.install(built, expecting: "new", over: current, backups: backups)
        XCTAssertEqual(commit(current), "new")
        XCTAssertEqual(commit(backups.appending(path: "Shephrd-before-update.app")), "old")
        XCTAssertFalse(FileManager.default.fileExists(atPath: dir.appending(path: ".Shephrd-update.app").path))
        XCTAssertEqual(commit(built), "new", "the build stays for the next incremental one")
    }

    func testRefusesAnotherAppAnotherCommitAndABrokenSignature() async throws {
        let current = try bundle("Shephrd.app", commit: "old")
        let other = try bundle("other.app", commit: "new", id: "com.example.other"), stale = try bundle("stale.app", commit: "older")
        let broken = try bundle("broken.app", commit: "new")
        try Data("x".utf8).write(to: broken.appending(path: "Contents/extra"))
        for app in [other, stale, broken, dir.appending(path: "missing.app")] {
            do {
                try await AppUpdate.install(app, expecting: "new", over: current, backups: dir.appending(path: "backup"))
                XCTFail("installed \(app.lastPathComponent)")
            } catch {}
            XCTAssertEqual(commit(current), "old")
        }
    }

    func testWhatTheAppSays() {
        var t = UpdateTarget(commit: "3582107aaaa-dirty", state: "available", changes: [], behind: 1, canApply: true, blocked: nil)
        XCTAssertEqual(t.summary, "1 change behind main")
        XCTAssertEqual(t.short, "3582107 (edited)")
        t.state = "current"
        XCTAssertEqual(t.summary, "Updated on disk. Restart to use it.")
        t.canApply = false
        XCTAssertEqual(t.summary, "Up to date")
    }
}
