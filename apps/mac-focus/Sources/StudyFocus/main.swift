import AppKit

// Menüleisten-App ohne Dock-Symbol (Study Focus). Beschreibung: apps/mac-focus/README.md
let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.run()
