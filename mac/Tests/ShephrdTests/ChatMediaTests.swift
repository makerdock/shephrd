import XCTest
@testable import Shephrd

final class ChatMediaTests: XCTestCase {
    private func media(_ segs: [ChatMediaSegment]) -> [ChatMedia] {
        segs.flatMap { s -> [ChatMedia] in if case .media(let m) = s { return m } else { return [] } }
    }
    private func texts(_ segs: [ChatMediaSegment]) -> [String] {
        segs.compactMap { s in if case .text(let t) = s { return t } else { return nil } }
    }

    func testMarkdownImagesOnTheirOwnLinesBecomeOneGroup() {
        let text = """
        Two directions for the Overview:

        ![Overview redesign, option A (Mac)](/Users/me/.shephrd/worktrees/x/direction-a.png)
        ![(iPhone)](/Users/me/.shephrd/worktrees/x/direction-a-phone.png)

        Which one?
        """
        let segs = ChatMediaParser.segments(text)
        XCTAssertEqual(segs.count, 3)
        XCTAssertEqual(texts(segs), ["Two directions for the Overview:\n", "Which one?"])
        let m = media(segs)
        XCTAssertEqual(m.map(\.alt), ["Overview redesign, option A (Mac)", "(iPhone)"])
        XCTAssertEqual(m.map(\.kind), [.image, .image])
        XCTAssertEqual(m[0].localPath, "/Users/me/.shephrd/worktrees/x/direction-a.png")
    }

    func testBarePathsAndURLs() {
        let segs = ChatMediaParser.segments("""
        - /tmp/claude-1/shot one@2x.png
        - ~/Desktop/clip.mov
        https://example.com/a/b.webp?x=1
        """)
        let m = media(segs)
        XCTAssertEqual(m.map(\.src), ["/tmp/claude-1/shot one@2x.png", "~/Desktop/clip.mov", "https://example.com/a/b.webp?x=1"])
        XCTAssertEqual(m.map(\.kind), [.image, .video, .image])
        XCTAssertTrue(m[2].isRemote)
        XCTAssertEqual(texts(segs), [])
    }

    func testPathInProseStaysInTheTextAndShowsAfterIt() {
        let segs = ChatMediaParser.segments("I saved it to /tmp/claude-1/a.png and opened the PR.")
        XCTAssertEqual(segs, [.text("I saved it to /tmp/claude-1/a.png and opened the PR."),
                              .media([ChatMedia(src: "/tmp/claude-1/a.png", alt: "", kind: .image)])])
    }

    func testMarkdownImageInProseLeavesTheWords() {
        let segs = ChatMediaParser.segments("Option A: ![a](https://x.dev/a.jpg) looks best")
        XCTAssertEqual(texts(segs), ["Option A: looks best"])
        XCTAssertEqual(media(segs).map(\.alt), ["a"])
    }

    func testNotInCodeOrPlainLinks() {
        let text = """
        Run `open /tmp/claude-1/a.png` or see [the shot](/tmp/claude-1/b.png).
        ```
        /tmp/claude-1/c.png
        ![x](/tmp/claude-1/d.png)
        ```
        """
        XCTAssertEqual(media(ChatMediaParser.segments(text)), [])
        XCTAssertEqual(ChatMediaParser.segments("no media here"), [.text("no media here")])
        XCTAssertEqual(media(ChatMediaParser.segments("version 1.png is not a path; a/b.png neither")), [])
    }

    func testExistsFiltersBarePathsOnly() {
        let segs = ChatMediaParser.segments("/nope/a.png\n![b](/nope/b.png)", exists: { _ in false })
        XCTAssertEqual(media(segs).map(\.src), ["/nope/b.png"])
    }

    func testDuplicatesAndServerURLs() {
        let segs = ChatMediaParser.segments("![a](/api/media?path=%2Ftmp%2Fclaude-1%2Fv.mp4)\n/tmp/claude-1/x.png\n/tmp/claude-1/x.png")
        let m = media(segs)
        XCTAssertEqual(m.count, 2)
        XCTAssertEqual(m[0].kind, .video)
        XCTAssertEqual(m[0].localPath, "/tmp/claude-1/v.mp4")
        XCTAssertEqual(m[1].caption, "/tmp/claude-1/x.png")
    }

    func testAngleBracketSourceWithSpaces() {
        let m = ChatMediaParser.media(in: "![shot](</Users/me/Library/Application Support/CleanShot/a b.png>)")
        XCTAssertEqual(m.first?.localPath, "/Users/me/Library/Application Support/CleanShot/a b.png")
    }
}

final class ChatMediaLayoutTests: XCTestCase {
    func testRemovingBarePathsFromYourMessage() {
        let text = "The Overview shows images as text, see /tmp/claude-1/CleanShot at 1@2x.png"
        let m = ChatMediaParser.media(in: text)
        XCTAssertEqual(ChatMediaParser.removingBare(text, m), "The Overview shows images as text, see")
    }

    func testThumbnailSizeKeepsAspectWithinBounds() {
        XCTAssertEqual(MediaLayout.size(pixels: CGSize(width: 2880, height: 1800)), CGSize(width: 480, height: 300))
        XCTAssertEqual(MediaLayout.size(pixels: CGSize(width: 1179, height: 2556)), CGSize(width: 166, height: 360))
        XCTAssertEqual(MediaLayout.size(pixels: CGSize(width: 200, height: 100)), CGSize(width: 100, height: 50))
        XCTAssertEqual(MediaLayout.size(pixels: nil), CGSize(width: 480, height: 270))
    }
}

final class ChatMediaAttentionTests: XCTestCase {
    func testLocalFilesGoThroughTheMediaRouteEncoded() {
        let m = ChatMedia(src: "/tmp/claude-1/a+b & c.png", alt: "", kind: .image)
        XCTAssertEqual(m.attention?.url, "/api/media?path=%2Ftmp%2Fclaude-1%2Fa%2Bb%20%26%20c.png")
        XCTAssertEqual(m.attention?.isLocal, true)
        XCTAssertEqual(ChatMedia(src: "/api/media?path=%2Ftmp%2Fclaude-1%2Fv.mp4", alt: "", kind: .video).attention?.url,
                       "/api/media?path=%2Ftmp%2Fclaude-1%2Fv.mp4")
    }

    func testRemoteIsHttpsOnly() {
        XCTAssertEqual(ChatMedia(src: "https://x.dev/a.png", alt: "", kind: .image).attention?.url, "https://x.dev/a.png")
        XCTAssertNil(ChatMedia(src: "http://x.dev/a.png", alt: "", kind: .image).attention)
    }
}
