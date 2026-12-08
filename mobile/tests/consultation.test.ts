import { describe, expect, it } from 'vitest';
import { messageQuotaJour, messageTropDeFiches, messageTropDeRecherches } from '../src/lib/codes';
import {
  AIDE_DDN,
  AIDE_SAISIE_NOM,
  criteresLocalisation,
  dateRetrait,
  etatDdn,
  FORM_LOCALISATION_VIDE,
  lienTel,
  parseFiche,
  parseLocalisation,
  phraseLieu,
  situationDe,
  telNormalise,
} from '../src/lib/consultation';

const CARTE = {
  sync_id: 's-1',
  noms: 'KOFFI',
  prenoms: 'AYA',
  date_naissance: '1990-02-01',
  lieu_naissance: null,
  contact_masque: '********44',
  site_nom: 'ABOBO',
  centre_nom: 'MAIRIE',
  site_est_celui_de_l_agent: true,
  rangement: 'B12',
  non_classee: false,
  statut: 'EN STOCK',
  statut_physique: 'OK',
  delivree: false,
};
const liste = (resultats: unknown[]) => ({ code: 'OK', mode: 'NOM', inversion: false, tronque: false, nb_resultats: resultats.length, resultats });

describe('parseLocalisation / parseFiche (strict)', () => {
  it('carte en stock : aucun champ de retrait, meme si le serveur en envoyait', () => {
    const r = parseLocalisation(liste([{ ...CARTE, tel_retirant: '0700000000' }]));
    expect(r.code).toBe('OK');
    expect(r.resultats[0]?.retrait).toBeNull();
  });
  it('carte retiree : details du retrait, telephone en clair', () => {
    const r = parseLocalisation(liste([{ ...CARTE, statut: 'DELIVRE', delivree: true, tel_retirant: '07 01 02 03 04', relation_retirant: '' }]));
    expect(r.resultats[0]?.retrait).toMatchObject({ tel_retirant: '07 01 02 03 04', relation_retirant: null });
  });
  it('une carte mal formee rend la reponse illisible (jamais une liste incomplete)', () => {
    const { delivree: _d, ...sans } = CARTE;
    expect(parseLocalisation(liste([CARTE, sans])).code).toBe('REPONSE_ILLISIBLE');
    expect(parseLocalisation(liste([{ ...CARTE, sync_id: '' }])).code).toBe('REPONSE_ILLISIBLE');
    expect(parseLocalisation({ code: 'OK' }).code).toBe('REPONSE_ILLISIBLE');
    expect(parseLocalisation(null).code).toBe('REPONSE_ILLISIBLE');
  });
  it('20 resultats au plus ; tronque et inversion repris', () => {
    const r = parseLocalisation({ ...liste(Array.from({ length: 25 }, () => CARTE)), tronque: true, inversion: true });
    expect(r.resultats).toHaveLength(20);
    expect(r.tronque && r.inversion).toBe(true);
  });
  it('codes d\'erreur et delai d\'attente', () => {
    expect(parseLocalisation({ code: 'TROP_DE_RECHERCHES', reessayer_apres_s: 125 }).reessayerApresS).toBe(125);
    expect(parseLocalisation({ code: 'SITE_SUSPENDU' })).toMatchObject({ code: 'SITE_SUSPENDU', resultats: [] });
    expect(messageTropDeRecherches(125).texte).toContain('3 minutes');
    expect(messageTropDeRecherches(30).texte).toContain('1 minute.');
  });
  it('fiche', () => {
    expect(parseFiche({ code: 'OK', carte: CARTE }).carte?.sync_id).toBe('s-1');
    expect(parseFiche({ code: 'OK' }).code).toBe('REPONSE_ILLISIBLE');
    expect(parseFiche({ code: 'INTROUVABLE' })).toEqual({ code: 'INTROUVABLE', carte: null, reessayerApresS: null });
  });
  it('QUOTA_JOUR_ATTEINT : code et delai repris, aucune carte', () => {
    expect(parseLocalisation({ code: 'QUOTA_JOUR_ATTEINT', reessayer_apres_s: 7200 })).toEqual({
      code: 'QUOTA_JOUR_ATTEINT',
      inversion: false,
      tronque: false,
      reessayerApresS: 7200,
      resultats: [],
    });
    // Delai absent ou invalide : null (le message prend son texte par defaut).
    expect(parseLocalisation({ code: 'QUOTA_JOUR_ATTEINT' }).reessayerApresS).toBeNull();
    expect(parseLocalisation({ code: 'QUOTA_JOUR_ATTEINT', reessayer_apres_s: '7200' }).reessayerApresS).toBeNull();
    expect(parseLocalisation({ code: 'QUOTA_JOUR_ATTEINT', reessayer_apres_s: -5 }).reessayerApresS).toBeNull();
  });
  it('delai lu seulement pour les codes de quota', () => {
    expect(parseLocalisation({ code: 'SITE_SUSPENDU', reessayer_apres_s: 60 }).reessayerApresS).toBeNull();
    expect(parseLocalisation({ code: 'TROP_DE_FICHES', reessayer_apres_s: 60 }).reessayerApresS).toBeNull();
    expect(parseFiche({ code: 'TROP_DE_RECHERCHES', reessayer_apres_s: 60 }).reessayerApresS).toBeNull();
    expect(parseFiche({ code: 'INTROUVABLE', reessayer_apres_s: 60 }).reessayerApresS).toBeNull();
  });
  it('TROP_DE_FICHES : code et delai, aucune carte', () => {
    expect(parseFiche({ code: 'TROP_DE_FICHES', reessayer_apres_s: 1500 })).toEqual({ code: 'TROP_DE_FICHES', carte: null, reessayerApresS: 1500 });
    expect(parseFiche({ code: 'TROP_DE_FICHES', reessayer_apres_s: Number.NaN }).reessayerApresS).toBeNull();
    // Decodage toujours strict : OK sans carte valide reste illisible.
    expect(parseFiche({ code: 'OK', carte: { ...CARTE, delivree: 'non' } })).toEqual({ code: 'REPONSE_ILLISIBLE', carte: null, reessayerApresS: null });
    expect(parseFiche(null).code).toBe('REPONSE_ILLISIBLE');
  });
});

