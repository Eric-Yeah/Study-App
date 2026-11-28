import Foundation

// Logik der Mac-App. Spiegelt packages/core/src/focusBlock.ts (Vergleich von Programmen, Schutzliste).
// Ob gerade gesperrt wird, berechnet der Server (Edge Function focus-state); hier wird nur mit der eigenen Uhr weitergerechnet.

public struct BlockedApp: Codable, Equatable {
    public var id: String
    public var name: String
    public init(id: String, name: String) {
        self.id = id
        self.name = name
    }
}

public struct PollSeconds: Codable, Equatable {
    public var idle: Double
    public var active: Double
    public init(idle: Double, active: Double) {
        self.idle = idle
        self.active = active
    }
}

public enum Level: String {
    case soft
    case strict
}

/// Antwort von focus-state.
public struct ServerState: Codable, Equatable {
    public var ok: Bool
    public var now: Double
    public var active: Bool
    public var until: Double?
    public var level: String
    public var waitSeconds: Int
    public var overrideMinutes: Int
    public var apps: [BlockedApp]
    public var neverBlock: [String]
    public var pollSeconds: PollSeconds
    public var offlineMaxMinutes: Double

    public init(ok: Bool = true, now: Double, active: Bool, until: Double?, level: String = "soft", waitSeconds: Int = 20,
                overrideMinutes: Int = 5, apps: [BlockedApp] = [], neverBlock: [String] = [],
                pollSeconds: PollSeconds = PollSeconds(idle: 30, active: 10), offlineMaxMinutes: Double = 5) {
        self.ok = ok
        self.now = now
        self.active = active
        self.until = until
        self.level = level
        self.waitSeconds = waitSeconds
        self.overrideMinutes = overrideMinutes
        self.apps = apps
        self.neverBlock = neverBlock
        self.pollSeconds = pollSeconds
        self.offlineMaxMinutes = offlineMaxMinutes
    }

    public var levelValue: Level { Level(rawValue: level) ?? .soft }
}

/// Letzte Antwort des Servers und der Zeitpunkt, an dem sie ankam (Millisekunden der Uhr dieses Macs).
public struct Snapshot: Equatable {
    public var state: ServerState
    public var receivedAt: Double
    public init(state: ServerState, receivedAt: Double) {
        self.state = state
        self.receivedAt = receivedAt
    }
}

public struct Blocking: Equatable {
    public var active: Bool
    /// Restzeit der Fokusphase in Millisekunden, nur bei active
    public var remainingMs: Double
    public static let off = Blocking(active: false, remainingMs: 0)
}

/// Wird gerade gesperrt? Die Serveruhr gibt das Ende vor, der Unterschied zur eigenen Uhr wird aus der Antwort berechnet.
/// Eine Antwort, die älter ist als offlineMaxMinutes (keine Verbindung, Ruhezustand), gilt nicht mehr: Im Zweifel nicht sperren.
public func blocking(_ snapshot: Snapshot?, localNow: Double) -> Blocking {
    guard let snap = snapshot, snap.state.active, let until = snap.state.until else { return .off }
    let age = localNow - snap.receivedAt
    // Die Uhr ist seit der Antwort zurückgesprungen oder die Antwort ist zu alt
    if age < -5_000 || age > snap.state.offlineMaxMinutes * 60_000 { return .off }
    let serverNow = localNow + (snap.state.now - snap.receivedAt)
    let remaining = until - serverNow
    return remaining > 0 ? Blocking(active: true, remainingMs: remaining) : .off
}

// MARK: - Programme vergleichen

func normalize(_ s: String) -> String {
    var t = s.precomposedStringWithCompatibilityMapping.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if t.hasSuffix(".app") { t = String(t.dropLast(4)) }
    return t.trimmingCharacters(in: .whitespacesAndNewlines)
}

/// Steht das Programm auf der Sperrliste? Mit Bundle-ID in der Liste zählt nur die ID, sonst der Name.
/// Programme aus neverBlock (Finder, Systemeinstellungen, diese App selbst ...) stehen nie auf der Liste.
public func matchesBlocked(id: String?, name: String?, list: [BlockedApp], neverBlock: [String]) -> Bool {
    let appId = (id ?? "").trimmingCharacters(in: .whitespaces).lowercased()
    if !appId.isEmpty, neverBlock.contains(where: { $0.lowercased() == appId }) { return false }
    let appName = normalize(name ?? "")
    for b in list {
        if !b.id.isEmpty {
            if !appId.isEmpty, b.id.lowercased() == appId { return true }
        } else if !appName.isEmpty, normalize(b.name) == appName {
            return true
        }
    }
    return false
}

