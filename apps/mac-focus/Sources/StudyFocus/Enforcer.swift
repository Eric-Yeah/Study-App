import AppKit
import FocusCore

/// Beobachtet Programme und greift ein: sanft verbergen oder streng mit Wartezeit.
final class Enforcer {
    private let service: FocusService
    private let toast = Toast()
    private var overlay: Overlay?
    private var lastToast: [String: Date] = [:]
    /// hide() wirkt erst nach einem Augenblick und meldet immer false: Mehrere Ereignisse in derselben Sekunde zählen nur einmal.
    private var hideRequested: [pid_t: Date] = [:]
    private var tick: Timer?

    init(service: FocusService) {
        self.service = service
        let center = NSWorkspace.shared.notificationCenter
        for name in [NSWorkspace.didActivateApplicationNotification, NSWorkspace.didLaunchApplicationNotification] {
            center.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
                if let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication { self?.handle(app) }
            }
        }
        let t = Timer(timeInterval: 1, repeats: true) { [weak self] _ in self?.sweep() }
        RunLoop.main.add(t, forMode: .common)
        tick = t
    }

    /// Jede Sekunde: sperren, was auf der Liste steht und wieder sichtbar wurde. Beendet den Bildschirm, wenn nichts mehr gesperrt ist.
    private func sweep() {
        let b = service.blocking
        if !b.active || service.isSuspended {
            closeOverlay()
            return
        }
        overlay?.model.remaining = remainingText(ms: b.remainingMs)
        for app in NSWorkspace.shared.runningApplications where app.activationPolicy == .regular { handle(app) }
    }

    private func handle(_ app: NSRunningApplication) {
        guard app.activationPolicy == .regular, app.processIdentifier != ProcessInfo.processInfo.processIdentifier else { return }
        let id = app.bundleIdentifier
        let name = app.localizedName
        let decision = service.decision(id: id, name: name)
        guard decision != .allow else { return }
        // Nur was der Nutzer gerade nach vorn geholt hat, wird gezählt und gemeldet. Im Hintergrund wird still verborgen.
        let wasActive = app.isActive
        if !app.isHidden {
            let pid = app.processIdentifier
            if let last = hideRequested[pid], Date().timeIntervalSince(last) < 1.5 { return }
            hideRequested[pid] = Date()
            // Der Rückgabewert von hide() ist unzuverlässig (false, obwohl es wirkt), darum zählt die Anfrage
            _ = app.hide()
            log("verborgen: \(name ?? "?") (\(id ?? "-")) vorn=\(wasActive)")
            if wasActive { service.countHide() }
        }
        guard wasActive else { return }
        let label = name ?? id ?? "Dieses Programm"
        switch decision {
        case .hide:
            let key = overrideKey(id: id, name: name)
            if let last = lastToast[key], Date().timeIntervalSince(last) < 5 { return }
            lastToast[key] = Date()
            toast.show("\(label) ist im Fokus gesperrt · noch \(remainingText(ms: service.blocking.remainingMs))")
        case .challenge:
            showOverlay(forApp: app, label: label)
        case .allow:
            break
        }
    }

    private func showOverlay(forApp app: NSRunningApplication, label: String) {
        if let o = overlay, o.appId == app.bundleIdentifier, o.appName == app.localizedName { return }
        closeOverlay()
        let state = service.snapshot?.state
        let model = OverlayModel(title: "\(label) ist im Fokus gesperrt",
                                 detail: "Die Konzentrationsphase läuft noch. Danach ist es wieder frei.",
                                 proceedLabel: "Trotzdem öffnen",
                                 remaining: remainingText(ms: service.blocking.remainingMs),
                                 waitSeconds: state?.waitSeconds ?? 20)
        let o = Overlay(model: model, appId: app.bundleIdentifier, appName: app.localizedName)
        model.onBack = { [weak self] in
            _ = app.hide()
            self?.closeOverlay()
        }
        model.onProceed = { [weak self] in
            self?.service.grantOverride(id: app.bundleIdentifier, name: app.localizedName)
            self?.closeOverlay()
            app.unhide()
            activateApp(app)
        }
        overlay = o
    }

    /// Menü "Sperre aussetzen": sanft sofort nach Bestätigung, streng erst nach der Wartezeit.
    func requestSuspension() {
        guard service.blocking.active, !service.isSuspended else { return }
        let state = service.snapshot?.state
        if state?.levelValue == .strict {
            closeOverlay()
            let minutes = state?.overrideMinutes ?? 5
            let model = OverlayModel(title: "Sperre aussetzen?",
                                     detail: "Alle gesperrten Programme sind dann \(minutes) Minuten frei. Das zählt als Umgehung.",
                                     proceedLabel: "Sperre aussetzen",
                                     remaining: remainingText(ms: service.blocking.remainingMs),
                                     waitSeconds: state?.waitSeconds ?? 20)
            let o = Overlay(model: model, appId: nil, appName: nil)
            model.onBack = { [weak self] in self?.closeOverlay() }
            model.onProceed = { [weak self] in
                self?.service.suspend()
                self?.closeOverlay()
            }
            overlay = o
        } else {
            let alert = NSAlert()
            alert.messageText = "Sperre für \(state?.overrideMinutes ?? 5) Minuten aussetzen?"
            alert.informativeText = "Das zählt als Umgehung."
            alert.addButton(withTitle: "Weiter fokussieren")
            alert.addButton(withTitle: "Aussetzen")
            activateSelf()
            if alert.runModal() == .alertSecondButtonReturn { service.suspend() }
        }
    }

    func closeOverlay() {
        overlay?.close()
        overlay = nil
    }
}
