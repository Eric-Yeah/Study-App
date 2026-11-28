import Foundation
import Testing
@testable import FocusCore

private let never = ["com.apple.finder", "de.study.focus"]
private let discord = BlockedApp(id: "com.hnc.Discord", name: "Discord")
private let steam = BlockedApp(id: "", name: "Steam")

private func state(active: Bool = true, now: Double = 1_000_000, until: Double? = 1_600_000, level: String = "soft",
                   apps: [BlockedApp] = [discord, steam], offlineMax: Double = 5) -> ServerState {
    ServerState(now: now, active: active, until: until, level: level, waitSeconds: 20, overrideMinutes: 5, apps: apps,
                neverBlock: never, pollSeconds: PollSeconds(idle: 30, active: 10), offlineMaxMinutes: offlineMax)
}

@Suite struct BlockingTests {
    @Test func testActiveUntilServerEnd() {
        // Antwort kam bei lokaler Zeit 5_000_000, Serveruhr 1_000_000: Unterschied -4_000_000
        let snap = Snapshot(state: state(), receivedAt: 5_000_000)
        let b = blocking(snap, localNow: 5_060_000) // 60 s später
        #expect(b.active)
        #expect(abs(b.remainingMs - (600_000 - 60_000)) < 0.5)
    }

    @Test func testEndsWhenServerEndReached() {
        let snap = Snapshot(state: state(until: 1_030_000), receivedAt: 5_000_000)
        #expect(blocking(snap, localNow: 5_029_000).active)
        #expect(!(blocking(snap, localNow: 5_030_000).active))
        #expect(!(blocking(snap, localNow: 5_100_000).active))
    }

    @Test func testInactiveOrMissingNeverBlocks() {
        #expect(!(blocking(nil, localNow: 1).active))
        #expect(!(blocking(Snapshot(state: state(active: false, until: nil), receivedAt: 0), localNow: 1).active))
        #expect(!(blocking(Snapshot(state: state(active: true, until: nil), receivedAt: 0), localNow: 1).active))
    }

    @Test func testStaleAnswerIsNotTrusted() {
        // 10 Minuten Fokus übrig, aber die letzte Antwort ist 6 Minuten alt (offline): nicht mehr sperren
        let snap = Snapshot(state: state(until: 1_000_000 + 600_000), receivedAt: 5_000_000)
        #expect(blocking(snap, localNow: 5_000_000 + 4 * 60_000).active)
        #expect(blocking(snap, localNow: 5_000_000 + 5 * 60_000).active)
        #expect(!(blocking(snap, localNow: 5_000_000 + 5 * 60_000 + 1).active))
    }

    @Test func testClockJumpingBackIsNotTrusted() {
        let snap = Snapshot(state: state(), receivedAt: 5_000_000)
        #expect(!(blocking(snap, localNow: 5_000_000 - 60_000).active))
        #expect(blocking(snap, localNow: 5_000_000 - 1_000).active)  // kleine Abweichung ist ok
    }
}

@Suite struct MatchingTests {
    private func hit(_ id: String?, _ name: String?) -> Bool {
        matchesBlocked(id: id, name: name, list: [discord, steam, BlockedApp(id: "", name: "Épic Games")], neverBlock: never)
    }

    @Test func testBundleIdInListOnlyIdCounts() {
        #expect(hit("com.hnc.Discord", "egal"))
        #expect(hit("COM.HNC.DISCORD", nil))
        #expect(!(hit("com.other.discord", "Discord")))
        #expect(!(hit(nil, "Discord")))
    }

    @Test func testNameWithoutIdIgnoresCaseAppSuffixAndAccents() {
        #expect(hit("com.valvesoftware.steam", "Steam"))
        #expect(hit(nil, "steam.app"))
        #expect(hit(nil, " STEAM "))
        #expect(hit(nil, " Steam.app "))
        #expect(!(hit(nil, "Steamy")))
        #expect(!(hit(nil, "Epic Games")))
        #expect(hit(nil, "Épic Games"))
        // zusammengesetztes und zerlegtes é sind derselbe Name
        #expect(hit(nil, "E\u{301}pic Games"))
    }

