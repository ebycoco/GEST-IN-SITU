-- ============================================================
-- 0026_consultation_date_naissance.sql
-- GEST-IN-SITU : date de naissance FACULTATIVE dans la recherche nom + prenoms
-- du compte AGENT_CONSULTATION_TERRAIN (telephone).
--
-- Nouvelle signature (remplace celle de 0024) :
--   fn_mobile_localiser_carte(p_nom TEXT, p_prenoms TEXT, p_tel TEXT,
--                             p_ddn DATE DEFAULT NULL)
--
-- Copie fidele de la fonction de 0024 (section 8). SEULES differences,
-- marquees « 0026 » :
--   - parametre p_ddn ;
--   - mode NOM : si p_ddn est renseignee, egalite exacte avec
--     t_cartes.date_naissance (essai direct ET essai inverse) ; une carte sans
--     date de naissance n'est alors pas renvoyee. p_ddn NULL : resultats
--     identiques a 0024. Nom (2 lettres) et prenoms (3) restent obligatoires ;
--   - mode TELEPHONE : p_ddn doit etre NULL, sinon PARAMETRES_INVALIDES (meme
--     regle que 0024 pour un telephone accompagne d'un nom ou de prenoms) ;
--   - journal : terme = « NOM | PRENOMS | AAAA-MM-JJ » quand la date est
--     fournie ; « NOM | PRENOMS » sinon (inchange).
-- Aucune borne sur la date (comme fn_mobile_rechercher_cartes, 0020) : une
-- date aberrante donne 0 resultat ; une saisie qui n'est pas une date est
-- refusee avant l'appel (conversion en DATE).
-- Inchange : SECURITY DEFINER, search_path = '', droits (authenticated, jamais
-- anon), quotas 60 / 10 min et 300 / jour, codes et cles de reponse, plafond de
-- 20 lignes. Aucune table, politique, index ni declencheur modifie ; t_cartes
-- n'est pas verrouillee. Les index de 0025 restent utilises (upper(noms),
-- expression du telephone : inchangees).
--
-- COMPATIBILITE : l'ancienne signature a 3 parametres est SUPPRIMEE dans la
-- meme transaction (sinon un appel a 3 parametres nommes serait ambigu pour
-- PostgREST). Le site telephone actuel (p_nom, p_prenoms, p_tel) continue de
-- fonctionner grace au defaut de p_ddn. Un site qui envoie p_ddn (meme null)
-- exige 0026 : appliquer 0026 AVANT de republier le site.
--
-- ATTENTION : apres 0026, NE PLUS REJOUER 0024 (ni sa section 8) : elle
-- recreerait la signature a 3 parametres a cote de celle-ci (appels ambigus).
-- Si c'est arrive : rejouer ce fichier (il supprime l'ancienne signature).
--
-- DEPEND DE 0024 : le fichier s'arrete si elle manque. Idempotent.
-- Application : un seul bloc  BEGIN; <ce fichier> COMMIT;
--
-- Retour arriere (republier d'abord un site qui n'envoie pas p_ddn) :
--   BEGIN;
--   SET LOCAL lock_timeout = '3s';
--   DROP FUNCTION IF EXISTS public.fn_mobile_localiser_carte(TEXT, TEXT, TEXT, DATE);
--   -- puis le CREATE OR REPLACE FUNCTION public.fn_mobile_localiser_carte de
--   -- 0024_consultation_terrain.sql (section 8, lignes 611-754), suivi de :
--   REVOKE ALL ON FUNCTION public.fn_mobile_localiser_carte(TEXT, TEXT, TEXT) FROM PUBLIC, anon;
--   GRANT EXECUTE ON FUNCTION public.fn_mobile_localiser_carte(TEXT, TEXT, TEXT) TO authenticated;
--   NOTIFY pgrst, 'reload schema';
--   COMMIT;
--
-- Application : dev ajadkziqaskadlzboeqo : appliquee le 2026-12-08
-- (apply_migration « 0026_consultation_date_naissance », corps du fichier a
-- partir de « SET LOCAL lock_timeout ») ; md5 de prosrc = fichier ; tests 0026
-- 14/14 et 0024 52/52.
-- Production itvyayakwgzvfqvdrgyv : appliquee le 2026-12-08, md5 de prosrc =
-- fichier. Voir README, « 0026 ».
-- Test : supabase/tests/0026_consultation_date_naissance.test.sql
-- ============================================================

-- ------------------------------------------------------------
-- 0. Protection et prerequis
-- ------------------------------------------------------------
SET LOCAL lock_timeout = '3s';

