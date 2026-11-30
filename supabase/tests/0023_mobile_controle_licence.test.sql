-- ============================================================
-- Test de supabase/migrations/0023_mobile_controle_licence.sql
-- DEV UNIQUEMENT (ajadkziqaskadlzboeqo), apres 0020 + 0022 + 0023. Tout
-- s'execute dans un bloc DO qui se termine par RAISE EXCEPTION : annulation
-- complete, aucune ligne ne reste ; le message d'erreur contient le bilan
-- « ok/total ».
-- Regle A1 jouee a dates FIXES sur l'aide fn_mobile_controle_site (parametre
-- p_maintenant). Bout en bout (3 fonctions du telephone, now() reel) :
-- echeances fixes tres passees (2020) ou tres futures (2099), plus « dernier
-- jour utilisable = aujourd'hui UTC ».
-- NE JAMAIS EXECUTER EN PROD.
-- ============================================================
DO $t$
DECLARE
  v_sa BIGINT; v_c1 BIGINT;
  r JSONB; e TEXT; res TEXT := ''; nok INT := 0; tot INT := 0; b BOOLEAN;
  c_op TEXT; c_sa TEXT; n_logs INT;
  v_req UUID := gen_random_uuid();
  j JSONB := '{"is_active":1,"is_permanent":false,"expiry_date":"2026-06-15T00:00:00+00:00"}'::jsonb;
