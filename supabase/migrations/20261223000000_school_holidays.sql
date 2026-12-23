-- Schulferien je Bundesland. Öffentliche Termine, keine Nutzerdaten: angemeldete Konten dürfen lesen, niemand aus der App schreiben.
-- Die Study App rechnet mit CONFIG.holidays (packages/core/src/config.ts), die Daily App liest diese Tabelle.
-- Neue Termine immer an beiden Stellen (neue Migration), packages/core/src/holidays.test.ts vergleicht sie.
create table if not exists public.school_holidays (
  state     text not null check (char_length(state) <= 40),
  kind      text not null check (kind in ('herbst', 'weihnachten', 'ostern', 'sommer')),
  starts_on date not null,
  ends_on   date not null check (ends_on >= starts_on),
  primary key (state, starts_on)
);

alter table public.school_holidays enable row level security;

drop policy if exists "Ferien lesen" on public.school_holidays;
create policy "Ferien lesen" on public.school_holidays for select to authenticated using (true);

insert into public.school_holidays (state, kind, starts_on, ends_on) values
  ('Hessen', 'sommer', '2026-06-29', '2026-08-07'),
  ('Hessen', 'herbst', '2026-10-05', '2026-10-17'),
  ('Hessen', 'weihnachten', '2026-12-23', '2027-01-12'),
  ('Hessen', 'ostern', '2027-03-22', '2027-04-02'),
  ('Hessen', 'sommer', '2027-06-28', '2027-08-06'),
  ('Hessen', 'herbst', '2027-10-04', '2027-10-16'),
  ('Hessen', 'weihnachten', '2027-12-23', '2028-01-11'),
  ('Hessen', 'ostern', '2028-04-03', '2028-04-14'),
  ('Hessen', 'sommer', '2028-07-03', '2028-08-11'),
  ('Hessen', 'herbst', '2028-10-09', '2028-10-20'),
  ('Hessen', 'weihnachten', '2028-12-27', '2029-01-12'),
  ('Hessen', 'ostern', '2029-03-29', '2029-04-13'),
  ('Hessen', 'sommer', '2029-07-16', '2029-08-24'),
  ('Hessen', 'herbst', '2029-10-15', '2029-10-26'),
  ('Hessen', 'weihnachten', '2029-12-24', '2030-01-11'),
  ('Hessen', 'ostern', '2030-04-08', '2030-04-22'),
  ('Hessen', 'sommer', '2030-07-22', '2030-08-30')
on conflict (state, starts_on) do update set kind = excluded.kind, ends_on = excluded.ends_on;
