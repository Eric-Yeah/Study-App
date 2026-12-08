-- Beta: Uhrzeit und gemessene Zeit an Claudes Planblöcken, dazu die Tagesbilanz (Plan minus Ist).
--
-- plan_settings.claude_times:  Beta-Schalter je Konto (Einstellungen → Claude), Standard aus. Nur wenn er an ist, nimmt die Function
--                              claude-mcp Uhrzeiten an und lässt Blöcke starten und beenden; die App zeigt dann Zeiten und Bilanz.
-- claude_plan_blocks:          start_time (Uhrzeit, optional), started_at und finished_at (Zeitstempel des Servers) und actual_minutes
--                              (gebrauchte Minuten). Ein gestarteter Block ist für set_plan_days gesperrt, damit nichts verloren geht.

alter table public.plan_settings
  add column if not exists claude_times boolean not null default false;

alter table public.claude_plan_blocks
  add column if not exists start_time     time,
  add column if not exists started_at     timestamptz,
  add column if not exists finished_at    timestamptz,
  add column if not exists actual_minutes smallint;

alter table public.claude_plan_blocks
  add constraint claude_plan_blocks_actual_check check (actual_minutes is null or actual_minutes between 0 and 720),
  add constraint claude_plan_blocks_finished_check check (finished_at is null or (started_at is not null and actual_minutes is not null));
