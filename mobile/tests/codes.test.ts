import { describe, expect, it } from 'vitest';
// Lecture de la migration elle-meme (?raw de Vite) : le test echoue si 0020 gagne un code
// que l'ecran ne sait pas afficher.
import sql0020 from '../../supabase/migrations/0020_fonctions_mobile_verification.sql?raw';
import sql0023 from '../../supabase/migrations/0023_mobile_controle_licence.sql?raw';
import { parseRecherche } from '../src/lib/cards';
import { CODES_RETRAIT, issueGisLogin, messageConnexion, messageFinSession, messageRetrait, refusCorrigeable } from '../src/lib/codes';
import { parseStats } from '../src/lib/stats';

const sql = sql0020 + '\n' + sql0023;

describe('codes de retour de fn_mobile_delivrer_carte', () => {
  it('chaque code a un texte propre (pas le texte « inattendu »)', () => {
    const inconnu = messageRetrait('CODE_QUI_N_EXISTE_PAS');
    for (const c of CODES_RETRAIT) {
      expect(messageRetrait(c).titre, c).not.toBe(inconnu.titre);
    }
  });

  it('couvre TOUS les codes presents dans les migrations 0020 et 0023', () => {
    const codes = new Set<string>();
    for (const m of sql.matchAll(/'code',\s*'([A-Z_]+)'/g)) codes.add(m[1] as string);
    // 0023 : codes rendus par fn_mobile_controle_site (RETURN 'XXX';), hors 'OK'
    for (const m of sql0023.matchAll(/RETURN '([A-Z_]+)';/g)) codes.add(m[1] as string);
    expect(codes.has('LICENCE_EXPIREE')).toBe(true);
    expect(codes.has('SITE_SUSPENDU')).toBe(true);
    expect(codes.size).toBeGreaterThan(5);
    for (const c of codes) expect(CODES_RETRAIT as readonly string[], c).toContain(c);
  });

  it('textes repris des maquettes 6b bis', () => {
    expect(messageRetrait('DEJA_DELIVREE').titre).toBe('Carte déjà délivrée');
    expect(messageRetrait('HORS_CENTRE').titre).toBe('Carte d\'un autre centre');
    expect(messageRetrait('RANGEMENT_REQUIS').variante).toBe('warn');
    expect(messageRetrait('COMPTE_INACTIF').texte).toContain('déconnecté');
  });

  it('seuls les refus corrigeables proposent de revenir au formulaire', () => {
    expect(refusCorrigeable('RANGEMENT_REQUIS')).toBe(true);
    expect(refusCorrigeable('PARAMETRES_INVALIDES')).toBe(true);
    expect(refusCorrigeable('DEJA_DELIVREE')).toBe(false);
    expect(refusCorrigeable('DOUBLON')).toBe(false);
  });
});

