# Planning de permanence

Outil web statique (HTML + CSS + JS, zéro build) pour établir le planning de permanence d'une boutique, adossé à Supabase pour le partage des données entre permanents.

## Structure

- `index.html` — structure de la page
- `style.css` — styles, responsive et `@media print` (impression / PDF)
- `app.js` — toute la logique (auth, calendriers, solveur, plannings)
- `config.js` — URL + clé anon Supabase (à renseigner)
- `vendor/supabase-js.min.js` — librairie Supabase embarquée (plus de dépendance CDN)
- `supabase/migrations/` — schéma + policies RLS
- `tests/solveur.test.js` — tests du solveur (`node tests/solveur.test.js`)

## Workflow

1. **Admin** — onglet « Boutique » : cliquez sur un jour pour faire défiler `1 personne → 2 personnes → fermé → 1 personne…`. Un bandeau ⚠️ signale les jours où le besoin n'est pas couvert par les disponibilités.
2. **Chaque permanent** — onglet « Disponibilités » : il ne voit que son propre calendrier (les choix de l'admin y sont affichés : 1 pers. / 2 pers. / Fermé) et peut verrouiller son mois quand il est sûr de lui. **Lisibilité** : un jour dispo est blanc (même le samedi), un jour indispo est gris foncé. Un compteur indique en temps réel les jours cochés (dont week-ends).
3. **Admin** — onglet « Disponibilités » : en plus du mode édition, le mode « ⭐ Jours obligatoires » permet de forcer un permanent sur des dates précises (pré-assignées par le générateur ; erreur si le jour est fermé). L'admin peut aussi écrire le commentaire de chaque permanent (par mois).
4. **Admin** — « Générer le planning » (en haut) : le solveur tourne dans un **Web Worker** (la page ne freeze plus) **optimisé** (jours les plus rares d'abord, pruning par sommes suffixes, pré-vérifications paired/min_we, budget de nœuds par cap) : cas usuels en millisecondes, pire cas borné (~10 s) avec message explicite ; au moins 2 alternatives demandées et un **overlay de chargement** « Génération en cours… ». Fallback synchrone si le navigateur ne supporte pas les Workers. Il respecte les jours fermés, les jours obligatoires, les contraintes de chacun (week-ends, jours consécutifs, max/mois, **quota exact de jours à faire dans le mois**) et propose plusieurs alternatives triées par équité. L'overlay couvre aussi l'enregistrement, l'édition manuelle du planning, la réinitialisation de mois et la suppression de compte. L'admin peut **retoucher manuellement** la solution (cliquer sur un jour → choisir parmi les permanents disponibles) avec un récap jours/quota/week-ends mis à jour en temps réel, puis enregistre (« Enregistrer ce planning »).
5. **Admin** — onglet « Contraintes » (une carte par permanent) : administrer les comptes (renommer, mot de passe, verrouiller/déverrouiller, tout verrouiller d'un coup, supprimer un compte en tapant son nom), régler le **quota exact de jours** et le max/mois de chacun, **verrouiller toutes les disponibilités du mois** avant diffusion, et **réinitialiser un mois** (🧹 efface dispos + obligatoires + verrous + commentaires de ce mois ; les comptes et le planning publié sont conservés — les permanents retrouvent leurs comptes d'un mois sur l'autre). Les commentaires sont rattachés à un mois (`commentaires.permanent_id + mois`).
7. **Admin** — onglet « Suivi » : matrice permanents × mois des jours (week-ends) réellement planifiés, d'après les plannings enregistrés, avec totaux.
6. **Tous** — onglet « Planning » : le planning publié avec date de publication ; le récap jours/quota/week-ends n'est visible que par l'admin. Impression / export PDF via le navigateur (« Imprimer / Enregistrer en PDF », aucune librairie externe). **Admin** : « ✏️ Modifier ce planning » permet de retoucher le planning publié (mêmes règles que ci-dessus) et « Enregistrer les modifications » — **seule la table `plannings` est modifiée, jamais les disponibilités (`dispos`)**.

Navigation dans les calendriers : flèches `‹ ›` autour du mois, bouton « Aujourd'hui », clic sur le libellé du mois pour choisir un mois précis. Les cellules sont utilisables au clavier (Entrée/Espace).

## Déploiement

Site 100 % statique, servi tel quel (plusieurs fichiers, aucun build) :

- **Vercel / Netlify / GitHub Pages** : déployer la racine du dépôt. Sur GitHub Pages : Settings → Pages → branche `main`, racine `/`.
- Renseigner `SUPABASE_URL` et `SUPABASE_ANON_KEY` dans `config.js` (clé « anon » publique par conception ; ne JAMAIS y mettre la clé `service_role`).
- Sans Supabase renseigné, l'app fonctionne en mode local (localStorage du navigateur).

## Base de données (Supabase)

- **Nouveau projet** : exécuter `supabase/migrations/20261113231309_init.sql`.
- **Base existante** : exécuter dans le SQL Editor, dans l'ordre :
  1. `supabase/migrations/20261118000000_policies.sql`
  2. `supabase/migrations/20261201000000_hardening.sql` (idempotent : recrée toutes les policies RLS, **dont les policies DELETE indispensables aux boutons « Supprimer »**, et interdit la création/modification d'un compte `admin`)
  3. `supabase/migrations/20261202000000_dispos_defaults.sql` (remet les valeurs par défaut sur `dispos.creneau` / `dispo` / `commentaire`, au cas où la base aurait été créée sans)
  4. `supabase/migrations/20261210000000_evolutions.sql` (**non destructive** : ajoute `permanents.days_quota` et la table `blocages` + ses policies RLS ; aucune donnée existante n'est modifiée ni supprimée)
  5. `supabase/migrations/20261211000000_v3.sql` (**non destructive** : table `commentaires(permanent_id, mois, texte)` + policies RLS)
  6. `supabase/migrations/20261212000000_cleanup.sql` (si la v3 a déjà été exécutée avec l'ancienne version : supprime la ligne « profil admin » de `permanents`, en cascade)

⚠️ Sans policy DELETE, un `DELETE` est silencieusement ignoré par RLS (0 ligne supprimée, aucune erreur) : c'est le symptôme « le compte supprimé réapparaît ». L'app détecte désormais ce cas (`.delete().select()` + contrôle du nombre de lignes) et affiche un message explicite.

## Anti-pause du projet gratuit Supabase

Le plan gratuit met le projet en pause après ~1 semaine d'inactivité. Le workflow `.github/workflows/keepalive-supabase.yml` (GitHub Actions, dépôt public) envoie un `SELECT` chaque lundi matin : le projet reste actif indéfiniment, gratuitement. Déclenchable aussi manuellement (`workflow_dispatch`).

## Sécurité

- Mots de passe : 2 chiffres, hashés en **PBKDF2-SHA-256 (100 000 itérations)**. Les anciens hash SHA-256 sont migrés automatiquement à la prochaine connexion.
- Le compte `admin` intégré est vérifié en SHA-256 legacy (hash embarqué) : avec un mot de passe à 2 chiffres, il reste brute-forceable (100 combinaisons) — acceptable pour un usage boutique non sensible, à renforcer si besoin.
- RLS : la clé anon permet les lectures/écritures nécessaires au fonctionnement, mais `admin = true` est désormais impossible via l'API, et le compte « admin » ne peut pas être supprimé. Durcissement ultérieur possible via Edge Functions (service role côté serveur).
- `config.toml` : `max_rows = 1000` limite chaque `select` — suffisant pour une boutique ; prévoir une pagination si le volume de dispos dépasse ce seuil.

## Tests

```bash
node tests/solveur.test.js
```