    @Test func testNeverBlockWins() {
        #expect(!(matchesBlocked(id: "com.apple.finder", name: "Finder", list: [BlockedApp(id: "", name: "Finder")], neverBlock: never)))
        #expect(!(matchesBlocked(id: "COM.APPLE.FINDER", name: "x", list: [BlockedApp(id: "com.apple.finder", name: "Finder")], neverBlock: never)))
        #expect(!(matchesBlocked(id: "de.study.focus", name: "Study Focus", list: [BlockedApp(id: "", name: "Study Focus")], neverBlock: never)))
        #expect(!(matchesBlocked(id: "a.b", name: "x", list: [], neverBlock: never)))
        #expect(!(hit(nil, nil)))
    }
}

@Suite struct DecisionTests {
    private let now: Double = 5_010_000
    private func snap(level: String = "soft") -> Snapshot { Snapshot(state: state(level: level), receivedAt: 5_000_000) }

    @Test func testSoftHidesAndStrictChallenges() {
        #expect(decide(id: "com.hnc.Discord", name: "Discord", snapshot: snap(), localNow: now, overrides: [:], suspendedUntil: 0) == .hide)
        #expect(decide(id: "com.hnc.Discord", name: "Discord", snapshot: snap(level: "strict"), localNow: now, overrides: [:], suspendedUntil: 0) == .challenge)
        #expect(decide(id: nil, name: "Steam", snapshot: snap(level: "strict"), localNow: now, overrides: [:], suspendedUntil: 0) == .challenge)
    }

    @Test func testUnlistedAppsAndInactiveStatesAreAllowed() {
        #expect(decide(id: "com.apple.Safari", name: "Safari", snapshot: snap(), localNow: now, overrides: [:], suspendedUntil: 0) == .allow)
        let off = Snapshot(state: state(active: false, until: nil), receivedAt: 5_000_000)
        #expect(decide(id: "com.hnc.Discord", name: "Discord", snapshot: off, localNow: now, overrides: [:], suspendedUntil: 0) == .allow)
        #expect(decide(id: "com.hnc.Discord", name: "Discord", snapshot: nil, localNow: now, overrides: [:], suspendedUntil: 0) == .allow)
        #expect(decide(id: "com.hnc.Discord", name: "Discord", snapshot: snap(), localNow: 5_000_000 + 6 * 60_000, overrides: [:], suspendedUntil: 0) == .allow)  // zu alt
    }

    @Test func testOverrideAllowsUntilItEnds() {
        let key = overrideKey(id: "com.hnc.Discord", name: "Discord")
        #expect(key == "id:com.hnc.discord")
        #expect(decide(id: "COM.HNC.DISCORD", name: "Discord", snapshot: snap(), localNow: now, overrides: [key: now + 1], suspendedUntil: 0) == .allow)
        #expect(decide(id: "com.hnc.Discord", name: "Discord", snapshot: snap(), localNow: now, overrides: [key: now], suspendedUntil: 0) == .hide)
        // Ausnahme für eine App gilt nicht für eine andere
        #expect(decide(id: nil, name: "Steam", snapshot: snap(), localNow: now, overrides: [key: now + 100_000], suspendedUntil: 0) == .hide)
        #expect(overrideKey(id: nil, name: " Steam.app ") == "name:steam")
    }

    @Test func testSuspensionAllowsEverythingUntilItEnds() {
        #expect(decide(id: "com.hnc.Discord", name: "Discord", snapshot: snap(), localNow: now, overrides: [:], suspendedUntil: now + 1) == .allow)
        #expect(decide(id: "com.hnc.Discord", name: "Discord", snapshot: snap(), localNow: now, overrides: [:], suspendedUntil: now) == .hide)
    }

    @Test func testUnknownLevelIsSoft() {
        #expect(snap(level: "hart").state.levelValue == .soft)
        #expect(decide(id: "com.hnc.Discord", name: nil, snapshot: snap(level: "hart"), localNow: now, overrides: [:], suspendedUntil: 0) == .hide)
    }
}

@Suite struct ConnectionAndFormatTests {
    private let token = "FOC-" + String(repeating: "A2", count: 16)

    @Test func testParsesConnectionText() {
        let url = "https://abc.supabase.co/functions/v1/focus-state"
        #expect(parseConnectionText("  \(url)|\(token)\n") == Connection(url: url, token: token))
    }

