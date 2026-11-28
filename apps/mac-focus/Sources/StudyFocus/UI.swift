import AppKit
import SwiftUI
import FocusCore

func activateApp(_ app: NSRunningApplication) {
    if #available(macOS 14.0, *) { app.activate() } else { app.activate(options: [.activateIgnoringOtherApps]) }
}

func activateSelf() {
    if #available(macOS 14.0, *) { NSApp.activate() } else { NSApp.activate(ignoringOtherApps: true) }
}

// MARK: - Hinweis (sanfte Stufe)

final class Toast {
    private var panel: NSPanel?
    private var closer: Timer?

    func show(_ text: String) {
        close()
        let view = Text(text)
            .font(.system(size: 14, weight: .medium))
            .foregroundColor(.white)
            .padding(.horizontal, 18).padding(.vertical, 12)
            .background(Capsule().fill(Color.black.opacity(0.85)))
            .fixedSize()
        let host = NSHostingView(rootView: view)
        host.setFrameSize(host.fittingSize)
        let p = NSPanel(contentRect: NSRect(origin: .zero, size: host.fittingSize),
                        styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        p.contentView = host
        p.isOpaque = false
        p.backgroundColor = .clear
        p.hasShadow = true
        p.level = .statusBar
        p.ignoresMouseEvents = true
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
        if let screen = NSScreen.main ?? NSScreen.screens.first {
            let f = screen.visibleFrame
            p.setFrameOrigin(NSPoint(x: f.midX - p.frame.width / 2, y: f.maxY - p.frame.height - 24))
        }
        p.orderFrontRegardless()
        panel = p
        closer = Timer.scheduledTimer(withTimeInterval: 3.5, repeats: false) { [weak self] _ in self?.close() }
    }

    func close() {
        closer?.invalidate()
        panel?.orderOut(nil)
        panel = nil
    }
}

// MARK: - Bildschirm mit Wartezeit (strenge Stufe)

final class OverlayModel: ObservableObject {
    @Published var remaining: String
    let title: String
    let detail: String
    let proceedLabel: String
    let startedAt = Date()
    let waitSeconds: Int
    var onBack: () -> Void = {}
    var onProceed: () -> Void = {}

    init(title: String, detail: String, proceedLabel: String, remaining: String, waitSeconds: Int) {
        self.title = title
        self.detail = detail
        self.proceedLabel = proceedLabel
        self.remaining = remaining
        self.waitSeconds = waitSeconds
    }
}

struct OverlayView: View {
    @ObservedObject var model: OverlayModel

    var body: some View {
        TimelineView(.periodic(from: .now, by: 0.5)) { context in
            let waited = Int(context.date.timeIntervalSince(model.startedAt))
            let left = max(0, model.waitSeconds - waited)
            VStack(spacing: 18) {
                Image(systemName: "lock.fill").font(.system(size: 44)).foregroundColor(.white.opacity(0.9))
                Text(model.title).font(.system(size: 30, weight: .semibold)).foregroundColor(.white)
                Text(model.detail).font(.system(size: 16)).foregroundColor(.white.opacity(0.75))
                Text("Fokus: noch \(model.remaining)").font(.system(size: 20, weight: .medium).monospacedDigit()).foregroundColor(.white)
                    .padding(.top, 6)
                Button(action: model.onBack) {
                    Text("Zurück zum Lernen").font(.system(size: 17, weight: .semibold)).frame(width: 260, height: 30)
                }
                .keyboardShortcut(.defaultAction)
                .controlSize(.large)
                Button(action: model.onProceed) {
                    Text(left > 0 ? "\(model.proceedLabel) (in \(left) s)" : model.proceedLabel).frame(width: 260)
                }
                .keyboardShortcut(.cancelAction)
                .disabled(left > 0)
                .buttonStyle(.link)
                .foregroundColor(.white.opacity(left > 0 ? 0.4 : 0.85))
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }
}

final class OverlayWindow: NSWindow {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }
}

final class Overlay {
    let model: OverlayModel
    /// Das gesperrte Programm, falls es um eines geht (nicht beim Aussetzen der ganzen Sperre)
    let appId: String?
    let appName: String?
    private var windows: [NSWindow] = []

    init(model: OverlayModel, appId: String?, appName: String?) {
        self.model = model
        self.appId = appId
        self.appName = appName
        let mouse = NSEvent.mouseLocation
        let main = NSScreen.screens.first { $0.frame.contains(mouse) } ?? NSScreen.main ?? NSScreen.screens.first
        for screen in NSScreen.screens {
            let w = OverlayWindow(contentRect: screen.frame, styleMask: [.borderless], backing: .buffered, defer: false)
            w.level = .screenSaver
            w.isOpaque = false
            w.backgroundColor = NSColor.black.withAlphaComponent(0.9)
            w.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
            w.isReleasedWhenClosed = false
            if screen == main { w.contentView = NSHostingView(rootView: OverlayView(model: model)) }
            w.setFrame(screen.frame, display: true)
            windows.append(w)
        }
        activateSelf()
        for w in windows { w.orderFrontRegardless() }
        windows.first { $0.contentView != nil }?.makeKeyAndOrderFront(nil)
        log("Overlay zeigt: \(model.title)")
    }

    func close() {
        windows.forEach { $0.orderOut(nil) }
        windows.removeAll()
    }
}
