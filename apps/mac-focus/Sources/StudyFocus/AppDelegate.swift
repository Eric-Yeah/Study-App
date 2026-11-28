import AppKit
import ServiceManagement
import FocusCore

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private let service = FocusService()
    private var enforcer: Enforcer!
    private var statusItem: NSStatusItem!
    private var titleTimer: Timer?
    /// Hält macOS davon ab, die Timer dieser Fenster-losen App zu drosseln (App Nap). Der Rechner darf trotzdem schlafen.
    private var activity: NSObjectProtocol?

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        activity = ProcessInfo.processInfo.beginActivity(options: [.userInitiatedAllowingIdleSystemSleep], reason: "Study Focus fragt den Fokusstatus ab und sperrt Programme")
        enforcer = Enforcer(service: service)
        statusItem = NSStatusItem.system()
        statusItem.menu = NSMenu()
        statusItem.menu?.delegate = self
        service.onChange = { [weak self] in self?.refreshTitle() }
        let t = Timer(timeInterval: 1, repeats: true) { [weak self] _ in self?.refreshTitle() }
        RunLoop.main.add(t, forMode: .common)
        titleTimer = t
        refreshTitle()

        NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
            self?.service.poll() // nach dem Ruhezustand sofort neu fragen, der alte Stand gilt nicht mehr
        }
        service.start()
        if service.connection == nil {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in self?.connect() }
        }
    }

    // MARK: Menüleiste

    private func refreshTitle() {
        guard let button = statusItem.button else { return }
        let b = service.blocking
        let symbol = b.active && !service.isSuspended ? "lock.fill" : (service.connection == nil || service.failure != nil ? "exclamationmark.shield" : "lock.open")
        button.image = NSImage(systemSymbolName: symbol, accessibilityDescription: "Study Focus")
        button.title = b.active && !service.isSuspended ? " " + clockText(ms: b.remainingMs) : ""
        button.imagePosition = .imageLeading
    }

    private var statusLine: String {
        guard service.connection != nil else { return "Nicht verbunden" }
        switch service.failure {
        case .rejected: return "Verbindung abgelehnt (Code falsch oder getrennt)"
        case .rateLimited: return "Zu viele Anfragen, kurze Pause"
        case .server(let code): return "Serverfehler (\(code))"
        case .network:
            if let s = service.snapshot {
                let age = Int((service.nowMs - s.receivedAt) / 60_000)
                return "Keine Verbindung seit \(age) Min, Sperre nur eingeschränkt"
            }
            return "Keine Verbindung"
        case nil: break
        }
        guard let state = service.snapshot?.state else { return "Fragt den Server …" }
        let b = service.blocking
        if service.isSuspended { return "Sperre ausgesetzt" }
        if b.active { return "Fokus läuft · noch \(remainingText(ms: b.remainingMs)) · \(state.levelValue == .strict ? "streng" : "sanft")" }
        return state.apps.isEmpty ? "Keine Sperre aktiv (Liste leer oder aus)" : "Keine Sperre aktiv · \(state.apps.count) Programme auf der Liste"
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        let status = NSMenuItem(title: statusLine, action: nil, keyEquivalent: "")
        status.isEnabled = false
        menu.addItem(status)
        let c = service.counters
        let today = NSMenuItem(title: "Heute: \(c.hides)× verborgen, \(c.overrides)× umgangen", action: nil, keyEquivalent: "")
        today.isEnabled = false
        menu.addItem(today)
        menu.addItem(.separator())

        let suspend = NSMenuItem(title: "Sperre aussetzen …", action: #selector(suspend), keyEquivalent: "")
        suspend.target = self
        suspend.isEnabled = service.blocking.active && !service.isSuspended
        menu.addItem(suspend)
        let poll = NSMenuItem(title: "Jetzt abfragen", action: #selector(pollNow), keyEquivalent: "")
        poll.target = self
        poll.isEnabled = service.connection != nil
        menu.addItem(poll)

        let running = NSMenuItem(title: "Laufende Programme", action: nil, keyEquivalent: "")
        running.submenu = runningMenu()
        menu.addItem(running)
        menu.addItem(.separator())

        let connect = NSMenuItem(title: service.connection == nil ? "Verbinden …" : "Neu verbinden …", action: #selector(connect), keyEquivalent: "")
        connect.target = self
        menu.addItem(connect)
        if service.connection != nil {
            let off = NSMenuItem(title: "Verbindung trennen", action: #selector(disconnect), keyEquivalent: "")
            off.target = self
            menu.addItem(off)
        }
        let login = NSMenuItem(title: "Beim Anmelden starten", action: #selector(toggleLogin), keyEquivalent: "")
        login.target = self
        login.state = SMAppService.mainApp.status == .enabled ? .on : .off
        menu.addItem(login)
        menu.addItem(.separator())
        let quit = NSMenuItem(title: "Study Focus beenden", action: #selector(quit), keyEquivalent: "q")
        quit.target = self
        menu.addItem(quit)
    }

    /// Zeigt Name und Bundle-ID, damit man die ID in die Sperrliste der Study App eintragen kann (Anklicken kopiert sie).
    private func runningMenu() -> NSMenu {
        let m = NSMenu()
        let head = NSMenuItem(title: "Anklicken kopiert die Bundle-ID", action: nil, keyEquivalent: "")
        head.isEnabled = false
        m.addItem(head)
        m.addItem(.separator())
        let apps = NSWorkspace.shared.runningApplications
            .filter { $0.activationPolicy == .regular && $0.bundleIdentifier != nil }
            .sorted { ($0.localizedName ?? "").localizedCaseInsensitiveCompare($1.localizedName ?? "") == .orderedAscending }
        for app in apps {
            let id = app.bundleIdentifier ?? ""
            let listed = service.snapshot.map { matchesBlocked(id: id, name: app.localizedName, list: $0.state.apps, neverBlock: $0.state.neverBlock) } ?? false
            let item = NSMenuItem(title: "\(app.localizedName ?? id)  ·  \(id)", action: #selector(copyId(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = id
            item.state = listed ? .on : .off
            if let icon = app.icon {
                let small = icon.copy() as? NSImage ?? icon
                small.size = NSSize(width: 16, height: 16)
                item.image = small
            }
            m.addItem(item)
        }
        return m
    }

    // MARK: Aktionen

    @objc private func suspend() { enforcer.requestSuspension() }
    @objc private func pollNow() { service.poll() }
    @objc private func quit() { NSApp.terminate(nil) }

    @objc private func copyId(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(id, forType: .string)
    }

    @objc private func disconnect() {
        service.disconnect()
        enforcer.closeOverlay()
    }

    @objc private func toggleLogin() {
        do {
            if SMAppService.mainApp.status == .enabled { try SMAppService.mainApp.unregister() } else { try SMAppService.mainApp.register() }
        } catch {
            alert("Autostart ließ sich nicht ändern", "\(error.localizedDescription)\n\nLege die App dafür in den Ordner „Programme“ und öffne sie von dort. Du kannst sie auch unter Systemeinstellungen → Allgemein → Anmeldeobjekte hinzufügen.")
        }
    }

    @objc private func connect() {
        activateSelf()
        let a = NSAlert()
        a.messageText = "Mit der Study App verbinden"
        a.informativeText = "Erzeuge in der Study App unter Einstellungen → Apps am Mac sperren einen Code, kopiere den Verbindungstext und füge ihn hier ein."
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 380, height: 24))
        field.placeholderString = "https://…/functions/v1/focus-state|FOC-…"
        a.accessoryView = field
        a.addButton(withTitle: "Verbinden")
        a.addButton(withTitle: "Abbrechen")
        a.window.initialFirstResponder = field
        guard a.runModal() == .alertFirstButtonReturn else { return }
        guard let c = parseConnectionText(field.stringValue) else {
            alert("Das ist kein Verbindungstext", "Er besteht aus einer https-Adresse, einem senkrechten Strich und dem Code, zum Beispiel https://…/functions/v1/focus-state|FOC-….")
            return
        }
        do { try service.connect(c) } catch { alert("Speichern fehlgeschlagen", error.localizedDescription) }
    }

    private func alert(_ title: String, _ text: String) {
        activateSelf()
        let a = NSAlert()
        a.messageText = title
        a.informativeText = text
        a.runModal()
    }
}

private extension NSStatusItem {
    static func system() -> NSStatusItem { NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength) }
}
