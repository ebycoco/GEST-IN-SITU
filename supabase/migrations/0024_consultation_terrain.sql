-- ============================================================
-- 0024_consultation_terrain.sql
-- GEST-IN-SITU : role AGENT_CONSULTATION_TERRAIN (telephone, lecture seule).
-- Decisions validees par l'utilisateur (Q1-Q10, 2026-12-07) :
--   Q1  nom du role : AGENT_CONSULTATION_TERRAIN ;
--   Q2  un seul compte ACTIF par site (index unique partiel) ;
--   Q3  centre_id NULL pour ce compte ;
--   Q4  role EXCLUSIF (jamais combine a un autre role) ;
--   Q5  plafond 20 resultats (+ "tronque"), 60 recherches / 10 minutes par
--       compte (TROP_DE_RECHERCHES), journal dedie t_mobile_consultations
--       (RLS sans politique : lisible par SQL / service_role seulement ; PAS
--       t_logs, qui redescend sur les postes) ;
--   Q6  (modifiee par l'utilisateur) telephone du retirant EN CLAIR ;
--   Q7  terme recherche conserve ; purge manuelle a 90 jours (README) ;
--   Q8  carte retiree = statut DELIVRE, DISTRIBUEE ou RETIRE (CHECK de
--       t_cartes.statut, 0001:139 : 'EN STOCK','DELIVRE','DISTRIBUEE',
--       'RETIRE','ANNULE','BROUILLON','DOUBLON') ;
--   Q10 lecture / ecriture REST directe de t_users fermee a ce role.
-- Decisions complementaires (2026-12-08, apres l'audit agent-9) :
--   3A  anti-aspiration : 300 recherches PAR JOUR calendaire (Africa/Abidjan =
--       UTC, remise a zero a 00:00) en plus des 60 / 10 min
--       (QUOTA_JOUR_ATTEINT) ; 100 fiches PAR HEURE glissante
--       (TROP_DE_FICHES) ; prenoms 3 caracteres minimum en mode NOM (nom : 2),
--       et l'essai inverse (nom <-> prenoms) exige 3 caracteres des deux cotes
--       (sinon « nom = vrai nom, prenoms = 2 lettres » passait par l'inversion).
--       Jour calendaire plutot que 24 h glissantes : chiffre lisible pour
--       l'agent et l'administrateur (« revenez demain », compteur remis a zero
--       a minuit), et la rafale autour de minuit reste bornee par les 60 / 10
--       min (au plus ~2 x 300 en quelques heures). 24 h glissantes liberent
--       une recherche a la fois apres le quota (refus en boucle), moins clair.
--   2A  connexion du compte partage : 5 echecs -> blocage FIXE de 15 min, sans
--       doublement (fn_login_check_and_record de 0018 remplacee, section 10) ;
--       deblocage par le SUPER ADMIN ou l'ADMINISTRATEUR_SITE du MEME site
--       (fn_consultation_etat_connexion / fn_consultation_debloquer, section 11,
--       identite lue dans les claims gis_* d'une session authenticated).
-- EXCEPTION VOLONTAIRE au cloisonnement par site (CLAUDE.md §3, validee par
-- l'utilisateur) : la recherche couvre TOUS les sites, en lecture seule.
--
-- Contenu :
--   1. CHECK(role) de t_users et t_user_roles elargies de 9 a 10 roles
--      (DROP + ADD ... NOT VALID + VALIDATE, dans la meme transaction) ;
--      le fichier s'arrete si l'une des deux ne porte pas exactement les 9
--      roles de 0017:166-175 (ou deja les 10 : rejeu).
--   2. fn_r16_roles_attribuables (0016) : + AGENT_CONSULTATION_TERRAIN pour
--      'AS' (ADMINISTRATEUR_SITE) seulement. SUPER ADMIN : non filtre par 0016.
--      ADMIN_CENTRE : non (et 0016 lui refuse deja un compte sans centre).
--   3. Index unique partiel ux_t_users_consultation_site_actif
--      (site_id) WHERE role = 'AGENT_CONSULTATION_TERRAIN' AND statut_actif = 1.
--   4. Trigger d'exclusivite (t_users et t_user_roles, TOUTES sessions :
--      anon des postes, authenticated, service_role, SQL Editor) :
--        compte de role principal AGENT_CONSULTATION_TERRAIN : site_id non
--        NULL, centre_id NULL, aucune ligne t_user_roles d'un autre role ;
--        autre compte : aucune ligne t_user_roles AGENT_CONSULTATION_TERRAIN ;
--        ligne t_user_roles AGENT_CONSULTATION_TERRAIN : role principal du
--        compte = AGENT_CONSULTATION_TERRAIN, aucun autre role.
--      Refus : SQLSTATE 23514 (check_violation). Consequence : un compte
--      existant ne peut pas etre CONVERTI vers / depuis ce role par le cycle
--      habituel du poste (t_users d'abord, roles ensuite) : creation seule
--      (a reprendre cote poste par agent-3).
--   5. Table journal t_mobile_consultations (RLS active, AUCUNE politique,
--      aucun droit anon / authenticated).
--   6. Politique RESTRICTIVE r24_t_users_consultation (Q10) : un jeton
--      authenticated portant AGENT_CONSULTATION_TERRAIN ne lit ni n'ecrit
--      aucune ligne de t_users. Ferme aussi le changement de son propre mot
--      de passe par REST (0016, voie a « son propre profil », permettait
--      password_hash) : l'UPDATE atteint 0 ligne. Sans effet sur gis-login
--      (service_role, contourne la RLS), le hook (SECURITY DEFINER,
--      proprietaire postgres) et les fonctions fn_mobile_* (SECURITY DEFINER).
--   7. Aides internes (aucun droit anon / authenticated) :
--        fn_mobile_consultant()                 identite + controles (copie de la
--                                               structure de fn_mobile_operateur, 0023)
--        fn_mobile_consult_tel(TEXT)            normalisation du telephone saisi
--        fn_mobile_consult_projection(BIGINT, BIGINT)  objet JSON d'une carte
--   8. Fonctions publiques (SECURITY DEFINER, search_path = '', EXECUTE
--      authenticated seulement) :
--        fn_mobile_localiser_carte(p_nom, p_prenoms, p_tel)   liste
--        fn_mobile_fiche_consultation(p_sync_id)              fiche (journalisee)
--   fn_mobile_operateur N'EST PAS modifiee : un jeton de consultation reste
--   refuse (42501) par fn_mobile_rechercher_cartes, fn_mobile_delivrer_carte,
--   fn_mobile_mes_stats (le role OPERATEUR_VERIFICATION y est exige).
--  10. fn_login_check_and_record REMPLACEE : copie fidele de la derniere version
--      (0018 section 4 ; 0012 et 0017 sont plus anciennes) + une seule
--      difference : duree du blocage FIXE (15 min, nb_blocages toujours compte
--      mais sans effet sur la duree) quand le login normalise
--      lower(btrim(login)) designe un compte t_users ACTIF de role principal
--      AGENT_CONSULTATION_TERRAIN et AUCUN compte d'un autre role (actif ou
--      non) n'a ce meme login normalise (collision de casse : regle normale,
--      la plus stricte). Lecture de t_users seulement au moment de poser un
--      blocage (5e echec). Actions, reponses et droits (service_role seul)
--      inchanges : gis-login n'est pas modifiee.
--      ENUMERATION : pour un login inconnu, un compte ordinaire et le compte de
--      consultation, les 5 premiers echecs et le 1er blocage (900 s) donnent
--      des reponses IDENTIQUES. Seul un 2e blocage (10 echecs + 15 min
--      d'attente) revele qu'un login est un compte de consultation (900 s au
--      lieu de 1800 s) : consequence directe de la decision 2A, acceptee.
--  11. Deblocage par l'administrateur (EXECUTE authenticated + service_role) :
--        fn_consultation_etat_connexion(p_site_id)  etat du compte du site
--        fn_consultation_debloquer(p_site_id)       efface ses tentatives
--      Autorises : service_role, SQL Editor, jeton SUPER ADMIN verifie
--      (gis_is_super_admin, 0018), ou jeton ADMINISTRATEUR_SITE dont le site
--      (claim gis_site_id) = p_site_id ET dont le compte, relu en base, est
--      actif, de ce site et detient ADMINISTRATEUR_SITE. Sinon 42501.
--      Seul le compte de consultation ACTIF du site est vise (jamais un autre
--      compte, aucun login en parametre).
--      ATTENTION : le poste Windows N'A PAS de session authenticated (client
--      anon seul, src/main/sync/supabase-client.ts) : il ne peut pas encore
--      appeler ces deux fonctions (voir README, section 0024).
--
-- TELEPHONE DU TITULAIRE (t_cartes.contact, meme colonne que le poste Windows,
-- src/main/database/queries/cartes.queries.ts:1936) : comparaison sur les
-- chiffres seuls ; indicatif retire s'il y a au moins 12 chiffres commencant
-- par 225, ou au moins 14 commencant par 00225 (fn_mobile_tel_chiffres de
-- 0020:201 n'est PAS reprise : elle retire 225 meme d'un ancien numero a 8
-- chiffres commencant par 225). Saisie exigee : 8 a 10 chiffres apres
-- normalisation (10 = numerotation actuelle ; 8 = anciens numeros encore
-- presents dans les fiches) ; egalite STRICTE (pas d'inclusion : un fragment
-- de numero ne permet pas d'enumerer les titulaires). Un contact contenant
-- deux numeros (« 07.. / 05.. ») n'est pas trouve (limite connue).
-- L'expression de comparaison cote carte est ecrite uniquement avec des
-- fonctions natives IMMUABLES, a l'identique de l'index fonctionnel de 0025 :
-- une fonction maison dans un index serait executee avec les droits de celui
-- qui ecrit la carte (anon pour les postes) et ferait echouer leurs envois.
--
-- CONTACT DU TITULAIRE renvoye MASQUE (fn_mobile_masque, 8 etoiles + 2
-- derniers chiffres) : suffit a l'agent pour confirmer la personne quand il
-- cherche par nom (« finit par 44 ? ») sans faire du compte partage un
-- annuaire telephonique de tous les assures de tous les sites. En recherche
-- par telephone, l'agent connait deja le numero.
--
-- LISTE ET FICHE renvoient EXACTEMENT la meme projection
-- (fn_mobile_consult_projection) : contact du titulaire MASQUE dans les deux,
-- donnees de retrait (dont le telephone du retirant, Q6) EN CLAIR dans les
-- deux. La fiche existe pour journaliser l'OUVERTURE d'une carte precise
-- (action FICHE + sync_id_carte), ce que la liste ne fait pas (une liste peut
-- contenir 20 homonymes), et pour relire la carte a jour (retrait intervenu
-- entre-temps). Elle n'entre pas dans les quotas de recherche ; elle a son
-- propre plafond : 100 fiches par heure glissante (TROP_DE_FICHES).
--
-- Codes : 42501 (erreur) si le jeton ne convient pas ; sinon {"code": ...} :
--   OK, PARAMETRES_INVALIDES, QUOTA_JOUR_ATTEINT (+ reessayer_apres_s, liste),
--   TROP_DE_RECHERCHES (+ reessayer_apres_s, liste), TROP_DE_FICHES
--   (+ reessayer_apres_s, fiche), COMPTE_INACTIF, SITE_SUSPENDU,
--   LICENCE_EXPIREE, INTROUVABLE (fiche).
--   Ordre des refus (liste) : 42501 -> COMPTE_INACTIF -> 42501 (role retire en
--   base) -> SITE_SUSPENDU / LICENCE_EXPIREE -> PARAMETRES_INVALIDES ->
--   QUOTA_JOUR_ATTEINT -> TROP_DE_RECHERCHES. Fiche : ... ->
--   PARAMETRES_INVALIDES -> TROP_DE_FICHES. Seuls les appels OK (y compris
--   0 resultat et fiche INTROUVABLE) sont journalises ; les refus de quota ne
--   le sont pas (comme TROP_DE_RECHERCHES) et ne consomment donc rien.
--
-- Aucune ecriture dans t_cartes ni t_logs.
-- DEPEND DE 0011 (fn_jwt_*), 0012 (t_login_attempts, fn_login_key), 0013
-- (RLS t_users), 0016 (fn_r16_*), 0017 (t_user_roles_role_check), 0018
-- (version de fn_login_check_and_record remplacee ici), 0020
-- (fn_mobile_masque), 0023 (fn_mobile_controle_site) : le fichier s'arrete si
-- l'une manque.
-- ATTENTION : apres 0024, NE PLUS REJOUER la section 4 de 0018 (ni celle de
-- 0017) : elle effacerait le blocage fixe du compte de consultation.
-- ATTENTION : apres 0024, la garde de 0017 (9 roles exacts) refuse tout rejeu
-- de 0017 ; ne jamais rejouer 0017 sur une base portant 0024.
--
-- Verrous : DROP / ADD CONSTRAINT prennent un ACCESS EXCLUSIVE COURT sur
-- t_users et t_user_roles (petites tables) ; CREATE UNIQUE INDEX (non
-- concurrent, t_users seulement) ; CREATE POLICY / TRIGGER : verrous courts.
-- t_cartes N'EST PAS verrouillee. lock_timeout 3 s : sinon tout est annule.
-- Idempotent : rejouable (contraintes deja a 10 roles laissees en place,
-- IF NOT EXISTS, CREATE OR REPLACE, DROP POLICY IF EXISTS).
-- Application : un seul bloc  BEGIN; <ce fichier> COMMIT;
--
-- Retour arriere (aucun compte AGENT_CONSULTATION_TERRAIN ne doit rester,
-- sinon la contrainte a 9 roles echoue : les desactiver / supprimer d'abord) :
--   BEGIN;
--   SET LOCAL lock_timeout = '3s';
--   DROP FUNCTION IF EXISTS public.fn_consultation_debloquer(BIGINT);
--   DROP FUNCTION IF EXISTS public.fn_consultation_etat_connexion(BIGINT);
--   DROP FUNCTION IF EXISTS public.fn_consultation_admin_autorise(BIGINT);
--   -- fn_login_check_and_record : rejouer la section 4 de
--   -- 0018_correctifs_controle_p1.sql (CREATE OR REPLACE + REVOKE / GRANT,
--   -- lignes 538-670) : blocage doublant pour tous les logins.
--   DROP FUNCTION IF EXISTS public.fn_mobile_fiche_consultation(TEXT);
--   DROP FUNCTION IF EXISTS public.fn_mobile_localiser_carte(TEXT, TEXT, TEXT);
--   DROP FUNCTION IF EXISTS public.fn_mobile_consult_projection(BIGINT, BIGINT);
--   DROP FUNCTION IF EXISTS public.fn_mobile_consult_tel(TEXT);
--   DROP FUNCTION IF EXISTS public.fn_mobile_consultant();
--   DROP POLICY IF EXISTS r24_t_users_consultation ON public.t_users;
--   DROP TRIGGER IF EXISTS trg_t_users_x24_consultation ON public.t_users;
--   DROP TRIGGER IF EXISTS trg_t_user_roles_x24_consultation ON public.t_user_roles;
--   DROP FUNCTION IF EXISTS public.fn_t_users_consultation_exclusif();
--   DROP FUNCTION IF EXISTS public.fn_t_user_roles_consultation_exclusif();
--   DROP INDEX IF EXISTS public.ux_t_users_consultation_site_actif;
--   -- fn_r16_roles_attribuables : rejouer le bloc de 0016 (lignes 317-332)
--   -- puis : REVOKE ALL ON FUNCTION public.fn_r16_roles_attribuables(TEXT)
--   --        FROM PUBLIC, anon, authenticated;   (0016:619)
--   ALTER TABLE public.t_users DROP CONSTRAINT t_users_role_check;
--   ALTER TABLE public.t_users ADD CONSTRAINT t_users_role_check CHECK (role = ANY (ARRAY[
--     'SUPER ADMIN','ADMINISTRATEUR_SITE','ADMIN_CENTRE','OPERATEUR_VERIFICATION',
--     'OPERATEUR_QUALITE','OPERATEUR_SAISIE','OPERATEUR_LOGISTIQUE',
--     'OPERATEUR_INVENTAIRE','OPERATEUR_APUREMENT']::text[]));
--   (idem t_user_roles_role_check sur public.t_user_roles)
--   -- t_mobile_consultations : a conserver (journal) ; DROP TABLE seulement
--   -- sur decision explicite.
--   COMMIT;
--
-- Application : dev ajadkziqaskadlzboeqo : appliquee le 2026-12-07
-- (apply_migration, corps du fichier a partir de « SET LOCAL lock_timeout »),
-- test 33/33. Version du 2026-12-08 (3A, 2A) appliquee sur le dev le
-- 2026-12-08 (apply_migration « 0024_consultation_terrain_v2_quotas_blocage » :
-- garde + sections 8 a 11 ; sections 1 a 7 inchangees depuis le 2026-12-07) ;
-- md5 de prosrc des 12 fonctions de ce fichier = fichier ; test 52/52 ;
-- voir README, section « 0024 / 0025 ».
-- Production itvyayakwgzvfqvdrgyv : appliquee le 2026-12-08 (apply_migration
-- « 0024_consultation_terrain », corps a partir de « SET LOCAL lock_timeout »,
-- version 3A / 2A complete), AVANT toute version poste capable de creer ce
-- compte ; controle du README : 9/9 lignes a true.
-- Test : supabase/tests/0024_consultation_terrain.test.sql
-- Index (EXPLAIN) : 0025_index_consultation.sql (hors transaction).
-- ============================================================

-- ------------------------------------------------------------
-- 0. Protection et prerequis
-- ------------------------------------------------------------
SET LOCAL lock_timeout = '3s';

DO $garde$
DECLARE
  v_9   TEXT[] := ARRAY['ADMINISTRATEUR_SITE', 'ADMIN_CENTRE', 'OPERATEUR_APUREMENT',
                        'OPERATEUR_INVENTAIRE', 'OPERATEUR_LOGISTIQUE', 'OPERATEUR_QUALITE',
                        'OPERATEUR_SAISIE', 'OPERATEUR_VERIFICATION', 'SUPER ADMIN'];
  v_10  TEXT[] := ARRAY['ADMINISTRATEUR_SITE', 'ADMIN_CENTRE', 'AGENT_CONSULTATION_TERRAIN',
                        'OPERATEUR_APUREMENT', 'OPERATEUR_INVENTAIRE', 'OPERATEUR_LOGISTIQUE',
                        'OPERATEUR_QUALITE', 'OPERATEUR_SAISIE', 'OPERATEUR_VERIFICATION',
                        'SUPER ADMIN'];
  v_tab  TEXT;
  v_con  TEXT;
  v_def  TEXT;
  v_vals TEXT[];
  n      BIGINT;
BEGIN
  IF current_setting('lock_timeout') <> '3s' THEN
    RAISE EXCEPTION '0024 : lock_timeout de protection inactif (fichier execute hors transaction). Executer en un seul bloc : BEGIN; <fichier> COMMIT;';
  END IF;
  IF to_regprocedure('public.fn_jwt_gis_claims()') IS NULL
     OR to_regprocedure('public.fn_jwt_sync_id()') IS NULL
     OR to_regprocedure('public.fn_jwt_site_id()') IS NULL
     OR to_regprocedure('public.fn_jwt_roles()') IS NULL THEN
    RAISE EXCEPTION '0024 : 0011 absente (fonctions fn_jwt_*) : appliquer 0011 d''abord.';
  END IF;
  IF NOT (SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = 'public.t_users'::regclass)
     OR NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public'
                     AND tablename = 't_users' AND policyname = 'r13_t_users_site') THEN
    RAISE EXCEPTION '0024 : 0013 absente (RLS / r13_t_users_site sur t_users) : appliquer 0013 d''abord.';
  END IF;
  IF to_regprocedure('public.fn_r16_roles_attribuables(text)') IS NULL
     OR to_regprocedure('public.fn_t_users_filtre_role()') IS NULL THEN
    RAISE EXCEPTION '0024 : 0016 absente (fn_r16_*) : appliquer 0016 d''abord.';
  END IF;
  IF to_regprocedure('public.fn_mobile_masque(text)') IS NULL THEN
    RAISE EXCEPTION '0024 : 0020 absente (fn_mobile_masque) : appliquer 0020 d''abord.';
  END IF;
  IF to_regprocedure('public.fn_mobile_controle_site(jsonb, timestamptz)') IS NULL THEN
    RAISE EXCEPTION '0024 : 0023 absente (fn_mobile_controle_site) : appliquer 0023 d''abord.';
  END IF;
  -- 0012 + 0018 : la fonction remplacee en section 10 doit etre la version 0018
  -- (purge de saturation c_purge_satur ; presente aussi dans la version 0024).
  IF to_regclass('public.t_login_attempts') IS NULL
     OR to_regprocedure('public.fn_login_key(text)') IS NULL
     OR to_regprocedure('public.fn_login_check_and_record(text,text)') IS NULL THEN
    RAISE EXCEPTION '0024 : 0012 absente (t_login_attempts / fn_login_*) : appliquer 0012 d''abord.';
  END IF;
  IF (SELECT prosrc NOT LIKE '%c_purge_satur%'
        FROM pg_proc WHERE oid = 'public.fn_login_check_and_record(text,text)'::regprocedure) THEN
    RAISE EXCEPTION '0024 : fn_login_check_and_record n''est pas la version 0018 : appliquer 0018 d''abord.';
  END IF;
  IF to_regprocedure('public.fn_jwt_is_super_admin()') IS NULL THEN
    RAISE EXCEPTION '0024 : 0011 absente (fn_jwt_is_super_admin) : appliquer 0011 d''abord.';
  END IF;
  IF to_regclass('public.t_sites') IS NULL OR to_regclass('public.t_centres') IS NULL THEN
    RAISE EXCEPTION '0024 : tables t_sites / t_centres attendues.';
  END IF;
  IF (SELECT count(*) FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 't_cartes'
         AND column_name IN ('sync_id','noms','prenoms','date_naissance','lieu_naissance','contact',
                             'rangement','statut','statut_physique','date_delivrance',
                             'agent_distributeur','centre_retrait','nom_retirant','num_retirant',
                             'contact_retirant','relation_retirant','id_site','id_centre')) <> 18 THEN
    RAISE EXCEPTION '0024 : colonnes de t_cartes attendues absentes (0001 / 0005).';
  END IF;

  -- Contraintes de role : exactement les 9 roles de 0017, ou deja les 10 (rejeu).
  FOR v_tab, v_con IN VALUES ('t_users', 't_users_role_check'), ('t_user_roles', 't_user_roles_role_check') LOOP
    SELECT pg_get_constraintdef(c.oid) INTO v_def
      FROM pg_constraint c
     WHERE c.conrelid = ('public.' || v_tab)::regclass AND c.conname = v_con;
    IF v_def IS NULL THEN
      RAISE EXCEPTION '0024 : contrainte % absente : arret, rien n''est change.', v_con;
    END IF;
    SELECT array_agg(m[1] ORDER BY m[1] COLLATE "C") INTO v_vals
      FROM regexp_matches(v_def, '''([^'']*)''', 'g') AS m;
    IF v_vals IS DISTINCT FROM v_9 AND v_vals IS DISTINCT FROM v_10 THEN
      RAISE EXCEPTION '0024 : % ne porte ni les 9 roles attendus ni les 10 roles de 0024 : arret, rien n''est change.', v_con;
    END IF;
  END LOOP;

  -- VALIDATE doit reussir : aucune ligne hors des 10 roles.
  SELECT count(*) INTO n FROM public.t_users WHERE NOT (role = ANY (v_10));
  IF n > 0 THEN
    RAISE EXCEPTION '0024 : % compte(s) t_users avec un role hors liste : arret.', n;
  END IF;
  SELECT count(*) INTO n FROM public.t_user_roles WHERE NOT (role = ANY (v_10));
  IF n > 0 THEN
    RAISE EXCEPTION '0024 : % ligne(s) t_user_roles avec un role hors liste : arret.', n;
  END IF;

  -- Index unique (Q2) : aucun doublon actif par site.
  SELECT count(*) INTO n FROM (
    SELECT site_id FROM public.t_users
     WHERE role = 'AGENT_CONSULTATION_TERRAIN' AND statut_actif = 1
     GROUP BY site_id HAVING count(*) > 1) d;
  IF n > 0 THEN
    RAISE EXCEPTION '0024 : % site(s) avec plusieurs comptes AGENT_CONSULTATION_TERRAIN actifs : arret.', n;
  END IF;
END;
$garde$;

-- ------------------------------------------------------------
-- 1. CHECK(role) a 10 roles (t_users, t_user_roles)
-- ------------------------------------------------------------
DO $contraintes$
DECLARE
  v_tab  TEXT;
  v_con  TEXT;
  v_def  TEXT;
BEGIN
  FOR v_tab, v_con IN VALUES ('t_users', 't_users_role_check'), ('t_user_roles', 't_user_roles_role_check') LOOP
    SELECT pg_get_constraintdef(c.oid) INTO v_def
      FROM pg_constraint c
     WHERE c.conrelid = ('public.' || v_tab)::regclass AND c.conname = v_con;
    IF strpos(v_def, '''AGENT_CONSULTATION_TERRAIN''') = 0 THEN
      EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I', v_tab, v_con);
      EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I CHECK (role = ANY (ARRAY['
                     '''SUPER ADMIN'', ''ADMINISTRATEUR_SITE'', ''ADMIN_CENTRE'', ''OPERATEUR_VERIFICATION'', '
                     '''OPERATEUR_QUALITE'', ''OPERATEUR_SAISIE'', ''OPERATEUR_LOGISTIQUE'', '
                     '''OPERATEUR_INVENTAIRE'', ''OPERATEUR_APUREMENT'', ''AGENT_CONSULTATION_TERRAIN'']::text[])) NOT VALID',
                     v_tab, v_con);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_constraint c
                WHERE c.conrelid = ('public.' || v_tab)::regclass AND c.conname = v_con AND NOT c.convalidated) THEN
      EXECUTE format('ALTER TABLE public.%I VALIDATE CONSTRAINT %I', v_tab, v_con);
    END IF;
  END LOOP;
END;
$contraintes$;

-- ------------------------------------------------------------
-- 2. Roles attribuables (0016) : + AGENT_CONSULTATION_TERRAIN pour AS
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_r16_roles_attribuables(p_niveau TEXT)
RETURNS TEXT[]
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT CASE p_niveau
    WHEN 'AS' THEN ARRAY['ADMIN_CENTRE', 'OPERATEUR_VERIFICATION', 'OPERATEUR_SAISIE',
                         'OPERATEUR_LOGISTIQUE', 'OPERATEUR_QUALITE', 'OPERATEUR_INVENTAIRE',
                         'OPERATEUR_APUREMENT', 'AGENT_CONSULTATION_TERRAIN']::TEXT[]
    WHEN 'AC' THEN ARRAY['OPERATEUR_VERIFICATION', 'OPERATEUR_SAISIE',
                         'OPERATEUR_LOGISTIQUE', 'OPERATEUR_QUALITE', 'OPERATEUR_INVENTAIRE',
                         'OPERATEUR_APUREMENT']::TEXT[]
    ELSE ARRAY[]::TEXT[]
  END
$$;
REVOKE ALL ON FUNCTION public.fn_r16_roles_attribuables(TEXT) FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------
-- 3. Un seul compte ACTIF par site (Q2)
-- ------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS ux_t_users_consultation_site_actif
  ON public.t_users (site_id)
  WHERE role = 'AGENT_CONSULTATION_TERRAIN' AND statut_actif = 1;

-- ------------------------------------------------------------
-- 4. Exclusivite du role (Q3, Q4), toutes sessions
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_t_users_consultation_exclusif()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.role = 'AGENT_CONSULTATION_TERRAIN' THEN
    IF NEW.site_id IS NULL THEN
      RAISE EXCEPTION '0024 : compte AGENT_CONSULTATION_TERRAIN sans site' USING ERRCODE = '23514';
    END IF;
    IF NEW.centre_id IS NOT NULL THEN
      RAISE EXCEPTION '0024 : compte AGENT_CONSULTATION_TERRAIN avec un centre (centre_id doit etre NULL)' USING ERRCODE = '23514';
    END IF;
    IF NEW.sync_id IS NOT NULL
       AND EXISTS (SELECT 1 FROM public.t_user_roles r
                    WHERE r.user_sync_id = NEW.sync_id AND r.role <> 'AGENT_CONSULTATION_TERRAIN') THEN
      RAISE EXCEPTION '0024 : role AGENT_CONSULTATION_TERRAIN exclusif (autre role deja detenu)' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.sync_id IS NOT NULL
        AND EXISTS (SELECT 1 FROM public.t_user_roles r
                     WHERE r.user_sync_id = NEW.sync_id AND r.role = 'AGENT_CONSULTATION_TERRAIN') THEN
    RAISE EXCEPTION '0024 : role AGENT_CONSULTATION_TERRAIN exclusif (ne peut pas devenir role secondaire)' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_t_user_roles_consultation_exclusif()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_prim TEXT;
BEGIN
  SELECT u.role INTO v_prim FROM public.t_users u WHERE u.sync_id = NEW.user_sync_id;
  IF NEW.role = 'AGENT_CONSULTATION_TERRAIN' THEN
    IF v_prim IS DISTINCT FROM 'AGENT_CONSULTATION_TERRAIN' THEN
      RAISE EXCEPTION '0024 : role AGENT_CONSULTATION_TERRAIN exclusif (role principal different)' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM public.t_user_roles r
                WHERE r.user_sync_id = NEW.user_sync_id AND r.role <> 'AGENT_CONSULTATION_TERRAIN'
                  AND r.id IS DISTINCT FROM NEW.id) THEN
      RAISE EXCEPTION '0024 : role AGENT_CONSULTATION_TERRAIN exclusif (autre role deja detenu)' USING ERRCODE = '23514';
    END IF;
  ELSE
    IF v_prim = 'AGENT_CONSULTATION_TERRAIN'
       OR EXISTS (SELECT 1 FROM public.t_user_roles r
                   WHERE r.user_sync_id = NEW.user_sync_id AND r.role = 'AGENT_CONSULTATION_TERRAIN'
                     AND r.id IS DISTINCT FROM NEW.id) THEN
      RAISE EXCEPTION '0024 : role AGENT_CONSULTATION_TERRAIN exclusif (aucun autre role possible)' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_t_users_consultation_exclusif()      FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_t_user_roles_consultation_exclusif() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE TRIGGER trg_t_users_x24_consultation
  BEFORE INSERT OR UPDATE ON public.t_users
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_t_users_consultation_exclusif();

CREATE OR REPLACE TRIGGER trg_t_user_roles_x24_consultation
  BEFORE INSERT OR UPDATE ON public.t_user_roles
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_t_user_roles_consultation_exclusif();

-- ------------------------------------------------------------
-- 5. Journal dedie (Q5, Q7)
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.t_mobile_consultations (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_sync_id  TEXT        NOT NULL,
  login         TEXT,
  site_id       BIGINT,
  action        TEXT        NOT NULL CHECK (action IN ('RECHERCHE', 'FICHE')),
  mode          TEXT        CHECK (mode IN ('NOM', 'TELEPHONE')),
  terme         TEXT,
  sync_id_carte TEXT,
  nb_resultats  INTEGER,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_t_mobile_consultations_user_date
  ON public.t_mobile_consultations (user_sync_id, created_at);
ALTER TABLE public.t_mobile_consultations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.t_mobile_consultations FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------
-- 6. Q10 : t_users fermee a ce role (lecture et ecriture REST)
-- ------------------------------------------------------------
DROP POLICY IF EXISTS r24_t_users_consultation ON public.t_users;
CREATE POLICY r24_t_users_consultation ON public.t_users
  AS RESTRICTIVE FOR ALL TO authenticated
  USING      (NOT ((SELECT public.fn_jwt_roles()) @> ARRAY['AGENT_CONSULTATION_TERRAIN']::text[]))
  WITH CHECK (NOT ((SELECT public.fn_jwt_roles()) @> ARRAY['AGENT_CONSULTATION_TERRAIN']::text[]));

-- ------------------------------------------------------------
-- 7. Aides internes
-- ------------------------------------------------------------
-- Compte de consultation appelant : 42501 si le jeton ne convient pas ; sinon
-- {"code": "OK" | "COMPTE_INACTIF" | "SITE_SUSPENDU" | "LICENCE_EXPIREE",
--  sync_id, login, site_id} (les 3 dernieres cles avec OK seulement).
CREATE OR REPLACE FUNCTION public.fn_mobile_consultant()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_sync   TEXT;
  v_site   BIGINT;
  v_roles  TEXT[];
  v_user   RECORD;
  v_sj     JSONB;
  v_etat   TEXT;
BEGIN
  IF public.fn_jwt_gis_claims() IS NULL THEN
    RAISE EXCEPTION 'GIS mobile : session invalide' USING ERRCODE = '42501';
  END IF;
  v_sync  := NULLIF(btrim(COALESCE(public.fn_jwt_sync_id(), '')), '');
  v_site  := public.fn_jwt_site_id();
  v_roles := public.fn_jwt_roles();
  -- Role exclusif : le jeton ne doit porter QUE ce role.
  IF v_sync IS NULL OR v_site IS NULL
     OR NOT ('AGENT_CONSULTATION_TERRAIN' = ANY (v_roles))
     OR EXISTS (SELECT 1 FROM unnest(v_roles) AS x(r) WHERE x.r IS DISTINCT FROM 'AGENT_CONSULTATION_TERRAIN') THEN
    RAISE EXCEPTION 'GIS mobile : role non autorise' USING ERRCODE = '42501';
  END IF;

  SELECT u.login, u.statut_actif, u.site_id, u.role INTO v_user
    FROM public.t_users u WHERE u.sync_id = v_sync;
  IF NOT FOUND OR COALESCE(v_user.statut_actif, 0) <> 1
     OR v_user.site_id IS DISTINCT FROM v_site THEN
    RETURN jsonb_build_object('code', 'COMPTE_INACTIF');
  END IF;
  IF v_user.role IS DISTINCT FROM 'AGENT_CONSULTATION_TERRAIN' THEN
    RAISE EXCEPTION 'GIS mobile : role non autorise' USING ERRCODE = '42501';
  END IF;

  -- Site actif et licence valide (0023 ; jamais SUPER ADMIN : role exclusif).
  SELECT to_jsonb(s.*) INTO v_sj FROM public.t_sites s WHERE s.id = v_site;
  v_etat := public.fn_mobile_controle_site(v_sj, now());
  IF v_etat IS DISTINCT FROM 'OK' THEN
    RETURN jsonb_build_object('code', COALESCE(v_etat, 'SITE_SUSPENDU'));
  END IF;

  RETURN jsonb_build_object('code', 'OK', 'sync_id', v_sync, 'login', v_user.login, 'site_id', v_site);
END;
$$;

-- Telephone SAISI -> chiffres normalises (indicatif 225 / 00225 retire
-- seulement s'il reste un numero complet). Meme regle que l'expression
-- ecrite cote carte dans fn_mobile_localiser_carte et l'index de 0025.
CREATE OR REPLACE FUNCTION public.fn_mobile_consult_tel(p TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
           WHEN left(d, 5) = '00225' AND length(d) >= 14 THEN substr(d, 6)
           WHEN left(d, 3) = '225'   AND length(d) >= 12 THEN substr(d, 4)
           ELSE d
         END
    FROM (SELECT regexp_replace(COALESCE(p, ''), '[^0-9]', '', 'g') AS d) x
$$;

-- Objet JSON d'une carte (liste ET fiche). p_site = site de l'agent.
-- Jamais : num_secu, mot de passe, colonnes doublon / absence.
CREATE OR REPLACE FUNCTION public.fn_mobile_consult_projection(p_id_carte BIGINT, p_site BIGINT)
RETURNS JSONB
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT jsonb_build_object(
           'sync_id',                   c.sync_id,
           'noms',                      c.noms,
           'prenoms',                   c.prenoms,
           'date_naissance',            c.date_naissance,
           'lieu_naissance',            c.lieu_naissance,
           'contact_masque',            public.fn_mobile_masque(c.contact),
           'site_nom',                  s.nom,
           'centre_nom',                ce.nom,
           'site_est_celui_de_l_agent', (c.id_site IS NOT DISTINCT FROM p_site),
           'rangement',                 c.rangement,
           'non_classee',               (c.rangement IS NULL OR btrim(c.rangement) = ''
                                         OR upper(btrim(c.rangement)) = 'NON CLASSE'),
           'statut',                    c.statut,
           'statut_physique',           c.statut_physique,
           'delivree',                  COALESCE(c.statut IN ('DELIVRE', 'DISTRIBUEE', 'RETIRE'), false))
      || CASE WHEN COALESCE(c.statut IN ('DELIVRE', 'DISTRIBUEE', 'RETIRE'), false)
              THEN jsonb_build_object(
                     'date_delivrance',    c.date_delivrance,
                     'centre_retrait',     c.centre_retrait,
                     'nom_retirant',       c.nom_retirant,
                     'tel_retirant',       COALESCE(NULLIF(btrim(c.num_retirant), ''), c.contact_retirant),
                     'relation_retirant',  c.relation_retirant,
                     'agent_distributeur', c.agent_distributeur)
              ELSE '{}'::jsonb
         END
    FROM public.t_cartes c
    LEFT JOIN public.t_sites   s  ON s.id  = c.id_site
    LEFT JOIN public.t_centres ce ON ce.id = c.id_centre
   WHERE c.id_carte = p_id_carte
$$;

-- ------------------------------------------------------------
-- 8. Fonctions publiques
-- ------------------------------------------------------------
-- Liste. Un seul mode par appel :
--   NOM       : p_nom (>= 2 caracteres) ET p_prenoms (>= 3), p_tel vide ;
--               nom = egalite (majuscules), prenoms = inclusion (majuscules) ;
--               sans resultat, et seulement si p_nom a lui aussi >= 3
--               caracteres : essai inverse (nom = p_prenoms, prenoms
--               contenant p_nom), signale par "inversion": true.
--   TELEPHONE : p_tel seul (8 a 10 chiffres apres normalisation), egalite
--               avec les chiffres de t_cartes.contact.
-- TOUS les sites ; 20 lignes au plus ("tronque": true au-dela), site de
-- l'agent d'abord, puis nom, prenoms.
CREATE OR REPLACE FUNCTION public.fn_mobile_localiser_carte(
  p_nom     TEXT DEFAULT NULL,
  p_prenoms TEXT DEFAULT NULL,
  p_tel     TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  c_max      CONSTANT INT := 20;
  c_quota    CONSTANT INT := 60;
  c_fenetre  CONSTANT INTERVAL := INTERVAL '10 minutes';
  c_quota_j  CONSTANT INT := 300;
  c_min_pre  CONSTANT INT := 3;
  v_debut_j  TIMESTAMPTZ;
  v_nb_jour  INT;
  v_ctx      JSONB;
  v_sync     TEXT;
  v_site     BIGINT;
  v_nom      TEXT;
  v_pre      TEXT;
  v_tel_brut TEXT;
  v_tel      TEXT;
  v_mode     TEXT;
  v_k1       TEXT;
  v_k2       TEXT;
  v_inv      BOOLEAN := false;
  v_ids      BIGINT[] := ARRAY[]::BIGINT[];
  v_n        INT;
  v_nb_rech  INT;
  v_plus_anc TIMESTAMPTZ;
  v_rows     JSONB;
BEGIN
  v_ctx := public.fn_mobile_consultant();
  IF v_ctx ->> 'code' <> 'OK' THEN
    RETURN v_ctx;
  END IF;
  v_sync := v_ctx ->> 'sync_id';
  v_site := (v_ctx ->> 'site_id')::bigint;

  -- ---------- Parametres ----------
  v_nom      := upper(regexp_replace(btrim(COALESCE(p_nom, '')), '\s+', ' ', 'g'));
  v_pre      := upper(regexp_replace(btrim(COALESCE(p_prenoms, '')), '\s+', ' ', 'g'));
  v_tel_brut := btrim(COALESCE(p_tel, ''));
  IF length(v_nom) > 100 OR length(v_pre) > 150 OR length(v_tel_brut) > 40 THEN
    RETURN jsonb_build_object('code', 'PARAMETRES_INVALIDES');
  END IF;
  IF v_tel_brut <> '' THEN
    v_tel := public.fn_mobile_consult_tel(v_tel_brut);
    IF v_nom <> '' OR v_pre <> '' OR length(v_tel) NOT BETWEEN 8 AND 10 THEN
      RETURN jsonb_build_object('code', 'PARAMETRES_INVALIDES');
    END IF;
    v_mode := 'TELEPHONE';
  ELSIF length(v_nom) >= 2 AND length(v_pre) >= c_min_pre THEN
    v_mode := 'NOM';
  ELSE
    RETURN jsonb_build_object('code', 'PARAMETRES_INVALIDES');
  END IF;

  -- Verrou consultatif par compte (fin de transaction) : deux appels
  -- simultanes du meme compte ne depassent pas les limites ensemble (meme
  -- verrou que la fiche).
  PERFORM pg_advisory_xact_lock(hashtextextended('gis0024:' || v_sync, 0));

  -- ---------- Limite : 300 recherches par jour calendaire (Africa/Abidjan) ----------
  v_debut_j := date_trunc('day', now() AT TIME ZONE 'Africa/Abidjan') AT TIME ZONE 'Africa/Abidjan';
  SELECT count(*)::int INTO v_nb_jour
    FROM public.t_mobile_consultations j
   WHERE j.user_sync_id = v_sync AND j.action = 'RECHERCHE'
     AND j.created_at >= v_debut_j;
  IF v_nb_jour >= c_quota_j THEN
    RETURN jsonb_build_object('code', 'QUOTA_JOUR_ATTEINT',
                              'reessayer_apres_s',
                              GREATEST(1, ceil(extract(epoch FROM (v_debut_j + INTERVAL '1 day' - now())))::int));
  END IF;

  -- ---------- Limite : 60 recherches / 10 minutes par compte ----------
  SELECT count(*)::int, min(j.created_at) INTO v_nb_rech, v_plus_anc
    FROM public.t_mobile_consultations j
   WHERE j.user_sync_id = v_sync AND j.action = 'RECHERCHE'
     AND j.created_at > now() - c_fenetre;
  IF v_nb_rech >= c_quota THEN
    RETURN jsonb_build_object('code', 'TROP_DE_RECHERCHES',
                              'reessayer_apres_s',
                              GREATEST(1, ceil(extract(epoch FROM (v_plus_anc + c_fenetre - now())))::int));
  END IF;

  -- ---------- Candidats (c_max + 1 pour savoir si la liste est tronquee) ----------
  IF v_mode = 'NOM' THEN
    FOR i IN 1..2 LOOP
      -- Essai inverse : inutile si nom = prenoms ; refuse si le futur
      -- « prenoms » (p_nom) a moins de c_min_pre caracteres (3A).
      EXIT WHEN i = 2 AND (v_nom = v_pre OR length(v_nom) < c_min_pre);
      IF i = 1 THEN v_k1 := v_nom; v_k2 := v_pre; ELSE v_k1 := v_pre; v_k2 := v_nom; END IF;
      v_ids := ARRAY(
        SELECT c.id_carte
          FROM public.t_cartes c
         WHERE upper(c.noms) = v_k1
           AND strpos(upper(COALESCE(c.prenoms, '')), v_k2) > 0
         ORDER BY (c.id_site IS NOT DISTINCT FROM v_site) DESC, c.noms, c.prenoms, c.id_carte
         LIMIT c_max + 1);
      v_inv := (i = 2);
      EXIT WHEN cardinality(v_ids) > 0;
    END LOOP;
  ELSE
    -- Expression IDENTIQUE a l'index idx_cartes_contact_chiffres (0025).
    v_ids := ARRAY(
      SELECT c.id_carte
        FROM public.t_cartes c
       WHERE c.contact IS NOT NULL AND c.contact <> ''
         AND (CASE
                WHEN left(regexp_replace(c.contact, '[^0-9]', '', 'g'), 5) = '00225'
                     AND length(regexp_replace(c.contact, '[^0-9]', '', 'g')) >= 14
                  THEN substr(regexp_replace(c.contact, '[^0-9]', '', 'g'), 6)
                WHEN left(regexp_replace(c.contact, '[^0-9]', '', 'g'), 3) = '225'
                     AND length(regexp_replace(c.contact, '[^0-9]', '', 'g')) >= 12
                  THEN substr(regexp_replace(c.contact, '[^0-9]', '', 'g'), 4)
                ELSE regexp_replace(c.contact, '[^0-9]', '', 'g')
              END) = v_tel
       ORDER BY (c.id_site IS NOT DISTINCT FROM v_site) DESC, c.noms, c.prenoms, c.id_carte
       LIMIT c_max + 1);
  END IF;
  v_n := COALESCE(cardinality(v_ids), 0);
  IF v_n = 0 THEN
    v_inv := false;
  END IF;

  SELECT COALESCE(jsonb_agg(public.fn_mobile_consult_projection(u.id, v_site) ORDER BY u.ord), '[]'::jsonb)
    INTO v_rows
    FROM unnest(v_ids[1:c_max]) WITH ORDINALITY AS u(id, ord);

  INSERT INTO public.t_mobile_consultations (user_sync_id, login, site_id, action, mode, terme, nb_resultats)
  VALUES (v_sync, v_ctx ->> 'login', v_site, 'RECHERCHE', v_mode,
          CASE WHEN v_mode = 'NOM' THEN v_nom || ' | ' || v_pre ELSE v_tel END,
          LEAST(v_n, c_max));

  RETURN jsonb_build_object('code', 'OK', 'mode', v_mode, 'inversion', v_inv,
                            'tronque', v_n > c_max, 'nb_resultats', LEAST(v_n, c_max),
                            'resultats', v_rows);
END;
$$;

-- Fiche d'une carte (sync_id renvoye par la liste) : memes donnees, relues,
-- ouverture journalisee (action FICHE). 100 fiches par heure glissante et par
-- compte (TROP_DE_FICHES), y compris les fiches INTROUVABLE.
CREATE OR REPLACE FUNCTION public.fn_mobile_fiche_consultation(p_sync_id TEXT)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  c_quota_f  CONSTANT INT := 100;
  c_fenetre  CONSTANT INTERVAL := INTERVAL '1 hour';
  v_ctx      JSONB;
  v_sync     TEXT;
  v_site     BIGINT;
  v_id       BIGINT;
  v_nb       INT;
  v_plus_anc TIMESTAMPTZ;
BEGIN
  v_ctx := public.fn_mobile_consultant();
  IF v_ctx ->> 'code' <> 'OK' THEN
    RETURN v_ctx;
  END IF;
  v_sync := v_ctx ->> 'sync_id';
  v_site := (v_ctx ->> 'site_id')::bigint;

  IF p_sync_id IS NULL OR length(btrim(p_sync_id)) NOT BETWEEN 1 AND 64 THEN
    RETURN jsonb_build_object('code', 'PARAMETRES_INVALIDES');
  END IF;

  -- ---------- Limite : 100 fiches / heure par compte (meme verrou que la liste) ----------
  PERFORM pg_advisory_xact_lock(hashtextextended('gis0024:' || v_sync, 0));
  SELECT count(*)::int, min(j.created_at) INTO v_nb, v_plus_anc
    FROM public.t_mobile_consultations j
   WHERE j.user_sync_id = v_sync AND j.action = 'FICHE'
     AND j.created_at > now() - c_fenetre;
  IF v_nb >= c_quota_f THEN
    RETURN jsonb_build_object('code', 'TROP_DE_FICHES',
                              'reessayer_apres_s',
                              GREATEST(1, ceil(extract(epoch FROM (v_plus_anc + c_fenetre - now())))::int));
  END IF;

  SELECT c.id_carte INTO v_id FROM public.t_cartes c WHERE c.sync_id = btrim(p_sync_id);

  INSERT INTO public.t_mobile_consultations (user_sync_id, login, site_id, action, mode, terme, sync_id_carte, nb_resultats)
  VALUES (v_sync, v_ctx ->> 'login', v_site, 'FICHE', NULL, NULL, btrim(p_sync_id),
          CASE WHEN v_id IS NULL THEN 0 ELSE 1 END);

  IF v_id IS NULL THEN
    RETURN jsonb_build_object('code', 'INTROUVABLE');
  END IF;
  RETURN jsonb_build_object('code', 'OK', 'carte', public.fn_mobile_consult_projection(v_id, v_site));
END;
$$;

-- ------------------------------------------------------------
-- 9. Droits
-- ------------------------------------------------------------
REVOKE ALL ON FUNCTION public.fn_mobile_consultant()                        FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_mobile_consult_tel(TEXT)                   FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_mobile_consult_projection(BIGINT, BIGINT)  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_mobile_localiser_carte(TEXT, TEXT, TEXT)   FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_mobile_fiche_consultation(TEXT)            FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_mobile_localiser_carte(TEXT, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.fn_mobile_fiche_consultation(TEXT)          TO authenticated;

-- ------------------------------------------------------------
-- 10. Blocage de connexion FIXE pour le compte de consultation (2A)
-- ------------------------------------------------------------
-- Copie fidele de 0018 section 4 (derniere version ; 0012 et 0017 sont plus
-- anciennes). SEULES differences, marquees « 0024 » : variable v_fixe, son
-- calcul au moment de poser un blocage, et duree c_base (fixe) quand elle
-- est vraie.
CREATE OR REPLACE FUNCTION public.fn_login_check_and_record(p_login TEXT, p_action TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
  c_seuil        CONSTANT INTEGER  := 5;
  c_base         CONSTANT INTERVAL := INTERVAL '15 minutes';
  c_plafond      CONSTANT INTERVAL := INTERVAL '24 hours';
  c_oubli        CONSTANT INTERVAL := INTERVAL '24 hours';
  -- Plafond de la table (lignes). Pour le changer : rejouer cette fonction
  -- avec une autre valeur (README, section 0018).
  c_max_rows     CONSTANT INTEGER  := 100000;
  -- Age minimal (dernier echec) d'une ligne non bloquee purgee en saturation.
  c_purge_satur  CONSTANT INTERVAL := INTERVAL '1 hour';
  v_key    TEXT := public.fn_login_key(p_login);
  v_row    public.t_login_attempts%ROWTYPE;
  v_now    TIMESTAMPTZ := NOW();
  v_duree  INTERVAL;
  v_found  BOOLEAN;
  v_satur  BOOLEAN := false;
  v_avant  BIGINT;
  v_purge  BIGINT;
  v_apres  BIGINT;
  v_fixe   BOOLEAN := false;   -- 0024
BEGIN
  IF v_key IS NULL OR p_action IS NULL
     OR p_action NOT IN ('check', 'reserve', 'failure', 'success') THEN
    RETURN jsonb_build_object('allowed', false, 'retry_after_s', 0, 'invalid', true);
  END IF;

  IF p_action = 'success' THEN
    DELETE FROM public.t_login_attempts WHERE login_key = v_key;
    RETURN jsonb_build_object('allowed', true, 'retry_after_s', 0);
  END IF;

  SELECT * INTO v_row FROM public.t_login_attempts WHERE login_key = v_key FOR UPDATE;
  v_found := FOUND;

  -- Oubli : dernier echec vieux de plus de 24 h et aucun blocage en cours.
  IF v_found AND (v_row.bloque_jusqu_a IS NULL OR v_row.bloque_jusqu_a <= v_now)
     AND v_row.dernier_echec_at IS NOT NULL AND v_row.dernier_echec_at < v_now - c_oubli THEN
    DELETE FROM public.t_login_attempts WHERE login_key = v_key;
    v_found := false;
  END IF;

  -- Blocage en cours : refus, rien n'est modifie.
  IF v_found AND v_row.bloque_jusqu_a IS NOT NULL AND v_row.bloque_jusqu_a > v_now THEN
    RETURN jsonb_build_object('allowed', false,
      'retry_after_s', ceil(extract(epoch FROM (v_row.bloque_jusqu_a - v_now)))::int);
  END IF;

  IF p_action = 'check' THEN
    RETURN jsonb_build_object('allowed', true, 'retry_after_s', 0);
  END IF;

  -- 'reserve' ou 'failure' : il faut une ligne.
  IF NOT v_found THEN
    SELECT count(*) INTO v_avant FROM public.t_login_attempts;
    IF v_avant >= c_max_rows THEN
      -- N-2 : purge des lignes NON bloquees sans echec depuis 1 h.
      DELETE FROM public.t_login_attempts
       WHERE (bloque_jusqu_a IS NULL OR bloque_jusqu_a <= v_now)
         AND COALESCE(dernier_echec_at, updated_at) < v_now - c_purge_satur;
      GET DIAGNOSTICS v_purge = ROW_COUNT;
      SELECT count(*) INTO v_apres FROM public.t_login_attempts;
      v_satur := true;
      IF v_apres >= c_max_rows THEN
        -- Dernier recours : ECHEC FERME (aucune ligne ne peut etre creee).
        RAISE WARNING 'GIS_LOGIN_SATURATION : table pleine (% lignes, plafond %), % ligne(s) purgee(s) (non bloquees, dernier echec > 1 h), reste % : ECHEC FERME, connexion refusee',
          v_avant, c_max_rows, v_purge, v_apres;
        RETURN jsonb_build_object('allowed', false, 'retry_after_s', 60, 'error', true, 'full', true);
      END IF;
      RAISE WARNING 'GIS_LOGIN_SATURATION : table pleine (% lignes, plafond %), % ligne(s) purgee(s) (non bloquees, dernier echec > 1 h), reste % : connexion poursuivie',
        v_avant, c_max_rows, v_purge, v_apres;
    END IF;
    INSERT INTO public.t_login_attempts
      (login_key, nb_echecs, nb_blocages, premier_echec_at, dernier_echec_at, bloque_jusqu_a, updated_at)
    VALUES (v_key, 0, 0, NULL, NULL, NULL, v_now)
    ON CONFLICT (login_key) DO NOTHING;
    -- Relecture SOUS VERROU (ligne creee ici ou par une transaction concurrente).
    SELECT * INTO v_row FROM public.t_login_attempts WHERE login_key = v_key FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('allowed', false, 'retry_after_s', 60, 'error', true);
    END IF;
    IF v_row.bloque_jusqu_a IS NOT NULL AND v_row.bloque_jusqu_a > v_now THEN
      RETURN jsonb_build_object('allowed', false,
        'retry_after_s', ceil(extract(epoch FROM (v_row.bloque_jusqu_a - v_now)))::int);
    END IF;
  END IF;

  UPDATE public.t_login_attempts
     SET nb_echecs = nb_echecs + 1,
         premier_echec_at = COALESCE(premier_echec_at, v_now),
         dernier_echec_at = v_now,
         updated_at = v_now
   WHERE login_key = v_key
  RETURNING * INTO v_row;

  IF v_row.nb_echecs >= c_seuil THEN
    -- 0024 (2A) : compte de consultation ACTIF dont le login normalise n'est
    -- porte par aucun compte d'un autre role -> duree FIXE c_base. t_users
    -- n'est lue qu'ici (pose d'un blocage).
    v_fixe := EXISTS (SELECT 1 FROM public.t_users u
                       WHERE lower(btrim(u.login)) = lower(btrim(p_login))
                         AND u.role = 'AGENT_CONSULTATION_TERRAIN' AND u.statut_actif = 1)
              AND NOT EXISTS (SELECT 1 FROM public.t_users u
                               WHERE lower(btrim(u.login)) = lower(btrim(p_login))
                                 AND u.role IS DISTINCT FROM 'AGENT_CONSULTATION_TERRAIN');
    IF v_fixe THEN
      v_duree := c_base;
    ELSE
      -- 15 min * 2^nb_blocages, plafond 24 h.
      v_duree := LEAST(c_base * power(2, LEAST(v_row.nb_blocages, 10))::int, c_plafond);
    END IF;
    UPDATE public.t_login_attempts
       SET nb_echecs = 0,
           nb_blocages = LEAST(nb_blocages + 1, 1000),
           bloque_jusqu_a = v_now + v_duree,
           updated_at = v_now
     WHERE login_key = v_key;
    IF p_action = 'reserve' THEN
      -- Cette tentative (la 5e) reste verifiee ; le blocage est deja pose pour
      -- toutes les autres. Echec -> 429 ; succes -> ligne supprimee.
      RETURN jsonb_build_object('allowed', true, 'retry_after_s', 0,
        'lock_on_failure', true, 'retry_on_failure_s', ceil(extract(epoch FROM v_duree))::int,
        'saturation', v_satur);
    END IF;
    RETURN jsonb_build_object('allowed', false,
      'retry_after_s', ceil(extract(epoch FROM v_duree))::int);
  END IF;

  IF p_action = 'reserve' THEN
    RETURN jsonb_build_object('allowed', true, 'retry_after_s', 0,
      'lock_on_failure', false, 'retry_on_failure_s', 0, 'saturation', v_satur);
  END IF;
  RETURN jsonb_build_object('allowed', true, 'retry_after_s', 0);
EXCEPTION WHEN others THEN
  RAISE WARNING 'fn_login_check_and_record : erreur (code %)', SQLSTATE;
  RETURN jsonb_build_object('allowed', false, 'retry_after_s', 60, 'error', true);
END;
$$;

REVOKE ALL ON FUNCTION public.fn_login_check_and_record(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_login_check_and_record(TEXT, TEXT) TO service_role;

-- ------------------------------------------------------------
-- 11. Etat / deblocage du compte de consultation par l'administrateur (2A)
-- ------------------------------------------------------------
-- Appelant autorise pour le site p_site_id ? (aide interne, aucun droit anon /
-- authenticated) :
--   service_role ; SQL Editor (aucune claim, session hors « authenticator ») ;
--   authenticated SUPER ADMIN verifie (gis_is_super_admin, 0018) ;
--   authenticated ADMINISTRATEUR_SITE : gis_roles le contient, gis_site_id =
--   p_site_id, aucun 'SUPER ADMIN' non verifie dans gis_roles (meme regle que
--   fn_r16_niveau), ET compte relu en base : actif, site_id = p_site_id,
--   detient ADMINISTRATEUR_SITE (principal ou t_user_roles).
--   Tout autre cas (ADMIN_CENTRE, operateurs, consultation, anon) : false.
CREATE OR REPLACE FUNCTION public.fn_consultation_admin_autorise(p_site_id BIGINT)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_raw   TEXT := current_setting('request.jwt.claims', true);
  v_role  TEXT := NULL;
  v_roles TEXT[];
  v_sync  TEXT;
BEGIN
  IF p_site_id IS NULL THEN
    RETURN false;
  END IF;
  IF v_raw IS NOT NULL AND btrim(v_raw) <> '' THEN
    BEGIN
      v_role := (v_raw::jsonb) ->> 'role';
    EXCEPTION WHEN others THEN
      RETURN false;
    END;
  END IF;

  IF v_role = 'service_role' THEN
    RETURN true;
  END IF;
  IF v_role IS NULL THEN
    RETURN session_user::text <> 'authenticator';   -- SQL Editor (postgres)
  END IF;
  IF v_role IS DISTINCT FROM 'authenticated' OR public.fn_jwt_gis_claims() IS NULL THEN
    RETURN false;
  END IF;

  IF public.fn_jwt_is_super_admin() THEN
    RETURN true;
  END IF;

  v_roles := public.fn_jwt_roles();
  v_sync  := NULLIF(btrim(COALESCE(public.fn_jwt_sync_id(), '')), '');
  IF v_sync IS NULL
     OR 'SUPER ADMIN' = ANY (v_roles)
     OR NOT ('ADMINISTRATEUR_SITE' = ANY (v_roles))
     OR public.fn_jwt_site_id() IS DISTINCT FROM p_site_id THEN
    RETURN false;
  END IF;

  RETURN EXISTS (
    SELECT 1 FROM public.t_users u
     WHERE u.sync_id = v_sync AND u.statut_actif = 1 AND u.site_id = p_site_id
       AND (u.role = 'ADMINISTRATEUR_SITE'
            OR EXISTS (SELECT 1 FROM public.t_user_roles r
                        WHERE r.user_sync_id = v_sync AND r.role = 'ADMINISTRATEUR_SITE')));
EXCEPTION WHEN others THEN
  RETURN false;
END;
$$;

-- Etat de connexion du compte de consultation ACTIF du site.
--   42501 si l'appelant n'est pas autorise pour ce site ;
--   {"code":"AUCUN_COMPTE"} si le site n'a pas de compte actif ;
--   {"code":"OK","sync_id","login","bloque":bool,"bloque_jusqu_a":ts|null,
--    "reessayer_apres_s":int,"echecs":int,"login_partage":bool}
--   echecs = echecs consecutifs depuis le dernier blocage / succes (0 pendant
--   un blocage ou si le dernier echec a plus de 24 h) ; login_partage = un
--   compte d'un autre role a le meme login normalise (deblocage refuse).
CREATE OR REPLACE FUNCTION public.fn_consultation_etat_connexion(p_site_id BIGINT)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_u      RECORD;
  v_a      public.t_login_attempts%ROWTYPE;
  v_bloque BOOLEAN := false;
  v_echecs INT := 0;
  v_part   BOOLEAN;
BEGIN
  IF NOT public.fn_consultation_admin_autorise(p_site_id) THEN
    RAISE EXCEPTION 'GIS : acces non autorise pour ce site' USING ERRCODE = '42501';
  END IF;

  SELECT u.sync_id, u.login INTO v_u
    FROM public.t_users u
   WHERE u.site_id = p_site_id AND u.role = 'AGENT_CONSULTATION_TERRAIN' AND u.statut_actif = 1;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('code', 'AUCUN_COMPTE');
  END IF;

  v_part := EXISTS (SELECT 1 FROM public.t_users o
                     WHERE lower(btrim(o.login)) = lower(btrim(v_u.login))
                       AND o.role IS DISTINCT FROM 'AGENT_CONSULTATION_TERRAIN');

  SELECT * INTO v_a FROM public.t_login_attempts a WHERE a.login_key = public.fn_login_key(v_u.login);
  IF FOUND THEN
    v_bloque := v_a.bloque_jusqu_a IS NOT NULL AND v_a.bloque_jusqu_a > now();
    IF NOT v_bloque AND v_a.dernier_echec_at IS NOT NULL
       AND v_a.dernier_echec_at >= now() - INTERVAL '24 hours' THEN
      v_echecs := v_a.nb_echecs;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'code', 'OK',
    'sync_id', v_u.sync_id,
    'login', v_u.login,
    'bloque', v_bloque,
    'bloque_jusqu_a', CASE WHEN v_bloque THEN v_a.bloque_jusqu_a END,
    'reessayer_apres_s', CASE WHEN v_bloque
                              THEN GREATEST(1, ceil(extract(epoch FROM (v_a.bloque_jusqu_a - now())))::int)
                              ELSE 0 END,
    'echecs', v_echecs,
    'login_partage', v_part);
END;
$$;

-- Deblocage du compte de consultation ACTIF du site : efface sa ligne de
-- tentatives (blocage en cours, echecs, nb_blocages).
--   42501 si l'appelant n'est pas autorise pour ce site ;
--   {"code":"AUCUN_COMPTE"} ;
--   {"code":"LOGIN_PARTAGE"} : un compte d'un autre role a le meme login
--     normalise (meme cle de tentatives) : rien n'est efface (on debloquerait
--     aussi ce compte) ; reste possible par SUPER ADMIN via fn_login_unblock ;
--   {"code":"OK","etait_bloque":bool,"sync_id","login"}.
-- Trace : RAISE LOG « GIS_CONSULTATION_DEBLOCAGE » (journal Postgres).
CREATE OR REPLACE FUNCTION public.fn_consultation_debloquer(p_site_id BIGINT)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
  v_u     RECORD;
  v_etait BOOLEAN;
BEGIN
  IF NOT public.fn_consultation_admin_autorise(p_site_id) THEN
    RAISE EXCEPTION 'GIS : acces non autorise pour ce site' USING ERRCODE = '42501';
  END IF;

  SELECT u.sync_id, u.login INTO v_u
    FROM public.t_users u
   WHERE u.site_id = p_site_id AND u.role = 'AGENT_CONSULTATION_TERRAIN' AND u.statut_actif = 1;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('code', 'AUCUN_COMPTE');
  END IF;
  IF EXISTS (SELECT 1 FROM public.t_users o
              WHERE lower(btrim(o.login)) = lower(btrim(v_u.login))
                AND o.role IS DISTINCT FROM 'AGENT_CONSULTATION_TERRAIN') THEN
    RETURN jsonb_build_object('code', 'LOGIN_PARTAGE');
  END IF;

  DELETE FROM public.t_login_attempts a WHERE a.login_key = public.fn_login_key(v_u.login)
  RETURNING (a.bloque_jusqu_a IS NOT NULL AND a.bloque_jusqu_a > now()) INTO v_etait;

  RAISE LOG 'GIS_CONSULTATION_DEBLOCAGE : site %, compte %, par %, etait bloque : %',
    p_site_id, v_u.sync_id, COALESCE(public.fn_jwt_sync_id(), session_user::text), COALESCE(v_etait, false);

  RETURN jsonb_build_object('code', 'OK', 'etait_bloque', COALESCE(v_etait, false),
                            'sync_id', v_u.sync_id, 'login', v_u.login);
END;
$$;

REVOKE ALL ON FUNCTION public.fn_consultation_admin_autorise(BIGINT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_consultation_etat_connexion(BIGINT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_consultation_debloquer(BIGINT)      FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_consultation_etat_connexion(BIGINT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_consultation_debloquer(BIGINT)      TO authenticated, service_role;
