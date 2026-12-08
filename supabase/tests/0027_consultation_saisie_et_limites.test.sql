-- ============================================================
-- Test de supabase/migrations/0027_consultation_saisie_et_limites.sql
-- DEV UNIQUEMENT (ajadkziqaskadlzboeqo), apres 0024 + 0026 + 0027. Tout
-- s'execute dans un bloc DO qui se termine par RAISE EXCEPTION : annulation
-- complete, aucune ligne ne reste ; le message d'erreur contient le bilan
-- « ok/total » et le detail de chaque cas.
-- Claims simulees par request.jwt.claims ; droits joues avec de vrais
-- SET LOCAL ROLE authenticated / anon. Les caracteres speciaux sont ecrits en
-- echappements Unicode (U&'...') pour ne pas dependre de l'encodage du client.
-- NE JAMAIS EXECUTER EN PROD.
-- ============================================================
DO $t$
DECLARE
  v_a BIGINT; v_b BIGINT; v_ca BIGINT; v_cb BIGINT;
  r JSONB; r2 JSONB; r3 JSONB; s TEXT; res TEXT := ''; nok INT := 0; tot INT := 0; b BOOLEAN;
  c_ct TEXT; c_op TEXT; n1 BIGINT; n2 BIGINT; n3 BIGINT; ch TEXT;
