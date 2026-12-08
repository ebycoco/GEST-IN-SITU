-- ============================================================
-- Test de supabase/migrations/0026_consultation_date_naissance.sql
-- DEV UNIQUEMENT (ajadkziqaskadlzboeqo), apres 0024 + 0026. Tout s'execute
-- dans un bloc DO qui se termine par RAISE EXCEPTION : annulation complete,
-- aucune ligne ne reste ; le message d'erreur contient le bilan « ok/total »
-- et le detail de chaque cas.
-- Claims simulees par request.jwt.claims ; droits joues avec de vrais
-- SET LOCAL ROLE authenticated / anon.
-- NE JAMAIS EXECUTER EN PROD.
-- Cas C2 mis a jour pour 0027 (600 recherches / 10 min) : ce test exige 0027.
-- ============================================================
DO $t$
DECLARE
  v_a BIGINT; v_b BIGINT; v_ca BIGINT; v_cb BIGINT;
  r JSONB; r2 JSONB; r3 JSONB; s TEXT; res TEXT := ''; nok INT := 0; tot INT := 0; b BOOLEAN;
  c_ct TEXT; n1 BIGINT; n2 BIGINT; k INT;
BEGIN
  -- ---------- Jeu d'essai ----------
  INSERT INTO public.t_sites (nom, code, sync_id, is_active, is_permanent, expiry_date)
  VALUES ('ZZTEST SITE 26A','ZZ26A','zz26-sa',1,false,'2099-12-31 00:00:00+00') RETURNING id INTO v_a;
  INSERT INTO public.t_sites (nom, code, sync_id, is_active, is_permanent, expiry_date)
  VALUES ('ZZTEST SITE 26B','ZZ26B','zz26-sb',1,false,'2099-12-31 00:00:00+00') RETURNING id INTO v_b;
  INSERT INTO public.t_centres (site_id, nom, numero, prefixe_rangement, sync_id)
  VALUES (v_a,'ZZTEST CENTRE 26A',1,'Z26A-','zz26-ca') RETURNING id INTO v_ca;
  INSERT INTO public.t_centres (site_id, nom, numero, prefixe_rangement, sync_id)
  VALUES (v_b,'ZZTEST CENTRE 26B',1,'Z26B-','zz26-cb') RETURNING id INTO v_cb;

  INSERT INTO public.t_users (login, password_hash, role, statut_actif, site_id, centre_id, sync_id)
  VALUES ('zztest26_ct','x','AGENT_CONSULTATION_TERRAIN',1,v_a,NULL,'zz26-u-ct');
  INSERT INTO public.t_user_roles (user_sync_id, role) VALUES ('zz26-u-ct','AGENT_CONSULTATION_TERRAIN');

  -- 3 homonymes (2 dates differentes, 1 sans date), 1 carte pour l'essai inverse
  INSERT INTO public.t_cartes (sync_id, noms, prenoms, date_naissance, contact, rangement, statut, statut_physique, id_site, id_centre)
  VALUES
    ('zz26-k1','ZZKOFFI','JEAN MARC','1990-01-01','+225 07 11 22 33 66','Z26B-01','EN STOCK','OK',v_b,v_cb),
    ('zz26-k2','ZZKOFFI','JEAN','1985-05-05',NULL,'Z26A-02','EN STOCK','OK',v_a,v_ca),
    ('zz26-k3','ZZKOFFI','JEAN PAUL',NULL,NULL,'Z26A-03','EN STOCK','OK',v_a,v_ca),
    ('zz26-inv','ZZAMOS','ZZBEN PAUL','1970-07-07',NULL,'Z26A-04','EN STOCK','OK',v_a,v_ca);
  -- 25 homonymes nes le meme jour (plafond 20 avec date)
  FOR k IN 1..25 LOOP
    INSERT INTO public.t_cartes (sync_id, noms, prenoms, date_naissance, contact, rangement, statut, statut_physique, id_site, id_centre)
    VALUES ('zz26-m' || k, 'ZZMASSE', 'ANNE ' || k, '2000-01-01', NULL, 'Z26A-1' || k, 'EN STOCK', 'OK', v_a, v_ca);
  END LOOP;

  c_ct := jsonb_build_object('role','authenticated','gis_v',1,'gis_sync_id','zz26-u-ct','gis_site_id',v_a,
            'gis_centre_id',NULL,'gis_roles',jsonb_build_array('AGENT_CONSULTATION_TERRAIN'),
            'gis_primary_role','AGENT_CONSULTATION_TERRAIN','gis_is_super_admin',false,'gis_statut_actif',true)::text;
  PERFORM set_config('request.jwt.claims', c_ct, true);
  n1 := (SELECT count(*) FROM public.t_mobile_consultations WHERE user_sync_id = 'zz26-u-ct');

  -- ---------- A. Sans date (comportement de 0024) ----------
  r  := public.fn_mobile_localiser_carte('ZZKOFFI', 'JEAN', NULL);          -- ancien appel, 3 positions
  r2 := public.fn_mobile_localiser_carte(p_nom => 'ZZKOFFI', p_prenoms => 'JEAN', p_tel => NULL);  -- 3 noms
  r3 := public.fn_mobile_localiser_carte(p_nom => 'ZZKOFFI', p_prenoms => 'JEAN', p_tel => NULL, p_ddn => NULL);
  tot := tot + 1; b := r->>'code' = 'OK' AND r->>'mode' = 'NOM' AND (r->>'nb_resultats')::int = 3
        AND NOT (r->>'inversion')::boolean AND r = r2 AND r2 = r3;
  IF b THEN nok := nok + 1; END IF; res := res || format('A1 sans date : ancien appel a 3 parametres, appel nomme et p_ddn NULL identiques (3 cartes, dont celle sans date) : %s (%s)%s', b, r->>'nb_resultats', E'\n');

  r := public.fn_mobile_localiser_carte(p_nom => NULL, p_prenoms => NULL, p_tel => '0711223366');
  tot := tot + 1; b := r->>'code' = 'OK' AND r->>'mode' = 'TELEPHONE' AND (r->>'nb_resultats')::int = 1
        AND r->'resultats'->0->>'sync_id' = 'zz26-k1';
  IF b THEN nok := nok + 1; END IF; res := res || format('A2 ancien appel telephone inchange : %s (%s)%s', b, r->>'code', E'\n');

  -- ---------- B. Avec date ----------
  r := public.fn_mobile_localiser_carte(p_nom => ' zzkoffi ', p_prenoms => 'jean', p_tel => NULL, p_ddn => DATE '1990-01-01');
  tot := tot + 1; b := r->>'code' = 'OK' AND (r->>'nb_resultats')::int = 1 AND NOT (r->>'inversion')::boolean
        AND r->'resultats'->0->>'sync_id' = 'zz26-k1' AND r->'resultats'->0->>'date_naissance' = '1990-01-01';
  IF b THEN nok := nok + 1; END IF; res := res || format('B1 bonne date : la seule carte nee ce jour (autre site) : %s (%s)%s', b, r->>'nb_resultats', E'\n');

  r := public.fn_mobile_localiser_carte(p_nom => 'ZZKOFFI', p_prenoms => 'JEAN', p_tel => NULL, p_ddn => DATE '1991-01-01');
  tot := tot + 1; b := r->>'code' = 'OK' AND (r->>'nb_resultats')::int = 0 AND NOT (r->>'inversion')::boolean
        AND r->'resultats' = '[]'::jsonb;
  IF b THEN nok := nok + 1; END IF; res := res || format('B2 mauvaise date : OK, 0 resultat, inversion false : %s (%s)%s', b, r->>'nb_resultats', E'\n');

  r  := public.fn_mobile_localiser_carte(p_nom => 'ZZBEN', p_prenoms => 'ZZAMOS', p_tel => NULL, p_ddn => DATE '1970-07-07');
  r2 := public.fn_mobile_localiser_carte(p_nom => 'ZZBEN', p_prenoms => 'ZZAMOS', p_tel => NULL, p_ddn => DATE '1970-07-08');
  tot := tot + 1; b := r->>'code' = 'OK' AND (r->>'inversion')::boolean AND (r->>'nb_resultats')::int = 1
        AND r->'resultats'->0->>'sync_id' = 'zz26-inv'
        AND r2->>'code' = 'OK' AND (r2->>'nb_resultats')::int = 0 AND NOT (r2->>'inversion')::boolean;
  IF b THEN nok := nok + 1; END IF; res := res || format('B3 essai inverse : la date s''applique aussi (bonne : 1 carte, mauvaise : 0) : %s (%s / %s)%s', b, r->>'nb_resultats', r2->>'nb_resultats', E'\n');

  r := public.fn_mobile_localiser_carte(p_nom => 'ZZMASSE', p_prenoms => 'ANNE', p_tel => NULL, p_ddn => DATE '2000-01-01');
  tot := tot + 1; b := r->>'code' = 'OK' AND (r->>'nb_resultats')::int = 20 AND (r->>'tronque')::boolean;
  IF b THEN nok := nok + 1; END IF; res := res || format('B4 25 cartes de meme date : plafond 20, tronque true : %s%s', b, E'\n');

  r  := public.fn_mobile_localiser_carte(p_nom => 'ZZKOFFI', p_prenoms => 'JEAN', p_tel => NULL, p_ddn => DATE '0001-01-01');
  r2 := public.fn_mobile_localiser_carte(p_nom => 'ZZKOFFI', p_prenoms => 'JEAN', p_tel => NULL, p_ddn => DATE '9999-12-31');
  tot := tot + 1; b := r->>'code' = 'OK' AND (r->>'nb_resultats')::int = 0
        AND r2->>'code' = 'OK' AND (r2->>'nb_resultats')::int = 0;
  IF b THEN nok := nok + 1; END IF; res := res || format('B5 dates aberrantes : OK, 0 resultat (comme 0020) : %s%s', b, E'\n');

  -- journal : une ligne par appel OK depuis n1 (A1 3, A2 1, B1 1, B2 1, B3 2, B4 1, B5 2 = 11)
  n2 := (SELECT count(*) FROM public.t_mobile_consultations WHERE user_sync_id = 'zz26-u-ct');
  tot := tot + 1; b := n2 - n1 = 11
        AND (SELECT count(*) FROM public.t_mobile_consultations
              WHERE user_sync_id = 'zz26-u-ct' AND mode = 'NOM' AND terme = 'ZZKOFFI | JEAN') = 3
        AND EXISTS (SELECT 1 FROM public.t_mobile_consultations WHERE user_sync_id = 'zz26-u-ct'
                     AND action = 'RECHERCHE' AND mode = 'NOM' AND terme = 'ZZKOFFI | JEAN | 1990-01-01' AND nb_resultats = 1)
        AND EXISTS (SELECT 1 FROM public.t_mobile_consultations WHERE user_sync_id = 'zz26-u-ct'
                     AND mode = 'TELEPHONE' AND terme = '0711223366');
  IF b THEN nok := nok + 1; END IF; res := res || format('B6 journal : sans date « NOM | PRENOMS », avec date « NOM | PRENOMS | AAAA-MM-JJ », une ligne par appel OK (11) : %s (%s)%s', b, n2 - n1, E'\n');

  -- ---------- C. Parametres refuses ----------
  s := '';
  r := public.fn_mobile_localiser_carte(p_nom => NULL, p_prenoms => NULL, p_tel => '0711223366', p_ddn => DATE '1990-01-01');
  s := s || (r->>'code') || ' ';
  r := public.fn_mobile_localiser_carte(p_nom => NULL, p_prenoms => NULL, p_tel => NULL, p_ddn => DATE '1990-01-01');
  s := s || (r->>'code') || ' ';
  r := public.fn_mobile_localiser_carte(p_nom => 'ZZKOFFI', p_prenoms => NULL, p_tel => NULL, p_ddn => DATE '1990-01-01');
  s := s || (r->>'code') || ' ';
  r := public.fn_mobile_localiser_carte(p_nom => 'ZZKOFFI', p_prenoms => 'JE', p_tel => NULL, p_ddn => DATE '1990-01-01');
  s := s || (r->>'code') || ' ';
  r := public.fn_mobile_localiser_carte(p_nom => 'Z', p_prenoms => 'JEAN', p_tel => NULL, p_ddn => DATE '1990-01-01');
  s := s || (r->>'code') || ' ';
  tot := tot + 1; b := s = repeat('PARAMETRES_INVALIDES ', 5)
        AND (SELECT count(*) FROM public.t_mobile_consultations WHERE user_sync_id = 'zz26-u-ct') = n2;
  IF b THEN nok := nok + 1; END IF; res := res || format('C1 telephone + date, date seule, nom sans prenoms, prenoms 2 lettres, nom 1 lettre -> PARAMETRES_INVALIDES x5, non journalises : %s (%s)%s', b, s, E'\n');

  -- quota 600 / 10 min (0027), une recherche avec date compte comme les autres
  INSERT INTO public.t_mobile_consultations (user_sync_id, login, site_id, action, mode, terme, nb_resultats)
  SELECT 'zz26-u-ct', 'zztest26_ct', v_a, 'RECHERCHE', 'NOM', 'X | YYY', 0
    FROM generate_series(1, 600 - (n2 - n1)::int);
  r := public.fn_mobile_localiser_carte(p_nom => 'ZZKOFFI', p_prenoms => 'JEAN', p_tel => NULL, p_ddn => DATE '1990-01-01');
  tot := tot + 1; b := r->>'code' = 'TROP_DE_RECHERCHES' AND (r->>'reessayer_apres_s')::int BETWEEN 1 AND 600;
  IF b THEN nok := nok + 1; END IF; res := res || format('C2 601e recherche (avec date) refusee par le quota : %s (%s)%s', b, r->>'code', E'\n');
  DELETE FROM public.t_mobile_consultations WHERE user_sync_id = 'zz26-u-ct';
  PERFORM set_config('request.jwt.claims', '', true);

  -- ---------- D. Signature et droits ----------
  tot := tot + 1; b := to_regprocedure('public.fn_mobile_localiser_carte(text, text, text)') IS NULL
        AND (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname = 'public' AND p.proname = 'fn_mobile_localiser_carte') = 1
        AND (SELECT p.prosecdef AND p.proconfig @> ARRAY['search_path=""']
                    AND p.proargnames = ARRAY['p_nom','p_prenoms','p_tel','p_ddn'] AND p.pronargdefaults = 4
                    AND p.proowner = (SELECT f.proowner FROM pg_proc f
                                       WHERE f.oid = 'public.fn_mobile_fiche_consultation(text)'::regprocedure)
               FROM pg_proc p
              WHERE p.oid = 'public.fn_mobile_localiser_carte(text, text, text, date)'::regprocedure);
  IF b THEN nok := nok + 1; END IF; res := res || format('D1 une seule signature (p_nom, p_prenoms, p_tel, p_ddn), SECURITY DEFINER, search_path vide, meme proprietaire que la fiche : %s%s', b, E'\n');

  tot := tot + 1; b := has_function_privilege('authenticated','public.fn_mobile_localiser_carte(text, text, text, date)','EXECUTE')
        AND NOT has_function_privilege('anon','public.fn_mobile_localiser_carte(text, text, text, date)','EXECUTE');
  IF b THEN nok := nok + 1; END IF; res := res || format('D2 EXECUTE : authenticated oui, anon non : %s%s', b, E'\n');

  PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true);
  EXECUTE 'SET LOCAL ROLE anon';
  BEGIN r := public.fn_mobile_localiser_carte('ZZKOFFI', 'JEAN', NULL); s := 'execute'; EXCEPTION WHEN others THEN s := SQLSTATE; END;
  BEGIN r := public.fn_mobile_localiser_carte('ZZKOFFI', 'JEAN', NULL, DATE '1990-01-01'); s := s || ' execute'; EXCEPTION WHEN others THEN s := s || ' ' || SQLSTATE; END;
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claims', '', true);
  tot := tot + 1; b := s = '42501 42501';
  IF b THEN nok := nok + 1; END IF; res := res || format('D3 anon refuse (sans et avec date) : %s (%s)%s', b, s, E'\n');

  PERFORM set_config('request.jwt.claims', c_ct, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  BEGIN
    r  := public.fn_mobile_localiser_carte(p_nom => 'ZZKOFFI', p_prenoms => 'JEAN', p_tel => NULL);
    r2 := public.fn_mobile_localiser_carte(p_nom => 'ZZKOFFI', p_prenoms => 'JEAN', p_tel => NULL, p_ddn => DATE '1985-05-05');
    s := 'ok';
  EXCEPTION WHEN others THEN s := SQLSTATE; END;
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claims', '', true);
  tot := tot + 1; b := s = 'ok' AND (r->>'nb_resultats')::int = 3 AND (r2->>'nb_resultats')::int = 1
        AND r2->'resultats'->0->>'sync_id' = 'zz26-k2';
  IF b THEN nok := nok + 1; END IF; res := res || format('D4 role authenticated (consultation) : sans et avec date : %s (%s)%s', b, s, E'\n');

  RAISE EXCEPTION E'BILAN 0026 : %/% cas OK\n%', nok, tot, res;
END
$t$;
