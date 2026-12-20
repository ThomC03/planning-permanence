-- Nettoyage (idempotent) : supprime la ligne "profil admin" éventuellement créée
-- par une exécution antérieure de 20261211000000_v3.sql (fonctionnalité retirée).
-- Les dispos/verrous/blocages/commentaires liés sont supprimés en cascade (FK).
-- Aucune autre donnée n'est touchée.
delete from permanents where id = '00000000-0000-0000-0000-000000000001' and nom = 'admin';
