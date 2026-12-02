// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "ApplicationProxy",
    platforms: [.macOS(.v14)],
    products: [.library(name: "ApplicationProxy", targets: ["ApplicationProxy"])],
    targets: [.target(name: "ApplicationProxy")]
)
