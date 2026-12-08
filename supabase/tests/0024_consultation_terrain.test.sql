-- ============================================================
-- Test de supabase/migrations/0024_consultation_terrain.sql
-- DEV UNIQUEMENT (ajadkziqaskadlzboeqo), apres 0011-0023 + 0024 (0025
-- facultative : le resultat ne depend pas des index). Tout s'execute dans un
-- bloc DO qui se termine par RAISE EXCEPTION : annulation complete, aucune
-- ligne ne reste ; le message d'erreur contient le bilan « ok/total » et le
-- detail de chaque cas.
-- Claims simulees par request.jwt.claims (comme 0020 / 0023) ; droits joues
-- avec de vrais SET LOCAL ROLE authenticated / anon.
-- NE JAMAIS EXECUTER EN PROD.
-- Le cas F4 (quota du jour) exige d'etre lance apres 00:11 heure d'Abidjan
-- (= UTC) : sinon il est compte en echec avec le motif « relancer ».
-- ============================================================
DO $t$
DECLARE
  v_a BIGINT; v_b BIGINT; v_ca BIGINT; v_cb BIGINT;
  r JSONB; r2 JSONB; e TEXT; s TEXT; res TEXT := ''; nok INT := 0; tot INT := 0; b BOOLEAN;
  c_ct TEXT; c_ct2 TEXT; c_op TEXT; c_as TEXT; c_ac TEXT; c_mix TEXT;
  n1 BIGINT; n2 BIGINT; n3 BIGINT; nlogs BIGINT; empreinte TEXT; k INT;
  v_hash TEXT;
  -- signature de la liste : 3 parametres (0024) ou 4 avec p_ddn (apres 0026)
  v_loc REGPROCEDURE := COALESCE(to_regprocedure('public.fn_mobile_localiser_carte(text, text, text, date)'),
                                 to_regprocedure('public.fn_mobile_localiser_carte(text, text, text)'));
  -- ajouts 2026-12-08 (3A, 2A, P2-9)
  v_c BIGINT; v_d BIGINT; c_ct8 TEXT; c_asb TEXT; c_asx TEXT; c_sa TEXT;
  v_debut TIMESTAMPTZ; s2 TEXT; s3 TEXT; r3 JSONB; n4 BIGINT;
  v_10 TEXT[] := ARRAY['ADMINISTRATEUR_SITE', 'ADMIN_CENTRE', 'AGENT_CONSULTATION_TERRAIN',
                       'OPERATEUR_APUREMENT', 'OPERATEUR_INVENTAIRE', 'OPERATEUR_LOGISTIQUE',
                       'OPERATEUR_QUALITE', 'OPERATEUR_SAISIE', 'OPERATEUR_VERIFICATION', 'SUPER ADMIN'];
