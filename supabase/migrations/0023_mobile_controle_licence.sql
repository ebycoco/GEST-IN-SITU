-- ============================================================
-- 0023_mobile_controle_licence.sql
-- GEST-IN-SITU : version telephone, fermeture de la faille « licence
-- expiree / site suspendu » pendant une session deja ouverte.
--
-- Constat : gis-login (connexion) et custom_access_token_hook (0018, a chaque
-- renouvellement du jeton, ~1 h) refusent un site suspendu ou une licence
-- expiree, mais les fonctions du telephone (fn_mobile_rechercher_cartes,
-- fn_mobile_delivrer_carte, fn_mobile_mes_stats), qui passent toutes par
-- fn_mobile_operateur() (0020), ne relisaient ni t_sites.is_active ni la
-- licence : un operateur deja connecte continuait jusqu'a ~1 h apres
-- l'expiration ou la suspension.
--
-- Correctif (UN seul endroit) :
--   1. NOUVELLE aide interne fn_mobile_controle_site(p_site JSONB,
--      p_maintenant TIMESTAMPTZ) -> 'OK' | 'SITE_SUSPENDU' | 'LICENCE_EXPIREE'.
--      p_site = ligne t_sites lue en JSON (to_jsonb), interpretation
--      IDENTIQUE au hook 0018 (N-9, 0018:455-497) :
--        is_active    : actif si true, nombre <> 0, ou texte '1' / 'true' /
--                       't' ; NULL, 0, false, autre valeur -> SITE_SUSPENDU ;
--        is_permanent : permanent si true, nombre <> 0, ou texte '1' /
--                       'true' / 't' -> jamais expire ;
--        expiry_date  : « AAAA-MM-JJ » lue telle quelle, sinon horodatage
--                       ramene au jour UTC ; NULL, vide ou illisible -> pas
--                       de blocage (regle A1) ;
--        regle A1     : expiry_date = DERNIER jour utilisable ; refus a
--                       partir du lendemain 00:00 UTC
--                       (p_maintenant >= (jour + 1) 00:00 UTC).
--      Ligne de site absente (p_site NULL) -> SITE_SUSPENDU (echec ferme ;
--      le hook refuse aussi ce cas : « compte sans site »).
--      p_maintenant est un parametre pour que le test joue des dates fixes ;
--      fn_mobile_operateur passe now().
--   2. fn_mobile_operateur() REMPLACEE (CREATE OR REPLACE, meme signature,
--      memes droits) : identique a 0020 (0020:224-263), plus, APRES les
--      controles existants (42501 jeton / role ; COMPTE_INACTIF) :
--        sauf SUPER ADMIN PRINCIPAL (t_users.role = 'SUPER ADMIN'
--        exactement, meme dispense que le hook 0018 N-1 et gis-login v3),
--        lecture de t_sites (site du jeton = site du compte, deja verifie)
--        -> si fn_mobile_controle_site <> 'OK' :
--             RETURN {"code": "SITE_SUSPENDU"} ou {"code": "LICENCE_EXPIREE"}
--      Meme mecanisme que COMPTE_INACTIF : les 3 fonctions appelantes font
--      deja  IF v_ctx ->> 'code' <> 'OK' THEN RETURN v_ctx;  (0020:294-297,
--      0020:428-431, 0022) : elles renvoient ce code AVANT toute lecture de
--      carte et toute ecriture (aucune ligne t_logs, aucune carte modifiee).
--      Les 3 fonctions appelantes ne sont PAS modifiees (signatures, droits,
--      SECURITY DEFINER, search_path inchanges).
--   Ordre des refus : 42501 (jeton / role du jeton) -> COMPTE_INACTIF ->
--   42501 (role retire en base) -> SITE_SUSPENDU -> LICENCE_EXPIREE.
--
-- Purement ADDITIF cote schema : aucune table, colonne, politique, trigger,
-- index ni droit anon ajoute ou modifie.
-- DEPEND DE 0020 (fn_mobile_operateur) ; 0022 non requise (si elle est
-- appliquee, fn_mobile_mes_stats beneficie du controle sans changement).
--
-- Securite : fn_mobile_operateur reste SECURITY DEFINER, STABLE,
-- search_path = '', EXECUTE retire a PUBLIC / anon / authenticated (aide
-- interne, 0020:605). fn_mobile_controle_site : SECURITY INVOKER (appelee
-- depuis fn_mobile_operateur, executee sous son proprietaire), STABLE
-- (conversion texte -> horodatage dependante du fuseau de session),
-- search_path = '', EXECUTE retire a PUBLIC / anon / authenticated.
--
-- Cote telephone : mobile/src/lib/codes.ts (messageFinSession) et App.tsx :
-- SITE_SUSPENDU / LICENCE_EXPIREE -> deconnexion immediate (effacement des
-- cartes et des compteurs), message « Accès suspendu » / « Licence expirée »
-- sur l'ecran de connexion, comme COMPTE_INACTIF. Un telephone NON mis a jour
-- recoit un code inconnu : il affiche « erreur serveur » (recherche, vue
-- d'ensemble) ou « Reponse inattendue » (retrait), sans rien ecrire ni
-- afficher de carte ; la deconnexion vient ensuite du hook (~1 h).
--
-- Verrous : CREATE OR REPLACE FUNCTION seulement (aucun verrou de table).
-- Idempotent : CREATE OR REPLACE FUNCTION, REVOKE rejouables.
-- Application : un seul bloc  BEGIN; <ce fichier> COMMIT;  (SET LOCAL
-- lock_timeout = '3s' + controle en tete).
--
-- Retour arriere (remet fn_mobile_operateur de 0020, ROUVRE la faille) :
--   BEGIN;
--   SET LOCAL lock_timeout = '3s';
--   -- rejouer tel quel le bloc « CREATE OR REPLACE FUNCTION
--   -- public.fn_mobile_operateur() ... $$; » de
--   -- 0020_fonctions_mobile_verification.sql (lignes 222-263), puis :
--   REVOKE ALL ON FUNCTION public.fn_mobile_operateur() FROM PUBLIC, anon, authenticated;
--   DROP FUNCTION IF EXISTS public.fn_mobile_controle_site(JSONB, TIMESTAMPTZ);
--   COMMIT;
--   (Ordre obligatoire : fn_mobile_operateur remplacee AVANT le DROP, sinon
--   les appels du telephone echouent entre les deux.)
--
-- Application : dev ajadkziqaskadlzboeqo : appliquee le 2026-11-30, test 31/31
-- (voir README, section « 0023 »).
-- Production itvyayakwgzvfqvdrgyv : NON appliquee (geste utilisateur, apres
-- 0020 / 0022).
-- Test : supabase/tests/0023_mobile_controle_licence.test.sql
-- ============================================================

-- ------------------------------------------------------------
-- 0. Protection et prerequis
-- ------------------------------------------------------------
SET LOCAL lock_timeout = '3s';

DO $garde$
BEGIN
  IF current_setting('lock_timeout') <> '3s' THEN
    RAISE EXCEPTION '0023 : lock_timeout de protection inactif (fichier execute hors transaction). Executer en un seul bloc : BEGIN; <fichier> COMMIT;';
  END IF;
  IF to_regprocedure('public.fn_mobile_operateur()') IS NULL THEN
    RAISE EXCEPTION '0023 : 0020 absente (fn_mobile_operateur) : appliquer 0020 d''abord.';
  END IF;
  IF to_regclass('public.t_sites') IS NULL
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
                     AND table_name = 't_sites' AND column_name = 'is_active') THEN
    RAISE EXCEPTION '0023 : t_sites.is_active attendue.';
  END IF;
