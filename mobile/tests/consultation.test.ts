import { describe, expect, it } from 'vitest';
import { messageTropDeRecherches } from '../src/lib/codes';
import {
  criteresLocalisation,
  dateRetrait,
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
    expect(parseFiche({ code: 'INTROUVABLE' })).toEqual({ code: 'INTROUVABLE', carte: null });
  });
});

describe('saisie', () => {
  it('telephone : meme regle que le serveur', () => {
    expect(telNormalise('+225 07 01 02 03 04')).toBe('0701020304');
    expect(telNormalise('00225 0701020304')).toBe('0701020304');
    expect(telNormalise('22501020')).toBe('22501020'); // ancien numero a 8 chiffres
  });
  it('criteres : 8 a 10 chiffres, ou nom et prenoms de 2 lettres au moins', () => {
    const f = { onglet: 'TEL' as const, nom: '', prenoms: '', tel: '0701020' };
    expect(criteresLocalisation(f)).toBeNull();
    expect(criteresLocalisation({ ...f, tel: '07010203' })).toEqual({ mode: 'TEL', tel: '07010203' });
    expect(criteresLocalisation({ ...f, tel: '07010203040' })).toBeNull();
    const n = { onglet: 'NOM' as const, nom: ' koffi ', prenoms: 'a', tel: '' };
    expect(criteresLocalisation(n)).toBeNull();
    expect(criteresLocalisation({ ...n, prenoms: 'aya  marie' })).toEqual({ mode: 'NOM', nom: 'KOFFI', prenoms: 'AYA MARIE' });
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
