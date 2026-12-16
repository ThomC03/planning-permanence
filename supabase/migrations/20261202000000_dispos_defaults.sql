-- Valeurs par défaut explicites sur la table dispos (idempotent).
-- Certaines bases créées tôt ont des colonnes NOT NULL sans DEFAULT :
-- un INSERT qui ne précise pas la colonne échoue alors avec
-- "null value in column ... violates not-null constraint".
alter table dispos alter column creneau set default 'Journée';
alter table dispos alter column dispo set default true;
alter table dispos alter column commentaire set default '';