END;
$garde$;

-- ------------------------------------------------------------
-- 1. Aide interne : etat du site (regles du hook 0018)
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_mobile_controle_site(p_site JSONB, p_maintenant TIMESTAMPTZ)
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v_val      JSONB;
  v_actif    BOOLEAN;
  v_perm     BOOLEAN;
  v_exp_txt  TEXT;
  v_exp_jour DATE := NULL;
BEGIN
  IF p_site IS NULL OR jsonb_typeof(p_site) <> 'object' THEN
    RETURN 'SITE_SUSPENDU';
  END IF;

  -- is_active : actif si true, nombre <> 0, ou texte 1 / true / t ; sinon suspendu.
  v_val := p_site -> 'is_active';
  v_actif := CASE jsonb_typeof(v_val)
               WHEN 'boolean' THEN (v_val)::text = 'true'
               WHEN 'number'  THEN (v_val #>> '{}')::numeric <> 0
               WHEN 'string'  THEN lower(v_val #>> '{}') IN ('1', 'true', 't')
               ELSE false
             END;
  IF NOT COALESCE(v_actif, false) THEN
    RETURN 'SITE_SUSPENDU';
  END IF;

  -- is_permanent : permanent si true, nombre <> 0, ou texte 1 / true / t.
  v_val := p_site -> 'is_permanent';
  v_perm := CASE jsonb_typeof(v_val)
              WHEN 'boolean' THEN (v_val)::text = 'true'
              WHEN 'number'  THEN (v_val #>> '{}')::numeric <> 0
              WHEN 'string'  THEN lower(v_val #>> '{}') IN ('1', 'true', 't')
              ELSE false
            END;
  IF COALESCE(v_perm, false) THEN
    RETURN 'OK';
  END IF;

  -- expiry_date : jour d'echeance UTC ; illisible -> pas de blocage (A1).
  v_exp_txt := p_site ->> 'expiry_date';
  IF v_exp_txt IS NOT NULL AND v_exp_txt <> '' THEN
    BEGIN
      IF v_exp_txt ~ '^\d{4}-\d{2}-\d{2}$' THEN
        v_exp_jour := v_exp_txt::date;
      ELSE
        v_exp_jour := (v_exp_txt::timestamptz AT TIME ZONE 'UTC')::date;
      END IF;
    EXCEPTION WHEN others THEN
      v_exp_jour := NULL;
    END;
  END IF;
  IF v_exp_jour IS NOT NULL
     AND p_maintenant >= ((v_exp_jour + 1)::timestamp AT TIME ZONE 'UTC') THEN
    RETURN 'LICENCE_EXPIREE';
  END IF;
  RETURN 'OK';
END;
$$;

-- ------------------------------------------------------------
-- 2. fn_mobile_operateur : 0020 + controle du site
-- ------------------------------------------------------------
-- Operateur appelant : 42501 si le jeton ne convient pas ; sinon
-- {"code": "OK" | "COMPTE_INACTIF" | "SITE_SUSPENDU" | "LICENCE_EXPIREE",
--  sync_id, login, site_id, centre_id} (les 4 dernieres cles avec OK seulement).
CREATE OR REPLACE FUNCTION public.fn_mobile_operateur()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_sync   TEXT;
  v_site   BIGINT;
  v_centre BIGINT;
  v_user   RECORD;
  v_sj     JSONB;
  v_etat   TEXT;
BEGIN
  IF public.fn_jwt_gis_claims() IS NULL THEN
    RAISE EXCEPTION 'GIS mobile : session invalide' USING ERRCODE = '42501';
  END IF;
  v_sync   := NULLIF(btrim(COALESCE(public.fn_jwt_sync_id(), '')), '');
  v_site   := public.fn_jwt_site_id();
  v_centre := public.fn_jwt_centre_id();
  IF v_sync IS NULL OR v_site IS NULL
     OR NOT ('OPERATEUR_VERIFICATION' = ANY (public.fn_jwt_roles())) THEN
    RAISE EXCEPTION 'GIS mobile : role non autorise' USING ERRCODE = '42501';
  END IF;

  SELECT u.login, u.statut_actif, u.site_id, u.role INTO v_user
    FROM public.t_users u WHERE u.sync_id = v_sync;
  IF NOT FOUND OR COALESCE(v_user.statut_actif, 0) <> 1
     OR v_user.site_id IS DISTINCT FROM v_site THEN
    RETURN jsonb_build_object('code', 'COMPTE_INACTIF');
  END IF;
  IF v_user.role IS DISTINCT FROM 'OPERATEUR_VERIFICATION'
     AND NOT EXISTS (SELECT 1 FROM public.t_user_roles r
                      WHERE r.user_sync_id = v_sync AND r.role = 'OPERATEUR_VERIFICATION') THEN
    RAISE EXCEPTION 'GIS mobile : role non autorise' USING ERRCODE = '42501';
  END IF;

  -- 0023 : site actif et licence valide (dispense : SUPER ADMIN principal,
  -- meme regle que custom_access_token_hook 0018 et gis-login v3).
  IF v_user.role IS DISTINCT FROM 'SUPER ADMIN' THEN
    SELECT to_jsonb(s.*) INTO v_sj FROM public.t_sites s WHERE s.id = v_site;
    v_etat := public.fn_mobile_controle_site(v_sj, now());
    IF v_etat IS DISTINCT FROM 'OK' THEN
      RETURN jsonb_build_object('code', COALESCE(v_etat, 'SITE_SUSPENDU'));
    END IF;
  END IF;

  RETURN jsonb_build_object('code', 'OK', 'sync_id', v_sync, 'login', v_user.login,
                            'site_id', v_site, 'centre_id', v_centre);
END;
$$;

-- ------------------------------------------------------------
-- 3. Droits (aides internes : personne d'autre que le proprietaire)
-- ------------------------------------------------------------
REVOKE ALL ON FUNCTION public.fn_mobile_controle_site(JSONB, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_mobile_operateur() FROM PUBLIC, anon, authenticated;
