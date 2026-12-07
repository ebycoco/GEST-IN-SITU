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
-- ============================================================
DO $t$
DECLARE
  v_a BIGINT; v_b BIGINT; v_ca BIGINT; v_cb BIGINT;
  r JSONB; r2 JSONB; e TEXT; s TEXT; res TEXT := ''; nok INT := 0; tot INT := 0; b BOOLEAN;
  c_ct TEXT; c_ct2 TEXT; c_op TEXT; c_as TEXT; c_ac TEXT; c_mix TEXT;
  n1 BIGINT; n2 BIGINT; n3 BIGINT; nlogs BIGINT; empreinte TEXT; k INT;
  v_hash TEXT;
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
  tot := tot + 1; b := has_function_privilege('authenticated','public.fn_mobile_localiser_carte(text, text, text)','EXECUTE')
        AND has_function_privilege('authenticated','public.fn_mobile_fiche_consultation(text)','EXECUTE')
        AND NOT has_function_privilege('anon','public.fn_mobile_localiser_carte(text, text, text)','EXECUTE')
        AND NOT has_function_privilege('anon','public.fn_mobile_fiche_consultation(text)','EXECUTE')
        AND NOT has_function_privilege('authenticated','public.fn_mobile_consultant()','EXECUTE')
        AND NOT has_function_privilege('anon','public.fn_mobile_consultant()','EXECUTE')
        AND NOT has_function_privilege('authenticated','public.fn_mobile_consult_tel(text)','EXECUTE')
        AND NOT has_function_privilege('authenticated','public.fn_mobile_consult_projection(bigint, bigint)','EXECUTE')
        AND NOT has_function_privilege('authenticated','public.fn_t_users_consultation_exclusif()','EXECUTE')
        AND (SELECT bool_and(p.prosecdef AND p.proconfig @> ARRAY['search_path=""']) FROM pg_proc p
              WHERE p.oid IN ('public.fn_mobile_localiser_carte(text, text, text)'::regprocedure,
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

  RAISE EXCEPTION E'BILAN 0024 : %/% cas OK\n%', nok, tot, res;
END
$t$;
