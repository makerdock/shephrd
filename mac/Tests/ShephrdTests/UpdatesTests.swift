import XCTest
@testable import Shephrd

/// The in-app updater's rules: versions, the release JSON, the checksum, the swap and its way back (on a fake file system),
/// unpacking a real bundle, and the relaunch helper's rollback (a real `sh` on throwaway folders).
final class SemVerTests: XCTestCase {
    func testOrdersByNumberNotText() {
        XCTAssertLessThan(SemVer("0.9.0")!, SemVer("0.10.0")!)
        XCTAssertLessThan(SemVer("1.2.9")!, SemVer("1.3.0")!)
        XCTAssertLessThan(SemVer("0.2.0")!, SemVer("v1.0.0")!)
        XCTAssertEqual(SemVer("v0.2.0"), SemVer("0.2.0"))
    }

    func testAPreReleaseIsOlderThanItsRelease() {
        XCTAssertLessThan(SemVer("0.2.0-dev")!, SemVer("0.2.0")!)
        XCTAssertLessThan(SemVer("0.2.0-rc.1")!, SemVer("0.2.0-rc.2")!)
        XCTAssertLessThan(SemVer("0.2.0-rc.2")!, SemVer("0.2.0-rc.10")!)
        XCTAssertLessThan(SemVer("0.1.9")!, SemVer("0.2.0-dev")!)
        XCTAssertEqual(SemVer("1.0.0+build5"), SemVer("1.0.0"), "build metadata is ignored")
    }

    func testRejectsWhatIsNotAVersion() {
        for bad in ["", "1.2", "1.2.3.4", "a.b.c", "1.2.x", "-1.0.0", "dev"] { XCTAssertNil(SemVer(bad), bad) }
    }

    func testNewerThanRunning() {
        let r = ReleaseInfo(tag: "v0.3.0", version: "0.3.0", name: "", notes: "", publishedAt: nil, url: "", assets: [])
        XCTAssertTrue(r.isNewer(than: "0.2.0"))
        XCTAssertTrue(r.isNewer(than: "0.3.0-dev"))
        XCTAssertFalse(r.isNewer(than: "0.3.0"))
        XCTAssertFalse(r.isNewer(than: "1.0.0"))
        XCTAssertFalse(r.isNewer(than: "dev"), "a build that doesn't say its version is never told to update")
    }

    func testTheVersionLine() {
        XCTAssertEqual(AppVersion.display(version: "0.2.0", build: "12", commit: "a1b2c3d4e5f6"), "0.2.0 (12, a1b2c3d)")
        XCTAssertEqual(AppVersion.display(version: "0.2.0", build: "12", commit: "a1b2c3d4e5f6-dirty"), "0.2.0 (12, a1b2c3d (edited))")
        XCTAssertEqual(AppVersion.display(version: "dev", build: nil, commit: nil), "dev")
    }
}

final class ReleaseParsingTests: XCTestCase {
    private let github = Data("""
    {"tag_name":"v0.2.0","name":"Shephrd 0.2.0","body":"## What's Changed\\n* feat: a by @u in #1\\n- fix: b\\n\\n**Full Changelog**: https://x",
     "draft":false,"prerelease":false,"published_at":"2026-12-05T10:00:00Z","html_url":"https://github.com/makerdock/shephrd/releases/tag/v0.2.0",
     "assets":[{"id":11,"name":"Shephrd-0.2.0.zip","size":100,"browser_download_url":"https://github.com/x/Shephrd-0.2.0.zip","uploader":{"login":"x"}},
               {"id":12,"name":"Shephrd-0.2.0.zip.sha256","size":90,"browser_download_url":"https://github.com/x/Shephrd-0.2.0.zip.sha256"},
               {"id":13,"name":"Shephrd-0.2.0.dSYM.zip","size":900,"browser_download_url":"https://github.com/x/d.zip"}]}
    """.utf8)

    func testReadsGitHubsAnswer() throws {
        let r = try XCTUnwrap(ReleaseInfo.fromGitHub(github))
        XCTAssertEqual([r.tag, r.version, r.name], ["v0.2.0", "0.2.0", "Shephrd 0.2.0"])
        XCTAssertEqual(r.zip?.name, "Shephrd-0.2.0.zip", "not the dSYM zip")
        XCTAssertEqual(r.checksum?.id, 12)
        XCTAssertNotNil(r.published)
        XCTAssertEqual(r.notesLines, ["• feat: a by @u in #1", "• fix: b"])
    }

