// swift-tools-version:5.3

import PackageDescription

let package = Package(
  name: "tauri-plugin-mail-background",
  platforms: [
    .iOS(.v13),
  ],
  products: [
    .library(
      name: "tauri-plugin-mail-background",
      type: .static,
      targets: ["tauri-plugin-mail-background"])
  ],
  dependencies: [
    .package(name: "Tauri", path: "../.tauri/tauri-api")
  ],
  targets: [
    .target(
      name: "tauri-plugin-mail-background",
      dependencies: [
        .byName(name: "Tauri")
      ],
      path: "Sources")
  ]
)
