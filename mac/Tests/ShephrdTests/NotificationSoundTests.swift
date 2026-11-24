import AVFoundation
import XCTest
@testable import Shephrd

/// The one notification sound (`ShephrdSound`): the file is there, plays as audio, fits Apple's 30 s limit, and every
/// place that ships it names the same file (the Mac bundle script, the iPhone project, the server's APNs payload).
final class NotificationSoundTests: XCTestCase {
    /// `mac/` (this file is `mac/Tests/ShephrdTests/…`).
    private let mac = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()

    func testSoundFileIsAShortCAF() throws {
        let url = mac.appendingPathComponent("Resources/\(ShephrdSound.fileName)")
        let data = try Data(contentsOf: url)
        XCTAssertEqual(String(decoding: data.prefix(4), as: UTF8.self), "caff")
        let file = try AVAudioFile(forReading: url)
        let seconds = Double(file.length) / file.fileFormat.sampleRate
        XCTAssertGreaterThan(seconds, 0.6)
        XCTAssertLessThan(seconds, 1.5)
    }

    func testEveryBundleShipsTheSameFile() throws {
        let read = { (path: String) in try String(contentsOf: self.mac.appendingPathComponent(path), encoding: .utf8) }
        XCTAssertTrue(try read("scripts/bundle.sh").contains("cp Resources/\(ShephrdSound.fileName) \"$APP/Contents/Resources/\(ShephrdSound.fileName)\""))
        XCTAssertTrue(try read("../mobile/project.yml").contains("../mac/Resources/\(ShephrdSound.fileName)"))
        XCTAssertTrue(try read("../server/src/notify/wire.ts").contains("NOTIFICATION_SOUND = '\(ShephrdSound.fileName)'"))
    }
}
