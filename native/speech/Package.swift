// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "YakitoriSpeech",
    platforms: [.macOS(.v14)],
    products: [.executable(name: "yakitori-speech", targets: ["SpeechServer"])],
    dependencies: [.package(path: "../application-proxy")],
    targets: [
        .executableTarget(name: "SpeechServer", dependencies: [
            .product(name: "ApplicationProxy", package: "application-proxy")
        ])
    ]
)
