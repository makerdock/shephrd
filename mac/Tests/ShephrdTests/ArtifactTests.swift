import Foundation
import XCTest
@testable import Shephrd

/// HTML artifacts: ids in chat text become chips (only known ones), viewer URLs map to server paths, and the viewer's
/// navigation rule keeps the page inside its own artifact.
final class ArtifactTests: XCTestCase {
    let known = "art-0123456789ab"
    lazy var context = ChatRefContext(isArtifact: { [known] in $0 == known })

    func testArtifactIdsBecomeChipsOnlyWhenKnown() {
        let text = "Report is up: art-0123456789ab (and art-ffffffffffff, which nobody published). See (art-0123456789ab)."
        let found = ChatRefs.find(in: text, context: context)
        XCTAssertEqual(found.map(\.ref), [.artifact(id: known), .artifact(id: known)])
        XCTAssertEqual((text as NSString).substring(with: found[1].range), "(art-0123456789ab)", "brackets are absorbed")
        XCTAssertTrue(ChatRefs.find(in: "xart-0123456789ab art-0123456789abc art-0123456789AB", context: context).isEmpty)
        XCTAssertEqual(Artifact.ids(in: "art-0123456789ab art-0123456789ab art-aaaaaaaaaaaa"), [known, "art-aaaaaaaaaaaa"])
    }

    func testViewerURLsMapToTheirOwnServerPath() {
        XCTAssertEqual(ArtifactWeb.serverPath(for: ArtifactWeb.entryURL(known))?.path, "artifacts/\(known)/")
        XCTAssertEqual(ArtifactWeb.serverPath(for: URL(string: "shephrd-artifact://\(known)/img/a%20b.png")!)?.path, "artifacts/\(known)/img/a%20b.png")
        XCTAssertNil(ArtifactWeb.serverPath(for: URL(string: "shephrd-artifact://state/")!), "only artifact ids as hosts")
        XCTAssertNil(ArtifactWeb.serverPath(for: URL(string: "http://127.0.0.1:4848/api/state")!))
    }

    func testNavigationStaysInsideTheArtifact() {
        func d(_ s: String, clicked: Bool = false) -> ArtifactWeb.Decision {
            ArtifactWeb.decide(URL(string: s), artifactId: known, isMainFrame: true, userClicked: clicked)
        }
        XCTAssertEqual(d("shephrd-artifact://\(known)/page2.html"), .allow)
        XCTAssertEqual(d("shephrd-artifact://art-ffffffffffff/"), .cancel, "another artifact")
        XCTAssertEqual(d("https://example.com", clicked: true), .openExternally(URL(string: "https://example.com")!))
        XCTAssertEqual(d("https://example.com"), .cancel, "a script redirect never leaves")
        XCTAssertEqual(d("http://127.0.0.1:4848/api/state"), .cancel)
        XCTAssertEqual(d("data:text/html,<p>x"), .cancel)
        XCTAssertEqual(d("file:///etc/passwd", clicked: true), .cancel)
        XCTAssertEqual(d("javascript:alert(1)", clicked: true), .cancel)
        XCTAssertEqual(d("about:blank"), .allow)
    }
}