describe('fin de session imposee par le serveur (0020 COMPTE_INACTIF, 0023 licence / site)', () => {
  it('LICENCE_EXPIREE et SITE_SUSPENDU deconnectent avec le meme titre qu\'a la connexion', () => {
    expect(messageFinSession('LICENCE_EXPIREE')?.titre).toBe(messageConnexion({ kind: 'licence' })?.titre);
    expect(messageFinSession('SITE_SUSPENDU')?.titre).toBe(messageConnexion({ kind: 'suspended' })?.titre);
    expect(messageFinSession('LICENCE_EXPIREE')?.texte).toContain('déconnecté');
    expect(messageFinSession('SITE_SUSPENDU')?.texte).toContain('déconnecté');
    expect(messageFinSession('LICENCE_EXPIREE')?.variante).toBe('err');
  });
  it('COMPTE_INACTIF garde son texte ; les autres codes ne ferment pas la session', () => {
    expect(messageFinSession('COMPTE_INACTIF')?.titre).toBe('Compte désactivé');
    for (const c of ['OK', 'DEJA_DELIVREE', 'PARAMETRES_INVALIDES', 'HORS_SITE', 'REPONSE_ILLISIBLE', 'toString', '__proto__', '']) {
      expect(messageFinSession(c), c).toBeNull();
    }
  });
  it('remise : titre propre, pas de retour au formulaire', () => {
    expect(messageRetrait('LICENCE_EXPIREE').titre).toBe('Licence expirée');
    expect(messageRetrait('SITE_SUSPENDU').titre).toBe('Accès suspendu');
    expect(refusCorrigeable('LICENCE_EXPIREE')).toBe(false);
    expect(refusCorrigeable('SITE_SUSPENDU')).toBe(false);
  });
  it('recherche et vue d\'ensemble transmettent le code tel quel (aucune donnee)', () => {
    const rech = parseRecherche({ code: 'LICENCE_EXPIREE' });
    expect(rech.code).toBe('LICENCE_EXPIREE');
    expect(rech.resultats).toEqual([]);
    expect(messageFinSession(rech.code)).not.toBeNull();
    const st = parseStats({ code: 'SITE_SUSPENDU' });
    expect(st).toMatchObject({ code: 'SITE_SUSPENDU', siteNom: null, retraits: [] });
    expect(messageFinSession(st.code)).not.toBeNull();
  });
});

describe('reponses de gis-login', () => {
  it('succes : token_hash et type', () => {
    expect(issueGisLogin(200, { ok: true, token_hash: 'h', type: 'magiclink' }, null)).toEqual({ kind: 'ok', tokenHash: 'h', otpType: 'magiclink' });
    expect(issueGisLogin(200, { ok: true }, null).kind).toBe('service');
  });
  it('401 / 400 : identifiants (message volontairement non precis)', () => {
    expect(issueGisLogin(401, { ok: false, error: 'invalid_credentials' }, null).kind).toBe('invalid');
    expect(issueGisLogin(400, { ok: false, error: 'bad_request' }, null).kind).toBe('invalid');
    expect(messageConnexion({ kind: 'invalid' })?.texte).toBe('Identifiant ou mot de passe incorrect');
  });
  it('429 : duree renvoyee par le serveur, arrondie a la minute superieure', () => {
    expect(issueGisLogin(429, { retry_after: 300 }, '300')).toEqual({ kind: 'blocked', minutes: 5 });
    expect(issueGisLogin(429, { retry_after: 61 }, null)).toEqual({ kind: 'blocked', minutes: 2 });
    expect(issueGisLogin(429, {}, '900')).toEqual({ kind: 'blocked', minutes: 15 });
    expect(issueGisLogin(429, null, null)).toEqual({ kind: 'blocked', minutes: 1 });
    expect(messageConnexion({ kind: 'blocked', minutes: 5 })?.texte).toContain('Réessayez dans 5 min.');
  });
  it('403 : site suspendu, licence expiree, sans site', () => {
    expect(issueGisLogin(403, { error: 'site_suspended' }, null).kind).toBe('suspended');
    expect(issueGisLogin(403, { error: 'licence_expired' }, null).kind).toBe('licence');
    expect(issueGisLogin(403, { error: 'no_site' }, null).kind).toBe('no_site');
    expect(messageConnexion({ kind: 'suspended' })?.titre).toBe('Accès suspendu');
    expect(messageConnexion({ kind: 'licence' })?.titre).toBe('Licence expirée');
  });
  it('503 et inconnu : service indisponible', () => {
    expect(issueGisLogin(503, { error: 'service_unavailable' }, null).kind).toBe('service');
    expect(issueGisLogin(500, 'x', null).kind).toBe('service');
  });
  it('hors ligne et role', () => {
    expect(messageConnexion({ kind: 'offline' })?.titre).toBe('Hors-ligne');
    expect(messageConnexion({ kind: 'role' })?.titre).toBe('Accès réservé');
  });
});
