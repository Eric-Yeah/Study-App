-- Claude-Anbindung (MCP): Claude bespricht den Lernplan im Chat und schreibt ihn selbst in die App (Edge Function claude-mcp).
--
-- claude_links:        Verbindungscodes für den Connector in Claude (nur der SHA-256-Hash, der Code selbst wird nie gespeichert)
-- claude_plan_blocks:  Claudes Lernplan, ein Block je Tag, Fach und Notiz. Ersetzt die automatische Tagesverteilung der App.
-- claude_changes:      Protokoll aller Änderungen von Claude mit den Daten zum Zurücknehmen, nur die Function schreibt
-- claude_suggestions:  Vorschlag der App (Priorität, Gesamtzeit, Vorlauf, Tagesverteilung), die App schreibt ihn, Claude liest ihn auf Wunsch.
--                      changed_at setzt nur die Function, wenn sie Daten ändert, die der Vorschlag braucht (dann gilt er als veraltet).

create table public.claude_links (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references auth.users(id) on delete cascade,
  token_hash   text not null unique,
  label        text not null default 'Claude' check (char_length(label) <= 60),
  created_at   timestamptz not null default now(),
  last_used_at timestamptz
);
create index on public.claude_links (user_id);

create table public.claude_plan_blocks (
  id         text primary key,
  user_id    uuid not null references auth.users(id) on delete cascade,
  date       date not null,
  subject_id text not null references public.subjects(id) on delete cascade,
  exam_id    text references public.exams(id) on delete set null,
  minutes    smallint not null check (minutes between 5 and 480),
  note       text not null default '' check (char_length(note) <= 300),
  created_at timestamptz not null default now()
);
create index on public.claude_plan_blocks (user_id, date);
create index on public.claude_plan_blocks (subject_id);
create index on public.claude_plan_blocks (exam_id);

create table public.claude_changes (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  tool       text not null check (char_length(tool) <= 60),
  summary    text not null check (char_length(summary) <= 600),
  undo       jsonb check (undo is null or (jsonb_typeof(undo) = 'array' and pg_column_size(undo) <= 400000)),
  undone_at  timestamptz
);
create index on public.claude_changes (user_id, created_at desc);

create table public.claude_suggestions (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  data       jsonb not null default '{}'::jsonb check (jsonb_typeof(data) = 'object' and pg_column_size(data) <= 200000),
  updated_at timestamptz not null default now(),
  changed_at timestamptz
);

alter table public.claude_links       enable row level security;
alter table public.claude_plan_blocks enable row level security;
alter table public.claude_changes     enable row level security;
alter table public.claude_suggestions enable row level security;

-- Planblöcke: eigene sehen, löschen, anlegen und ändern (anlegen und ändern nur aktive Konten, nur mit eigenen Fächern und Klausuren).
-- Meist schreibt die Function mit dem service_role-Schlüssel, die App löscht einzelne Blöcke und stellt beim Zurücknehmen wieder her.
create policy "own rows" on public.claude_plan_blocks for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "nur aktive Konten anlegen" on public.claude_plan_blocks as restrictive for insert to authenticated with check (public.is_active());
create policy "nur aktive Konten ändern" on public.claude_plan_blocks as restrictive for update to authenticated
  using (public.is_active()) with check (public.is_active());
create policy "eigene Verknüpfung anlegen" on public.claude_plan_blocks as restrictive for insert to authenticated
  with check (
    exists (select 1 from public.subjects s where s.id = subject_id and s.user_id = (select auth.uid()))
    and (exam_id is null or exists (select 1 from public.exams e where e.id = exam_id and e.user_id = (select auth.uid())))
  );
create policy "eigene Verknüpfung ändern" on public.claude_plan_blocks as restrictive for update to authenticated
  using (true)
  with check (
    exists (select 1 from public.subjects s where s.id = subject_id and s.user_id = (select auth.uid()))
    and (exam_id is null or exists (select 1 from public.exams e where e.id = exam_id and e.user_id = (select auth.uid())))
  );

-- Höchstens 600 Blöcke je Konto (ein Upsert auf eine vorhandene Zeile ist keine neue)
create or replace function public.claude_plan_limit() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if exists (select 1 from public.claude_plan_blocks where id = new.id) then return new; end if;
  if (select count(*) from public.claude_plan_blocks where user_id = new.user_id) >= 600 then
    raise exception 'Zu viele Planblöcke';
  end if;
  return new;
end $$;
revoke all on function public.claude_plan_limit() from public, anon, authenticated;
create trigger claude_plan_limit before insert on public.claude_plan_blocks for each row execute function public.claude_plan_limit();

-- Verbindungen: eigene sehen, anlegen (nur aktive Konten) und trennen
create policy "read own" on public.claude_links for select to authenticated using (user_id = (select auth.uid()));
create policy "insert own" on public.claude_links for insert to authenticated with check (user_id = (select auth.uid()));
create policy "nur aktive Konten anlegen" on public.claude_links as restrictive for insert to authenticated with check (public.is_active());
create policy "delete own" on public.claude_links for delete to authenticated using (user_id = (select auth.uid()));

-- Höchstens 3 Verbindungen je Konto
create or replace function public.my_claude_links() returns integer
language sql stable security definer set search_path = public as $$
  select count(*)::integer from public.claude_links where user_id = (select auth.uid());
$$;
revoke all on function public.my_claude_links() from public, anon;
grant execute on function public.my_claude_links() to authenticated;
create policy "höchstens 3" on public.claude_links as restrictive for insert to authenticated with check (public.my_claude_links() < 3);

-- Protokoll: lesen und als zurückgenommen markieren darf der Nutzer, schreiben (anlegen) nur die Function
create policy "read own" on public.claude_changes for select to authenticated using (user_id = (select auth.uid()));
create policy "undo own" on public.claude_changes for update to authenticated
  using (user_id = (select auth.uid()) and undone_at is null) with check (user_id = (select auth.uid()));
create policy "nur aktive Konten ändern" on public.claude_changes as restrictive for update to authenticated
  using (public.is_active()) with check (public.is_active());

-- Vorschlag: eigene Zeile, schreiben nur aktive Konten
create policy "own rows" on public.claude_suggestions for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "nur aktive Konten anlegen" on public.claude_suggestions as restrictive for insert to authenticated with check (public.is_active());
create policy "nur aktive Konten ändern" on public.claude_suggestions as restrictive for update to authenticated
  using (public.is_active()) with check (public.is_active());

-- Live auf allen Geräten
alter publication supabase_realtime add table public.claude_plan_blocks;
alter publication supabase_realtime add table public.claude_changes;