BEGIN
  -- ---------- Jeu d'essai ----------
  INSERT INTO public.t_sites (nom, code, sync_id, is_active, is_permanent, expiry_date)
  VALUES ('ZZTEST SITE 27A','ZZ27A','zz27-sa',1,false,'2099-12-31 00:00:00+00') RETURNING id INTO v_a;
  INSERT INTO public.t_sites (nom, code, sync_id, is_active, is_permanent, expiry_date)
  VALUES ('ZZTEST SITE 27B','ZZ27B','zz27-sb',1,false,'2099-12-31 00:00:00+00') RETURNING id INTO v_b;
  INSERT INTO public.t_centres (site_id, nom, numero, prefixe_rangement, sync_id)
  VALUES (v_a,'ZZTEST CENTRE 27A',1,'Z27A-','zz27-ca') RETURNING id INTO v_ca;
  INSERT INTO public.t_centres (site_id, nom, numero, prefixe_rangement, sync_id)
  VALUES (v_b,'ZZTEST CENTRE 27B',1,'Z27B-','zz27-cb') RETURNING id INTO v_cb;

  INSERT INTO public.t_users (login, password_hash, role, statut_actif, site_id, centre_id, sync_id)
  VALUES ('zztest27_ct','x','AGENT_CONSULTATION_TERRAIN',1,v_a,NULL,'zz27-u-ct');
  INSERT INTO public.t_user_roles (user_sync_id, role) VALUES ('zz27-u-ct','AGENT_CONSULTATION_TERRAIN');
  INSERT INTO public.t_users (login, password_hash, role, statut_actif, site_id, centre_id, sync_id)
  VALUES ('zztest27_op','x','OPERATEUR_VERIFICATION',1,v_a,v_ca,'zz27-u-op');
  INSERT INTO public.t_user_roles (user_sync_id, role) VALUES ('zz27-u-op','OPERATEUR_VERIFICATION');

  INSERT INTO public.t_cartes (sync_id, noms, prenoms, date_naissance, contact, rangement, statut, statut_physique, id_site, id_centre)
  VALUES
    ('zz27-ced',  'ZZCEDRIC',      'ELOISE',           '1990-01-01','+225 07 11 22 33 77','Z27A-01','EN STOCK','OK',v_a,v_ca),
    ('zz27-cedb', 'ZZCEDRIC',      'ELOISE',           '1990-01-01',NULL,'Z27B-01','EN STOCK','OK',v_b,v_cb),
    ('zz27-apo',  'ZZN''GUESSAN',  'AMA',              '1990-01-01',NULL,'Z27A-02','EN STOCK','OK',v_a,v_ca),
    ('zz27-jm1',  'ZZYAO',         'JEAN-MARC',        '1990-01-01',NULL,'Z27A-03','EN STOCK','OK',v_a,v_ca),
    ('zz27-jm2',  'ZZYAO',         'JEAN MARC KOFFI',  '1990-01-01',NULL,'Z27A-04','EN STOCK','OK',v_a,v_ca),
    ('zz27-jm3',  'ZZYAO',         'JEAN - MARC',      '1990-01-01',NULL,'Z27A-05','EN STOCK','OK',v_a,v_ca),
    ('zz27-jp',   'ZZYAO',         'JEANNE PAULE',     '1990-01-01',NULL,'Z27A-06','EN STOCK','OK',v_a,v_ca),
    ('zz27-nt',   'ZZABE-KONAN',   'PAUL',             '1990-01-01',NULL,'Z27A-07','EN STOCK','OK',v_a,v_ca),
    ('zz27-oe',   'ZZOEUVRE',      'LAETITIA',         '1990-01-01',NULL,'Z27A-08','EN STOCK','OK',v_a,v_ca),
    ('zz27-inv',  'ZZBAMBA',       'ZZRENE',           '1990-01-01',NULL,'Z27A-09','EN STOCK','OK',v_a,v_ca),
    ('zz27-ange', 'ZZDIBY',        'ANGE-DESIRE',      '1990-01-01',NULL,'Z27A-10','EN STOCK','OK',v_a,v_ca),
    ('zz27-solo', 'ZZSOLO',        'ABDOU',            '1990-01-01',NULL,'Z27A-11','EN STOCK','OK',v_a,v_ca);

  c_ct := jsonb_build_object('role','authenticated','gis_v',1,'gis_sync_id','zz27-u-ct','gis_site_id',v_a,
            'gis_centre_id',NULL,'gis_roles',jsonb_build_array('AGENT_CONSULTATION_TERRAIN'),
            'gis_primary_role','AGENT_CONSULTATION_TERRAIN','gis_is_super_admin',false,'gis_statut_actif',true)::text;
  c_op := jsonb_build_object('role','authenticated','gis_v',1,'gis_sync_id','zz27-u-op','gis_site_id',v_a,
            'gis_centre_id',v_ca,'gis_roles',jsonb_build_array('OPERATEUR_VERIFICATION'),
            'gis_primary_role','OPERATEUR_VERIFICATION','gis_is_super_admin',false,'gis_statut_actif',true)::text;

  -- ---------- N. Aide de normalisation ----------
  tot := tot + 1;
  b := public.fn_mobile_norm_saisie(U&'\00E9\00E8\00EA\00EB\00E0\00E2\00E7\00EE\00EF\00F4\00F6\00FB\00FC\00F9\00F1') = 'EEEEAACIIOOUUUN'
       AND public.fn_mobile_norm_saisie(U&'\00C9\00C8\00CA\00CB\00C0\00C2\00C7\00CE\00CF\00D4\00D6\00DB\00DC\00D9\00D1') = 'EEEEAACIIOOUUUN'
       AND public.fn_mobile_norm_saisie(U&'\0152\0153\00C6\00E6') = 'OEOEAEAE'
       AND public.fn_mobile_norm_saisie(U&'E\0301e\0300c\0327n\0303') = 'EECN'
       AND public.fn_mobile_norm_saisie(U&'\2019\2018\00B4\0060\02BC\2032') = repeat('''', 6)
       AND public.fn_mobile_norm_saisie(U&'  jean-marc \0009  koffi  ') = 'JEAN-MARC KOFFI'
       AND public.fn_mobile_norm_saisie(NULL) = '';
  IF b THEN nok := nok + 1; END IF; res := res || format('N1 accents (precomposes, decomposes), ligatures, 6 apostrophes, espaces, tiret conserve, NULL : %s%s', b, E'\n');

  PERFORM set_config('request.jwt.claims', c_ct, true);

  -- ---------- A. Consultation : accents et apostrophes ----------
  r := public.fn_mobile_localiser_carte(U&'Zzc\00E9dric', U&'\00C9lo\00EFse', NULL);
  tot := tot + 1; b := r->>'code' = 'OK' AND (r->>'nb_resultats')::int = 2 AND NOT (r->>'inversion')::boolean
        AND r->'resultats'->0->>'sync_id' = 'zz27-ced';
  IF b THEN nok := nok + 1; END IF; res := res || format('A1 saisie accentuee (Cédric / Éloïse) : trouvee, site de l''agent d''abord : %s (%s)%s', b, r->>'nb_resultats', E'\n');

  r := public.fn_mobile_localiser_carte(U&'zzce\0301dric', U&'e\0301loi\0308se', NULL);
  tot := tot + 1; b := r->>'code' = 'OK' AND (r->>'nb_resultats')::int = 2;
  IF b THEN nok := nok + 1; END IF; res := res || format('A2 saisie decomposee (NFD) : %s (%s)%s', b, r->>'nb_resultats', E'\n');

  s := '';
  FOREACH ch IN ARRAY ARRAY['''', U&'\2019', U&'\2018', U&'\00B4', U&'\0060', U&'\02BC', U&'\2032'] LOOP
    r := public.fn_mobile_localiser_carte('zzn' || ch || 'guessan', 'ama', NULL);
    s := s || COALESCE(r->>'nb_resultats', r->>'code');
  END LOOP;
  tot := tot + 1; b := s = '1111111';
  IF b THEN nok := nok + 1; END IF; res := res || format('A3 apostrophe droite et 6 apostrophes typographiques : %s (%s)%s', b, s, E'\n');

  r := public.fn_mobile_localiser_carte(U&'zz\0153uvre', U&'L\00E6titia', NULL);
  tot := tot + 1; b := r->>'code' = 'OK' AND (r->>'nb_resultats')::int = 1 AND r->'resultats'->0->>'sync_id' = 'zz27-oe';
  IF b THEN nok := nok + 1; END IF; res := res || format('A4 ligatures œ / æ : %s (%s)%s', b, r->>'nb_resultats', E'\n');

  r  := public.fn_mobile_localiser_carte(U&'Zzc\00E9dric', U&'\00C9lo\00EFse', NULL, DATE '1990-01-01');
  r2 := public.fn_mobile_localiser_carte(U&'Zzc\00E9dric', U&'\00C9lo\00EFse', NULL, DATE '1991-01-01');
  tot := tot + 1; b := (r->>'nb_resultats')::int = 2 AND (r2->>'nb_resultats')::int = 0;
  IF b THEN nok := nok + 1; END IF; res := res || format('A5 la date de naissance (0026) s''applique toujours : %s (%s / %s)%s', b, r->>'nb_resultats', r2->>'nb_resultats', E'\n');

  -- ---------- B. Consultation : tiret / espace ----------
  r  := public.fn_mobile_localiser_carte('ZZYAO', 'JEAN MARC', NULL);
  r2 := public.fn_mobile_localiser_carte('ZZYAO', 'jean-marc', NULL);
  r3 := public.fn_mobile_localiser_carte('ZZYAO', 'JEAN  -  MARC', NULL);
  tot := tot + 1; b := (r->>'nb_resultats')::int = 3 AND r->'resultats' = r2->'resultats' AND r->'resultats' = r3->'resultats';
  IF b THEN nok := nok + 1; END IF; res := res || format('B1 prenoms « JEAN MARC » = « JEAN-MARC » = « JEAN - MARC » (3 cartes) : %s (%s / %s / %s)%s', b, r->>'nb_resultats', r2->>'nb_resultats', r3->>'nb_resultats', E'\n');

  r  := public.fn_mobile_localiser_carte('ZZYAO', 'JEAN-MARC KOFFI', NULL);
  r2 := public.fn_mobile_localiser_carte('ZZYAO', 'JEAN', NULL);
  tot := tot + 1; b := (r->>'nb_resultats')::int = 1 AND r->'resultats'->0->>'sync_id' = 'zz27-jm2'
        AND (r2->>'nb_resultats')::int = 4;
  IF b THEN nok := nok + 1; END IF; res := res || format('B2 inclusion conservee (3 prenoms : 1 carte ; « JEAN » : 4, dont JEANNE) : %s (%s / %s)%s', b, r->>'nb_resultats', r2->>'nb_resultats', E'\n');

  r  := public.fn_mobile_localiser_carte('ZZABE-KONAN', 'PAUL', NULL);
  r2 := public.fn_mobile_localiser_carte('ZZABE KONAN', 'PAUL', NULL);
  tot := tot + 1; b := (r->>'nb_resultats')::int = 1 AND r2->>'code' = 'OK' AND (r2->>'nb_resultats')::int = 0;
  IF b THEN nok := nok + 1; END IF; res := res || format('B3 NOM a tiret compare tel quel (avec tiret : 1, avec espace : 0) : %s (%s / %s)%s', b, r->>'nb_resultats', r2->>'nb_resultats', E'\n');

  n1 := (SELECT count(*) FROM public.t_mobile_consultations WHERE user_sync_id = 'zz27-u-ct');
  s := '';
  FOREACH ch IN ARRAY ARRAY['---', 'A--', '- A -', 'AB-', U&'\0301\0301\0301', U&'e\0301e\0301'] LOOP
    r := public.fn_mobile_localiser_carte('ZZYAO', ch, NULL);
    s := s || (r->>'code') || ' ';
  END LOOP;
  tot := tot + 1; b := s = repeat('PARAMETRES_INVALIDES ', 6)
        AND (SELECT count(*) FROM public.t_mobile_consultations WHERE user_sync_id = 'zz27-u-ct') = n1;
  IF b THEN nok := nok + 1; END IF; res := res || format('B4 anti-aspiration : moins de 3 caracteres apres normalisation / repli -> PARAMETRES_INVALIDES x6, non journalises : %s (%s)%s', b, s, E'\n');

  -- ---------- C. Consultation : essai inverse ----------
  r  := public.fn_mobile_localiser_carte(U&'zzren\00E9', 'zzbamba', NULL);
  r2 := public.fn_mobile_localiser_carte(U&'Ange D\00E9sir\00E9', 'ZZDIBY', NULL);
  tot := tot + 1; b := (r->>'inversion')::boolean AND r->'resultats'->0->>'sync_id' = 'zz27-inv'
        AND (r2->>'inversion')::boolean AND r2->'resultats'->0->>'sync_id' = 'zz27-ange';
  IF b THEN nok := nok + 1; END IF; res := res || format('C1 essai inverse : accents, et prenom a tiret saisi avec un espace : %s (%s / %s)%s', b, r->>'nb_resultats', r2->>'nb_resultats', E'\n');

  r  := public.fn_mobile_localiser_carte('PAUL', 'ZZABE-KONAN', NULL);
  r2 := public.fn_mobile_localiser_carte('AB-', 'ZZSOLO', NULL);
  tot := tot + 1; b := (r->>'inversion')::boolean AND r->'resultats'->0->>'sync_id' = 'zz27-nt'
        AND r2->>'code' = 'OK' AND (r2->>'nb_resultats')::int = 0 AND NOT (r2->>'inversion')::boolean;
  IF b THEN nok := nok + 1; END IF; res := res || format('C2 essai inverse : nom a tiret garde tel quel ; ferme si le nom replie a moins de 3 caracteres : %s (%s / %s)%s', b, r->>'nb_resultats', r2->>'nb_resultats', E'\n');

  r := public.fn_mobile_localiser_carte(NULL, NULL, '0711223377');
  tot := tot + 1; b := r->>'mode' = 'TELEPHONE' AND (r->>'nb_resultats')::int = 1 AND r->'resultats'->0->>'sync_id' = 'zz27-ced'
        AND EXISTS (SELECT 1 FROM public.t_mobile_consultations WHERE user_sync_id = 'zz27-u-ct' AND terme = 'ZZCEDRIC | ELOISE')
        AND EXISTS (SELECT 1 FROM public.t_mobile_consultations WHERE user_sync_id = 'zz27-u-ct' AND terme = 'ZZYAO | JEAN-MARC');
  IF b THEN nok := nok + 1; END IF; res := res || format('C3 telephone inchange ; journal : saisie sans accent, tirets conserves : %s%s', b, E'\n');

  -- ---------- D. Limites du compte de consultation ----------
  -- plus de limite du jour : 2000 recherches dans la journee, hors fenetre de 10 min
  DELETE FROM public.t_mobile_consultations WHERE user_sync_id = 'zz27-u-ct';
  INSERT INTO public.t_mobile_consultations (user_sync_id, login, site_id, action, mode, terme, nb_resultats, created_at)
  SELECT 'zz27-u-ct', 'zztest27_ct', v_a, 'RECHERCHE', 'NOM', 'X | YYY', 0, now() - INTERVAL '11 minutes'
    FROM generate_series(1, 2000);
  r := public.fn_mobile_localiser_carte('ZZYAO', 'JEAN', NULL);
  tot := tot + 1; b := r->>'code' = 'OK'
        AND (SELECT prosrc NOT LIKE '%QUOTA_JOUR_ATTEINT%' FROM pg_proc
              WHERE oid = 'public.fn_mobile_localiser_carte(text, text, text, date)'::regprocedure);
  IF b THEN nok := nok + 1; END IF; res := res || format('D1 plus de limite par jour : 2001e recherche du jour acceptee, code de refus du jour absent de la fonction : %s (%s)%s', b, r->>'code', E'\n');

  DELETE FROM public.t_mobile_consultations WHERE user_sync_id = 'zz27-u-ct';
  INSERT INTO public.t_mobile_consultations (user_sync_id, login, site_id, action, mode, terme, nb_resultats, created_at)
  SELECT 'zz27-u-ct', 'zztest27_ct', v_a, 'RECHERCHE', 'NOM', 'X | YYY', 0, now() - INTERVAL '1 minute'
    FROM generate_series(1, 599);
  r  := public.fn_mobile_localiser_carte('ZZYAO', 'JEAN', NULL);          -- 600e : OK
  r2 := public.fn_mobile_localiser_carte('ZZYAO', 'JEAN', NULL);          -- 601e : refusee
  n3 := (SELECT count(*) FROM public.t_mobile_consultations WHERE user_sync_id = 'zz27-u-ct' AND action = 'RECHERCHE');
  tot := tot + 1; b := r->>'code' = 'OK' AND r2->>'code' = 'TROP_DE_RECHERCHES'
        AND (r2->>'reessayer_apres_s')::int BETWEEN 530 AND 541 AND n3 = 600;
  IF b THEN nok := nok + 1; END IF; res := res || format('D2 600e recherche / 10 min OK, 601e -> TROP_DE_RECHERCHES (~540 s), refus non journalise : %s (%s, %s)%s', b, r2, n3, E'\n');

  INSERT INTO public.t_mobile_consultations (user_sync_id, login, site_id, action, sync_id_carte, nb_resultats, created_at)
  VALUES ('zz27-u-ct', 'zztest27_ct', v_a, 'FICHE', 'ANCIENNE', 0, now() - INTERVAL '61 minutes');
  INSERT INTO public.t_mobile_consultations (user_sync_id, login, site_id, action, sync_id_carte, nb_resultats, created_at)
  SELECT 'zz27-u-ct', 'zztest27_ct', v_a, 'FICHE', 'zz27-ced', 1, now() - INTERVAL '30 minutes'
    FROM generate_series(1, 999);
  r  := public.fn_mobile_fiche_consultation('zz27-ced');                  -- 1000e : OK
  r2 := public.fn_mobile_fiche_consultation('zz27-ced');                  -- 1001e : refusee
  n3 := (SELECT count(*) FROM public.t_mobile_consultations WHERE user_sync_id = 'zz27-u-ct' AND action = 'FICHE');
  tot := tot + 1; b := r->>'code' = 'OK' AND r->'carte'->>'sync_id' = 'zz27-ced' AND r2->>'code' = 'TROP_DE_FICHES'
        AND (r2->>'reessayer_apres_s')::int BETWEEN 1700 AND 1801 AND n3 = 1001;
  IF b THEN nok := nok + 1; END IF; res := res || format('D3 1000e fiche / heure OK (recherches pleines : compteurs separes), 1001e -> TROP_DE_FICHES (~1800 s), refus non journalise : %s (%s, %s)%s', b, r2, n3, E'\n');
  DELETE FROM public.t_mobile_consultations WHERE user_sync_id = 'zz27-u-ct';

  -- ---------- E. Operateur de verification ----------
  PERFORM set_config('request.jwt.claims', c_op, true);
  n1 := (SELECT count(*) FROM public.t_logs WHERE login_user = 'zztest27_op' AND action = 'VERIFICATION_RECHERCHE');

  r  := public.fn_mobile_rechercher_cartes(U&'Zzc\00E9dric \00C9lo\00EFse', DATE '1990-01-01', NULL);
  r2 := public.fn_mobile_rechercher_cartes(U&'zzce\0301dric e\0301loi\0308se', DATE '1990-01-01', NULL);
  r3 := public.fn_mobile_rechercher_cartes(U&'zzc\00E9dric', DATE '1990-01-01', NULL);
  tot := tot + 1; b := r->>'code' = 'OK' AND jsonb_array_length(r->'resultats') = 1 AND r->'resultats'->0->>'sync_id' = 'zz27-ced'
        AND r2->'resultats' = r->'resultats' AND r3->'resultats' = r->'resultats';
  IF b THEN nok := nok + 1; END IF; res := res || format('E1 operateur : accents, NFD, nom seul ; carte de l''autre site jamais renvoyee : %s (%s)%s', b, jsonb_array_length(r->'resultats'), E'\n');

  r  := public.fn_mobile_rechercher_cartes(U&'zzn\2019guessan ama', DATE '1990-01-01', NULL);
  r2 := public.fn_mobile_rechercher_cartes(U&'zz\0153uvre l\00E6titia', DATE '1990-01-01', NULL);
  tot := tot + 1; b := r->'resultats'->0->>'sync_id' = 'zz27-apo' AND r2->'resultats'->0->>'sync_id' = 'zz27-oe';
  IF b THEN nok := nok + 1; END IF; res := res || format('E2 operateur : apostrophe courbe, ligatures : %s%s', b, E'\n');

  r  := public.fn_mobile_rechercher_cartes('ZZYAO JEAN MARC', DATE '1990-01-01', NULL);
  r2 := public.fn_mobile_rechercher_cartes('ZZYAO JEAN-MARC', DATE '1990-01-01', NULL);
  tot := tot + 1; b := jsonb_array_length(r->'resultats') = 3 AND r->'resultats' = r2->'resultats';
  IF b THEN nok := nok + 1; END IF; res := res || format('E3 operateur : prenoms tiret = espace (3 cartes) : %s (%s / %s)%s', b, jsonb_array_length(r->'resultats'), jsonb_array_length(r2->'resultats'), E'\n');

  r  := public.fn_mobile_rechercher_cartes('ZZABE-KONAN PAUL', DATE '1990-01-01', NULL);
  r2 := public.fn_mobile_rechercher_cartes('ZZABE KONAN PAUL', DATE '1990-01-01', NULL);
  tot := tot + 1; b := jsonb_array_length(r->'resultats') = 1 AND r2->>'code' = 'OK' AND jsonb_array_length(r2->'resultats') = 0;
  IF b THEN nok := nok + 1; END IF; res := res || format('E4 operateur : nom a tiret compare tel quel : %s (%s / %s)%s', b, jsonb_array_length(r->'resultats'), jsonb_array_length(r2->'resultats'), E'\n');

  r  := public.fn_mobile_rechercher_cartes(U&'Zzren\00E9 zzbamba', DATE '1990-01-01', NULL);
  r2 := public.fn_mobile_rechercher_cartes(U&'ange-d\00E9sir\00E9 zzdiby', DATE '1990-01-01', NULL);
  tot := tot + 1; b := (r->>'inversion')::boolean AND r->'resultats'->0->>'sync_id' = 'zz27-inv'
        AND (r2->>'inversion')::boolean AND r2->'resultats'->0->>'sync_id' = 'zz27-ange';
  IF b THEN nok := nok + 1; END IF; res := res || format('E5 operateur : essai inverse avec accents et prenom a tiret : %s%s', b, E'\n');

  r  := public.fn_mobile_rechercher_cartes(NULL, NULL, '07 11 22 33 77');
  r2 := public.fn_mobile_rechercher_cartes(U&'\0301', DATE '1990-01-01', NULL);
  n2 := (SELECT count(*) FROM public.t_logs WHERE login_user = 'zztest27_op' AND action = 'VERIFICATION_RECHERCHE');
  tot := tot + 1; b := r->>'mode' = 'TEL' AND r->'resultats'->0->>'sync_id' = 'zz27-ced'
        AND r2->>'code' = 'PARAMETRES_INVALIDES' AND n2 - n1 = 12
        AND NOT EXISTS (SELECT 1 FROM public.t_logs WHERE login_user = 'zztest27_op' AND strpos(upper(detail), 'ZZ') > 0);
  IF b THEN nok := nok + 1; END IF; res := res || format('E6 operateur : telephone inchange, saisie vide refusee, journal t_logs sans nom (12 lignes) : %s (%s)%s', b, n2 - n1, E'\n');
  PERFORM set_config('request.jwt.claims', '', true);

  -- ---------- F. Signatures et droits ----------
  tot := tot + 1;
  b := (SELECT count(*) = 3 AND bool_and(p.prosecdef AND p.proconfig @> ARRAY['search_path=""']
                 AND p.proowner = (SELECT f.proowner FROM pg_proc f WHERE f.oid = 'public.fn_mobile_consultant()'::regprocedure)
                 AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
                 AND NOT has_function_privilege('anon', p.oid, 'EXECUTE'))
          FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname IN ('fn_mobile_localiser_carte','fn_mobile_fiche_consultation','fn_mobile_rechercher_cartes'))
       AND pg_get_function_identity_arguments('public.fn_mobile_localiser_carte(text, text, text, date)'::regprocedure)
           = 'p_nom text, p_prenoms text, p_tel text, p_ddn date'
       AND pg_get_function_identity_arguments('public.fn_mobile_rechercher_cartes(text, date, text)'::regprocedure)
           = 'p_nom text, p_ddn date, p_tel text'
       AND NOT has_function_privilege('authenticated','public.fn_mobile_norm_saisie(text)','EXECUTE')
       AND NOT has_function_privilege('anon','public.fn_mobile_norm_saisie(text)','EXECUTE');
  IF b THEN nok := nok + 1; END IF; res := res || format('F1 signatures, SECURITY DEFINER, search_path vide, proprietaire, droits ; aide fermee : %s%s', b, E'\n');

  PERFORM set_config('request.jwt.claims', c_ct, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  BEGIN
    r := public.fn_mobile_localiser_carte(U&'Zzc\00E9dric', U&'\00C9lo\00EFse', NULL);
    r3 := public.fn_mobile_fiche_consultation('zz27-ced');
    s := 'ok';
  EXCEPTION WHEN others THEN s := SQLSTATE; END;
  BEGIN PERFORM public.fn_mobile_norm_saisie('x'); s := s || ' execute'; EXCEPTION WHEN others THEN s := s || ' ' || SQLSTATE; END;
  PERFORM set_config('request.jwt.claims', c_op, true);
  BEGIN r2 := public.fn_mobile_rechercher_cartes(U&'Zzc\00E9dric', DATE '1990-01-01', NULL); s := s || ' ok'; EXCEPTION WHEN others THEN s := s || ' ' || SQLSTATE; END;
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true);
  EXECUTE 'SET LOCAL ROLE anon';
  BEGIN PERFORM public.fn_mobile_localiser_carte('ZZYAO', 'JEAN', NULL); s := s || ' execute'; EXCEPTION WHEN others THEN s := s || ' ' || SQLSTATE; END;
  BEGIN PERFORM public.fn_mobile_rechercher_cartes('ZZYAO', DATE '1990-01-01', NULL); s := s || ' execute'; EXCEPTION WHEN others THEN s := s || ' ' || SQLSTATE; END;
  BEGIN PERFORM public.fn_mobile_fiche_consultation('zz27-ced'); s := s || ' execute'; EXCEPTION WHEN others THEN s := s || ' ' || SQLSTATE; END;
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claims', '', true);
  tot := tot + 1; b := s = 'ok 42501 ok 42501 42501 42501' AND (r->>'nb_resultats')::int = 2 AND r3->>'code' = 'OK'
        AND jsonb_array_length(r2->'resultats') = 1;
  IF b THEN nok := nok + 1; END IF; res := res || format('F2 vrais roles : authenticated cherche (aide non appelable directement), anon refuse : %s (%s)%s', b, s, E'\n');

  RAISE EXCEPTION E'BILAN 0027 : %/% cas OK\n%', nok, tot, res;
END
$t$;
