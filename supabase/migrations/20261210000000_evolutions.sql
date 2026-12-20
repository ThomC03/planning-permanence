-- Évolutions non destructives (à exécuter dans le SQL Editor de Supabase,
-- après les migrations précédentes, dans l'ordre) :
--  1. quota exact de jours par mois et par permanent (0 = aucun quota)
--  2. table des jours bloqués ponctuellement pour un permanent
-- Aucune donnée existante n'est modifiée ni supprimée.

alter table permanents
  add column if not exists days_quota int not null default 0;

create table if not exists blocages (
  id uuid primary key default gen_random_uuid(),
  permanent_id uuid not null references permanents(id) on delete cascade,
  date date not null,
  created_at timestamptz not null default now(),
  unique (permanent_id, date)
);

create index if not exists blocages_permanent_idx on blocages(permanent_id);
create index if not exists blocages_date_idx on blocages(date);

alter table blocages enable row level security;
drop policy if exists "lecture des blocages" on blocages;
drop policy if exists "ajout des blocages" on blocages;
drop policy if exists "suppression des blocages" on blocages;
create policy "lecture des blocages" on blocages for select using (true);
create policy "ajout des blocages" on blocages for insert with check (true);
create policy "suppression des blocages" on blocages for delete using (true);
