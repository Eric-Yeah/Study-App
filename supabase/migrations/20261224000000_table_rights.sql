-- Unnötige Tabellenrechte entziehen (Sicherheitsprüfung 23.12.2026).
-- Supabase gibt anon und authenticated ab Werk alle Rechte auf jede Tabelle in public. Die Zeilen schützt
-- Row Level Security, sie gilt aber nicht für TRUNCATE. Die App braucht nur Lesen, Einfügen, Ändern und Löschen
-- mit Anmeldung. service_role (Edge Functions) bleibt unverändert. Mehrfach ausführbar.

-- Ohne Anmeldung: gar kein Zugriff auf Tabellen
revoke all on all tables in schema public from anon;

-- Angemeldet: nur was die App nutzt (select, insert, update, delete bleiben, wo sie vorher galten)
revoke truncate, references, trigger, maintain on all tables in schema public from authenticated;

-- Dasselbe für künftige Tabellen
alter default privileges for role postgres in schema public revoke all on tables from anon;
alter default privileges for role postgres in schema public revoke truncate, references, trigger, maintain on tables from authenticated;