describe('messages de quota (0024)', () => {
  it('QUOTA_JOUR_ATTEINT : reessayer demain, heures indiquees', () => {
    const m = messageQuotaJour(7200);
    expect(m.texte).toContain('Nombre maximum de recherches atteint pour aujourd\'hui sur ce compte. Réessayez demain');
    expect(m.texte).toContain('dans 2 heures environ');
    expect(m.variante).toBe('warn');
    expect(messageQuotaJour(3601).texte).toContain('dans 2 heures environ');
    expect(messageQuotaJour(3600).texte).toContain('dans 1 heure environ');
    expect(messageQuotaJour(1200).texte).toContain('dans moins d\'une heure');
    expect(messageQuotaJour(null).texte).toMatch(/Réessayez demain\.$/);
  });
  it('TROP_DE_FICHES : fiche gardee, attente en minutes', () => {
    const m = messageTropDeFiches(1500);
    expect(m.titre).toBe('Fiche non actualisée');
    expect(m.texte).toContain('datent de votre recherche');
    expect(m.texte).toContain('25 minutes');
    expect(messageTropDeFiches(30).texte).toContain('1 minute.');
    expect(messageTropDeFiches(null).texte).toContain('60 minutes');
  });
});

describe('saisie', () => {
  it('telephone : meme regle que le serveur', () => {
    expect(telNormalise('+225 07 01 02 03 04')).toBe('0701020304');
    expect(telNormalise('00225 0701020304')).toBe('0701020304');
    expect(telNormalise('22501020')).toBe('22501020'); // ancien numero a 8 chiffres
  });
  it('criteres : 8 a 10 chiffres, ou nom et prenoms de 2 lettres au moins', () => {
    const f = { onglet: 'TEL' as const, nom: '', prenoms: '', ddn: '', tel: '0701020' };
    expect(criteresLocalisation(f)).toBeNull();
    expect(criteresLocalisation({ ...f, tel: '07010203' })).toEqual({ mode: 'TEL', tel: '07010203' });
    expect(criteresLocalisation({ ...f, tel: '07010203040' })).toBeNull();
    const n = { onglet: 'NOM' as const, nom: ' koffi ', prenoms: 'a', ddn: '', tel: '' };
    expect(criteresLocalisation(n)).toBeNull();
    expect(criteresLocalisation({ ...n, prenoms: 'aya  marie' })).toEqual({ mode: 'NOM', nom: 'KOFFI', prenoms: 'AYA MARIE' });
  });
  it('mode NOM : prenoms 3 caracteres au moins, nom 2 (apres trim et espaces reduits)', () => {
    const n = { onglet: 'NOM' as const, nom: 'KO', prenoms: 'AYA', ddn: '', tel: '' };
    expect(criteresLocalisation(n)).toEqual({ mode: 'NOM', nom: 'KO', prenoms: 'AYA' });
    expect(criteresLocalisation({ ...n, prenoms: 'AY' })).toBeNull();
    expect(criteresLocalisation({ ...n, prenoms: '  AY  ' })).toBeNull();
    expect(criteresLocalisation({ ...n, prenoms: ' A  B ' })).toEqual({ mode: 'NOM', nom: 'KO', prenoms: 'A B' });
    expect(criteresLocalisation({ ...n, nom: 'K' })).toBeNull();
    expect(criteresLocalisation({ ...n, nom: ' K ' })).toBeNull();
    // Nom de 2 lettres accepte meme si le serveur n'essaiera pas l'inversion (nom < 3).
    expect(criteresLocalisation({ ...n, nom: 'NA', prenoms: 'MARIE' })).toEqual({ mode: 'NOM', nom: 'NA', prenoms: 'MARIE' });
    expect(AIDE_SAISIE_NOM).toBe('2 lettres minimum pour le nom, 3 pour le prénom');
  });
});