BEGIN
  -- ---------- A. Aide seule, dates fixes ----------
  tot := tot + 1; e := public.fn_mobile_controle_site(j, '2026-06-10 12:00:00+00');
  b := e = 'OK'; IF b THEN nok := nok + 1; END IF; res := res || format('A1 licence valide (5 jours avant) -> OK : %s (%s)%s', b, e, E'\n');
  tot := tot + 1; e := public.fn_mobile_controle_site(j, '2026-06-15 23:59:59.999+00');
  b := e = 'OK'; IF b THEN nok := nok + 1; END IF; res := res || format('A2 dernier jour utilisable 23:59:59.999 UTC -> OK : %s (%s)%s', b, e, E'\n');
  tot := tot + 1; e := public.fn_mobile_controle_site(j, '2026-06-16 00:00:00+00');
  b := e = 'LICENCE_EXPIREE'; IF b THEN nok := nok + 1; END IF; res := res || format('A3 lendemain 00:00 UTC -> LICENCE_EXPIREE : %s (%s)%s', b, e, E'\n');
  tot := tot + 1; e := public.fn_mobile_controle_site(j || '{"expiry_date":"2026-06-15"}', '2026-06-16 00:00:00+00');
  b := e = 'LICENCE_EXPIREE'; IF b THEN nok := nok + 1; END IF; res := res || format('A4 date AAAA-MM-JJ, lendemain -> LICENCE_EXPIREE : %s (%s)%s', b, e, E'\n');
  -- horodatage 2026-06-15 22:00 -02:00 = 2026-06-16 00:00 UTC : dernier jour = 16 juin
  tot := tot + 1; e := public.fn_mobile_controle_site(j || '{"expiry_date":"2026-06-15T22:00:00-02:00"}', '2026-06-16 12:00:00+00');
  b := e = 'OK'; IF b THEN nok := nok + 1; END IF; res := res || format('A5 horodatage ramene au jour UTC -> OK : %s (%s)%s', b, e, E'\n');
  tot := tot + 1; e := public.fn_mobile_controle_site(j || '{"is_permanent":true}', '2030-01-01 00:00:00+00');
  b := e = 'OK'; IF b THEN nok := nok + 1; END IF; res := res || format('A6 is_permanent true, date passee -> OK : %s (%s)%s', b, e, E'\n');
  tot := tot + 1; e := public.fn_mobile_controle_site(j || '{"is_permanent":"1"}', '2030-01-01 00:00:00+00');
  b := e = 'OK'; IF b THEN nok := nok + 1; END IF; res := res || format('A7 is_permanent texte 1 -> OK : %s (%s)%s', b, e, E'\n');
  tot := tot + 1; e := public.fn_mobile_controle_site(j || '{"expiry_date":null}', '2030-01-01 00:00:00+00');
  b := e = 'OK'; IF b THEN nok := nok + 1; END IF; res := res || format('A8 date nulle -> OK : %s (%s)%s', b, e, E'\n');
  tot := tot + 1; e := public.fn_mobile_controle_site(j || '{"expiry_date":"n importe quoi"}', '2030-01-01 00:00:00+00');
  b := e = 'OK'; IF b THEN nok := nok + 1; END IF; res := res || format('A9 date illisible -> OK (pas de blocage) : %s (%s)%s', b, e, E'\n');
  tot := tot + 1; e := public.fn_mobile_controle_site(j || '{"is_active":0}', '2026-06-10 00:00:00+00');
  b := e = 'SITE_SUSPENDU'; IF b THEN nok := nok + 1; END IF; res := res || format('A10 is_active 0 -> SITE_SUSPENDU : %s (%s)%s', b, e, E'\n');
  tot := tot + 1; e := public.fn_mobile_controle_site(j || '{"is_active":null}', '2026-06-10 00:00:00+00');
  b := e = 'SITE_SUSPENDU'; IF b THEN nok := nok + 1; END IF; res := res || format('A11 is_active NULL -> SITE_SUSPENDU : %s (%s)%s', b, e, E'\n');
  tot := tot + 1; e := public.fn_mobile_controle_site(j || '{"is_active":true}', '2026-06-10 00:00:00+00');
  b := e = 'OK'; IF b THEN nok := nok + 1; END IF; res := res || format('A12 is_active booleen true -> OK : %s (%s)%s', b, e, E'\n');
  tot := tot + 1; e := public.fn_mobile_controle_site(j || '{"is_active":0,"is_permanent":true}', '2026-06-10 00:00:00+00');
  b := e = 'SITE_SUSPENDU'; IF b THEN nok := nok + 1; END IF; res := res || format('A13 suspendu meme permanent -> SITE_SUSPENDU : %s (%s)%s', b, e, E'\n');
  tot := tot + 1; e := public.fn_mobile_controle_site(NULL, '2026-06-10 00:00:00+00');
  b := e = 'SITE_SUSPENDU'; IF b THEN nok := nok + 1; END IF; res := res || format('A14 site absent -> SITE_SUSPENDU : %s (%s)%s', b, e, E'\n');

  -- ---------- B. Bout en bout ----------
  INSERT INTO public.t_sites (nom, code, sync_id, is_active, is_permanent, expiry_date)
  VALUES ('ZZTEST SITE 23','ZZ23','zz23-sa',1,false,'2099-12-31 00:00:00+00') RETURNING id INTO v_sa;
  INSERT INTO public.t_centres (site_id, nom, numero, prefixe_rangement, sync_id)
  VALUES (v_sa,'ZZTEST CENTRE 23',1,'Z23-','zz23-c1') RETURNING id INTO v_c1;
  INSERT INTO public.t_users (login, password_hash, role, statut_actif, site_id, centre_id, sync_id) VALUES
    ('zztest23_op','x','OPERATEUR_VERIFICATION',1,v_sa,v_c1,'zz23-u-op'),
    ('zztest23_sa','x','SUPER ADMIN',1,v_sa,v_c1,'zz23-u-sa');
  INSERT INTO public.t_user_roles (user_sync_id, role) VALUES ('zz23-u-sa','OPERATEUR_VERIFICATION');
  INSERT INTO public.t_cartes (sync_id, noms, prenoms, date_naissance, contact, rangement, statut, statut_physique, id_site, id_centre)
  VALUES ('zz23-carte','ZZLIC','PAUL','1990-01-01','+225 07 00 00 00 01','Z23-01','EN STOCK','OK',v_sa,v_c1);

  c_op := jsonb_build_object('role','authenticated','gis_v',1,'gis_sync_id','zz23-u-op','gis_site_id',v_sa,'gis_centre_id',v_c1,'gis_roles',jsonb_build_array('OPERATEUR_VERIFICATION'))::text;
  c_sa := jsonb_build_object('role','authenticated','gis_v',1,'gis_sync_id','zz23-u-sa','gis_site_id',v_sa,'gis_centre_id',v_c1,'gis_roles',jsonb_build_array('OPERATEUR_VERIFICATION','SUPER ADMIN'))::text;
  PERFORM set_config('request.jwt.claims', c_op, true);

  -- B1 : licence valide (2099) : les 3 fonctions repondent OK
  r := public.fn_mobile_rechercher_cartes('ZZLIC PAUL', '1990-01-01', NULL);
  tot := tot + 1; b := r->>'code' = 'OK' AND jsonb_array_length(r->'resultats') = 1;
  IF b THEN nok := nok + 1; END IF; res := res || format('B1 recherche, licence valide -> OK (1 resultat) : %s%s', b, E'\n');
  r := public.fn_mobile_mes_stats();
  tot := tot + 1; b := r->>'code' = 'OK';
  IF b THEN nok := nok + 1; END IF; res := res || format('B2 vue d''ensemble, licence valide -> OK : %s%s', b, E'\n');

  -- B3 : dernier jour utilisable = aujourd'hui (UTC) : OK
  UPDATE public.t_sites SET expiry_date = date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' WHERE id = v_sa;
  r := public.fn_mobile_mes_stats();
  tot := tot + 1; b := r->>'code' = 'OK';
  IF b THEN nok := nok + 1; END IF; res := res || format('B3 echeance = aujourd''hui UTC -> OK : %s (%s)%s', b, r->>'code', E'\n');

  -- B4 : licence expiree (2020-01-01) : les 3 fonctions refusent, rien n'est ecrit
  UPDATE public.t_sites SET expiry_date = '2020-01-01 00:00:00+00' WHERE id = v_sa;
  SELECT count(*) INTO n_logs FROM public.t_logs WHERE login_user = 'zztest23_op';
  r := public.fn_mobile_rechercher_cartes('ZZLIC PAUL', '1990-01-01', NULL);
  tot := tot + 1; b := r = '{"code":"LICENCE_EXPIREE"}'::jsonb;
  IF b THEN nok := nok + 1; END IF; res := res || format('B4 recherche, licence expiree -> LICENCE_EXPIREE seul : %s (%s)%s', b, r, E'\n');
  r := public.fn_mobile_delivrer_carte('zz23-carte', 'ASSURE', 'ZZLIC PAUL', '', '', v_req);
  tot := tot + 1; b := r = '{"code":"LICENCE_EXPIREE"}'::jsonb
        AND (SELECT statut FROM public.t_cartes WHERE sync_id = 'zz23-carte') = 'EN STOCK';
  IF b THEN nok := nok + 1; END IF; res := res || format('B5 remise, licence expiree -> LICENCE_EXPIREE, carte EN STOCK : %s (%s)%s', b, r, E'\n');
  r := public.fn_mobile_mes_stats();
  tot := tot + 1; b := r = '{"code":"LICENCE_EXPIREE"}'::jsonb;
  IF b THEN nok := nok + 1; END IF; res := res || format('B6 vue d''ensemble, licence expiree -> LICENCE_EXPIREE : %s (%s)%s', b, r, E'\n');
  tot := tot + 1; b := (SELECT count(*) FROM public.t_logs WHERE login_user = 'zztest23_op') = n_logs;
  IF b THEN nok := nok + 1; END IF; res := res || format('B7 aucun journal t_logs ecrit pendant les refus : %s%s', b, E'\n');

  -- B8 : permanent, date passee : OK
  UPDATE public.t_sites SET is_permanent = true WHERE id = v_sa;
  r := public.fn_mobile_rechercher_cartes('ZZLIC PAUL', '1990-01-01', NULL);
  tot := tot + 1; b := r->>'code' = 'OK';
  IF b THEN nok := nok + 1; END IF; res := res || format('B8 is_permanent, date 2020 -> OK : %s%s', b, E'\n');

  -- B9 : date nulle : OK
  UPDATE public.t_sites SET is_permanent = false, expiry_date = NULL WHERE id = v_sa;
  r := public.fn_mobile_mes_stats();
  tot := tot + 1; b := r->>'code' = 'OK';
  IF b THEN nok := nok + 1; END IF; res := res || format('B9 date nulle -> OK : %s%s', b, E'\n');

  -- B10-B12 : site suspendu : les 3 fonctions refusent
  UPDATE public.t_sites SET is_active = 0, expiry_date = '2099-12-31 00:00:00+00' WHERE id = v_sa;
  r := public.fn_mobile_rechercher_cartes(NULL, NULL, '0700000001');
  tot := tot + 1; b := r = '{"code":"SITE_SUSPENDU"}'::jsonb;
  IF b THEN nok := nok + 1; END IF; res := res || format('B10 recherche, site inactif -> SITE_SUSPENDU : %s (%s)%s', b, r, E'\n');
  r := public.fn_mobile_delivrer_carte('zz23-carte', 'ASSURE', 'ZZLIC PAUL', '', '', v_req);
  tot := tot + 1; b := r = '{"code":"SITE_SUSPENDU"}'::jsonb
        AND (SELECT statut FROM public.t_cartes WHERE sync_id = 'zz23-carte') = 'EN STOCK';
  IF b THEN nok := nok + 1; END IF; res := res || format('B11 remise, site inactif -> SITE_SUSPENDU, carte EN STOCK : %s (%s)%s', b, r, E'\n');
  r := public.fn_mobile_mes_stats();
  tot := tot + 1; b := r = '{"code":"SITE_SUSPENDU"}'::jsonb;
  IF b THEN nok := nok + 1; END IF; res := res || format('B12 vue d''ensemble, site inactif -> SITE_SUSPENDU : %s (%s)%s', b, r, E'\n');

  -- B13 : SUPER ADMIN principal (avec OPERATEUR_VERIFICATION secondaire) : dispense, comme le hook
  PERFORM set_config('request.jwt.claims', c_sa, true);
  r := public.fn_mobile_mes_stats();
  tot := tot + 1; b := r->>'code' = 'OK';
  IF b THEN nok := nok + 1; END IF; res := res || format('B13 SUPER ADMIN principal, site inactif -> OK (dispense) : %s (%s)%s', b, r->>'code', E'\n');

  -- B14 : priorite COMPTE_INACTIF sur le site suspendu (ordre des refus)
  PERFORM set_config('request.jwt.claims', c_op, true);
  UPDATE public.t_users SET statut_actif = 0 WHERE sync_id = 'zz23-u-op';
  r := public.fn_mobile_mes_stats();
  tot := tot + 1; b := r = '{"code":"COMPTE_INACTIF"}'::jsonb;
  IF b THEN nok := nok + 1; END IF; res := res || format('B14 compte inactif + site inactif -> COMPTE_INACTIF : %s%s', b, E'\n');

  -- B15 : la remise, une fois le site reactive, fonctionne (pas d'effet de bord)
  UPDATE public.t_users SET statut_actif = 1 WHERE sync_id = 'zz23-u-op';
  UPDATE public.t_sites SET is_active = 1 WHERE id = v_sa;
  r := public.fn_mobile_delivrer_carte('zz23-carte', 'ASSURE', 'ZZLIC PAUL', '', '', v_req);
  tot := tot + 1; b := r->>'code' = 'OK' AND (r->>'reessai')::boolean = false;
  IF b THEN nok := nok + 1; END IF; res := res || format('B15 site reactive -> remise OK : %s (%s)%s', b, r->>'code', E'\n');

  -- ---------- C. Droits ----------
  tot := tot + 1; b := NOT has_function_privilege('anon','public.fn_mobile_controle_site(jsonb, timestamptz)','EXECUTE')
        AND NOT has_function_privilege('authenticated','public.fn_mobile_controle_site(jsonb, timestamptz)','EXECUTE')
        AND NOT has_function_privilege('anon','public.fn_mobile_operateur()','EXECUTE')
        AND NOT has_function_privilege('authenticated','public.fn_mobile_operateur()','EXECUTE')
        AND (SELECT NOT p.prosecdef AND p.provolatile = 's' AND p.proconfig @> ARRAY['search_path=""'] FROM pg_proc p WHERE p.oid = 'public.fn_mobile_controle_site(jsonb, timestamptz)'::regprocedure)
        AND (SELECT p.prosecdef AND p.provolatile = 's' AND p.proconfig @> ARRAY['search_path=""'] FROM pg_proc p WHERE p.oid = 'public.fn_mobile_operateur()'::regprocedure);
  IF b THEN nok := nok + 1; END IF; res := res || format('C1 aides internes : ni anon ni authenticated, search_path vide : %s%s', b, E'\n');
  tot := tot + 1; b := has_function_privilege('authenticated','public.fn_mobile_rechercher_cartes(text, date, text)','EXECUTE')
        AND has_function_privilege('authenticated','public.fn_mobile_delivrer_carte(text, text, text, text, text, uuid)','EXECUTE')
        AND has_function_privilege('authenticated','public.fn_mobile_mes_stats()','EXECUTE')
        AND NOT has_function_privilege('anon','public.fn_mobile_rechercher_cartes(text, date, text)','EXECUTE')
        AND NOT has_function_privilege('anon','public.fn_mobile_delivrer_carte(text, text, text, text, text, uuid)','EXECUTE')
        AND NOT has_function_privilege('anon','public.fn_mobile_mes_stats()','EXECUTE');
  IF b THEN nok := nok + 1; END IF; res := res || format('C2 3 fonctions : authenticated oui, anon non : %s%s', b, E'\n');

  RAISE EXCEPTION E'BILAN 0023 : %/% cas OK\n%', nok, tot, res;
END
$t$;
