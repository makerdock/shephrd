import Foundation
import XCTest
@testable import Shephrd

/// The credits status: the wire shape (lenient), the words ("x of y used", the reset), the tones and the chip.
final class CreditsFormattingTests: XCTestCase {
    func testDecodesLeniently() throws {
        let json = """
        {"providers":[
          {"id":"llm","label":"LLM","icon":"brain","state":"warn","used":34,"limit":40,"balance":6,"unit":"usd","resetsAt":1800000000000,"fetchedAt":1,"stale":false,"hint":null,"error":null,"history":[{"t":1,"used":3,"balance":null}]},
          {"id":"nomac","label":"NoMac","state":"future_state"},
          {"label":"no id"}],
         "worst":"warn","range":"24h","fetchedAt":5}
        """
        let r = try JSONDecoder().decode(CreditsResponse.self, from: Data(json.utf8))
        XCTAssertEqual(r.providers.map(\.id), ["llm", "nomac"])  // the one with no id is skipped
        XCTAssertEqual(r.providers[0].state, .warn)
        XCTAssertEqual(r.providers[1].state, .unknown)
        XCTAssertNil(r.providers[1].limit)
        XCTAssertEqual(r.providers[0].history.first?.value, 3)
    }

    /// The range goes in the query: in the path its "?" was encoded and every read was a 404.
    func testTheRequestURL() {
        let req = APIClient().request("GET", "credits", query: APIClient.creditsQuery(range: .week, refresh: true))
        XCTAssertEqual(req.url?.path, "/api/credits")
        XCTAssertEqual(req.url?.query, "range=7d&refresh=1")
        XCTAssertEqual(APIClient.creditsQuery(range: .day, refresh: false).map(\.name), ["range"])
    }

    func testAStaleReadingIsNotOk() {
        let r = CreditsResponse(providers: [
            CreditSnapshot(id: "a", label: "A", state: .ok), CreditSnapshot(id: "b", label: "B", state: .ok, stale: true)])
        XCTAssertEqual(CreditsFormatting.chip(r).text, "B out of date")
        XCTAssertEqual(CreditsFormatting.chip(r).tone, .quiet)
    }

    func testABalanceRunsOutRatherThanOverQuota() {
        func chip(_ s: CreditState) -> String {
            CreditsFormatting.chip(CreditsResponse(providers: [CreditSnapshot(id: "n", label: "NoMac credit", state: s, balance: 0.8, unit: "usd")])).text
        }
        XCTAssertEqual(chip(.over), "NoMac credit almost out")
        XCTAssertEqual(chip(.warn), "NoMac credit low")
    }

    func testUsageWords() {
        let usd = CreditSnapshot(id: "a", label: "A", state: .ok, used: 12.4, limit: 40, unit: "usd")
        XCTAssertEqual(CreditsFormatting.usage(usd), "$12.40 of $40.00 used")
        XCTAssertEqual(CreditsFormatting.remaining(usd), "$27.60 left")
        let over = CreditSnapshot(id: "a", label: "A", state: .over, used: 45, limit: 40, unit: "usd")
        XCTAssertEqual(CreditsFormatting.remaining(over), "$5.00 over")
        XCTAssertEqual(CreditsFormatting.usage(CreditSnapshot(id: "g", label: "G", used: 1800, limit: 2000, unit: "minutes")), "1,800 min of 2,000 min used")
        XCTAssertEqual(CreditsFormatting.usage(CreditSnapshot(id: "n", label: "N", balance: 2.4, unit: "usd")), "$2.40 left")
        XCTAssertEqual(CreditsFormatting.usage(CreditSnapshot(id: "n", label: "N", state: .notConnected)), "Not connected")
    }

    func testFractionIsCappedAndNeedsALimit() {
        XCTAssertEqual(CreditsFormatting.fraction(CreditSnapshot(id: "a", label: "A", used: 50, limit: 100)), 0.5)
        XCTAssertEqual(CreditsFormatting.fraction(CreditSnapshot(id: "a", label: "A", used: 150, limit: 100)), 1)
        XCTAssertNil(CreditsFormatting.fraction(CreditSnapshot(id: "a", label: "A", used: 5)))
    }

    func testResetText() {
        let now = Date(timeIntervalSince1970: 1_000_000)
        func s(_ secs: Double) -> CreditSnapshot { CreditSnapshot(id: "a", label: "A", resetsAt: (1_000_000 + secs) * 1000) }
        XCTAssertEqual(CreditsFormatting.reset(s(3 * 86_400), now: now), "resets in 3 d")
        XCTAssertEqual(CreditsFormatting.reset(s(5 * 3600), now: now), "resets in 5 h")
        XCTAssertEqual(CreditsFormatting.reset(s(1200), now: now), "resets in 20 min")
        XCTAssertNil(CreditsFormatting.reset(s(-5), now: now))
        XCTAssertNil(CreditsFormatting.reset(CreditSnapshot(id: "a", label: "A"), now: now))
    }

    func testTonesAndTheChipWorstWins() {
        XCTAssertEqual(CreditsFormatting.tone(.warn), .warn)
        XCTAssertEqual(CreditsFormatting.tone(.notConnected), .quiet)
        let r = CreditsResponse(providers: [
            CreditSnapshot(id: "a", label: "A", state: .ok), CreditSnapshot(id: "b", label: "B", state: .warn),
            CreditSnapshot(id: "c", label: "C", state: .over), CreditSnapshot(id: "d", label: "D", state: .notConnected)])
        XCTAssertEqual(CreditsFormatting.attention(r).map(\.id), ["c", "b"])
        XCTAssertEqual(CreditsFormatting.chip(r).text, "C over quota")
        XCTAssertEqual(CreditsFormatting.chip(r).tone, .over)
        let quiet = CreditsResponse(providers: [CreditSnapshot(id: "d", label: "D", state: .notConnected)])
        XCTAssertEqual(CreditsFormatting.chip(quiet).tone, .quiet)
        XCTAssertEqual(CreditsFormatting.chip(CreditsResponse(providers: [CreditSnapshot(id: "a", label: "A", state: .ok)])).text, "Credits ok")
    }
}
