import XCTest
import ImageIO
@testable import Shephrd

/// `CanvasPasteboard.read` over a fake pasteboard: priority, caps, PNG validation, TIFF conversion, hostile SVGs.
final class CanvasPasteboardTests: XCTestCase {
    struct Fake: CanvasPasteboardSource {
        var types: [String: Data] = [:]
        var files: [URL: Data] = [:]
        var order: [URL] = []
        func data(for type: String) -> Data? { types[type] }
        func fileURLs() -> [URL] { order }
        func fileData(at url: URL, maxBytes: Int) -> Data? { files[url].flatMap { $0.count <= maxBytes ? $0 : nil } }
    }

    // MARK: fixtures

    /// A real PNG/TIFF of w×h through ImageIO (tiny pixel data compresses well).
    static func image(_ type: String, _ w: Int, _ h: Int) -> Data {
        let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        ctx.setFillColor(red: 1, green: 0, blue: 0, alpha: 1)
        ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
        let out = NSMutableData()
        let dest = CGImageDestinationCreateWithData(out, type as CFString, 1, nil)!
        CGImageDestinationAddImage(dest, ctx.makeImage()!, nil)
        CGImageDestinationFinalize(dest)
        return out as Data
    }

    /// A header-only PNG claiming w×h (what a decompression bomb looks like to the reader).
    static func fakePNG(_ w: UInt32, _ h: UInt32) -> Data {
        var d = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13]) + Data("IHDR".utf8)
        for v in [w, h] { d += Data([UInt8(v >> 24), UInt8((v >> 16) & 255), UInt8((v >> 8) & 255), UInt8(v & 255)]) }
        return d + Data([8, 6, 0, 0, 0, 0, 0, 0, 0])
    }

    static let goodSVG = ##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect x="1" y="1" width="8" height="8" fill="#f00"/></svg>"##

    func read(_ f: Fake) -> CanvasPastePayload? { CanvasPasteboard.read(f) }
    func svgPayload(_ s: String) -> CanvasPastePayload? { read(Fake(types: ["public.svg-image": Data(s.utf8)])) }

    // MARK: basics

    func testEmptyPasteboardIsNil() {
        XCTAssertNil(read(Fake()))
        XCTAssertNil(read(Fake(types: ["public.utf8-plain-text": Data("hi".utf8)])))
    }

    func testPNGPassesThroughAsBase64() throws {
        let png = Self.image("public.png", 4, 3)
        let p = try XCTUnwrap(read(Fake(types: ["public.png": png])))
        XCTAssertEqual(p.png, png.base64EncodedString())
        XCTAssertNil(p.svg)
    }

    func testPayloadJSONOmitsMissingKeys() throws {
        let p = try XCTUnwrap(svgPayload(Self.goodSVG))
        let obj = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(p.json().utf8)) as? [String: Any])
        XCTAssertEqual(Set(obj.keys), ["svg"])
        XCTAssertTrue(p.pasteScript().hasPrefix("window.shephrdCanvas && window.shephrdCanvas.paste({"))
    }

    // MARK: priority

    func testPriorityIsSVGThenPNGThenTIFFThenFile() throws {
        let png = Self.image("public.png", 2, 2), tiff = Self.image("public.tiff", 2, 2)
        let url = URL(fileURLWithPath: "/tmp/a.png")
        var f = Fake(types: ["public.svg-image": Data(Self.goodSVG.utf8), "public.png": png, "public.tiff": tiff], files: [url: png], order: [url])
        XCTAssertNotNil(try XCTUnwrap(read(f)).svg); XCTAssertNil(read(f)?.png)
        f.types["public.svg-image"] = nil
        XCTAssertEqual(read(f)?.png, png.base64EncodedString())
        f.types["public.png"] = nil
        XCTAssertNotNil(read(f)?.png)   // from the TIFF
        XCTAssertNotEqual(read(f)?.png, png.base64EncodedString())
        f.types["public.tiff"] = nil
        XCTAssertEqual(read(f)?.png, png.base64EncodedString())   // from the file
    }

    func testRejectedSVGFallsThroughToPNG() throws {
        let png = Self.image("public.png", 2, 2)
        let f = Fake(types: ["public.svg-image": Data("<svg xmlns='http://www.w3.org/2000/svg'><script>x()</script></svg>".utf8), "public.png": png])
        let p = try XCTUnwrap(read(f))
        XCTAssertNil(p.svg)
        XCTAssertEqual(p.png, png.base64EncodedString())
    }

    func testHTMLRidesAlongUntouchedAndAloneIsAPayload() throws {
        let html = "<meta charset='utf-8'><span data-figma='abc'>é</span>"
        let alone = try XCTUnwrap(read(Fake(types: ["public.html": Data(html.utf8)])))
        XCTAssertEqual(alone.html, html)
        XCTAssertNil(alone.svg); XCTAssertNil(alone.png)
        let both = try XCTUnwrap(read(Fake(types: ["public.html": Data(html.utf8), "public.svg-image": Data(Self.goodSVG.utf8)])))
        XCTAssertEqual(both.html, html)
        XCTAssertNotNil(both.svg)
        let huge = Data(repeating: 0x61, count: CanvasPasteLimits.htmlBytes + 1)
        XCTAssertNil(read(Fake(types: ["public.html": huge])))
    }

    // MARK: PNG caps and validation

    func testPNGWithoutSignatureIsRejected() {
        var bad = Self.image("public.png", 2, 2)
        bad[0] = 0x00
        XCTAssertNil(read(Fake(types: ["public.png": bad])))
        XCTAssertNil(read(Fake(types: ["public.png": Data("not a png at all, just text........".utf8)])))
        XCTAssertNil(read(Fake(types: ["public.png": Data([0x89, 0x50])])))
    }

    func testHugeDimensionsAreRejectedFromTheHeader() {
        XCTAssertNotNil(read(Fake(types: ["public.png": Self.fakePNG(100, 100)])))
        XCTAssertNil(read(Fake(types: ["public.png": Self.fakePNG(100_000, 10)])))        // side
        XCTAssertNil(read(Fake(types: ["public.png": Self.fakePNG(8000, 8000)])))         // pixels (64 M)
        XCTAssertNil(read(Fake(types: ["public.png": Self.fakePNG(0, 10)])))
    }

    func testHugeByteCountIsRejected() {
        var big = Self.fakePNG(10, 10)
        big.append(Data(count: CanvasPasteLimits.pngBytes))
        XCTAssertNil(read(Fake(types: ["public.png": big])))
    }

    // MARK: TIFF and files

    func testTIFFIsConvertedToAValidPNG() throws {
        let p = try XCTUnwrap(read(Fake(types: ["public.tiff": Self.image("public.tiff", 5, 7)])))
        let png = try XCTUnwrap(Data(base64Encoded: try XCTUnwrap(p.png)))
        XCTAssertTrue(CanvasPasteboard.validPNG(png))
        let src = try XCTUnwrap(CGImageSourceCreateWithData(png as CFData, nil))
        let props = try XCTUnwrap(CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any])
        XCTAssertEqual(props[kCGImagePropertyPixelWidth] as? Int, 5)
        XCTAssertEqual(props[kCGImagePropertyPixelHeight] as? Int, 7)
    }

    func testGarbageTIFFIsNil() {
        XCTAssertNil(read(Fake(types: ["public.tiff": Data("garbage".utf8)])))
    }

    func testFileURLsPickTheFirstImageAndSkipOthers() throws {
        let txt = URL(fileURLWithPath: "/tmp/n.txt"), jpg = URL(fileURLWithPath: "/tmp/p.jpg"), png = URL(fileURLWithPath: "/tmp/q.png")
        let jpeg = Self.image("public.jpeg", 3, 3)
        let f = Fake(files: [txt: Data("x".utf8), jpg: jpeg, png: Self.image("public.png", 2, 2)], order: [txt, jpg, png])
        let out = try XCTUnwrap(Data(base64Encoded: try XCTUnwrap(read(f)?.png)))
        XCTAssertTrue(CanvasPasteboard.validPNG(out))   // the JPEG, converted
        XCTAssertNil(read(Fake(files: [txt: Data("x".utf8)], order: [txt])))
    }

    // MARK: SVG sanitizing

    func testGoodSVGKeepsItsShapes() throws {
        let s = try XCTUnwrap(try XCTUnwrap(svgPayload(Self.goodSVG)).svg)
        XCTAssertTrue(s.contains("<rect"))
        XCTAssertTrue(s.contains("viewBox=\"0 0 10 10\""))
        XCTAssertTrue(s.contains("xmlns=\"http://www.w3.org/2000/svg\""))
    }

    func testSafeInternalReferencesSurvive() throws {
        let svg = ##"<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><defs><linearGradient id="a"><stop offset="0" stop-color="red"/></linearGradient><rect id="r" width="2" height="2" fill="url(#a)"/></defs><use xlink:href="#r"/><image href="data:image/png;base64,AAAA" width="1" height="1"/><text>a &amp; b</text></svg>"##
        let s = try XCTUnwrap(try XCTUnwrap(svgPayload(svg)).svg)
        XCTAssertTrue(s.contains("fill=\"url(#a)\""))
        XCTAssertTrue(s.contains("<use href=\"#r\">"))
        XCTAssertTrue(s.contains("data:image/png;base64,AAAA"))
        XCTAssertTrue(s.contains("a &amp; b"))
    }

    func testHostileSVGsAreRejected() {
        let ns = #"xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink""#
        let hostile = [
            "<svg \(ns)><script>alert(1)</script></svg>",
            "<svg \(ns)><SCRIPT>alert(1)</SCRIPT><g/></svg>".replacingOccurrences(of: "SCRIPT", with: "script"),
            "<svg \(ns)><foreignObject><div xmlns='http://www.w3.org/1999/xhtml'>hi</div></foreignObject></svg>",
            "<svg \(ns) onload=\"alert(1)\"><g/></svg>",
            "<svg \(ns)><rect width='1' height='1' onclick='alert(1)'/></svg>",
            "<svg \(ns)><image href=\"https://evil.example/x.png\" width=\"1\" height=\"1\"/></svg>",
            "<svg \(ns)><image xlink:href=\"//evil.example/x.png\" width=\"1\" height=\"1\"/></svg>",
            "<svg \(ns)><image href=\"file:///etc/passwd\" width=\"1\" height=\"1\"/></svg>",
            "<svg \(ns)><image href=\"data:image/svg+xml;base64,PHN2Zy8+\" width=\"1\" height=\"1\"/></svg>",
            "<svg \(ns)><use xlink:href=\"https://evil.example/s.svg#a\"/></svg>",
            "<svg \(ns)><rect width='1' height='1' fill=\"url(https://evil.example/p)\"/></svg>",
            "<svg \(ns)><rect width='1' height='1' style=\"fill:url( 'http://evil.example/p' )\"/></svg>",
            "<svg \(ns)><style>@import url(https://evil.example/a.css);</style></svg>",
            "<svg \(ns)><style>rect{fill:url(//evil.example/a)}</style></svg>",
            "<svg \(ns)><rect width='1' height='1' fill=\"java&#x73;cript:alert(1)\"/></svg>",
            "<svg \(ns)><animate attributeName='href' values='javascript:alert(1)'/></svg>",
            "<!DOCTYPE svg [<!ENTITY x SYSTEM \"file:///etc/passwd\">]><svg \(ns)><text>&x;</text></svg>",
            "<?xml version='1.0'?><!DOCTYPE svg PUBLIC '-//W3C//DTD SVG 1.1//EN' 'http://evil.example/x.dtd'><svg \(ns)/>",
            "<html><body>not svg</body></html>",
            "<svg \(ns)><g>unclosed",
            "",
        ]
        for h in hostile { XCTAssertNil(svgPayload(h)?.svg, "should reject: \(h)") }
    }

    /// `<a>` is not in the allowlist, so it goes with its children: the result is clean rather than rejected.
    func testAnchorWithJavascriptHrefIsDroppedNotKept() throws {
        let svg = "<svg xmlns='http://www.w3.org/2000/svg'><a href='javascript:alert(1)'><rect width='1' height='1'/></a><circle r='1'/></svg>"
        let s = try XCTUnwrap(try XCTUnwrap(svgPayload(svg)).svg)
        XCTAssertFalse(s.contains("javascript"))
        XCTAssertFalse(s.contains("<a"))
        XCTAssertTrue(s.contains("<circle"))
    }

    func testUnknownElementsAreDroppedWithTheirChildren() throws {
        let svg = #"<svg xmlns="http://www.w3.org/2000/svg" xmlns:sodipodi="x"><sodipodi:namedview inkscape:zoom="1"><rect id="gone" width="1" height="1"/></sodipodi:namedview><circle r="2" sodipodi:nodetypes="cc"/></svg>"#
        let s = try XCTUnwrap(try XCTUnwrap(svgPayload(svg)).svg)
        XCTAssertFalse(s.contains("gone"))
        XCTAssertFalse(s.contains("sodipodi"))
        XCTAssertTrue(s.contains("<circle r=\"2\">"))
    }

    func testOversizedAndTooDeepSVGsAreRejected() {
        let pad = String(repeating: "a", count: CanvasPasteLimits.svgBytes)
        XCTAssertNil(svgPayload("<svg xmlns='http://www.w3.org/2000/svg'><text>\(pad)</text></svg>")?.svg)
        let deep = String(repeating: "<g>", count: 200) + String(repeating: "</g>", count: 200)
        XCTAssertNil(svgPayload("<svg xmlns='http://www.w3.org/2000/svg'>\(deep)</svg>")?.svg)
        let many = String(repeating: "<g/>", count: CanvasPasteLimits.svgElements + 1)
        XCTAssertNil(svgPayload("<svg xmlns='http://www.w3.org/2000/svg'>\(many)</svg>")?.svg)
    }
}