describe('date de naissance facultative (mode NOM)', () => {
  const base = { ...FORM_LOCALISATION_VIDE, nom: 'KOFFI', prenoms: 'AYA' };

  it('date vide : criteres identiques a avant, sans propriete ddnIso', () => {
    expect(FORM_LOCALISATION_VIDE.ddn).toBe('');
    expect(criteresLocalisation(base)).toStrictEqual({ mode: 'NOM', nom: 'KOFFI', prenoms: 'AYA' });
  });
  it('date valide : envoyee en AAAA-MM-JJ', () => {
    expect(criteresLocalisation({ ...base, ddn: '01/02/1990' })).toStrictEqual({ mode: 'NOM', nom: 'KOFFI', prenoms: 'AYA', ddnIso: '1990-02-01' });
  });
  it('date commencee incomplete ou inexistante : aucune recherche', () => {
    for (const ddn of ['0', '01/02', '01/02/199', '31/02/1990', '10/13/1990', '01/01/1899', '01/01/2999']) {
      expect(criteresLocalisation({ ...base, ddn })).toBeNull();
    }
  });
  it('nom et prenoms restent obligatoires avec les memes minimums', () => {
    const avecDate = { ...base, ddn: '01/02/1990' };
    expect(criteresLocalisation({ ...avecDate, nom: '' })).toBeNull();
    expect(criteresLocalisation({ ...avecDate, nom: 'K' })).toBeNull();
    expect(criteresLocalisation({ ...avecDate, prenoms: '' })).toBeNull();
    expect(criteresLocalisation({ ...avecDate, prenoms: 'AY' })).toBeNull();
  });
  it('recherche par telephone : la date saisie dans l\'autre onglet est sans effet', () => {
    const f = { ...base, onglet: 'TEL' as const, tel: '0701020304' };
    for (const ddn of ['', '01/02', '31/02/1990', '01/02/1990']) {
      expect(criteresLocalisation({ ...f, ddn })).toStrictEqual({ mode: 'TEL', tel: '0701020304' });
    }
  });
  it('etat du champ et message affiche', () => {
    expect(etatDdn('')).toBe('VIDE');
    expect(etatDdn('01/02')).toBe('INCOMPLETE');
    expect(etatDdn('31/02/1990')).toBe('INVALIDE');
    expect(etatDdn('01/02/1990')).toBe('VALIDE');
    expect(AIDE_DDN.INCOMPLETE).toContain('Date incomplète');
    expect(AIDE_DDN.INVALIDE).toContain('Cette date n\'existe pas');
  });
});

describe('affichage du lieu', () => {
  const s = (statut: string | null, physique: string | null) => situationDe({ statut, statut_physique: physique, retrait: null });
  it('seul « en stock » normal affirme la presence', () => {
    expect(s('EN STOCK', 'OK')).toBe('EN_STOCK');
    expect(s('EN STOCK', 'RETROUVE')).toBe('EN_STOCK');
    expect(s('EN STOCK', 'ABSENT')).toBe('ABSENTE');
    expect(s('EN STOCK', 'PERDUE')).toBe('PERDUE');
    expect(s('DOUBLON', 'OK')).toBe('DOUBLON');
    expect(s('ANNULE', 'OK')).toBe('ANNULEE');
    expect(s('BROUILLON', 'OK')).toBe('BROUILLON');
    expect(s(null, 'OK')).toBe('INCONNUE');
    expect(s('EN STOCK', 'AUTRE')).toBe('INCONNUE');
  });
  it('phrase de lieu', () => {
    expect(phraseLieu(CARTE, true)).toBe('La carte est au centre MAIRIE (site ABOBO)');
    expect(phraseLieu({ centre_nom: 'Centre Nord', site_nom: null }, true)).toBe('La carte est au Centre Nord (site non renseigné)');
    expect(phraseLieu(CARTE, false)).toBe('Fiche enregistrée au centre MAIRIE (site ABOBO)');
    expect(phraseLieu({ centre_nom: null, site_nom: 'ABOBO' }, true)).toBe('Centre non renseigné (site ABOBO)');
  });
  it('date de retrait et lien telephone', () => {
    expect(dateRetrait(null)).toBe('Non renseignée');
    expect(dateRetrait('2026-11-23')).toContain('heure non renseignée');
    expect(dateRetrait('03/04/2026')).toBe('03/04/2026');
    expect(dateRetrait('2026-11-23T09:46:00')).toBe('23/11/2026 à 09:46');
    expect(lienTel('07 01.02-03 04')).toBe('tel:0701020304');
    expect(lienTel('0701020304 / 0501020304')).toBeNull();
    expect(lienTel(null)).toBeNull();
  });
});