    @Test func testRejectsBadConnectionText() {
        for bad in ["", "nur-text", "http://x.de/f|\(token)", "https://x.de|\(token)", "https://x.de/f|kurz",
                    "https://x.de/f|\(token)|mehr", "https://x.de/f|\(token) x", "|\(token)"] {
            #expect(parseConnectionText(bad) == nil, Comment(rawValue: bad))
        }
    }

    @Test func testDecodesServerResponseIncludingNullUntil() throws {
        let json = """
        {"ok":true,"now":1764324000000,"active":false,"until":null,"level":"strict","waitSeconds":30,"overrideMinutes":5,
         "apps":[{"id":"com.hnc.Discord","name":"Discord"},{"id":"","name":"Steam"}],"neverBlock":["com.apple.finder"],
         "pollSeconds":{"idle":30,"active":10},"offlineMaxMinutes":5}
        """
        let s = try JSONDecoder().decode(ServerState.self, from: Data(json.utf8))
        #expect(s.until == nil)
        #expect(s.levelValue == .strict)
        #expect(s.apps == [discord, steam])
        #expect(s.now == 1_764_324_000_000)
        let active = json.replacingOccurrences(of: "\"active\":false,\"until\":null", with: "\"active\":true,\"until\":1764324600000")
        #expect(try JSONDecoder().decode(ServerState.self, from: Data(active.utf8)).until == 1_764_324_600_000)
    }

    @Test func testDayKeyUsesLocalCalendar() {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(identifier: "Europe/Berlin")!
        // 23:30 UTC am 28.11. ist in Berlin schon der 29.11.
        let d = Date(timeIntervalSince1970: 1_764_372_600)
        #expect(dayKey(d, calendar: cal) == "2025-11-29")
        cal.timeZone = TimeZone(identifier: "UTC")!
        #expect(dayKey(d, calendar: cal) == "2025-11-28")
    }

    @Test func testPollDelayAndTexts() {
        let idle = Snapshot(state: state(active: false, until: nil), receivedAt: 0)
        let active = Snapshot(state: state(), receivedAt: 0)
        #expect(nextPollDelay(nil, failed: false) == 30)
        #expect(nextPollDelay(idle, failed: false) == 30)
        #expect(nextPollDelay(active, failed: false) == 10)
        #expect(nextPollDelay(idle, failed: true) == 10) // nach einem Fehler schneller erneut fragen
        #expect(nextPollDelay(active, failed: true) == 10)
        #expect(remainingText(ms: 12 * 60_000) == "12 Min")
        #expect(remainingText(ms: 12 * 60_000 + 1) == "13 Min")
        #expect(remainingText(ms: 45_000) == "45 s")
        #expect(remainingText(ms: 0) == "0 s")
        #expect(clockText(ms: 754_000) == "12:34")
        #expect(clockText(ms: -5) == "0:00")
    }
}

@Suite struct ListedWhileIdleTests {
    private func snap(active: Bool, receivedAt: Double = 5_000_000) -> Snapshot {
        Snapshot(state: state(active: active, until: active ? 1_600_000 : nil), receivedAt: receivedAt)
    }
    private let now: Double = 5_010_000

    @Test func listedAppWhileNotBlockingTriggersRefresh() {
        #expect(listedWhileIdle(id: "com.hnc.Discord", name: "Discord", snapshot: snap(active: false), localNow: now))
        #expect(listedWhileIdle(id: nil, name: "Steam", snapshot: snap(active: false), localNow: now))
    }

    @Test func noRefreshWhenAlreadyBlockingOrNotListedOrNoState() {
        #expect(!listedWhileIdle(id: "com.hnc.Discord", name: "Discord", snapshot: snap(active: true), localNow: now))
        #expect(!listedWhileIdle(id: "com.apple.Safari", name: "Safari", snapshot: snap(active: false), localNow: now))
        #expect(!listedWhileIdle(id: "com.apple.finder", name: "Steam", snapshot: snap(active: false), localNow: now)) // Schutzliste
        #expect(!listedWhileIdle(id: "com.hnc.Discord", name: "Discord", snapshot: nil, localNow: now))
    }

    @Test func staleAnswerCountsAsNotBlockingSoItRefreshes() {
        // 10 Minuten alter Stand (offline): blocking() ist aus, ein Programm der Liste löst die Abfrage aus
        #expect(listedWhileIdle(id: "com.hnc.Discord", name: "Discord", snapshot: snap(active: true), localNow: 5_000_000 + 10 * 60_000))
    }
}
