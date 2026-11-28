-- Apps am Mac während der Fokusphase sperren (Mac-App apps/mac-focus).
--
-- focus_block_settings: Sperrliste und Stufe, eine JSON-Zeile je Nutzer, die App liest und prüft den Inhalt selbst (readFocusBlock)
-- focus_links:          Verbindungscodes für die Mac-App (nur der SHA-256-Hash, der Code selbst wird nie gespeichert)
-- focus_block_days:     Zähler je Tag (wie oft verborgen, wie oft umgangen), nur die Edge Function focus-state schreibt

create table public.focus_block_settings (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  data       jsonb not null default '{}'::jsonb check (jsonb_typeof(data) = 'object' and pg_column_size(data) <= 20000),
  updated_at timestamptz not null default now()
);

create table public.focus_links (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references auth.users(id) on delete cascade,
  token_hash   text not null unique,
  label        text not null default 'Mac' check (char_length(label) <= 60),
  created_at   timestamptz not null default now(),
  last_used_at timestamptz
);
create index on public.focus_links (user_id);

create table public.focus_block_days (
  user_id   uuid not null references auth.users(id) on delete cascade,
  date      date not null,
  hides     integer not null default 0 check (hides between 0 and 9999),
  overrides integer not null default 0 check (overrides between 0 and 9999),
  primary key (user_id, date)
);

alter table public.focus_block_settings enable row level security;
alter table public.focus_links          enable row level security;
alter table public.focus_block_days     enable row level security;

-- Einstellungen: nur die eigene Zeile, schreiben nur freigegebene Konten
create policy "own rows" on public.focus_block_settings for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "nur aktive Konten anlegen" on public.focus_block_settings as restrictive for insert to authenticated
  with check (public.is_active());
create policy "nur aktive Konten ändern" on public.focus_block_settings as restrictive for update to authenticated
  using (public.is_active()) with check (public.is_active());

-- Verbindungen: eigene sehen, anlegen (nur aktive Konten) und trennen
create policy "read own" on public.focus_links for select to authenticated using (user_id = (select auth.uid()));
create policy "insert own" on public.focus_links for insert to authenticated with check (user_id = (select auth.uid()));
create policy "nur aktive Konten anlegen" on public.focus_links as restrictive for insert to authenticated with check (public.is_active());
create policy "delete own" on public.focus_links for delete to authenticated using (user_id = (select auth.uid()));

-- Höchstens 3 Mac-Verbindungen je Konto
create or replace function public.my_focus_links() returns integer
language sql stable security definer set search_path = public as $$
  select count(*)::integer from public.focus_links where user_id = (select auth.uid());
$$;
revoke all on function public.my_focus_links() from public, anon;
grant execute on function public.my_focus_links() to authenticated;
create policy "höchstens 3" on public.focus_links as restrictive for insert to authenticated with check (public.my_focus_links() < 3);

-- Zähler: Nutzer dürfen lesen, schreiben darf nur die Edge Function (service_role umgeht RLS)
create policy "read own" on public.focus_block_days for select to authenticated using (user_id = (select auth.uid()));

-- Live auf allen Geräten (Einstellungen und Zähler)
alter publication supabase_realtime add table public.focus_block_settings;
alter publication supabase_realtime add table public.focus_block_days;
