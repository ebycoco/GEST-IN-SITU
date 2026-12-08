-- ============================================================
-- 0027_consultation_saisie_et_limites.sql
-- GEST-IN-SITU : telephone. Demande validee par l'utilisateur (2026-12-08) :
-- le compte AGENT_CONSULTATION_TERRAIN est partage (plusieurs personnes en meme
-- temps), et une saisie accentuee (« Cédric ») ne trouvait pas « CEDRIC ».
-- Serveur uniquement : aucune table, politique, index ni declencheur modifie,
-- t_cartes n'est pas verrouillee.
--
-- 1. Limites du compte de consultation :
--      - limite de 300 recherches PAR JOUR supprimee (plus de refus du jour) ;
--      - recherches : 60 -> 600 par 10 minutes (TROP_DE_RECHERCHES) ;
--      - fiches (fn_mobile_fiche_consultation) : 100 -> 1000 par heure
--        (TROP_DE_FICHES).
--    Blocage de connexion (15 min) inchange.
-- 2. Saisie nom / prenoms normalisee (nouvelle aide interne
--    fn_mobile_norm_saisie), pour fn_mobile_localiser_carte (consultation) ET
--    fn_mobile_rechercher_cartes (OPERATEUR_VERIFICATION) :
--      - accents retires (decomposition NFD puis retrait des signes U+0300 a
--        U+036F : couvre la saisie precomposee ET decomposee) ; Œ -> OE,
--        Æ -> AE ;
--      - apostrophes ’ ‘ ´ ` ʼ ′ ramenees a ' ;
--      - majuscules, espaces reduits (comme avant).
--    PRENOMS seulement : tiret et espace equivalents des DEUX cotes
--    (« JEAN MARC » trouve « JEAN-MARC » et inversement ; une suite de tirets
--    et d'espaces vaut un seul espace). Les NOMS gardent leurs tirets.
--    La comparaison du nom reste upper(c.noms) = <saisie> : l'index
--    idx_cartes_noms_upper (0025) continue de servir. Les valeurs EN BASE ne
--    sont pas desaccentuees (mesure prod du 2026-12-08 sur 222 510 cartes :
--    0 nom / prenom accentue, 0 apostrophe courbe ; le poste Windows retire les
--    accents a l'ecriture, removeAccents). Une valeur accentuee qui arriverait
--    quand meme en base ne serait plus trouvee par le nom.
--    Anti-aspiration conservee : en consultation, les 3 caracteres minimum des
--    prenoms sont comptes APRES normalisation et repli tiret / espace (« A- »
--    ou « --- » sont refuses : repliees, ces saisies trouveraient tout le monde).
--
-- Fonctions remplacees (copies fideles, differences marquees « 0027 ») :
--   fn_mobile_localiser_carte     (derniere version : 0026)
--   fn_mobile_fiche_consultation  (derniere version : 0024 section 8)
--   fn_mobile_rechercher_cartes   (derniere version : 0020 section 2)
-- Inchange : signatures, SECURITY DEFINER, search_path = '', proprietaire,
-- droits (authenticated, jamais anon), codes et cles de reponse, plafonds de
-- 20 / 10 lignes, journaux (le terme journalise en consultation est desormais
-- la saisie normalisee, donc sans accent ; tirets conserves).
--
-- ATTENTION : apres 0027, NE PLUS REJOUER :
--   - 0020 (remet la recherche operateur sans normalisation ; deja interdit
--     depuis 0023, qu'il annulerait) ;
--   - 0024 (remet 100 fiches / heure ; deja interdit depuis 0026) ;
--   - 0026 (remet 60 / 10 min, 300 / jour et la recherche sans normalisation ;
--     sa garde ne l'en empeche pas).
-- Si c'est arrive : rejouer ce fichier (apres 0023 si 0020 a ete rejoue ;
-- apres 0026 si 0024 a ete rejoue).
--
-- DEPEND DE 0020, 0023, 0024, 0026 : le fichier s'arrete si les 3 fonctions
-- remplacees ne sont pas celles du depot (empreinte sans commentaires ni
-- espaces) ou deja celles de 0027. Idempotent.
-- Application : un seul bloc  BEGIN; <ce fichier> COMMIT;
--
-- Retour arriere (aucune republication du site telephone necessaire) :
--   BEGIN;
--   SET LOCAL lock_timeout = '3s';
--   -- rejouer, tels quels, les 3 blocs « CREATE OR REPLACE FUNCTION ... $$; » :
--   --   0026_consultation_date_naissance.sql : fn_mobile_localiser_carte
--   --   0024_consultation_terrain.sql        : fn_mobile_fiche_consultation
--   --   0020_fonctions_mobile_verification.sql : fn_mobile_rechercher_cartes
--   -- (CREATE OR REPLACE conserve proprietaire et droits), puis :
--   DROP FUNCTION IF EXISTS public.fn_mobile_norm_saisie(TEXT);
--   NOTIFY pgrst, 'reload schema';
--   COMMIT;
--
-- Application : dev ajadkziqaskadlzboeqo : voir README, « 0027 ».
-- Production itvyayakwgzvfqvdrgyv : appliquee le 2026-12-08, md5 de prosrc =
-- fichier pour les 4 fonctions.
-- Test : supabase/tests/0027_consultation_saisie_et_limites.test.sql
-- ============================================================

-- ------------------------------------------------------------
-- 0. Protection et prerequis
-- ------------------------------------------------------------
SET LOCAL lock_timeout = '3s';

DO $garde$
DECLARE
  v_f      RECORD;
  v_oid    REGPROCEDURE;
  v_src    TEXT;
BEGIN
  IF current_setting('lock_timeout') <> '3s' THEN
    RAISE EXCEPTION '0027 : lock_timeout de protection inactif (fichier execute hors transaction). Executer en un seul bloc : BEGIN; <fichier> COMMIT;';
  END IF;
  IF current_setting('server_encoding') <> 'UTF8' THEN
    RAISE EXCEPTION '0027 : base en UTF8 attendue (normalize).';
  END IF;
  IF to_regclass('public.t_mobile_consultations') IS NULL
     OR to_regprocedure('public.fn_mobile_consultant()') IS NULL
     OR to_regprocedure('public.fn_mobile_operateur()') IS NULL THEN
    RAISE EXCEPTION '0027 : 0020 / 0024 absentes.';
  END IF;
  IF to_regprocedure('public.fn_mobile_localiser_carte(text, text, text)') IS NOT NULL THEN
    RAISE EXCEPTION '0027 : signature a 3 parametres de fn_mobile_localiser_carte presente (0024 rejouee) : rejouer 0026 d''abord.';
  END IF;

  -- Versions remplacees : celles du depot (0026, 0024, 0020) ou deja 0027.
  FOR v_f IN
    SELECT * FROM (VALUES
      ('public.fn_mobile_localiser_carte(text, text, text, date)', '0b78355311d58981623976b441d356db', 'fn_mobile_norm_saisie'),
      ('public.fn_mobile_fiche_consultation(text)',                '6a93679678d81645c83cf1469273067a', 'c_quota_f  CONSTANT INT := 1000;'),
      ('public.fn_mobile_rechercher_cartes(text, date, text)',     '98bf0e92bac3b912478afa3bc552bbc2', 'fn_mobile_norm_saisie')
    ) AS x(signature, md5_attendu, marque_0027)
  LOOP
    v_oid := to_regprocedure(v_f.signature);
    IF v_oid IS NULL THEN
      RAISE EXCEPTION '0027 : % absente (0020 / 0024 / 0026).', v_f.signature;
    END IF;
    SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = v_oid;
    IF strpos(v_src, v_f.marque_0027) = 0
       AND md5(regexp_replace(regexp_replace(v_src, '--[^\n]*', '', 'g'), '\s+', '', 'g')) <> v_f.md5_attendu THEN
      RAISE EXCEPTION '0027 : % differe de la version du depot : arret, rien n''est change.', v_f.signature;
    END IF;
  END LOOP;
END;
$garde$;

-- ------------------------------------------------------------
-- 1. Aide interne : saisie nom / prenoms
-- ------------------------------------------------------------
-- Dans l'ordre : apostrophes typographiques -> ' ; NFD ; retrait des signes
-- diacritiques ; Œ œ Æ æ ; espaces reduits ; majuscules. Appelee seulement par
-- les fonctions SECURITY DEFINER (jamais dans un index : voir 0025).
CREATE OR REPLACE FUNCTION public.fn_mobile_norm_saisie(p TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT upper(btrim(regexp_replace(
           replace(replace(replace(replace(
             regexp_replace(
               normalize(
                 translate(COALESCE(p, ''),
                           U&'\2019\2018\00B4\0060\02BC\2032',
                           repeat('''', 6)),
                 NFD),
               U&'[\0300-\036F]', '', 'g'),
             U&'\0152', 'OE'), U&'\0153', 'OE'),
             U&'\00C6', 'AE'), U&'\00E6', 'AE'),
           '\s+', ' ', 'g')))
$$;

REVOKE ALL ON FUNCTION public.fn_mobile_norm_saisie(TEXT) FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------
-- 2. Consultation : liste (0026 + normalisation + limites)
-- ------------------------------------------------------------
-- Liste. Un seul mode par appel :
--   NOM       : p_nom (>= 2 caracteres) ET p_prenoms (>= 3), p_tel vide ;
--               p_ddn facultative (egalite avec date_naissance) ;
--               nom = egalite, prenoms = inclusion (tiret = espace) ;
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
  p_ddn     DATE DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  c_max      CONSTANT INT := 20;
  c_quota    CONSTANT INT := 600;                                    -- 0027
  c_fenetre  CONSTANT INTERVAL := INTERVAL '10 minutes';
  c_min_pre  CONSTANT INT := 3;
  v_ctx      JSONB;
  v_sync     TEXT;
  v_site     BIGINT;
  v_nom      TEXT;
  v_pre      TEXT;
  v_cle_nom  TEXT;                                                   -- 0027
  v_cle_pre  TEXT;                                                   -- 0027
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
  v_nom      := public.fn_mobile_norm_saisie(p_nom);                 -- 0027
  v_pre      := public.fn_mobile_norm_saisie(p_prenoms);             -- 0027
  -- Formes « prenoms » : tirets et espaces = un seul espace.        -- 0027
  v_cle_nom  := btrim(regexp_replace(v_nom, '[- ]+', ' ', 'g'));
  v_cle_pre  := btrim(regexp_replace(v_pre, '[- ]+', ' ', 'g'));
  v_tel_brut := btrim(COALESCE(p_tel, ''));
  IF length(v_nom) > 100 OR length(v_pre) > 150 OR length(v_tel_brut) > 40 THEN
    RETURN jsonb_build_object('code', 'PARAMETRES_INVALIDES');
  END IF;
  IF v_tel_brut <> '' THEN
    v_tel := public.fn_mobile_consult_tel(v_tel_brut);
    IF v_nom <> '' OR v_pre <> '' OR p_ddn IS NOT NULL
       OR length(v_tel) NOT BETWEEN 8 AND 10 THEN
      RETURN jsonb_build_object('code', 'PARAMETRES_INVALIDES');
    END IF;
    v_mode := 'TELEPHONE';
  ELSIF length(v_nom) >= 2 AND length(v_cle_pre) >= c_min_pre THEN   -- 0027
    v_mode := 'NOM';
  ELSE
    RETURN jsonb_build_object('code', 'PARAMETRES_INVALIDES');
  END IF;

  -- Verrou consultatif par compte (fin de transaction) : deux appels
  -- simultanes du meme compte ne depassent pas les limites ensemble (meme
  -- verrou que la fiche).
  PERFORM pg_advisory_xact_lock(hashtextextended('gis0024:' || v_sync, 0));

  -- ---------- Limite : 600 recherches / 10 minutes par compte ----------   0027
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
      EXIT WHEN i = 2 AND (v_nom = v_pre OR length(v_cle_nom) < c_min_pre);          -- 0027
      IF i = 1 THEN v_k1 := v_nom; v_k2 := v_cle_pre; ELSE v_k1 := v_pre; v_k2 := v_cle_nom; END IF;   -- 0027
      v_ids := ARRAY(
        SELECT c.id_carte
          FROM public.t_cartes c
         WHERE upper(c.noms) = v_k1
           AND strpos(regexp_replace(upper(COALESCE(c.prenoms, '')), '[- ]+', ' ', 'g'), v_k2) > 0   -- 0027
           AND (p_ddn IS NULL OR c.date_naissance = p_ddn)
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
               THEN v_nom || ' | ' || v_pre || COALESCE(' | ' || p_ddn::text, '')
               ELSE v_tel END,
          LEAST(v_n, c_max));

  RETURN jsonb_build_object('code', 'OK', 'mode', v_mode, 'inversion', v_inv,
                            'tronque', v_n > c_max, 'nb_resultats', LEAST(v_n, c_max),
                            'resultats', v_rows);
END;
$$;

-- ------------------------------------------------------------
-- 3. Consultation : fiche (0024 + limite 1000 / heure)
-- ------------------------------------------------------------
-- Fiche d'une carte (sync_id renvoye par la liste) : memes donnees, relues,
-- ouverture journalisee (action FICHE). 1000 fiches par heure glissante et par
-- compte (TROP_DE_FICHES), y compris les fiches INTROUVABLE.
CREATE OR REPLACE FUNCTION public.fn_mobile_fiche_consultation(p_sync_id TEXT)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  c_quota_f  CONSTANT INT := 1000;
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

  -- ---------- Limite : 1000 fiches / heure par compte (meme verrou que la liste) ----------   0027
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
-- 4. Operateur de verification : recherche (0020 + normalisation)
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_mobile_rechercher_cartes(
  p_nom TEXT DEFAULT NULL,
  p_ddn DATE DEFAULT NULL,
  p_tel TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  c_max      CONSTANT INT := 10;
  v_ctx      JSONB;
  v_site     BIGINT;
  v_centre   BIGINT;
  v_nom      TEXT;
  v_nom1     TEXT;
  v_prenom   TEXT;
  v_cle1     TEXT;                                                   -- 0027
  v_cle_pre  TEXT;                                                   -- 0027
  v_tel      TEXT;
  v_motif    TEXT := NULL;
  v_mode     TEXT;
  v_inv      BOOLEAN := false;
  v_rows     JSONB;
  v_n        INT;
BEGIN
  v_ctx := public.fn_mobile_operateur();
  IF v_ctx ->> 'code' <> 'OK' THEN
    RETURN v_ctx;
  END IF;
  v_site   := (v_ctx ->> 'site_id')::bigint;
  v_centre := (v_ctx ->> 'centre_id')::bigint;

  v_nom := public.fn_mobile_norm_saisie(p_nom);                      -- 0027
  v_tel := public.fn_mobile_tel_chiffres(p_tel);
  IF length(v_nom) > 200 OR length(COALESCE(p_tel, '')) > 40 THEN
    RETURN jsonb_build_object('code', 'PARAMETRES_INVALIDES');
  END IF;
  IF v_tel <> '' THEN
    IF length(v_tel) <> 10 THEN
      RETURN jsonb_build_object('code', 'PARAMETRES_INVALIDES');
    END IF;
    v_motif := '%' || array_to_string(regexp_split_to_array(v_tel, ''), '%') || '%';
  END IF;

  IF v_nom <> '' THEN
    IF p_ddn IS NULL THEN
      RETURN jsonb_build_object('code', 'PARAMETRES_INVALIDES');
    END IF;
    v_mode   := 'NOM';
    v_nom1   := split_part(v_nom, ' ', 1);
    v_prenom := btrim(substr(v_nom, length(v_nom1) + 1));
    -- Formes « prenoms » : tirets et espaces = un seul espace.      -- 0027
    v_cle1    := btrim(regexp_replace(v_nom1, '[- ]+', ' ', 'g'));
    v_cle_pre := btrim(regexp_replace(v_prenom, '[- ]+', ' ', 'g'));
  ELSIF v_motif IS NOT NULL THEN
    v_mode := 'TEL';
  ELSE
    RETURN jsonb_build_object('code', 'PARAMETRES_INVALIDES');
  END IF;

  -- Candidats : (essai 1 = direct, essai 2 = inverse) ; c_max + 1 lignes pour
  -- savoir si la liste est tronquee.
  FOR i IN 1..2 LOOP
    EXIT WHEN i = 2 AND (v_mode <> 'NOM' OR v_prenom = '');
    WITH cand AS (
      SELECT c.*
        FROM public.t_cartes c
       WHERE c.id_site = v_site
         AND (v_motif IS NULL OR c.contact LIKE v_motif)
         AND (v_mode = 'TEL'
              OR (c.date_naissance = p_ddn
                  AND CASE WHEN i = 1
                        THEN upper(c.noms) = v_nom1
                             AND (v_prenom = '' OR strpos(regexp_replace(upper(COALESCE(c.prenoms, '')), '[- ]+', ' ', 'g'), v_cle_pre) > 0)   -- 0027
                        ELSE upper(c.noms) = v_prenom
                             AND strpos(regexp_replace(upper(COALESCE(c.prenoms, '')), '[- ]+', ' ', 'g'), v_cle1) > 0                          -- 0027
                      END))
       ORDER BY (c.id_centre IS NOT DISTINCT FROM v_centre) DESC, c.noms, c.prenoms, c.id_carte
       LIMIT c_max + 1
    )
    SELECT count(*)::int,
           COALESCE(jsonb_agg(jsonb_build_object(
             'sync_id',          x.sync_id,
             'noms',             x.noms,
             'prenoms',          x.prenoms,
             'date_naissance',   x.date_naissance,
             'lieu_naissance',   x.lieu_naissance,
             'rangement',        x.rangement,
             'non_classee',      (x.rangement IS NULL OR btrim(x.rangement) = ''
                                  OR upper(btrim(x.rangement)) = 'NON CLASSE'),
             'statut',           x.statut,
             'statut_physique',  x.statut_physique,
             'id_centre',        x.id_centre,
             'centre_nom',       (SELECT ce.nom FROM public.t_centres ce WHERE ce.id = x.id_centre),
             'meme_centre',      (x.id_centre IS NOT DISTINCT FROM v_centre),
             'contact_masque',   public.fn_mobile_masque(x.contact),
             'date_delivrance',  x.date_delivrance,
             'centre_retrait',   x.centre_retrait,
             'nom_retirant',     x.nom_retirant,
             'tel_retirant_masque', public.fn_mobile_masque(x.num_retirant)
           ) ORDER BY x.rn) FILTER (WHERE x.rn <= c_max), '[]'::jsonb)
      INTO v_n, v_rows
      FROM (SELECT cand.*, row_number() OVER (ORDER BY (cand.id_centre IS NOT DISTINCT FROM v_centre) DESC,
                                                cand.noms, cand.prenoms, cand.id_carte) AS rn
              FROM cand) x;
    v_inv := (i = 2);
    EXIT WHEN v_n > 0;
  END LOOP;
  IF v_n = 0 THEN
    v_inv := false;
  END IF;

  INSERT INTO public.t_logs (id_user, login_user, action, detail, site_id, centre_id, sync_id, date_heure)
  VALUES (NULL, v_ctx ->> 'login', 'VERIFICATION_RECHERCHE',
          jsonb_build_object('canal', 'MOBILE', 'mode', v_mode,
                             'nb_resultats', LEAST(v_n, c_max), 'inversion', v_inv,
                             'tronque', v_n > c_max)::text,
          v_site, v_centre, gen_random_uuid()::text, now());

  RETURN jsonb_build_object('code', 'OK', 'mode', v_mode, 'inversion', v_inv,
                            'tronque', v_n > c_max, 'resultats', v_rows);
END;
$$;

-- ------------------------------------------------------------
-- 5. Controle avant validation : sinon tout est annule
-- ------------------------------------------------------------
DO $controle$
DECLARE
  v_sig   TEXT;
  v_proprio OID := (SELECT proowner FROM pg_proc WHERE oid = 'public.fn_mobile_consultant()'::regprocedure);
BEGIN
  IF (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname IN ('fn_mobile_localiser_carte', 'fn_mobile_fiche_consultation',
                           'fn_mobile_rechercher_cartes', 'fn_mobile_norm_saisie')) <> 4 THEN
    RAISE EXCEPTION '0027 : une seule signature par fonction attendue.';
  END IF;
  FOREACH v_sig IN ARRAY ARRAY['public.fn_mobile_localiser_carte(text, text, text, date)',
                               'public.fn_mobile_fiche_consultation(text)',
                               'public.fn_mobile_rechercher_cartes(text, date, text)'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_sig::regprocedure
                    AND p.prosecdef AND p.proconfig @> ARRAY['search_path=""']
                    AND p.proowner = v_proprio) THEN
      RAISE EXCEPTION '0027 : % : SECURITY DEFINER, search_path vide et meme proprietaire que fn_mobile_consultant attendus.', v_sig;
    END IF;
    IF has_function_privilege('anon', v_sig, 'EXECUTE')
       OR NOT has_function_privilege('authenticated', v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION '0027 : droits inattendus sur %.', v_sig;
    END IF;
  END LOOP;
  IF has_function_privilege('anon', 'public.fn_mobile_norm_saisie(text)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.fn_mobile_norm_saisie(text)', 'EXECUTE')
     OR (SELECT proowner FROM pg_proc WHERE oid = 'public.fn_mobile_norm_saisie(text)'::regprocedure) IS DISTINCT FROM v_proprio THEN
    RAISE EXCEPTION '0027 : fn_mobile_norm_saisie doit etre fermee a anon / authenticated et avoir le meme proprietaire.';
  END IF;
  -- La normalisation donne bien le resultat attendu (encodage du fichier compris).
  IF public.fn_mobile_norm_saisie(U&'  c\00E9dric   n\2019guessan ') IS DISTINCT FROM 'CEDRIC N''GUESSAN'
     OR public.fn_mobile_norm_saisie(U&'ce\0301dric') IS DISTINCT FROM 'CEDRIC'
     OR public.fn_mobile_norm_saisie(U&'\0153uvr\00E9 jean-marc') IS DISTINCT FROM 'OEUVRE JEAN-MARC' THEN
    RAISE EXCEPTION '0027 : normalisation de la saisie inattendue.';
  END IF;
END;
$controle$;

-- Recharge du cache de PostgREST, emise au COMMIT.
NOTIFY pgrst, 'reload schema';