/// Schlüssel für das Umgehen: Bundle-ID, sonst der Name.
public func overrideKey(id: String?, name: String?) -> String {
    let i = (id ?? "").trimmingCharacters(in: .whitespaces).lowercased()
    return i.isEmpty ? "name:" + normalize(name ?? "") : "id:" + i
}

// MARK: - Entscheidung

public enum Decision: Equatable {
    case allow
    /// Sanft: App verbergen und kurz Bescheid sagen
    case hide
    /// Streng: App verbergen und den Bildschirm mit Wartezeit zeigen
    case challenge
}

/// Was passiert mit diesem Programm jetzt? overrides: Schlüssel -> Ende der Ausnahme (Millisekunden der eigenen Uhr).
/// suspendedUntil: Ende einer ausdrücklich ausgesetzten Sperre.
public func decide(id: String?, name: String?, snapshot: Snapshot?, localNow: Double, overrides: [String: Double], suspendedUntil: Double) -> Decision {
    guard let snap = snapshot, blocking(snap, localNow: localNow).active else { return .allow }
    if localNow < suspendedUntil { return .allow }
    guard matchesBlocked(id: id, name: name, list: snap.state.apps, neverBlock: snap.state.neverBlock) else { return .allow }
    if let until = overrides[overrideKey(id: id, name: name)], localNow < until { return .allow }
    return snap.state.levelValue == .strict ? .challenge : .hide
}

/// Steht das Programm auf der Liste, obwohl gerade nicht gesperrt wird (Pause, Leerlauf, alter Stand)? Dann kann der Timer
/// inzwischen wieder laufen (zum Beispiel nach der Pause), und die App sollte sofort beim Server nachfragen statt auf die
/// nächste planmäßige Abfrage zu warten.
public func listedWhileIdle(id: String?, name: String?, snapshot: Snapshot?, localNow: Double) -> Bool {
    guard let snap = snapshot, !blocking(snap, localNow: localNow).active else { return false }
    return matchesBlocked(id: id, name: name, list: snap.state.apps, neverBlock: snap.state.neverBlock)
}

// MARK: - Verbindung

public struct Connection: Codable, Equatable {
    public var url: String
    public var token: String
    public init(url: String, token: String) {
        self.url = url
        self.token = token
    }
}

/// Verbindungstext aus der Study App: "https://…/functions/v1/focus-state|FOC-…".
public func parseConnectionText(_ text: String) -> Connection? {
    let parts = text.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: "|", omittingEmptySubsequences: false).map {
        $0.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    guard parts.count == 2 else { return nil }
    let url = parts[0], token = parts[1]
    guard let u = URL(string: url), u.scheme == "https", let host = u.host, !host.isEmpty, u.path.count > 1 else { return nil }
    guard token.count >= 20, token.count <= 200, token.rangeOfCharacter(from: .whitespacesAndNewlines) == nil else { return nil }
    return Connection(url: url, token: token)
}

// MARK: - Zähler je Tag

public struct DayCounters: Codable, Equatable {
    public var date: String
    public var hides: Int
    public var overrides: Int
    public init(date: String, hides: Int = 0, overrides: Int = 0) {
        self.date = date
        self.hides = hides
        self.overrides = overrides
    }
}

/// "2026-11-28" nach der Ortszeit (die Study App zählt auch nach Ortszeit).
public func dayKey(_ date: Date, calendar: Calendar = .current) -> String {
    let c = calendar.dateComponents([.year, .month, .day], from: date)
    return String(format: "%04d-%02d-%02d", c.year ?? 1970, c.month ?? 1, c.day ?? 1)
}

/// Wann wird als Nächstes beim Server nachgefragt?
public func nextPollDelay(_ snapshot: Snapshot?, failed: Bool) -> Double {
    guard let s = snapshot else { return 30 }
    if failed { return min(30, s.state.pollSeconds.active) }
    return max(2, s.state.active ? s.state.pollSeconds.active : s.state.pollSeconds.idle)
}

/// "12 Min" oder "45 s".
public func remainingText(ms: Double) -> String {
    let s = Int((ms / 1000).rounded(.up))
    if s >= 60 { return "\((s + 59) / 60) Min" }
    return "\(max(0, s)) s"
}

/// "12:34" für die Menüleiste.
public func clockText(ms: Double) -> String {
    let s = max(0, Int((ms / 1000).rounded(.up)))
    return String(format: "%d:%02d", s / 60, s % 60)
}
