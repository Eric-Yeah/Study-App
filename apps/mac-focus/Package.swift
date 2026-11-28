// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "StudyFocus",
    platforms: [.macOS(.v13)],
    products: [
        .executable(name: "StudyFocus", targets: ["StudyFocus"]),
    ],
    targets: [
        // Reine Logik ohne Oberfläche (Sperrliste, Zeitrechnung, Entscheidung), unabhängig testbar
        .target(name: "FocusCore"),
        // Menüleisten-App
        .executableTarget(name: "StudyFocus", dependencies: ["FocusCore"]),
        .testTarget(name: "FocusCoreTests", dependencies: ["FocusCore"]),
    ]
)
