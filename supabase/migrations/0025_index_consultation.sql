-- ============================================================
-- 0025_index_consultation.sql
-- GEST-IN-SITU : index des deux modes de recherche de
-- fn_mobile_localiser_carte (0024, role AGENT_CONSULTATION_TERRAIN).
--
-- Pourquoi : la recherche couvre TOUS les sites (pas de filtre id_site,
-- exception validee au cloisonnement) :
--   - mode NOM : WHERE upper(c.noms) = $1 ... -> l'index existant
--     idx_cartes_noms (noms) ne sert pas a upper(noms) : parcours COMPLET de
--     t_cartes a chaque recherche sans index fonctionnel ;
--   - mode TELEPHONE : chiffres de c.contact compares par egalite ->
--     idx_cartes_contact a ete supprime par 0021 (et ne servirait pas a une
--     expression) : parcours complet + regexp_replace sur chaque ligne.
-- Mesure EXPLAIN (ANALYZE) a faire sur DEV avant / apres : README, section
-- « 0024 / 0025 ».
--
-- Les deux expressions sont ecrites UNIQUEMENT avec des fonctions natives
-- IMMUABLES (upper, regexp_replace, left, length, substr) et doivent rester
-- STRICTEMENT IDENTIQUES a celles de fn_mobile_localiser_carte (0024), sinon
-- le planificateur ne les utilise pas. Pas de fonction maison dans l'index :
-- elle serait executee, a chaque INSERT / UPDATE de carte, avec les droits de
-- l'auteur de l'ecriture (anon pour les postes, qui n'a pas EXECUTE sur les
-- aides fn_mobile_*) et ferait echouer les envois des postes.
--
-- Cout : chaque ecriture de t_cartes (postes, telephone) met a jour 2 index
-- de plus. Taille estimee : quelques Mo chacun pour ~250 000 cartes (a
-- mesurer : requete de taille dans le README) ; a comparer a la limite de
-- 0,5 Go de l'offre gratuite (0021).
--
-- EXECUTION : CREATE INDEX CONCURRENTLY refuse un bloc transactionnel.
-- UNE instruction par execution (pas apply_migration, pas un SQL Editor
-- multi-instructions). Ne bloque ni les lectures ni les ecritures des postes.
-- Une creation interrompue peut laisser un index INVALID : le supprimer
-- (DROP INDEX CONCURRENTLY IF EXISTS ...) et relancer.
-- Ordre : apres 0024 (sans 0024 ces index ne servent a rien, mais ne gênent pas).
--
-- RETOUR ARRIERE (une instruction par execution) :
--   DROP INDEX CONCURRENTLY IF EXISTS public.idx_cartes_noms_upper;
--   DROP INDEX CONCURRENTLY IF EXISTS public.idx_cartes_contact_chiffres;
--
-- Application : dev ajadkziqaskadlzboeqo : appliquee le 2026-12-07 (execute_sql,
-- une instruction par appel), 2 index valides ; EXPLAIN : README, « 0024 / 0025 ».
-- Production itvyayakwgzvfqvdrgyv : appliquee le 2026-12-08 (execute_sql, une
-- instruction par appel), 2 index valides : 1944 kB (nom) + 3832 kB (telephone),
-- base 288 MB apres creation.
-- ============================================================

-- 1. Mode NOM (une instruction par execution) :
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cartes_noms_upper
  ON public.t_cartes (upper(noms));

-- 2. Mode TELEPHONE (une instruction par execution) :
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cartes_contact_chiffres
  ON public.t_cartes ((CASE
                         WHEN left(regexp_replace(contact, '[^0-9]', '', 'g'), 5) = '00225'
                              AND length(regexp_replace(contact, '[^0-9]', '', 'g')) >= 14
                           THEN substr(regexp_replace(contact, '[^0-9]', '', 'g'), 6)
                         WHEN left(regexp_replace(contact, '[^0-9]', '', 'g'), 3) = '225'
                              AND length(regexp_replace(contact, '[^0-9]', '', 'g')) >= 12
                           THEN substr(regexp_replace(contact, '[^0-9]', '', 'g'), 4)
                         ELSE regexp_replace(contact, '[^0-9]', '', 'g')
                       END))
  WHERE contact IS NOT NULL AND contact <> '';