BEGIN
  -- ---------- Jeu d'essai ----------
  INSERT INTO public.t_sites (nom, code, sync_id, is_active, is_permanent, expiry_date)
  VALUES ('ZZTEST SITE 24A','ZZ24A','zz24-sa',1,false,'2099-12-31 00:00:00+00') RETURNING id INTO v_a;
  INSERT INTO public.t_sites (nom, code, sync_id, is_active, is_permanent, expiry_date)
  VALUES ('ZZTEST SITE 24B','ZZ24B','zz24-sb',1,false,'2099-12-31 00:00:00+00') RETURNING id INTO v_b;
  INSERT INTO public.t_centres (site_id, nom, numero, prefixe_rangement, sync_id)
  VALUES (v_a,'ZZTEST CENTRE 24A',1,'Z24A-','zz24-ca') RETURNING id INTO v_ca;
  INSERT INTO public.t_centres (site_id, nom, numero, prefixe_rangement, sync_id)
  VALUES (v_b,'ZZTEST CENTRE 24B',1,'Z24B-','zz24-cb') RETURNING id INTO v_cb;

  INSERT INTO public.t_users (login, password_hash, role, statut_actif, site_id, centre_id, sync_id) VALUES
    ('zztest24_ct','hash-ct','AGENT_CONSULTATION_TERRAIN',1,v_a,NULL,'zz24-u-ct'),
    ('zztest24_ct2','hash-ct2','AGENT_CONSULTATION_TERRAIN',1,v_b,NULL,'zz24-u-ct2'),
    ('zztest24_op','x','OPERATEUR_VERIFICATION',1,v_a,v_ca,'zz24-u-op'),
    ('zztest24_as','x','ADMINISTRATEUR_SITE',1,v_a,NULL,'zz24-u-as'),
    ('zztest24_ac','x','ADMIN_CENTRE',1,v_a,v_ca,'zz24-u-ac');
  INSERT INTO public.t_user_roles (user_sync_id, role) VALUES
    ('zz24-u-ct','AGENT_CONSULTATION_TERRAIN'),
    ('zz24-u-op','OPERATEUR_VERIFICATION'),
    ('zz24-u-as','ADMINISTRATEUR_SITE'),
    ('zz24-u-ac','ADMIN_CENTRE');
  -- ajouts 2026-12-08 : site C (quotas), site D (aucun compte), AS du site B
  INSERT INTO public.t_sites (nom, code, sync_id, is_active, is_permanent, expiry_date)
  VALUES ('ZZTEST SITE 24C','ZZ24C','zz24-sc',1,false,'2099-12-31 00:00:00+00') RETURNING id INTO v_c;
  INSERT INTO public.t_sites (nom, code, sync_id, is_active, is_permanent, expiry_date)
  VALUES ('ZZTEST SITE 24D','ZZ24D','zz24-sd',1,false,'2099-12-31 00:00:00+00') RETURNING id INTO v_d;
  INSERT INTO public.t_users (login, password_hash, role, statut_actif, site_id, centre_id, sync_id) VALUES
    ('zztest24_ct8','x','AGENT_CONSULTATION_TERRAIN',1,v_c,NULL,'zz24-u-ct8'),
    ('zztest24_asb','x','ADMINISTRATEUR_SITE',1,v_b,NULL,'zz24-u-asb');
  INSERT INTO public.t_user_roles (user_sync_id, role) VALUES
    ('zz24-u-ct8','AGENT_CONSULTATION_TERRAIN'),
    ('zz24-u-asb','ADMINISTRATEUR_SITE');

  INSERT INTO public.t_cartes (sync_id, noms, prenoms, date_naissance, lieu_naissance, num_secu, contact,
                               rangement, statut, statut_physique, id_site, id_centre)
  VALUES
    -- site B (autre site) : en stock
    ('zz24-k1','ZZKOFFI','JEAN MARC','1990-01-01','BOUAKE','1900000000001','+225 07 11 22 33 44',
     'Z24B-01','EN STOCK','OK',v_b,v_cb),
    -- site A : homonyme en stock, telephone sans indicatif
    ('zz24-k2','zzkoffi','Jean','1985-05-05','ABOBO','1900000000002','0711223344',
     'NON CLASSE','EN STOCK','OK',v_a,NULL),
    -- inversion : nom ZZAMOS, prenoms contenant ZZBEN
    ('zz24-inv','ZZAMOS','ZZBEN PAUL','1970-07-07','DALOA','1900000000003','00225 05 06 07 08 09',
     'Z24A-02','EN STOCK','OK',v_a,v_ca),
    -- ancien numero a 8 chiffres commencant par 22
    ('zz24-old','ZZANCIEN','LUC','1960-06-06','MAN','1900000000004','22 54 55 66',
     'Z24A-03','EN STOCK','OK',v_a,v_ca);
  -- carte retiree (site B), telephone du retirant en clair
  INSERT INTO public.t_cartes (sync_id, noms, prenoms, date_naissance, lieu_naissance, num_secu, contact,
                               rangement, statut, statut_physique, id_site, id_centre,
                               date_delivrance, centre_retrait, nom_retirant, num_retirant,
                               contact_retirant, relation_retirant, agent_distributeur)
  VALUES ('zz24-del','ZZRETIRE','AWA','1995-09-09','KORHOGO','1900000000005','+225 01 99 88 77 66',
          'Z24B-09','DELIVRE','OK',v_b,v_cb,
          '2026-11-20 10:15:00+00','ZZTEST CENTRE 24B','ZZYAO KOFFI','+225 05 55 55 55 55',
          '+225 05 55 55 55 55','FRERE','zzagentb');
  -- statuts DISTRIBUEE et RETIRE (inseres tels quels : aucun UPDATE de statut dans ce test)
  INSERT INTO public.t_cartes (sync_id, noms, prenoms, date_naissance, contact, rangement, statut, statut_physique,
                               id_site, id_centre, date_delivrance, nom_retirant, num_retirant, contact_retirant)
  VALUES ('zz24-dis','ZZDISTRIB','BINTOU','1991-01-01',NULL,'Z24A-20','DISTRIBUEE','OK',v_a,v_ca,
          '2026-11-21 08:00:00+00','ZZTIERS UN',NULL,'0102030405'),
         ('zz24-ret','ZZRETRAIT','AMI','1992-02-02',NULL,'Z24A-21','RETIRE','OK',v_a,v_ca,
          '2026-11-22 09:00:00+00','ZZTIERS DEUX','0203040506',NULL);
  -- 25 homonymes (plafond 20)
  FOR k IN 1..25 LOOP
    INSERT INTO public.t_cartes (sync_id, noms, prenoms, date_naissance, contact, rangement, statut, statut_physique, id_site, id_centre)
    VALUES ('zz24-m' || k, 'ZZMASSE', 'ANNE ' || k, '2000-01-01', NULL, 'Z24A-1' || k, 'EN STOCK', 'OK',
            CASE WHEN k % 2 = 0 THEN v_a ELSE v_b END, CASE WHEN k % 2 = 0 THEN v_ca ELSE v_cb END);
  END LOOP;

  c_ct  := jsonb_build_object('role','authenticated','gis_v',1,'gis_sync_id','zz24-u-ct','gis_site_id',v_a,
             'gis_centre_id',NULL,'gis_roles',jsonb_build_array('AGENT_CONSULTATION_TERRAIN'),
             'gis_primary_role','AGENT_CONSULTATION_TERRAIN','gis_is_super_admin',false,'gis_statut_actif',true)::text;
  c_ct2 := jsonb_build_object('role','authenticated','gis_v',1,'gis_sync_id','zz24-u-ct2','gis_site_id',v_b,
             'gis_centre_id',NULL,'gis_roles',jsonb_build_array('AGENT_CONSULTATION_TERRAIN'),
             'gis_primary_role','AGENT_CONSULTATION_TERRAIN','gis_is_super_admin',false,'gis_statut_actif',true)::text;
  c_op  := jsonb_build_object('role','authenticated','gis_v',1,'gis_sync_id','zz24-u-op','gis_site_id',v_a,
             'gis_centre_id',v_ca,'gis_roles',jsonb_build_array('OPERATEUR_VERIFICATION'),
             'gis_primary_role','OPERATEUR_VERIFICATION','gis_is_super_admin',false,'gis_statut_actif',true)::text;
  c_as  := jsonb_build_object('role','authenticated','gis_v',1,'gis_sync_id','zz24-u-as','gis_site_id',v_a,
             'gis_centre_id',NULL,'gis_roles',jsonb_build_array('ADMINISTRATEUR_SITE'),
             'gis_primary_role','ADMINISTRATEUR_SITE','gis_is_super_admin',false,'gis_statut_actif',true)::text;
  c_ac  := jsonb_build_object('role','authenticated','gis_v',1,'gis_sync_id','zz24-u-ac','gis_site_id',v_a,
             'gis_centre_id',v_ca,'gis_roles',jsonb_build_array('ADMIN_CENTRE'),
             'gis_primary_role','ADMIN_CENTRE','gis_is_super_admin',false,'gis_statut_actif',true)::text;
  c_mix := jsonb_build_object('role','authenticated','gis_v',1,'gis_sync_id','zz24-u-ct','gis_site_id',v_a,
             'gis_roles',jsonb_build_array('AGENT_CONSULTATION_TERRAIN','OPERATEUR_VERIFICATION'),
             'gis_statut_actif',true)::text;
  c_ct8 := jsonb_build_object('role','authenticated','gis_v',1,'gis_sync_id','zz24-u-ct8','gis_site_id',v_c,
             'gis_centre_id',NULL,'gis_roles',jsonb_build_array('AGENT_CONSULTATION_TERRAIN'),
             'gis_primary_role','AGENT_CONSULTATION_TERRAIN','gis_is_super_admin',false,'gis_statut_actif',true)::text;
  c_asb := jsonb_build_object('role','authenticated','gis_v',1,'gis_sync_id','zz24-u-asb','gis_site_id',v_b,
             'gis_centre_id',NULL,'gis_roles',jsonb_build_array('ADMINISTRATEUR_SITE'),
             'gis_primary_role','ADMINISTRATEUR_SITE','gis_is_super_admin',false,'gis_statut_actif',true)::text;
  -- AS du site A dont le jeton pretendrait le site B (claim incoherente avec la base)
  c_asx := jsonb_build_object('role','authenticated','gis_v',1,'gis_sync_id','zz24-u-as','gis_site_id',v_b,
             'gis_centre_id',NULL,'gis_roles',jsonb_build_array('ADMINISTRATEUR_SITE'),
             'gis_primary_role','ADMINISTRATEUR_SITE','gis_is_super_admin',false,'gis_statut_actif',true)::text;
  c_sa  := jsonb_build_object('role','authenticated','gis_v',1,'gis_sync_id','zz24-u-sa-fictif','gis_site_id',NULL,
             'gis_centre_id',NULL,'gis_roles',jsonb_build_array('SUPER ADMIN'),
             'gis_primary_role','SUPER ADMIN','gis_is_super_admin',true,'gis_statut_actif',true)::text;

  -- ---------- A. Schema : 10 roles, unicite, exclusivite ----------
  tot := tot + 1;
  SELECT bool_and(v = v_10) INTO b FROM (
    SELECT (SELECT array_agg(m[1] ORDER BY m[1] COLLATE "C")
              FROM regexp_matches(pg_get_constraintdef(c.oid), '''([^'']*)''', 'g') AS m) AS v
      FROM pg_constraint c
     WHERE (c.conrelid, c.conname) IN (('public.t_users'::regclass, 't_users_role_check'),
                                       ('public.t_user_roles'::regclass, 't_user_roles_role_check'))
       AND c.convalidated) x;
  b := COALESCE(b, false) AND (SELECT count(*) FROM pg_constraint
                                WHERE conname IN ('t_users_role_check','t_user_roles_role_check') AND convalidated) = 2;
  IF b THEN nok := nok + 1; END IF; res := res || format('A1 contraintes t_users / t_user_roles : exactement 10 roles, validees : %s%s', b, E'\n');

  s := '';
  BEGIN
    INSERT INTO public.t_users (login, password_hash, role, site_id, sync_id) VALUES ('zztest24_x','x','ROLE_INCONNU',v_a,'zz24-u-x');
    s := 'insere';
  EXCEPTION WHEN others THEN s := SQLSTATE; END;
  BEGIN
    INSERT INTO public.t_user_roles (user_sync_id, role) VALUES ('zz24-u-as','ROLE_INCONNU');
    s := s || ' insere';
  EXCEPTION WHEN others THEN s := s || ' ' || SQLSTATE; END;
  tot := tot + 1; b := s = '23514 23514';
  IF b THEN nok := nok + 1; END IF; res := res || format('A2 role inconnu refuse (t_users, t_user_roles) : %s (%s)%s', b, s, E'\n');

  BEGIN
    INSERT INTO public.t_users (login, password_hash, role, statut_actif, site_id, sync_id)
    VALUES ('zztest24_ct3','x','AGENT_CONSULTATION_TERRAIN',1,v_a,'zz24-u-ct3');
    s := 'insere';
  EXCEPTION WHEN others THEN s := SQLSTATE; END;
  tot := tot + 1; b := s = '23505';
  IF b THEN nok := nok + 1; END IF; res := res || format('A3 second compte consultation ACTIF sur le meme site -> 23505 : %s (%s)%s', b, s, E'\n');

  BEGIN
    INSERT INTO public.t_users (login, password_hash, role, statut_actif, site_id, sync_id) VALUES
      ('zztest24_ct4','x','AGENT_CONSULTATION_TERRAIN',0,v_a,'zz24-u-ct4'),
      ('zztest24_ct5','x','AGENT_CONSULTATION_TERRAIN',-1,v_a,'zz24-u-ct5');
    s := 'insere';
  EXCEPTION WHEN others THEN s := SQLSTATE; END;
  tot := tot + 1; b := s = 'insere';
  IF b THEN nok := nok + 1; END IF; res := res || format('A4 comptes consultation inactifs (0, -1) sur le meme site acceptes : %s (%s)%s', b, s, E'\n');

  BEGIN
    INSERT INTO public.t_user_roles (user_sync_id, role) VALUES ('zz24-u-ct','OPERATEUR_VERIFICATION');
    s := 'insere';
  EXCEPTION WHEN others THEN s := SQLSTATE; END;
  BEGIN
    INSERT INTO public.t_user_roles (user_sync_id, role) VALUES ('zz24-u-op','AGENT_CONSULTATION_TERRAIN');
    s := s || ' insere';
  EXCEPTION WHEN others THEN s := s || ' ' || SQLSTATE; END;
  BEGIN
    UPDATE public.t_users SET role = 'AGENT_CONSULTATION_TERRAIN', centre_id = NULL WHERE sync_id = 'zz24-u-op';
    s := s || ' modifie';
  EXCEPTION WHEN others THEN s := s || ' ' || SQLSTATE; END;
  BEGIN
    UPDATE public.t_users SET role = 'OPERATEUR_SAISIE' WHERE sync_id = 'zz24-u-ct';
    s := s || ' modifie';
  EXCEPTION WHEN others THEN s := s || ' ' || SQLSTATE; END;
  BEGIN
    UPDATE public.t_users SET centre_id = v_ca WHERE sync_id = 'zz24-u-ct';
    s := s || ' modifie';
  EXCEPTION WHEN others THEN s := s || ' ' || SQLSTATE; END;
  tot := tot + 1; b := s = '23514 23514 23514 23514 23514';
  IF b THEN nok := nok + 1; END IF; res := res || format('A5 exclusivite (2nd role, role secondaire, conversion dans les 2 sens, centre) -> 23514 x5 : %s (%s)%s', b, s, E'\n');

  -- ---------- B. Jetons et etat du compte ----------
  n1 := (SELECT count(*) FROM public.t_mobile_consultations);
  PERFORM set_config('request.jwt.claims', c_op, true);
  BEGIN r := public.fn_mobile_localiser_carte('ZZKOFFI', 'JEAN', NULL); s := 'execute'; EXCEPTION WHEN others THEN s := SQLSTATE; END;
  BEGIN r := public.fn_mobile_fiche_consultation('zz24-k1'); s := s || ' execute'; EXCEPTION WHEN others THEN s := s || ' ' || SQLSTATE; END;
  tot := tot + 1; b := s = '42501 42501';
  IF b THEN nok := nok + 1; END IF; res := res || format('B1 jeton OPERATEUR_VERIFICATION refuse par liste et fiche (42501) : %s (%s)%s', b, s, E'\n');

  PERFORM set_config('request.jwt.claims', c_ct, true);
  BEGIN r := public.fn_mobile_rechercher_cartes('ZZKOFFI JEAN', '1990-01-01', NULL); s := 'execute'; EXCEPTION WHEN others THEN s := SQLSTATE; END;
  BEGIN r := public.fn_mobile_delivrer_carte('zz24-k2', 'ASSURE', 'ZZKOFFI JEAN', '0711223344', 'Z24A-99', gen_random_uuid()); s := s || ' execute'; EXCEPTION WHEN others THEN s := s || ' ' || SQLSTATE; END;
  BEGIN r := public.fn_mobile_mes_stats(); s := s || ' execute'; EXCEPTION WHEN others THEN s := s || ' ' || SQLSTATE; END;
  tot := tot + 1; b := s = '42501 42501 42501'
        AND (SELECT statut FROM public.t_cartes WHERE sync_id = 'zz24-k2') = 'EN STOCK';
  IF b THEN nok := nok + 1; END IF; res := res || format('B2 jeton consultation refuse par rechercher / delivrer / mes_stats (42501), carte intacte : %s (%s)%s', b, s, E'\n');

  PERFORM set_config('request.jwt.claims', c_mix, true);
  BEGIN r := public.fn_mobile_localiser_carte('ZZKOFFI', 'JEAN', NULL); s := 'execute'; EXCEPTION WHEN others THEN s := SQLSTATE; END;
  PERFORM set_config('request.jwt.claims', '{"role":"authenticated"}', true);
  BEGIN r := public.fn_mobile_localiser_carte('ZZKOFFI', 'JEAN', NULL); s := s || ' execute'; EXCEPTION WHEN others THEN s := s || ' ' || SQLSTATE; END;
  tot := tot + 1; b := s = '42501 42501';
  IF b THEN nok := nok + 1; END IF; res := res || format('B3 jeton consultation + autre role, jeton sans claims gis_* -> 42501 : %s (%s)%s', b, s, E'\n');

  PERFORM set_config('request.jwt.claims', c_ct, true);
  UPDATE public.t_users SET statut_actif = 0 WHERE sync_id = 'zz24-u-ct';
  r := public.fn_mobile_localiser_carte('ZZKOFFI', 'JEAN', NULL);
  r2 := public.fn_mobile_fiche_consultation('zz24-k1');
  UPDATE public.t_users SET statut_actif = 1 WHERE sync_id = 'zz24-u-ct';
  tot := tot + 1; b := r = '{"code":"COMPTE_INACTIF"}'::jsonb AND r2 = '{"code":"COMPTE_INACTIF"}'::jsonb;
  IF b THEN nok := nok + 1; END IF; res := res || format('B4 compte desactive -> COMPTE_INACTIF (liste, fiche) : %s (%s)%s', b, r, E'\n');

  UPDATE public.t_sites SET is_active = 0 WHERE id = v_a;
  r := public.fn_mobile_localiser_carte('ZZKOFFI', 'JEAN', NULL);
  UPDATE public.t_sites SET is_active = 1, expiry_date = '2020-01-01 00:00:00+00' WHERE id = v_a;
  r2 := public.fn_mobile_localiser_carte('ZZKOFFI', 'JEAN', NULL);
  UPDATE public.t_sites SET expiry_date = '2099-12-31 00:00:00+00' WHERE id = v_a;
  tot := tot + 1; b := r = '{"code":"SITE_SUSPENDU"}'::jsonb AND r2 = '{"code":"LICENCE_EXPIREE"}'::jsonb;
  IF b THEN nok := nok + 1; END IF; res := res || format('B5 site suspendu -> SITE_SUSPENDU, licence expiree -> LICENCE_EXPIREE : %s (%s / %s)%s', b, r, r2, E'\n');
  tot := tot + 1; b := (SELECT count(*) FROM public.t_mobile_consultations) = n1;
  IF b THEN nok := nok + 1; END IF; res := res || format('B6 aucun journal pendant les refus (B1-B5) : %s%s', b, E'\n');

  -- ---------- C. Recherche ----------
  nlogs := (SELECT count(*) FROM public.t_logs);
  SELECT md5(string_agg(t::text, '' ORDER BY t.sync_id)) INTO empreinte FROM public.t_cartes t WHERE t.sync_id LIKE 'zz24-%';
  n1 := (SELECT count(*) FROM public.t_mobile_consultations WHERE user_sync_id = 'zz24-u-ct');

  r := public.fn_mobile_localiser_carte(' zzkoffi ', 'jean', NULL);
  tot := tot + 1; b := r->>'code' = 'OK' AND r->>'mode' = 'NOM' AND (r->>'inversion')::boolean = false
        AND jsonb_array_length(r->'resultats') = 2
        AND r->'resultats'->0->>'sync_id' = 'zz24-k2'                 -- site de l'agent d'abord
        AND (r->'resultats'->0->>'site_est_celui_de_l_agent')::boolean
        AND r->'resultats'->1->>'sync_id' = 'zz24-k1'
        AND NOT (r->'resultats'->1->>'site_est_celui_de_l_agent')::boolean
        AND r->'resultats'->1->>'site_nom' = 'ZZTEST SITE 24B'
        AND r->'resultats'->1->>'centre_nom' = 'ZZTEST CENTRE 24B'
        AND r->'resultats'->1->>'rangement' = 'Z24B-01'
        AND (r->'resultats'->0->>'non_classee')::boolean
        AND r->'resultats'->1->>'contact_masque' = '********44';
  IF b THEN nok := nok + 1; END IF; res := res || format('C1 nom + prenoms (casse, espaces) : carte d''un AUTRE site trouvee, site de l''agent d''abord, localisation : %s (%s)%s', b, left(r::text, 200), E'\n');

  tot := tot + 1; b := (r->'resultats'->1->>'delivree')::boolean = false
        AND NOT (r->'resultats'->1 ? 'tel_retirant') AND NOT (r->'resultats'->1 ? 'nom_retirant')
        AND NOT (r->'resultats'->1 ? 'date_delivrance') AND NOT (r->'resultats'->1 ? 'agent_distributeur');
  IF b THEN nok := nok + 1; END IF; res := res || format('C2 carte en stock : aucune cle de retrait : %s%s', b, E'\n');

  r := public.fn_mobile_localiser_carte('ZZBEN', 'ZZAMOS', NULL);
  tot := tot + 1; b := r->>'code' = 'OK' AND (r->>'inversion')::boolean AND jsonb_array_length(r->'resultats') = 1
        AND r->'resultats'->0->>'sync_id' = 'zz24-inv';
  IF b THEN nok := nok + 1; END IF; res := res || format('C3 essai inverse (nom <-> prenoms) -> inversion true : %s%s', b, E'\n');

  r := public.fn_mobile_localiser_carte('ZZRETIRE', 'AWA', NULL);
  tot := tot + 1; b := r->>'code' = 'OK' AND jsonb_array_length(r->'resultats') = 1
        AND (r->'resultats'->0->>'delivree')::boolean
        AND r->'resultats'->0->>'tel_retirant' = '+225 05 55 55 55 55'
        AND r->'resultats'->0->>'nom_retirant' = 'ZZYAO KOFFI'
        AND r->'resultats'->0->>'relation_retirant' = 'FRERE'
        AND r->'resultats'->0->>'agent_distributeur' = 'zzagentb'
        AND r->'resultats'->0->>'centre_retrait' = 'ZZTEST CENTRE 24B'
        AND (r->'resultats'->0->>'date_delivrance')::timestamptz = '2026-11-20 10:15:00+00';
  IF b THEN nok := nok + 1; END IF; res := res || format('C4 carte retiree : donnees de retrait EN CLAIR (tel, nom, relation, agent, centre, date+heure) : %s (%s)%s', b, left(r::text, 300), E'\n');

  -- statuts DISTRIBUEE / RETIRE aussi consideres comme retires ; tel_retirant =
  -- COALESCE(num_retirant, contact_retirant)
  r  := public.fn_mobile_localiser_carte('ZZDISTRIB', 'BINTOU', NULL);
  r2 := public.fn_mobile_localiser_carte('ZZRETRAIT', 'AMI', NULL);
  tot := tot + 1; b := (r->'resultats'->0->>'delivree')::boolean AND (r2->'resultats'->0->>'delivree')::boolean
        AND r->'resultats'->0->>'tel_retirant' = '0102030405'
        AND r2->'resultats'->0->>'tel_retirant' = '0203040506'
        AND r2->'resultats'->0->>'nom_retirant' = 'ZZTIERS DEUX';
  IF b THEN nok := nok + 1; END IF; res := res || format('C5 DISTRIBUEE et RETIRE = carte retiree, tel_retirant = num_retirant sinon contact_retirant : %s%s', b, E'\n');

  -- telephone du titulaire, formats varies
  s := '';
  FOREACH e IN ARRAY ARRAY['0711223344', '07 11 22 33 44', '+225 07 11 22 33 44', '+2250711223344',
                           '00225 07-11-22-33-44', '225.07.11.22.33.44'] LOOP
    r := public.fn_mobile_localiser_carte(NULL, NULL, e);
    s := s || COALESCE(r->>'mode', r->>'code') || ':' || COALESCE(jsonb_array_length(r->'resultats'), -1) || ' ';
  END LOOP;
  tot := tot + 1; b := s = 'TELEPHONE:2 TELEPHONE:2 TELEPHONE:2 TELEPHONE:2 TELEPHONE:2 TELEPHONE:2 ';
  IF b THEN nok := nok + 1; END IF; res := res || format('C6 telephone 6 formats -> les 2 cartes (stocke avec et sans +225) : %s (%s)%s', b, s, E'\n');

  r  := public.fn_mobile_localiser_carte(NULL, NULL, '0506070809');            -- stocke « 00225 05 06 07 08 09 »
  r2 := public.fn_mobile_localiser_carte(NULL, NULL, '22 54 55 66');           -- ancien numero 8 chiffres
  tot := tot + 1; b := jsonb_array_length(r->'resultats') = 1 AND r->'resultats'->0->>'sync_id' = 'zz24-inv'
        AND jsonb_array_length(r2->'resultats') = 1 AND r2->'resultats'->0->>'sync_id' = 'zz24-old';
  IF b THEN nok := nok + 1; END IF; res := res || format('C7 contact stocke en 00225, ancien numero 8 chiffres (225 non retire) : %s%s', b, E'\n');

  r := public.fn_mobile_localiser_carte(NULL, NULL, '1122334');                -- fragment : egalite seulement
  tot := tot + 1; b := r->>'code' = 'PARAMETRES_INVALIDES';
  IF b THEN nok := nok + 1; END IF; res := res || format('C8 telephone 7 chiffres -> PARAMETRES_INVALIDES : %s (%s)%s', b, r, E'\n');

  r := public.fn_mobile_localiser_carte('ZZMASSE', 'ANNE', NULL);
  tot := tot + 1; b := r->>'code' = 'OK' AND jsonb_array_length(r->'resultats') = 20 AND (r->>'tronque')::boolean
        AND (r->>'nb_resultats')::int = 20
        AND (r->'resultats'->0->>'site_est_celui_de_l_agent')::boolean;
  IF b THEN nok := nok + 1; END IF; res := res || format('C9 25 homonymes -> 20 lignes, tronque true : %s%s', b, E'\n');

  tot := tot + 1; b := r::text NOT LIKE '%num_secu%' AND r::text NOT LIKE '%1900000000%'
        AND r::text NOT LIKE '%password%' AND r::text NOT LIKE '%doublon%' AND r::text NOT LIKE '%absence%';
  r := public.fn_mobile_localiser_carte('ZZRETIRE', 'AWA', NULL);
  b := b AND r::text NOT LIKE '%num_secu%' AND r::text NOT LIKE '%1900000000%';
  IF b THEN nok := nok + 1; END IF; res := res || format('C10 aucune cle num_secu / password / doublon / absence, aucun numero de secu : %s%s', b, E'\n');

  s := '';
  FOR r2 IN SELECT x FROM (VALUES
      (jsonb_build_object('n','Z','p','JEAN','t',NULL)),
      (jsonb_build_object('n','ZZKOFFI','p','J','t',NULL)),
      (jsonb_build_object('n','ZZKOFFI','p',NULL,'t',NULL)),
      (jsonb_build_object('n',NULL,'p',NULL,'t',NULL)),
      (jsonb_build_object('n','ZZKOFFI','p','JEAN','t','0711223344')),
      (jsonb_build_object('n',NULL,'p',NULL,'t','abc')),
      (jsonb_build_object('n',NULL,'p',NULL,'t','07112233441234'))) v(x) LOOP
    r := public.fn_mobile_localiser_carte(r2->>'n', r2->>'p', r2->>'t');
    s := s || (r->>'code') || ' ';
  END LOOP;
  tot := tot + 1; b := s = repeat('PARAMETRES_INVALIDES ', 7);
  IF b THEN nok := nok + 1; END IF; res := res || format('C11 saisies trop courtes / vides / deux modes / 11+ chiffres -> PARAMETRES_INVALIDES x7 : %s (%s)%s', b, s, E'\n');

  -- fiche
  r := public.fn_mobile_fiche_consultation('zz24-del');
  r2 := public.fn_mobile_fiche_consultation('zz24-inexistante');
  tot := tot + 1; b := r->>'code' = 'OK' AND r->'carte'->>'tel_retirant' = '+225 05 55 55 55 55'
        AND r->'carte'->>'sync_id' = 'zz24-del' AND r::text NOT LIKE '%num_secu%'
        AND r2 = '{"code":"INTROUVABLE"}'::jsonb;
  IF b THEN nok := nok + 1; END IF; res := res || format('C12 fiche : memes donnees que la liste ; sync_id inconnu -> INTROUVABLE : %s%s', b, E'\n');

  -- journal : 1 ligne par appel OK (C1 1, C3 1, C4 1, C5 2, C6 6, C7 2, C9 1, C10 1, C12 2 = 17),
  -- aucune pour PARAMETRES_INVALIDES (C8, C11)
  n2 := (SELECT count(*) FROM public.t_mobile_consultations WHERE user_sync_id = 'zz24-u-ct');
  tot := tot + 1; b := n2 - n1 = 17
        AND EXISTS (SELECT 1 FROM public.t_mobile_consultations WHERE user_sync_id = 'zz24-u-ct' AND action = 'RECHERCHE'
                     AND mode = 'NOM' AND terme = 'ZZKOFFI | JEAN' AND nb_resultats = 2 AND site_id = v_a AND login = 'zztest24_ct')
        AND EXISTS (SELECT 1 FROM public.t_mobile_consultations WHERE user_sync_id = 'zz24-u-ct' AND action = 'RECHERCHE'
                     AND mode = 'TELEPHONE' AND terme = '0711223344')
        AND EXISTS (SELECT 1 FROM public.t_mobile_consultations WHERE user_sync_id = 'zz24-u-ct' AND action = 'FICHE'
                     AND sync_id_carte = 'zz24-del' AND nb_resultats = 1)
        AND EXISTS (SELECT 1 FROM public.t_mobile_consultations WHERE user_sync_id = 'zz24-u-ct' AND action = 'FICHE'
                     AND sync_id_carte = 'zz24-inexistante' AND nb_resultats = 0);
  IF b THEN nok := nok + 1; END IF; res := res || format('C13 journal : une ligne par appel OK (17), aucune pour PARAMETRES_INVALIDES, contenu : %s (%s)%s', b, n2 - n1, E'\n');

  -- aucune ecriture t_cartes / t_logs (empreinte complete des cartes du jeu d'essai)
  SELECT md5(string_agg(t::text, '' ORDER BY t.sync_id)) INTO e FROM public.t_cartes t WHERE t.sync_id LIKE 'zz24-%';
  tot := tot + 1; b := (SELECT count(*) FROM public.t_logs) = nlogs AND empreinte IS NOT NULL AND e = empreinte;
  IF b THEN nok := nok + 1; END IF; res := res || format('C14 aucune ligne t_logs ajoutee, cartes strictement inchangees : %s%s', b, E'\n');

  -- ---------- D. Limite 60 recherches / 10 minutes (compte du site B) ----------
  INSERT INTO public.t_mobile_consultations (user_sync_id, login, site_id, action, mode, terme, nb_resultats, created_at)
  SELECT 'zz24-u-ct2', 'zztest24_ct2', v_b, 'RECHERCHE', 'NOM', 'X | Y', 0, now() - INTERVAL '1 minute'
    FROM generate_series(1, 59);
  INSERT INTO public.t_mobile_consultations (user_sync_id, login, site_id, action, mode, terme, nb_resultats, created_at)
  VALUES ('zz24-u-ct2', 'zztest24_ct2', v_b, 'RECHERCHE', 'NOM', 'ANCIENNE', 0, now() - INTERVAL '11 minutes');
  PERFORM set_config('request.jwt.claims', c_ct2, true);
  r  := public.fn_mobile_localiser_carte('ZZKOFFI', 'JEAN', NULL);        -- 60e : OK
  r2 := public.fn_mobile_localiser_carte('ZZKOFFI', 'JEAN', NULL);        -- 61e : refuse
  n3 := (SELECT count(*) FROM public.t_mobile_consultations WHERE user_sync_id = 'zz24-u-ct2');
  tot := tot + 1; b := r->>'code' = 'OK' AND r2->>'code' = 'TROP_DE_RECHERCHES'
        AND (r2->>'reessayer_apres_s')::int BETWEEN 1 AND 600 AND n3 = 61;
  IF b THEN nok := nok + 1; END IF; res := res || format('C15 60e recherche OK, 61e -> TROP_DE_RECHERCHES (+ delai), refus non journalise : %s (%s, %s)%s', b, r2, n3, E'\n');
  r := public.fn_mobile_fiche_consultation('zz24-k2');
  tot := tot + 1; b := r->>'code' = 'OK' AND NOT (r->'carte'->>'site_est_celui_de_l_agent')::boolean;
  IF b THEN nok := nok + 1; END IF; res := res || format('C16 fiche non soumise a la limite ; carte du site A vue depuis le site B : %s%s', b, E'\n');
  PERFORM set_config('request.jwt.claims', '', true);

  -- ---------- E. Droits et RLS (vrais roles SQL) ----------
  tot := tot + 1; b := has_function_privilege('authenticated', v_loc::oid, 'EXECUTE')
        AND has_function_privilege('authenticated','public.fn_mobile_fiche_consultation(text)','EXECUTE')
        AND NOT has_function_privilege('anon', v_loc::oid, 'EXECUTE')
        AND NOT has_function_privilege('anon','public.fn_mobile_fiche_consultation(text)','EXECUTE')
        AND NOT has_function_privilege('authenticated','public.fn_mobile_consultant()','EXECUTE')
        AND NOT has_function_privilege('anon','public.fn_mobile_consultant()','EXECUTE')
        AND NOT has_function_privilege('authenticated','public.fn_mobile_consult_tel(text)','EXECUTE')
        AND NOT has_function_privilege('authenticated','public.fn_mobile_consult_projection(bigint, bigint)','EXECUTE')
        AND NOT has_function_privilege('authenticated','public.fn_t_users_consultation_exclusif()','EXECUTE')
        AND (SELECT bool_and(p.prosecdef AND p.proconfig @> ARRAY['search_path=""']) FROM pg_proc p
              WHERE p.oid IN (v_loc::oid,
                              'public.fn_mobile_fiche_consultation(text)'::regprocedure,
                              'public.fn_mobile_consultant()'::regprocedure));
  IF b THEN nok := nok + 1; END IF; res := res || format('E1 droits : publiques = authenticated seul, aides fermees, SECURITY DEFINER + search_path vide : %s%s', b, E'\n');

  tot := tot + 1; b := NOT has_table_privilege('anon','public.t_mobile_consultations','SELECT')
        AND NOT has_table_privilege('authenticated','public.t_mobile_consultations','SELECT')
        AND NOT has_table_privilege('authenticated','public.t_mobile_consultations','INSERT')
        AND (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.t_mobile_consultations'::regclass)
        AND NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 't_mobile_consultations');
  IF b THEN nok := nok + 1; END IF; res := res || format('E2 journal : RLS active, aucune politique, aucun droit anon / authenticated : %s%s', b, E'\n');

  -- anon : aucune execution
  PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true);
  EXECUTE 'SET LOCAL ROLE anon';
  BEGIN r := public.fn_mobile_localiser_carte('ZZKOFFI', 'JEAN', NULL); s := 'execute'; EXCEPTION WHEN others THEN s := SQLSTATE; END;
  BEGIN r := public.fn_mobile_fiche_consultation('zz24-k1'); s := s || ' execute'; EXCEPTION WHEN others THEN s := s || ' ' || SQLSTATE; END;
  BEGIN PERFORM public.fn_mobile_consultant(); s := s || ' execute'; EXCEPTION WHEN others THEN s := s || ' ' || SQLSTATE; END;
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claims', '', true);
  tot := tot + 1; b := s = '42501 42501 42501';
  IF b THEN nok := nok + 1; END IF; res := res || format('E3 anon : liste, fiche, aide -> 42501 : %s (%s)%s', b, s, E'\n');

  -- authenticated (consultation) : fonctions OK ; aide interne refusee ; t_users invisible ;
  -- son propre mot de passe non modifiable ; journal illisible
  PERFORM set_config('request.jwt.claims', c_ct, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  BEGIN
    r := public.fn_mobile_localiser_carte('ZZKOFFI', 'JEAN', NULL);
    s := 'ok';
  EXCEPTION WHEN others THEN s := SQLSTATE; END;
  BEGIN PERFORM public.fn_mobile_consultant(); s := s || ' execute'; EXCEPTION WHEN others THEN s := s || ' ' || SQLSTATE; END;
  BEGIN
    n1 := (SELECT count(*) FROM public.t_users);
    UPDATE public.t_users SET password_hash = 'pirate' WHERE sync_id = 'zz24-u-ct';
    GET DIAGNOSTICS n2 = ROW_COUNT;
    s := s || ' lu:' || n1 || ' maj:' || n2;
  EXCEPTION WHEN others THEN s := s || ' t_users:' || SQLSTATE; END;
  BEGIN
    n3 := (SELECT count(*) FROM public.t_mobile_consultations);
    s := s || ' journal:lu';
  EXCEPTION WHEN others THEN s := s || ' journal:' || SQLSTATE; END;
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claims', '', true);
  v_hash := (SELECT password_hash FROM public.t_users WHERE sync_id = 'zz24-u-ct');
  tot := tot + 1; b := s = 'ok 42501 lu:0 maj:0 journal:42501' AND r->>'code' = 'OK' AND v_hash = 'hash-ct';
  IF b THEN nok := nok + 1; END IF; res := res || format('E4 authenticated consultation : fonctions OK, aide 42501, t_users 0 ligne lue / 0 modifiee (mot de passe intact), journal 42501 : %s (%s)%s', b, s, E'\n');

  -- ADMINISTRATEUR_SITE du site : peut changer le mot de passe du compte ; ADMIN_CENTRE : non
  PERFORM set_config('request.jwt.claims', c_as, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  BEGIN
    UPDATE public.t_users SET password_hash = 'hash-par-as' WHERE sync_id = 'zz24-u-ct';
    GET DIAGNOSTICS n1 = ROW_COUNT;
    s := 'as:' || n1;
  EXCEPTION WHEN others THEN s := 'as:' || SQLSTATE; END;
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claims', c_ac, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  BEGIN
    UPDATE public.t_users SET password_hash = 'hash-par-ac' WHERE sync_id = 'zz24-u-ct';
    GET DIAGNOSTICS n2 = ROW_COUNT;
    s := s || ' ac:' || n2;
  EXCEPTION WHEN others THEN s := s || ' ac:' || SQLSTATE; END;
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claims', '', true);
  v_hash := (SELECT password_hash FROM public.t_users WHERE sync_id = 'zz24-u-ct');
  tot := tot + 1; b := s = 'as:1 ac:42501' AND v_hash = 'hash-par-as';
  IF b THEN nok := nok + 1; END IF; res := res || format('E5 mot de passe du compte : ADMINISTRATEUR_SITE du site oui, ADMIN_CENTRE non (0016) : %s (%s)%s', b, s, E'\n');

  -- Creation par REST : ADMINISTRATEUR_SITE oui (0016 + 0024), ADMIN_CENTRE non
  UPDATE public.t_users SET statut_actif = 0 WHERE sync_id = 'zz24-u-ct';     -- libere la place active du site A
  PERFORM set_config('request.jwt.claims', c_as, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  BEGIN
    INSERT INTO public.t_users (login, password_hash, role, statut_actif, site_id, centre_id, sync_id)
    VALUES ('zztest24_ct6','x','AGENT_CONSULTATION_TERRAIN',1,v_a,NULL,'zz24-u-ct6');
    INSERT INTO public.t_user_roles (user_sync_id, role) VALUES ('zz24-u-ct6','AGENT_CONSULTATION_TERRAIN');
    s := 'as:cree';
  EXCEPTION WHEN others THEN s := 'as:' || SQLSTATE; END;
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claims', c_ac, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  BEGIN
    INSERT INTO public.t_users (login, password_hash, role, statut_actif, site_id, centre_id, sync_id)
    VALUES ('zztest24_ct7','x','AGENT_CONSULTATION_TERRAIN',0,v_a,NULL,'zz24-u-ct7');
    s := s || ' ac:cree';
  EXCEPTION WHEN others THEN s := s || ' ac:' || SQLSTATE; END;
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claims', '', true);
  tot := tot + 1; b := s = 'as:cree ac:42501';
  IF b THEN nok := nok + 1; END IF; res := res || format('E6 creation REST : ADMINISTRATEUR_SITE oui, ADMIN_CENTRE non : %s (%s)%s', b, s, E'\n');

  -- =====================================================================
  -- F. Anti-aspiration (3A) : prenoms 3 lettres, fiches / heure, quota du jour
  --    (compte du site C, journal vide au depart)
  -- =====================================================================
  PERFORM set_config('request.jwt.claims', c_ct8, true);
  r  := public.fn_mobile_localiser_carte('ZZKOFFI', 'JE', NULL);
  r2 := public.fn_mobile_localiser_carte('ZZKOFFI', 'JEA', NULL);
  tot := tot + 1; b := r = '{"code":"PARAMETRES_INVALIDES"}'::jsonb
        AND r2->>'code' = 'OK' AND (r2->>'nb_resultats')::int = 2;
  IF b THEN nok := nok + 1; END IF; res := res || format('F1 prenoms 2 lettres -> PARAMETRES_INVALIDES, 3 lettres -> OK (2 cartes) : %s (%s / %s)%s', b, r, r2->>'nb_resultats', E'\n');

  -- essai inverse : « vrai nom » dans prenoms + 2 lettres dans nom ne doit rien trouver
  r  := public.fn_mobile_localiser_carte('JE', 'ZZKOFFI', NULL);
  r2 := public.fn_mobile_localiser_carte('JEA', 'ZZKOFFI', NULL);
  tot := tot + 1; b := r->>'code' = 'OK' AND (r->>'nb_resultats')::int = 0 AND NOT (r->>'inversion')::boolean
        AND r2->>'code' = 'OK' AND (r2->>'nb_resultats')::int = 2 AND (r2->>'inversion')::boolean;
  IF b THEN nok := nok + 1; END IF; res := res || format('F2 essai inverse ferme si le nom saisi a 2 lettres (0 resultat), ouvert a 3 (inversion, 2 cartes) : %s (%s / %s)%s', b, r->>'nb_resultats', r2->>'nb_resultats', E'\n');

  -- fiches : 1 ancienne (61 min, hors fenetre) + 99 recentes -> la 100e passe, la 101e est refusee
  INSERT INTO public.t_mobile_consultations (user_sync_id, login, site_id, action, sync_id_carte, nb_resultats, created_at)
  VALUES ('zz24-u-ct8', 'zztest24_ct8', v_c, 'FICHE', 'ANCIENNE', 0, now() - INTERVAL '61 minutes');
  INSERT INTO public.t_mobile_consultations (user_sync_id, login, site_id, action, sync_id_carte, nb_resultats, created_at)
  SELECT 'zz24-u-ct8', 'zztest24_ct8', v_c, 'FICHE', 'zz24-k1', 1, now() - INTERVAL '30 minutes'
    FROM generate_series(1, 99);
  r  := public.fn_mobile_fiche_consultation('zz24-k1');                  -- 100e : OK
  r2 := public.fn_mobile_fiche_consultation('zz24-k1');                  -- 101e : refusee
  n3 := (SELECT count(*) FROM public.t_mobile_consultations WHERE user_sync_id = 'zz24-u-ct8' AND action = 'FICHE');
  tot := tot + 1; b := r->>'code' = 'OK' AND r2->>'code' = 'TROP_DE_FICHES'
        AND (r2->>'reessayer_apres_s')::int BETWEEN 1700 AND 1801 AND n3 = 101;
  IF b THEN nok := nok + 1; END IF; res := res || format('F3 100e fiche / heure OK, 101e -> TROP_DE_FICHES (~1800 s), refus non journalise, fiche de 61 min ignoree : %s (%s, %s)%s', b, r2, n3, E'\n');

  -- quota du jour : complete a 299 recherches aujourd'hui (a 00:00 Abidjan, donc hors fenetre 10 min)
  v_debut := date_trunc('day', now() AT TIME ZONE 'Africa/Abidjan') AT TIME ZONE 'Africa/Abidjan';
  IF now() < v_debut + INTERVAL '11 minutes' THEN
    tot := tot + 1;
    res := res || format('F4 NON JOUE : relancer le test apres 00:11 (Abidjan / UTC)%s', E'\n');
  ELSE
    n1 := (SELECT count(*) FROM public.t_mobile_consultations
            WHERE user_sync_id = 'zz24-u-ct8' AND action = 'RECHERCHE' AND created_at >= v_debut);
    INSERT INTO public.t_mobile_consultations (user_sync_id, login, site_id, action, mode, terme, nb_resultats, created_at)
    SELECT 'zz24-u-ct8', 'zztest24_ct8', v_c, 'RECHERCHE', 'NOM', 'X | YYY', 0, v_debut
      FROM generate_series(1, 299 - n1::int);
    -- veille : ne compte pas
    INSERT INTO public.t_mobile_consultations (user_sync_id, login, site_id, action, mode, terme, nb_resultats, created_at)
    SELECT 'zz24-u-ct8', 'zztest24_ct8', v_c, 'RECHERCHE', 'NOM', 'VEILLE', 0, v_debut - INTERVAL '1 minute'
      FROM generate_series(1, 5);
    r  := public.fn_mobile_localiser_carte('ZZKOFFI', 'JEAN', NULL);    -- 300e : OK
    r2 := public.fn_mobile_localiser_carte('ZZKOFFI', 'JEAN', NULL);    -- 301e : refusee
    n3 := (SELECT count(*) FROM public.t_mobile_consultations
            WHERE user_sync_id = 'zz24-u-ct8' AND action = 'RECHERCHE' AND created_at >= v_debut);
    tot := tot + 1; b := r->>'code' = 'OK' AND r2->>'code' = 'QUOTA_JOUR_ATTEINT'
          AND (r2->>'reessayer_apres_s')::int
              = GREATEST(1, ceil(extract(epoch FROM (v_debut + INTERVAL '1 day' - now())))::int)
          AND n3 = 300;
    IF b THEN nok := nok + 1; END IF; res := res || format('F4 300e recherche du jour OK, 301e -> QUOTA_JOUR_ATTEINT (delai = minuit Abidjan), veille ignoree, refus non journalise : %s (%s, %s)%s', b, r2, n3, E'\n');
  END IF;
  PERFORM set_config('request.jwt.claims', '', true);

  -- =====================================================================
  -- G. Blocage de connexion (2A) : fixe 15 min pour le compte de consultation
  --    actif, doublement inchange pour les autres, pas d'enumeration
  -- =====================================================================
  DELETE FROM public.t_login_attempts
   WHERE login_key IN (public.fn_login_key('zztest24_ct2'), public.fn_login_key('zztest24_op'),
                       public.fn_login_key('zztest24_inconnu'), public.fn_login_key('zztest24_ct'),
                       public.fn_login_key('zztest24_ct6'));
  s := ''; s2 := ''; s3 := '';
  FOR k IN 1..5 LOOP
    s  := s  || public.fn_login_check_and_record('zztest24_ct2', 'reserve')::text || ';';
    s2 := s2 || public.fn_login_check_and_record('ZZTEST24_OP ', 'reserve')::text || ';';   -- casse / espaces : meme cle
    s3 := s3 || public.fn_login_check_and_record('zztest24_inconnu', 'reserve')::text || ';';
  END LOOP;
  r  := public.fn_login_check_and_record('zztest24_ct2', 'reserve');
  r2 := public.fn_login_check_and_record('zztest24_op', 'reserve');
  r3 := public.fn_login_check_and_record('zztest24_inconnu', 'reserve');
  tot := tot + 1; b := s = s2 AND s2 = s3
        AND s LIKE '%"lock_on_failure": true, "retry_on_failure_s": 900%'
        AND r = r2 AND r2 = r3 AND r = '{"allowed": false, "retry_after_s": 900}'::jsonb;
  IF b THEN nok := nok + 1; END IF; res := res || format('G1 pas d''enumeration : 5 echecs + 1er blocage IDENTIQUES (consultation / autre role / login inconnu), 900 s : %s (%s)%s', b, r, E'\n');

  -- 2e cycle (blocage echu)
  UPDATE public.t_login_attempts SET bloque_jusqu_a = now() - INTERVAL '1 second'
   WHERE login_key IN (public.fn_login_key('zztest24_ct2'), public.fn_login_key('zztest24_op'),
                       public.fn_login_key('zztest24_inconnu'));
  FOR k IN 1..5 LOOP
    r  := public.fn_login_check_and_record('zztest24_ct2', 'reserve');
    r2 := public.fn_login_check_and_record('zztest24_op', 'reserve');
    r3 := public.fn_login_check_and_record('zztest24_inconnu', 'reserve');
  END LOOP;
  tot := tot + 1; b := (r->>'retry_on_failure_s')::int = 900
        AND (r2->>'retry_on_failure_s')::int = 1800 AND (r3->>'retry_on_failure_s')::int = 1800
        AND (SELECT bool_and(nb_blocages = 2) AND count(*) = 3 FROM public.t_login_attempts
              WHERE login_key IN (public.fn_login_key('zztest24_ct2'), public.fn_login_key('zztest24_op'),
                                  public.fn_login_key('zztest24_inconnu')));
  IF b THEN nok := nok + 1; END IF; res := res || format('G2 2e blocage : consultation 900 s (fixe), autre role 1800 s, login inconnu 1800 s, nb_blocages = 2 : %s (%s / %s / %s)%s', b, r->>'retry_on_failure_s', r2->>'retry_on_failure_s', r3->>'retry_on_failure_s', E'\n');

  -- 3e cycle
  UPDATE public.t_login_attempts SET bloque_jusqu_a = now() - INTERVAL '1 second'
   WHERE login_key IN (public.fn_login_key('zztest24_ct2'), public.fn_login_key('zztest24_op'));
  FOR k IN 1..5 LOOP
    r  := public.fn_login_check_and_record('zztest24_ct2', 'reserve');
    r2 := public.fn_login_check_and_record('zztest24_op', 'reserve');
  END LOOP;
  tot := tot + 1; b := (r->>'retry_on_failure_s')::int = 900 AND (r2->>'retry_on_failure_s')::int = 3600
        AND (SELECT bloque_jusqu_a = now() + INTERVAL '15 minutes' FROM public.t_login_attempts
              WHERE login_key = public.fn_login_key('zztest24_ct2'));
  IF b THEN nok := nok + 1; END IF; res := res || format('G3 3e blocage : consultation toujours 900 s, autre role 3600 s : %s%s', b, E'\n');

  -- compte de consultation INACTIF (zztest24_ct, desactive en E6) : regle normale
  FOR k IN 1..5 LOOP r := public.fn_login_check_and_record('zztest24_ct', 'reserve'); END LOOP;
  UPDATE public.t_login_attempts SET bloque_jusqu_a = now() - INTERVAL '1 second'
   WHERE login_key = public.fn_login_key('zztest24_ct');
  FOR k IN 1..5 LOOP r2 := public.fn_login_check_and_record('zztest24_ct', 'reserve'); END LOOP;
  tot := tot + 1; b := (r->>'retry_on_failure_s')::int = 900 AND (r2->>'retry_on_failure_s')::int = 1800;
  IF b THEN nok := nok + 1; END IF; res := res || format('G4 compte de consultation inactif : doublement normal (900 puis 1800 s) : %s%s', b, E'\n');

  -- =====================================================================
  -- H. Etat / deblocage par l'administrateur (zztest24_ct2, site B, bloque en G3)
  -- =====================================================================
  PERFORM set_config('request.jwt.claims', c_asb, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  BEGIN r := public.fn_consultation_etat_connexion(v_b); s := 'ok'; EXCEPTION WHEN others THEN s := SQLSTATE; END;
  EXECUTE 'RESET ROLE';
  tot := tot + 1; b := s = 'ok' AND r->>'code' = 'OK' AND (r->>'bloque')::boolean AND r->>'login' = 'zztest24_ct2'
        AND r->>'sync_id' = 'zz24-u-ct2' AND (r->>'reessayer_apres_s')::int BETWEEN 1 AND 900
        AND NOT (r->>'login_partage')::boolean AND (r->>'echecs')::int = 0;
  IF b THEN nok := nok + 1; END IF; res := res || format('H1 etat lu par l''ADMINISTRATEUR_SITE du site : bloque, delai, login : %s (%s %s)%s', b, s, r, E'\n');

  s := '';
  FOR r2 IN SELECT x FROM jsonb_array_elements(jsonb_build_array(
      jsonb_build_object('c', c_as,  'f', 'deb',  's', v_b),     -- AS d'un autre site
      jsonb_build_object('c', c_asx, 'f', 'deb',  's', v_b),     -- AS de A, jeton pretendant B
      jsonb_build_object('c', c_ac,  'f', 'deb',  's', v_a),     -- ADMIN_CENTRE de son propre site
      jsonb_build_object('c', c_ac,  'f', 'etat', 's', v_a),
      jsonb_build_object('c', c_ct2, 'f', 'deb',  's', v_b),     -- le compte de consultation lui-meme
      jsonb_build_object('c', c_op,  'f', 'deb',  's', v_a),
      jsonb_build_object('c', c_mix, 'f', 'etat', 's', v_a))) AS j(x) LOOP
    PERFORM set_config('request.jwt.claims', r2->>'c', true);
    EXECUTE 'SET LOCAL ROLE authenticated';
    BEGIN
      IF r2->>'f' = 'deb' THEN r := public.fn_consultation_debloquer((r2->>'s')::bigint);
      ELSE r := public.fn_consultation_etat_connexion((r2->>'s')::bigint); END IF;
      s := s || 'execute ';
    EXCEPTION WHEN others THEN s := s || SQLSTATE || ' '; END;
    EXECUTE 'RESET ROLE';
  END LOOP;
  PERFORM set_config('request.jwt.claims', '', true);
  tot := tot + 1; b := s = repeat('42501 ', 7)
        AND (SELECT bloque_jusqu_a > now() FROM public.t_login_attempts WHERE login_key = public.fn_login_key('zztest24_ct2'));
  IF b THEN nok := nok + 1; END IF; res := res || format('H2 refus 42501 : AS d''un autre site, jeton au site falsifie, ADMIN_CENTRE (2), consultation, operateur, jeton sans role admin ; toujours bloque : %s (%s)%s', b, s, E'\n');

  PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true);
  EXECUTE 'SET LOCAL ROLE anon';
  BEGIN r := public.fn_consultation_debloquer(v_b); s := 'execute'; EXCEPTION WHEN others THEN s := SQLSTATE; END;
  BEGIN r := public.fn_consultation_etat_connexion(v_b); s := s || ' execute'; EXCEPTION WHEN others THEN s := s || ' ' || SQLSTATE; END;
  BEGIN PERFORM public.fn_consultation_admin_autorise(v_b); s := s || ' execute'; EXCEPTION WHEN others THEN s := s || ' ' || SQLSTATE; END;
  BEGIN r := public.fn_login_check_and_record('zztest24_ct2', 'success'); s := s || ' execute'; EXCEPTION WHEN others THEN s := s || ' ' || SQLSTATE; END;
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claims', '', true);
  tot := tot + 1; b := s = '42501 42501 42501 42501';
  IF b THEN nok := nok + 1; END IF; res := res || format('H3 anon : deblocage, etat, aide, fn_login_check_and_record -> 42501 : %s (%s)%s', b, s, E'\n');

  PERFORM set_config('request.jwt.claims', c_asb, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  BEGIN
    r  := public.fn_consultation_debloquer(v_b);
    r2 := public.fn_consultation_etat_connexion(v_b);
    s := 'ok';
  EXCEPTION WHEN others THEN s := SQLSTATE; END;
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claims', '', true);
  r3 := public.fn_login_check_and_record('zztest24_ct2', 'reserve');
  tot := tot + 1; b := s = 'ok' AND r->>'code' = 'OK' AND (r->>'etait_bloque')::boolean AND r->>'sync_id' = 'zz24-u-ct2'
        AND r2->>'code' = 'OK' AND NOT (r2->>'bloque')::boolean AND (r2->>'echecs')::int = 0
        AND r3 = '{"allowed": true, "saturation": false, "retry_after_s": 0, "lock_on_failure": false, "retry_on_failure_s": 0}'::jsonb
        AND (SELECT nb_blocages = 0 AND nb_echecs = 1 FROM public.t_login_attempts WHERE login_key = public.fn_login_key('zztest24_ct2'));
  IF b THEN nok := nok + 1; END IF; res := res || format('H4 ADMINISTRATEUR_SITE du MEME site : deblocage OK, compteurs remis a zero, connexion de nouveau permise : %s (%s / %s)%s', b, r, r2, E'\n');

  FOR k IN 1..4 LOOP r := public.fn_login_check_and_record('zztest24_ct2', 'reserve'); END LOOP;   -- 5e echec : bloque
  PERFORM set_config('request.jwt.claims', c_sa, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  BEGIN r2 := public.fn_consultation_debloquer(v_b); s := 'ok'; EXCEPTION WHEN others THEN s := SQLSTATE; END;
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claims', '', true);
  tot := tot + 1; b := (r->>'lock_on_failure')::boolean AND s = 'ok' AND r2->>'code' = 'OK' AND (r2->>'etait_bloque')::boolean
        AND NOT EXISTS (SELECT 1 FROM public.t_login_attempts WHERE login_key = public.fn_login_key('zztest24_ct2'));
  IF b THEN nok := nok + 1; END IF; res := res || format('H5 SUPER ADMIN : deblocage OK (autre site que le sien) : %s (%s %s)%s', b, s, r2, E'\n');

  UPDATE public.t_users SET statut_actif = 0 WHERE sync_id = 'zz24-u-asb';
  PERFORM set_config('request.jwt.claims', c_asb, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  BEGIN r := public.fn_consultation_debloquer(v_b); s := 'execute'; EXCEPTION WHEN others THEN s := SQLSTATE; END;
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claims', '', true);
  UPDATE public.t_users SET statut_actif = 1 WHERE sync_id = 'zz24-u-asb';
  tot := tot + 1; b := s = '42501';
  IF b THEN nok := nok + 1; END IF; res := res || format('H6 ADMINISTRATEUR_SITE desactive en base (jeton encore valide) -> 42501 : %s (%s)%s', b, s, E'\n');

  PERFORM set_config('request.jwt.claims', c_sa, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  BEGIN r := public.fn_consultation_debloquer(v_d); r2 := public.fn_consultation_etat_connexion(v_d); s := 'ok'; EXCEPTION WHEN others THEN s := SQLSTATE; END;
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claims', '', true);
  tot := tot + 1; b := s = 'ok' AND r = '{"code":"AUCUN_COMPTE"}'::jsonb AND r2 = '{"code":"AUCUN_COMPTE"}'::jsonb;
  IF b THEN nok := nok + 1; END IF; res := res || format('H7 site sans compte de consultation -> AUCUN_COMPTE : %s (%s)%s', b, s, E'\n');

  -- collision de casse : un operateur porte « ZZTEST24_CT6 » (compte de consultation actif du site A : zztest24_ct6)
  INSERT INTO public.t_users (login, password_hash, role, statut_actif, site_id, centre_id, sync_id)
  VALUES ('ZZTEST24_CT6','x','OPERATEUR_SAISIE',1,v_a,v_ca,'zz24-u-col');
  FOR k IN 1..5 LOOP r := public.fn_login_check_and_record('zztest24_ct6', 'reserve'); END LOOP;
  UPDATE public.t_login_attempts SET bloque_jusqu_a = now() - INTERVAL '1 second'
   WHERE login_key = public.fn_login_key('zztest24_ct6');
  FOR k IN 1..5 LOOP r := public.fn_login_check_and_record('zztest24_ct6', 'reserve'); END LOOP;
  PERFORM set_config('request.jwt.claims', c_as, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  BEGIN r2 := public.fn_consultation_debloquer(v_a); r3 := public.fn_consultation_etat_connexion(v_a); s := 'ok'; EXCEPTION WHEN others THEN s := SQLSTATE; END;
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claims', '', true);
  tot := tot + 1; b := (r->>'retry_on_failure_s')::int = 1800 AND s = 'ok' AND r2 = '{"code":"LOGIN_PARTAGE"}'::jsonb
        AND (r3->>'login_partage')::boolean AND (r3->>'bloque')::boolean
        AND EXISTS (SELECT 1 FROM public.t_login_attempts WHERE login_key = public.fn_login_key('zztest24_ct6'));
  IF b THEN nok := nok + 1; END IF; res := res || format('H8 login partage par casse avec un autre role : doublement normal (1800 s), deblocage AS refuse (LOGIN_PARTAGE), rien efface : %s (%s %s)%s', b, s, r2, E'\n');

  tot := tot + 1; b := has_function_privilege('authenticated','public.fn_consultation_debloquer(bigint)','EXECUTE')
        AND has_function_privilege('authenticated','public.fn_consultation_etat_connexion(bigint)','EXECUTE')
        AND has_function_privilege('service_role','public.fn_consultation_debloquer(bigint)','EXECUTE')
        AND NOT has_function_privilege('anon','public.fn_consultation_debloquer(bigint)','EXECUTE')
        AND NOT has_function_privilege('anon','public.fn_consultation_etat_connexion(bigint)','EXECUTE')
        AND NOT has_function_privilege('authenticated','public.fn_consultation_admin_autorise(bigint)','EXECUTE')
        AND NOT has_function_privilege('anon','public.fn_consultation_admin_autorise(bigint)','EXECUTE')
        AND NOT has_function_privilege('authenticated','public.fn_login_check_and_record(text, text)','EXECUTE')
        AND NOT has_function_privilege('anon','public.fn_login_check_and_record(text, text)','EXECUTE')
        AND has_function_privilege('service_role','public.fn_login_check_and_record(text, text)','EXECUTE')
        AND (SELECT bool_and(p.prosecdef AND p.proconfig @> ARRAY['search_path=""']) FROM pg_proc p
              WHERE p.oid IN ('public.fn_consultation_debloquer(bigint)'::regprocedure,
                              'public.fn_consultation_etat_connexion(bigint)'::regprocedure,
                              'public.fn_consultation_admin_autorise(bigint)'::regprocedure,
                              'public.fn_login_check_and_record(text, text)'::regprocedure));
  IF b THEN nok := nok + 1; END IF; res := res || format('H9 droits : etat / deblocage = authenticated + service_role, jamais anon ; aide fermee ; fn_login_check_and_record service_role seul ; SECURITY DEFINER + search_path vide : %s%s', b, E'\n');

  -- =====================================================================
  -- I. P2-9 : upsert anon partiel ON CONFLICT (sync_id), comme le poste
  --    (src/main/sync/upstream.ts:231-234 ; payloads de users.queries.ts)
  -- =====================================================================
  PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true);
  EXECUTE 'SET LOCAL ROLE anon';
  BEGIN
    -- desactivation du compte de consultation (payload : sync_id, login, hash, role, site_id, centre_id NULL, statut_actif)
    INSERT INTO public.t_users (sync_id, login, password_hash, role, site_id, centre_id, statut_actif, updated_at)
    VALUES ('zz24-u-ct2', 'zztest24_ct2', 'hash-ct2', 'AGENT_CONSULTATION_TERRAIN', v_b, NULL, 0, now())
    ON CONFLICT (sync_id) DO UPDATE SET login = EXCLUDED.login, password_hash = EXCLUDED.password_hash,
      role = EXCLUDED.role, site_id = EXCLUDED.site_id, centre_id = EXCLUDED.centre_id,
      statut_actif = EXCLUDED.statut_actif, updated_at = EXCLUDED.updated_at;
    s := 'desactive';
  EXCEPTION WHEN others THEN s := 'desactivation:' || SQLSTATE; END;
  BEGIN
    -- reinitialisation du mot de passe (payload sans statut_actif)
    INSERT INTO public.t_users (sync_id, login, password_hash, role, site_id, centre_id, updated_at)
    VALUES ('zz24-u-ct2', 'zztest24_ct2', 'hash-reset', 'AGENT_CONSULTATION_TERRAIN', v_b, NULL, now())
    ON CONFLICT (sync_id) DO UPDATE SET login = EXCLUDED.login, password_hash = EXCLUDED.password_hash,
      role = EXCLUDED.role, site_id = EXCLUDED.site_id, centre_id = EXCLUDED.centre_id,
      updated_at = EXCLUDED.updated_at;
    s := s || ' reinitialise';
  EXCEPTION WHEN others THEN s := s || ' reinitialisation:' || SQLSTATE; END;
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claims', '', true);
  tot := tot + 1; b := s = 'desactive reinitialise'
        AND (SELECT statut_actif = 0 AND password_hash = 'hash-reset' AND site_id = v_b AND centre_id IS NULL
                    AND role = 'AGENT_CONSULTATION_TERRAIN'
               FROM public.t_users WHERE sync_id = 'zz24-u-ct2');
  IF b THEN nok := nok + 1; END IF; res := res || format('I1 upsert anon ON CONFLICT (sync_id) du compte de consultation : desactivation et reinitialisation acceptees : %s (%s)%s', b, s, E'\n');

  PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true);
  EXECUTE 'SET LOCAL ROLE anon';
  BEGIN
    -- autre role : payload sans site_id / centre_id (consultationPayloadScope vide)
    INSERT INTO public.t_users (sync_id, login, password_hash, role, updated_at)
    VALUES ('zz24-u-op', 'zztest24_op', 'hash-op-reset', 'OPERATEUR_VERIFICATION', now())
    ON CONFLICT (sync_id) DO UPDATE SET login = EXCLUDED.login, password_hash = EXCLUDED.password_hash,
      role = EXCLUDED.role, updated_at = EXCLUDED.updated_at;
    s := 'reinitialise';
  EXCEPTION WHEN others THEN s := SQLSTATE || ' ' || SQLERRM; END;
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claims', '', true);
  tot := tot + 1; b := s = 'reinitialise'
        AND (SELECT password_hash = 'hash-op-reset' AND site_id = v_a AND centre_id = v_ca AND statut_actif = 1
               FROM public.t_users WHERE sync_id = 'zz24-u-op');
  IF b THEN nok := nok + 1; END IF; res := res || format('I2 upsert anon d''un compte d''un autre role (sans site_id) : accepte, site / centre intacts, declencheur sans effet : %s (%s)%s', b, s, E'\n');

  RAISE EXCEPTION E'BILAN 0024 : %/% cas OK\n%', nok, tot, res;
END
$t$;
