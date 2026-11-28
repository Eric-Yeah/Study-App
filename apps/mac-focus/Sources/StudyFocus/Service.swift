import AppKit
import FocusCore

enum Failure: Equatable {
    case network
    case rejected // 401: Code falsch oder Verbindung getrennt
    case rateLimited
    case server(Int)
}

/// Fragt den Server (Edge Function focus-state), hält den letzten Stand und rechnet mit der eigenen Uhr weiter.
final class FocusService {
    private(set) var snapshot: Snapshot?
    private(set) var failure: Failure?
    private(set) var counters: DayCounters
    var connection: Connection?
    var onChange: (() -> Void)?
    /// Wird nach jeder erfolgreichen Antwort aufgerufen (der Eingriff läuft sofort, ohne auf den nächsten Takt zu warten)
    var onFresh: (() -> Void)?
    private var lastPollAt: Double = 0

    /// Ausnahmen nach "Trotzdem öffnen": Schlüssel des Programms -> Ende (Millisekunden der eigenen Uhr)
    private var overrides: [String: Double] = [:]
    private(set) var suspendedUntil: Double = 0

    private var pollTimer: Timer?
    private var inFlight = false
    private var reportDirty: Bool
    private let session: URLSession

    init() {
        counters = CounterStore.load()
        connection = ConnectionStore.load()
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 8
        cfg.timeoutIntervalForResource = 15
        cfg.waitsForConnectivity = false
        cfg.httpCookieStorage = nil
        session = URLSession(configuration: cfg)
        reportDirty = counters.hides > 0 || counters.overrides > 0
        rollDay()
    }

    var nowMs: Double { Date().timeIntervalSince1970 * 1000 }

    var blocking: Blocking { FocusCore.blocking(snapshot, localNow: nowMs) }

    var isSuspended: Bool { nowMs < suspendedUntil }

    func decision(id: String?, name: String?) -> Decision {
        decide(id: id, name: name, snapshot: snapshot, localNow: nowMs, overrides: overrides, suspendedUntil: suspendedUntil)
    }

    // MARK: Ausnahmen und Zähler

    func grantOverride(id: String?, name: String?) {
        let minutes = Double(snapshot?.state.overrideMinutes ?? 5)
        overrides[overrideKey(id: id, name: name)] = nowMs + minutes * 60_000
        countOverride()
    }

    func suspend() {
        let minutes = Double(snapshot?.state.overrideMinutes ?? 5)
        suspendedUntil = nowMs + minutes * 60_000
        countOverride()
        onChange?()
    }

    func countHide() { bump { $0.hides += 1 } }

    private func countOverride() { bump { $0.overrides += 1 } }

    private func bump(_ f: (inout DayCounters) -> Void) {
        rollDay()
        f(&counters)
        CounterStore.save(counters)
        reportDirty = true
        onChange?()
    }

    private func rollDay() {
        let today = dayKey(Date())
        if counters.date != today {
            counters = DayCounters(date: today)
            CounterStore.save(counters)
            reportDirty = false
        }
    }

    // MARK: Abfrage

    func start() { poll() }

    func connect(_ c: Connection) throws {
        try ConnectionStore.save(c)
        connection = c
        snapshot = nil
        failure = nil
        poll()
    }

    func disconnect() {
        ConnectionStore.clear()
        connection = nil
        snapshot = nil
        failure = nil
        pollTimer?.invalidate()
        onChange?()
    }

    /// Fragt sofort nach, höchstens alle minGap Sekunden (mehrere Auslöser in kurzer Zeit zählen einmal).
    func pollSoon(minGap: Double, reason: String) {
        guard connection != nil, !inFlight, nowMs - lastPollAt >= minGap * 1000 else { return }
        log("Abfrage sofort: \(reason)")
        poll()
    }

    func poll() {
        pollTimer?.invalidate()
        guard let c = connection, let url = URL(string: c.url) else { onChange?(); return }
        guard !inFlight else { schedule(after: 3); return }
        inFlight = true
        lastPollAt = nowMs
        rollDay()
        let sent = counters
        let sendReport = reportDirty
        var req = URLRequest(url: url, timeoutInterval: 8)
        req.httpMethod = "POST"
        req.setValue(c.token, forHTTPHeaderField: "x-link-token")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body: [String: Any] = [:]
        if sendReport { body["report"] = ["date": sent.date, "hides": sent.hides, "overrides": sent.overrides] }
        req.httpBody = try? JSONSerialization.data(withJSONObject: body)
        session.dataTask(with: req) { [weak self] data, response, error in
            DispatchQueue.main.async { self?.finish(data: data, response: response, error: error, sent: sent, reported: sendReport) }
        }.resume()
    }

    private func finish(data: Data?, response: URLResponse?, error: Error?, sent: DayCounters, reported: Bool) {
        inFlight = false
        defer { onChange?() }
        guard error == nil, let http = response as? HTTPURLResponse else {
            failure = .network
            log("Abfrage fehlgeschlagen: \(error?.localizedDescription ?? "keine Antwort")")
            schedule(after: nextPollDelay(snapshot, failed: true))
            return
        }
        switch http.statusCode {
        case 200:
            guard let data, let state = try? JSONDecoder().decode(ServerState.self, from: data), state.ok else {
                failure = .server(200)
                schedule(after: 30)
                return
            }
            snapshot = Snapshot(state: state, receivedAt: nowMs)
            failure = nil
            if reported && counters == sent { reportDirty = false }
            log("Antwort: aktiv=\(state.active) Stufe=\(state.level) Apps=\(state.apps.count) Rest=\(Int(blocking.remainingMs / 1000)) s")
            schedule(after: nextPollDelay(snapshot, failed: false))
            onFresh?()
        case 401:
            failure = .rejected
            schedule(after: 60)
        case 429:
            failure = .rateLimited
            schedule(after: 60)
        default:
            failure = .server(http.statusCode)
            schedule(after: 30)
        }
    }

    private func schedule(after seconds: Double) {
        pollTimer?.invalidate()
        let t = Timer(timeInterval: max(1, seconds), repeats: false) { [weak self] _ in self?.poll() }
        RunLoop.main.add(t, forMode: .common)
        pollTimer = t
    }
}
