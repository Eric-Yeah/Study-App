# Study Focus (Mac)

Kleine Menüleisten-App, die während einer Fokusphase der Study App ausgewählte Programme zurückhält. Eine zweite Hürde neben dem eigenen Willen, kein Schloss: Wer die App beendet, hebt die Sperre auf.

## Wie es funktioniert

1. Die Study App speichert die **Sperrliste** und die **Stufe** (Einstellungen → Apps am Mac sperren).
2. Die Mac-App fragt alle 10 Sekunden (30 Sekunden ohne Fokus) die Edge Function `focus-state`. Die Function rechnet aus dem Timer-Zustand (`timer_state`), ob gerade eine **Fokusphase läuft**, und schickt Liste, Stufe und das Ende der Phase.
3. Zwischen den Abfragen rechnet die Mac-App mit ihrer Uhr weiter (Unterschied zur Serveruhr ist aus der Antwort bekannt). Pause, Ende und Pausenphasen heben die Sperre innerhalb der Abfragezeit auf.
   **Fortsetzen nach einer Pause:** Ohne Sperre fragt die App nur alle 30 Sekunden. Darum fragt sie sofort nach, sobald ein Programm der Liste nach vorn kommt, obwohl laut letztem Stand nichts gesperrt ist (höchstens alle 2 Sekunden, aus dem Sekundentakt nur für das vorderste Programm alle 10 Sekunden), und greift mit der frischen Antwort sofort ein, meist nach unter einer Sekunde. Dazu verhindert die App, dass macOS ihre Timer drosselt (App Nap). Ein Programm der Liste, das schon im Hintergrund sichtbar ist, wird erst mit der nächsten planmäßigen Abfrage (bis zu 30 Sekunden) erfasst, bis du es nach vorn holst.
4. Wird ein Programm der Liste nach vorn geholt oder gestartet, greift die App ein:
   - **Sanft:** Programm wird sofort verborgen (`NSRunningApplication.hide()`, keine Berechtigung nötig), ein Hinweis zeigt die Restzeit.
   - **Streng:** Programm wird verborgen und ein Bildschirm zeigt die Restzeit. „Trotzdem öffnen“ geht erst nach der Wartezeit und gibt das Programm dann 5 Minuten frei. Jede Umgehung wird gezählt.
5. Die Mac-App meldet nur **Zähler** zurück (wie oft verborgen, wie oft umgangen), nie Programmnamen.

Nie gesperrt werden Finder, Systemeinstellungen, Aktivitätsanzeige, Terminal, Dock und diese App selbst (`CONFIG.focusBlock.neverBlock`, auch in `matchesBlocked` und im Server geprüft).

## Bauen und starten

Es braucht nur die Command Line Tools (`xcode-select --install`), kein Xcode und kein Entwicklerkonto.

```bash
cd apps/mac-focus
./build-app.sh            # baut build/Study Focus.app (ad hoc signiert)
./build-app.sh install    # kopiert nach ~/Applications und startet
swift test                # Logik-Tests (Swift Testing). Nach dem Löschen von .build schlägt der erste Lauf mit einem Makro-Fehler fehl, ein zweiter geht
```

Beim ersten Start fragt macOS, ob du der App vertraust (Systemeinstellungen → Datenschutz & Sicherheit → „Trotzdem öffnen“). Ein Menüleisten-Symbol (Schloss) erscheint, kein Dock-Symbol.

## Verbinden

1. Study App → Einstellungen → **Apps am Mac sperren** → Code erzeugen → Verbindungstext kopieren.
2. Mac-App → Menü → **Verbinden …** → Text einfügen.

Der Text besteht aus der Adresse der Function und dem Code (`https://…/functions/v1/focus-state|FOC-…`). Die Verbindung liegt als Datei nur für dich lesbar in `~/Library/Application Support/StudyFocus/connection.json`. Trennen in der Study App macht den Code sofort ungültig.

Programme zum Sperren findest du im Menü unter **Laufende Programme** (Name und Bundle-ID, Anklicken kopiert die ID).

## Grenzen

- **Keine Mauer.** Die App lässt sich im Aktivitätsmonitor beenden, das WLAN abschalten oder ein anderes Gerät nehmen.
- **Ohne Verbindung** sperrt die App höchstens 5 Minuten nach der letzten Antwort weiter (`offlineMaxMinutes`), nach dem Ruhezustand fragt sie sofort neu. Im Zweifel wird nicht gesperrt.
- Ist der **Browser** mit der Study App auf der Liste, sperrt er auch die Study App.
- **Nicht über den App Store** möglich: Die Sandbox verbietet es, andere Programme zu verbergen oder zu beenden.
- **Nur Programme.** Einzelne Websites sperrt die App nicht.
- Läuft der Timer nur auf dem Handy, sperrt der Mac trotzdem (Abgleich über `timer_state`). Stirbt das Handy-Netz, endet die Sperre mit dem Ablauf der Phase.
- Autostart (`SMAppService`) klappt am zuverlässigsten, wenn die App in `~/Applications` oder `/Applications` liegt.
- **Nicht ausprobiert:** der Klick auf „Trotzdem öffnen“ und die Wartezeit mit echter Maus, Mehrfachbildschirme, Vollbild-Programme. Getestet sind Logik, Abfrage, Verbergen, Zähler und das Aufbauen des Bildschirms.

## Aufbau

```
Sources/FocusCore   Logik ohne Oberfläche (Zeitrechnung, Vergleich der Programme, Entscheidung), spiegelt packages/core/src/focusBlock.ts
Sources/StudyFocus  Menüleiste (AppDelegate), Abfrage (Service), Eingriff (Enforcer), Hinweis und Bildschirm (UI), Dateien (Store)
Tests/              Swift Testing, 21 Tests
```

Die Zahlen (Wartezeit, Abfrageabstände, Schutzliste) stehen nur in `packages/core/src/config.ts` unter `focusBlock` und kommen mit jeder Antwort von `focus-state`.

Für Fehlersuche: `STUDY_FOCUS_LOG=1` schreibt Entscheidungen nach stderr, `STUDY_FOCUS_DIR=…` nimmt einen anderen Ordner statt der echten Verbindung.