    func testDraftsPreReleasesAndOddTagsAreNotReleases() {
        for patch in [#""draft":true"#, #""prerelease":true"#, #""tag_name":"nightly""#] {
            let text = String(decoding: github, as: UTF8.self).replacingOccurrences(of: "{\"tag_name\"", with: "{\(patch),\"x\"")
            XCTAssertNil(ReleaseInfo.fromGitHub(Data(text.utf8)), patch)
        }
        XCTAssertNil(ReleaseInfo.fromGitHub(Data("[]".utf8)))
        XCTAssertNil(ReleaseInfo.fromGitHub(Data("{\"message\":\"Not Found\"}".utf8)))
    }

    func testTheServersAnswerDecodes() throws {
        let json = Data(#"{"release":{"tag":"v0.2.0","version":"0.2.0","name":"x","notes":"","publishedAt":null,"url":"u","assets":[{"id":1,"name":"Shephrd-0.2.0.zip","size":3,"url":"https://github.com/z"}]}}"#.utf8)
        let latest = try JSONDecoder().decode(LatestRelease.self, from: json)
        XCTAssertEqual(latest.release?.zip?.id, 1)
        XCTAssertNil(try JSONDecoder().decode(LatestRelease.self, from: Data(#"{"release":null}"#.utf8)).release)
        let d = try JSONDecoder().decode(ReleaseDownload.self, from: Data(#"{"url":"https://x.githubusercontent.com/a","expiresInSeconds":300}"#.utf8))
        XCTAssertEqual(d.expiresInSeconds, 300)
    }

    func testNoZipMeansNothingToInstall() {
        let r = ReleaseInfo(tag: "v1.0.0", version: "1.0.0", name: "", notes: "", publishedAt: nil, url: "",
                            assets: [ReleaseAsset(id: 1, name: "Shephrd-1.0.0.dSYM.zip", size: 1, url: "")])
        XCTAssertNil(r.zip)
        XCTAssertNil(r.checksum)
    }
}

final class ChecksumTests: XCTestCase {
    private var dir: URL!
    override func setUp() { dir = FileManager.default.temporaryDirectory.appending(path: "shephrd-sum-\(UUID().uuidString)"); try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true) }
    override func tearDown() { try? FileManager.default.removeItem(at: dir) }

    func testHashesAFileAndRefusesAnotherHash() throws {
        let f = dir.appending(path: "a.zip")
        try Data("hello".utf8).write(to: f)
        let known = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
        XCTAssertEqual(try Checksum.sha256(of: f), known)
        XCTAssertNoThrow(try Checksum.verify(f, expected: known))
        XCTAssertNoThrow(try Checksum.verify(f, expected: known.uppercased()))
        XCTAssertThrowsError(try Checksum.verify(f, expected: String(repeating: "0", count: 64)))
    }

    func testHashesAFileLargerThanOneChunk() throws {
        let f = dir.appending(path: "big")
        try Data(repeating: 7, count: (1 << 20) * 2 + 5).write(to: f)
        let viaShasum = AppInstaller.run("/usr/bin/shasum", ["-a", "256", f.path]).output.split(separator: " ").first.map(String.init)
        XCTAssertEqual(try Checksum.sha256(of: f), viaShasum)
    }

    func testReadsShasumOutputForTheRightFile() {
        let a = String(repeating: "a", count: 64), b = String(repeating: "b", count: 64)
        XCTAssertEqual(Checksum.parse("\(a)  Shephrd-0.2.0.zip\n", for: "Shephrd-0.2.0.zip"), a)
        XCTAssertEqual(Checksum.parse("\(b)  other.zip\n\(a) *Shephrd-0.2.0.zip", for: "Shephrd-0.2.0.zip"), a)
        XCTAssertEqual(Checksum.parse(a.uppercased() + "\n", for: "x"), a)
        XCTAssertNil(Checksum.parse("\(b)  other.zip", for: "Shephrd-0.2.0.zip"))
        XCTAssertNil(Checksum.parse("not a hash", for: "x"))
    }
}

/// A file system in memory: paths are the folders, and what a move may fail on is set per test.
private final class FakeFS: InstallFileSystem {
    var files: [String: String]
    var writable = true
    var failMove: ((URL, URL) -> Bool)?
    init(_ files: [String: String]) { self.files = files }
    func exists(_ url: URL) -> Bool { files[url.path] != nil }
    func move(_ from: URL, to: URL) throws {
        if failMove?(from, to) == true { throw InstallProblem(message: "disk says no") }
        guard let v = files[from.path], files[to.path] == nil else { throw InstallProblem(message: "bad move") }
        files[to.path] = v
        files[from.path] = nil
    }
    func remove(_ url: URL) throws { files[url.path] = nil }
    func isWritable(_ dir: URL) -> Bool { writable }
}

final class BundleSwapTests: XCTestCase {
    private let app = URL(fileURLWithPath: "/Applications/Shephrd.app"), staged = URL(fileURLWithPath: "/Applications/.Shephrd-update/Shephrd.app")
    private var previous: URL { BundleSwap.previous(of: app) }

    func testTheNewOneTakesPlaceAndTheOldOneIsKept() throws {
        let fs = FakeFS([app.path: "0.1.0", staged.path: "0.2.0"])
        try BundleSwap.swap(current: app, staged: staged, previous: previous, fs: fs)
        XCTAssertEqual(fs.files, [app.path: "0.2.0", previous.path: "0.1.0"])
        XCTAssertEqual(previous.path, "/Applications/Shephrd.app.previous")
    }

    func testAnOlderPreviousIsReplaced() throws {
        let fs = FakeFS([app.path: "0.2.0", staged.path: "0.3.0", previous.path: "0.1.0"])
        try BundleSwap.swap(current: app, staged: staged, previous: previous, fs: fs)
        XCTAssertEqual(fs.files, [app.path: "0.3.0", previous.path: "0.2.0"])
    }

    func testWhenTheSecondRenameFailsTheOldAppIsBack() {
        let fs = FakeFS([app.path: "0.1.0", staged.path: "0.2.0"])
        fs.failMove = { from, _ in from == self.staged }
        XCTAssertThrowsError(try BundleSwap.swap(current: app, staged: staged, previous: previous, fs: fs))
        XCTAssertEqual(fs.files[app.path], "0.1.0", "there is always an app where it was")
        XCTAssertEqual(fs.files[staged.path], "0.2.0")
        XCTAssertNil(fs.files[previous.path])
    }

    func testWhenTheFirstRenameFailsNothingMoved() {
        let fs = FakeFS([app.path: "0.1.0", staged.path: "0.2.0"])
        fs.failMove = { _, to in to == self.previous }
        XCTAssertThrowsError(try BundleSwap.swap(current: app, staged: staged, previous: previous, fs: fs))
        XCTAssertEqual(fs.files, [app.path: "0.1.0", staged.path: "0.2.0"])
    }

    func testNothingStagedOrNothingRunningIsRefused() {
        XCTAssertThrowsError(try BundleSwap.swap(current: app, staged: staged, previous: previous, fs: FakeFS([app.path: "x"])))
        XCTAssertThrowsError(try BundleSwap.swap(current: app, staged: staged, previous: previous, fs: FakeFS([staged.path: "x"])))
    }

    func testRollbackPutsThePreviousBack() throws {
        let fs = FakeFS([app.path: "0.2.0-broken", previous.path: "0.1.0"])
        try BundleSwap.rollback(current: app, previous: previous, fs: fs)
        XCTAssertEqual(fs.files, [app.path: "0.1.0"])
        XCTAssertThrowsError(try BundleSwap.rollback(current: app, previous: previous, fs: fs), "nothing left to go back to")
    }

    func testANonWritableFolderSaysSo() {
        let fs = FakeFS([:])
        XCTAssertNoThrow(try BundleSwap.checkWritable(app, fs: fs))
        fs.writable = false
        XCTAssertThrowsError(try BundleSwap.checkWritable(app, fs: fs)) {
            XCTAssertTrue($0.localizedDescription.contains("/Applications"))
            XCTAssertTrue($0.localizedDescription.contains("~/Applications"))
        }
    }
}

/// Unpacking and checking a real bundle, zipped the way the release workflow does (`ditto -c -k --keepParent`).
final class UnpackTests: XCTestCase {
    private var dir: URL!
    override func setUp() { dir = FileManager.default.temporaryDirectory.appending(path: "shephrd-unpack-\(UUID().uuidString)"); try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true) }
    override func tearDown() { try? FileManager.default.removeItem(at: dir) }

    private func zipped(version: String, id: String = "dev.shephrd.mac", sign: Bool = true) throws -> URL {
        let src = dir.appending(path: "src-\(UUID().uuidString)"), app = src.appending(path: "Shephrd.app")
        let bin = app.appending(path: "Contents/MacOS")
        try FileManager.default.createDirectory(at: bin, withIntermediateDirectories: true)
        try FileManager.default.copyItem(atPath: "/usr/bin/true", toPath: bin.appending(path: "Shephrd").path)
        let info: NSDictionary = ["CFBundleIdentifier": id, "CFBundleExecutable": "Shephrd", "CFBundlePackageType": "APPL", "CFBundleShortVersionString": version]
        try info.write(to: app.appending(path: "Contents/Info.plist"))
        if sign { XCTAssertTrue(AppInstaller.run("/usr/bin/codesign", ["--force", "--sign", "-", app.path]).ok) }
        let zip = dir.appending(path: "Shephrd-\(version)-\(UUID().uuidString).zip")
        XCTAssertTrue(AppInstaller.run("/usr/bin/ditto", ["-c", "-k", "--keepParent", app.path, zip.path]).ok)
        return zip
    }

    func testUnpacksARightBundle() throws {
        let staged = try AppInstaller.unpack(zipped(version: "0.2.0"), into: dir.appending(path: "stage"), version: "0.2.0", running: dir)
        XCTAssertEqual(staged.lastPathComponent, "Shephrd.app")
        XCTAssertTrue(FileManager.default.fileExists(atPath: staged.appending(path: "Contents/MacOS/Shephrd").path))
    }

    func testRefusesAnotherAppAnotherVersionABrokenSignatureAndNotAZip() throws {
        let stage = dir.appending(path: "stage")
        XCTAssertThrowsError(try AppInstaller.unpack(zipped(version: "0.2.0", id: "com.example.other"), into: stage, version: "0.2.0", running: dir))
        XCTAssertThrowsError(try AppInstaller.unpack(zipped(version: "0.1.0"), into: stage, version: "0.2.0", running: dir))
        XCTAssertThrowsError(try AppInstaller.unpack(zipped(version: "0.2.0", sign: false), into: stage, version: "0.2.0", running: dir))
        let junk = dir.appending(path: "junk.zip")
        try Data("nope".utf8).write(to: junk)
        XCTAssertThrowsError(try AppInstaller.unpack(junk, into: stage, version: "0.2.0", running: dir))
        XCTAssertFalse(FileManager.default.fileExists(atPath: stage.path), "a refused download leaves no staging folder")
    }
}

/// The relaunch helper, for real: a stub `open` that does or doesn't bring the new version up.
final class RelaunchTests: XCTestCase {
    private var dir: URL!
    override func setUp() { dir = FileManager.default.temporaryDirectory.appending(path: "shephrd-relaunch-\(UUID().uuidString)"); try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true) }
    override func tearDown() { try? FileManager.default.removeItem(at: dir) }

    private func scenario(startsUp: Bool) throws -> (app: URL, marker: URL, result: URL, opened: URL) {
        let app = dir.appending(path: "Shephrd.app"), prev = BundleSwap.previous(of: app)
        let marker = dir.appending(path: "started"), result = dir.appending(path: "result"), opened = dir.appending(path: "opened")
        try FileManager.default.createDirectory(at: app, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: prev, withIntermediateDirectories: true)
        try Data("new".utf8).write(to: app.appending(path: "which"))
        try Data("old".utf8).write(to: prev.appending(path: "which"))
        // Opens whatever is at the path: the new app writes its version to the marker, a broken one doesn't.
        let opener = dir.appending(path: "open.sh")
        let script = "#!/bin/sh\necho \"$(cat \"$1/which\")\" >> '\(opened.path)'\n"
            + (startsUp ? "[ \"$(cat \"$1/which\")\" = new ] && printf 0.3.0 > '\(marker.path)'\n" : "")
        try script.write(to: opener, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: opener.path)
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/sh")
        var args = AppInstaller.relaunchArguments(pid: 999_999, app: app, version: "0.3.0", limit: 2, opener: opener.path)
        args[args.firstIndex(of: AppInstaller.startedMarker.path)!] = marker.path
        args[args.firstIndex(of: AppInstaller.resultFile.path)!] = result.path
        p.arguments = args
        try p.run()
        p.waitUntilExit()
        return (app, marker, result, opened)
    }

    func testAStartedNewVersionIsKept() throws {
        let s = try scenario(startsUp: true)
        XCTAssertEqual(try String(contentsOf: s.app.appending(path: "which"), encoding: .utf8), "new")
        XCTAssertFalse(FileManager.default.fileExists(atPath: s.result.path))
        XCTAssertEqual(try String(contentsOf: s.opened, encoding: .utf8), "new\n")
    }

    func testANewVersionThatDoesNotStartIsRolledBack() throws {
        let s = try scenario(startsUp: false)
        XCTAssertEqual(try String(contentsOf: s.app.appending(path: "which"), encoding: .utf8), "old", "the previous version is back")
        XCTAssertFalse(FileManager.default.fileExists(atPath: BundleSwap.previous(of: s.app).path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: s.app.appendingPathExtension("failed").path))
        XCTAssertEqual(try String(contentsOf: s.result, encoding: .utf8), "rolled-back 0.3.0")
        XCTAssertEqual(try String(contentsOf: s.opened, encoding: .utf8), "new\nold\n", "and it was opened")
    }

    func testWhatTheNextLaunchTellsTheUser() {
        XCTAssertEqual(AppInstaller.explain(result: "rolled-back 0.3.0", running: "0.2.0"), "Version 0.3.0 didn't start, so Shephrd went back to 0.2.0.")
        XCTAssertNotNil(AppInstaller.explain(result: "failed 0.3.0", running: "0.2.0"))
        XCTAssertNil(AppInstaller.explain(result: "", running: "0.2.0"))
    }
}