DO $garde$
BEGIN
  IF current_setting('lock_timeout') <> '3s' THEN
    RAISE EXCEPTION '0026 : lock_timeout de protection inactif (fichier execute hors transaction). Executer en un seul bloc : BEGIN; <fichier> COMMIT;';
  END IF;
  IF to_regclass('public.t_mobile_consultations') IS NULL
     OR to_regprocedure('public.fn_mobile_consultant()') IS NULL
     OR to_regprocedure('public.fn_mobile_consult_tel(text)') IS NULL
     OR to_regprocedure('public.fn_mobile_consult_projection(bigint, bigint)') IS NULL
     OR (to_regprocedure('public.fn_mobile_localiser_carte(text, text, text)') IS NULL
         AND to_regprocedure('public.fn_mobile_localiser_carte(text, text, text, date)') IS NULL) THEN
    RAISE EXCEPTION '0026 : 0024 absente (consultation terrain) : appliquer 0024 d''abord.';
  END IF;
  -- La version remplacee doit etre celle de 0024 avec le quota du jour (3A).
  IF EXISTS (SELECT 1 FROM pg_proc p
              WHERE p.oid = to_regprocedure('public.fn_mobile_localiser_carte(text, text, text)')
                AND p.prosrc NOT LIKE '%c_quota_j%') THEN
    RAISE EXCEPTION '0026 : fn_mobile_localiser_carte n''est pas la version actuelle de 0024 (quota du jour absent) : arret.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 't_cartes'
                    AND column_name = 'date_naissance' AND data_type = 'date') THEN
    RAISE EXCEPTION '0026 : t_cartes.date_naissance de type DATE attendue.';
  END IF;
END;
$garde$;

-- ------------------------------------------------------------
-- 1. Remplacement de la fonction
-- ------------------------------------------------------------
DROP FUNCTION IF EXISTS public.fn_mobile_localiser_carte(TEXT, TEXT, TEXT);

-- Liste. Un seul mode par appel :
--   NOM       : p_nom (>= 2 caracteres) ET p_prenoms (>= 3), p_tel vide ;
--               p_ddn facultative (egalite avec date_naissance) ;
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
  p_tel     TEXT DEFAULT NULL,
  p_ddn     DATE DEFAULT NULL    -- 0026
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
    IF v_nom <> '' OR v_pre <> '' OR p_ddn IS NOT NULL              -- 0026 : p_ddn
       OR length(v_tel) NOT BETWEEN 8 AND 10 THEN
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
           AND (p_ddn IS NULL OR c.date_naissance = p_ddn)          -- 0026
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
          CASE WHEN v_mode = 'NOM'
               THEN v_nom || ' | ' || v_pre || COALESCE(' | ' || p_ddn::text, '')   -- 0026
               ELSE v_tel END,
          LEAST(v_n, c_max));

  RETURN jsonb_build_object('code', 'OK', 'mode', v_mode, 'inversion', v_inv,
                            'tronque', v_n > c_max, 'nb_resultats', LEAST(v_n, c_max),
                            'resultats', v_rows);
END;
$$;

-- ------------------------------------------------------------
-- 2. Droits (identiques a 0024)
-- ------------------------------------------------------------
REVOKE ALL ON FUNCTION public.fn_mobile_localiser_carte(TEXT, TEXT, TEXT, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_mobile_localiser_carte(TEXT, TEXT, TEXT, DATE) TO authenticated;

-- ------------------------------------------------------------
-- 3. Controle avant validation : sinon tout est annule
-- ------------------------------------------------------------
DO $controle$
BEGIN
  IF (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname = 'fn_mobile_localiser_carte') <> 1 THEN
    RAISE EXCEPTION '0026 : une seule signature de fn_mobile_localiser_carte attendue.';
  END IF;
  -- Meme proprietaire que les autres fonctions de 0024 (SECURITY DEFINER).
  IF (SELECT proowner FROM pg_proc WHERE oid = 'public.fn_mobile_localiser_carte(text, text, text, date)'::regprocedure)
     IS DISTINCT FROM
     (SELECT proowner FROM pg_proc WHERE oid = 'public.fn_mobile_fiche_consultation(text)'::regprocedure) THEN
    RAISE EXCEPTION '0026 : proprietaire different de fn_mobile_fiche_consultation : executer avec le meme role que 0024.';
  END IF;
  IF has_function_privilege('anon', 'public.fn_mobile_localiser_carte(text, text, text, date)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.fn_mobile_localiser_carte(text, text, text, date)', 'EXECUTE') THEN
    RAISE EXCEPTION '0026 : droits inattendus sur fn_mobile_localiser_carte.';
  END IF;
END;
$controle$;

-- Recharge du cache de PostgREST (changement de signature), emise au COMMIT.
NOTIFY pgrst, 'reload schema';
