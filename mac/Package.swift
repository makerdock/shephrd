// swift-tools-version:6.0
// Shephrd for macOS: a native SwiftUI dashboard over herdr coding-agent fleets.
// Talks to the TypeScript server in ../server over http://127.0.0.1:4848/api (docs/API.md).
import PackageDescription

let package = Package(
    name: "Shephrd",
    platforms: [.macOS(.v14)],
    dependencies: [
        // Thinking Orbs (MIT, github.com/yogesharc/thinking-orbs): the voice orb's dotted-sphere animations.
        .package(url: "https://github.com/yogesharc/thinking-orbs", from: "0.1.2"),
    ],
    targets: [
        .executableTarget(
            name: "Shephrd",
            dependencies: [.product(name: "ThinkingOrbs", package: "thinking-orbs")],
            path: "Sources/Shephrd",
            // Swift 5 language mode: the app is main-actor UI code plus a few URLSession tasks,
            // and strict Sendable checking adds noise without catching anything real here.
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
        // `swift test`: pure parsers (ChatRefs) tested through `@testable import Shephrd`.
        .testTarget(
            name: "ShephrdTests",
            dependencies: ["Shephrd"],
            path: "Tests/ShephrdTests",
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
    ]
)
