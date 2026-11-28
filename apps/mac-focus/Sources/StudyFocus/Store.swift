import Foundation
import FocusCore

/// Ordner der App. Mit STUDY_FOCUS_DIR lässt sich ein anderer Ordner nehmen (zum Testen, ohne die echte Verbindung anzufassen).
enum Paths {
    static var dir: URL {
        if let o = ProcessInfo.processInfo.environment["STUDY_FOCUS_DIR"], !o.isEmpty {
            return URL(fileURLWithPath: o, isDirectory: true)
        }
        return FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("StudyFocus", isDirectory: true)
    }
}

func log(_ message: @autoclosure () -> String) {
    guard ProcessInfo.processInfo.environment["STUDY_FOCUS_LOG"] != nil else { return }
    FileHandle.standardError.write(Data(("[Study Focus] " + message() + "\n").utf8))
}

/// Die Verbindung liegt als Datei nur für dich lesbar (Rechte 0600). Der Code ist widerrufbar (in der Study App trennen)
/// und kann nur die Sperrliste und den Fokusstatus abfragen. Der Schlüsselbund wäre mit der Ad-hoc-Signatur bei jedem
/// neuen Bauen wieder nachgefragt worden.
enum ConnectionStore {
    static var file: URL { Paths.dir.appendingPathComponent("connection.json") }

    static func load() -> Connection? {
        guard let data = try? Data(contentsOf: file) else { return nil }
        return try? JSONDecoder().decode(Connection.self, from: data)
    }

    static func save(_ c: Connection) throws {
        let fm = FileManager.default
        try fm.createDirectory(at: Paths.dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let data = try JSONEncoder().encode(c)
        try? fm.removeItem(at: file)
        guard fm.createFile(atPath: file.path, contents: data, attributes: [.posixPermissions: 0o600]) else {
            throw CocoaError(.fileWriteUnknown)
        }
    }

    static func clear() { try? FileManager.default.removeItem(at: file) }
}

/// Zähler des Tages (verborgen, umgangen). Nur Zahlen, nie ein Programmname.
enum CounterStore {
    static var file: URL { Paths.dir.appendingPathComponent("counters.json") }

    static func load() -> DayCounters {
        if let data = try? Data(contentsOf: file), let c = try? JSONDecoder().decode(DayCounters.self, from: data) { return c }
        return DayCounters(date: dayKey(Date()))
    }

    static func save(_ c: DayCounters) {
        try? FileManager.default.createDirectory(at: Paths.dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try? JSONEncoder().encode(c).write(to: file, options: .atomic)
    }
}
