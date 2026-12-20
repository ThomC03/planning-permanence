-- Évolutions v3 (non destructives — exécuter dans le SQL Editor, après 20261210000000) :
--  commentaires rattachés à un mois (permanent_id + mois).
-- Aucune donnée existante n'est modifiée ni supprimée.

create table if not exists commentaires (
  id uuid primary key default gen_random_uuid(),
  permanent_id uuid not null references permanents(id) on delete cascade,
  mois text not null,
  texte text not null default '',
  created_at timestamptz not null default now(),
  unique (permanent_id, mois)
);

create index if not exists commentaires_permanent_idx on commentaires(permanent_id);

alter table commentaires enable row level security;
drop policy if exists "lecture des commentaires" on commentaires;
drop policy if exists "ajout des commentaires" on commentaires;
drop policy if exists "maj des commentaires" on commentaires;
drop policy if exists "suppression des commentaires" on commentaires;
create policy "lecture des commentaires" on commentaires for select using (true);
create policy "ajout des commentaires" on commentaires for insert with check (true);
create policy "maj des commentaires" on commentaires for update using (true) with check (true);
create policy "suppression des commentaires" on commentaires for delete using (true);
