import XCTest
@testable import Shephrd

/// The iPhone pairing screen's "enter by hand" fields (`ManualPairEntry`, compiled into mobile/). Moving the fingerprint
/// under Advanced must not change what pairs: an https address still needs the full 64-hex fingerprint, plain http
/// needs none. Regression: a disabled Pair button never said which field was missing.
final class ManualPairEntryTests: XCTestCase {
    private let fp = String(repeating: "ab", count: 32)

    func testHttpsWithFullFingerprintIsReady() {
        let entry = ManualPairEntry.read(address: " https://192.168.1.5:4849 ", code: "ABCDE-FGHJK", fingerprint: fp.uppercased())
        XCTAssertEqual(entry, .ready(url: URL(string: "https://192.168.1.5:4849")!, code: "ABCDE-FGHJK", fingerprint: fp))
        XCTAssertNil(entry.hint)
    }

    func testFingerprintSeparatorsAreIgnored() {
        let colons = stride(from: 0, to: fp.count, by: 2).map { i -> String in
            let start = fp.index(fp.startIndex, offsetBy: i)
            return String(fp[start..<fp.index(start, offsetBy: 2)])
        }.joined(separator: ":")
        let entry = ManualPairEntry.read(address: "https://box:4849", code: "C", fingerprint: colons)
        XCTAssertEqual(entry, .ready(url: URL(string: "https://box:4849")!, code: "C", fingerprint: fp))
    }

    func testHttpsWithoutFingerprintNamesIt() {
        XCTAssertEqual(ManualPairEntry.read(address: "https://box:4849", code: "C", fingerprint: ""), .needsFingerprint)
        XCTAssertEqual(ManualPairEntry.read(address: "https://box:4849", code: "C", fingerprint: "abcd"), .needsFingerprint)
        XCTAssertTrue(ManualPairEntry.needsFingerprint.hint?.contains("Advanced") == true)
    }

    func testPlainHttpNeedsNoFingerprint() {
        XCTAssertEqual(ManualPairEntry.read(address: "http://box.ts.net:4849", code: "C", fingerprint: ""),
                       .ready(url: URL(string: "http://box.ts.net:4849")!, code: "C", fingerprint: nil))
    }

    func testMissingAddressComesBeforeMissingCode() {
        XCTAssertEqual(ManualPairEntry.read(address: "", code: "", fingerprint: ""), .needsAddress)
        XCTAssertEqual(ManualPairEntry.read(address: "not a url", code: "C", fingerprint: ""), .needsAddress)
        XCTAssertEqual(ManualPairEntry.read(address: "https://box:4849", code: "", fingerprint: fp), .needsCode)
    }

    /// What `PairView.resolvedLink` did before the rules moved here, kept verbatim: both must agree on every input.
    private func oldRule(_ address: String, _ code: String, _ fingerprint: String) -> ManualPairEntry? {
        guard let url = URL(string: address.trimmingCharacters(in: .whitespaces)), url.host != nil, !code.isEmpty else { return nil }
        let fp = fingerprint.lowercased().filter(\.isHexDigit)
        if url.scheme == "https" && fp.count != 64 { return nil }
        return .ready(url: url, code: code, fingerprint: fp.isEmpty ? nil : fp)
    }

    func testAcceptsAndRefusesWhatTheOldRulesDid() {
        let addresses = ["", " ", "box", "box:4849", "192.168.1.5:4849", "not a url", "http://", "https://box:4849", " https://box:4849\t",
                         "https://box:4849\n", "HTTPS://box:4849", "http://box:4849", "ftp://box", "https://box/path?q=1"]
        let codes = ["", " ", "C", " ABCDE-FGHJK "]
        let fps = ["", " ", "zz", "abcd", fp, fp.uppercased(), " \(fp)\n", "fp=\(fp)", "xyz-\(fp)", String(fp.dropLast()), fp + "a"]
        var ready = 0
        for a in addresses { for c in codes { for f in fps {
            let entry = ManualPairEntry.read(address: a, code: c, fingerprint: f)
            let old = oldRule(a, c, f)
            if let old {
                ready += 1
                XCTAssertEqual(entry, old, "\(a)|\(c)|\(f)")
                XCTAssertNil(entry.hint)
            } else {
                // Refused: and it says what is missing.
                XCTAssertNotNil(entry.hint, "\(a)|\(c)|\(f)")
            }
        } } }
        XCTAssertGreaterThan(ready, 0)
    }

    func testPartialFingerprintIsKeptOnPlainHttp() {
        XCTAssertEqual(ManualPairEntry.read(address: "http://box:4849", code: "C", fingerprint: "ABcd"),
                       .ready(url: URL(string: "http://box:4849")!, code: "C", fingerprint: "abcd"))
        // Only hex digits count: "fp=" adds an "f", so this is 65 digits and refused.
        XCTAssertEqual(ManualPairEntry.read(address: "https://box:4849", code: "C", fingerprint: "fp=" + fp), .needsFingerprint)
    }

    func testIsEmpty() {
        XCTAssertTrue(ManualPairEntry.isEmpty(address: " ", code: "", fingerprint: "\n"))
        XCTAssertFalse(ManualPairEntry.isEmpty(address: "", code: "A", fingerprint: ""))
    }
}
