// Consultation terrain (AGENT_CONSULTATION_TERRAIN) : lecture stricte des reponses de
// fn_mobile_localiser_carte / fn_mobile_fiche_consultation (migration 0024) et regles
// d'affichage du lieu (logique pure, tests/consultation.test.ts).
// Strict : une carte mal formee rend TOUTE la reponse illisible, pour ne jamais afficher
// « aucune carte » ou une liste incomplete a la place d'une anomalie.

import { formatDateTime, formatIsoDate, normalizeName, parseDdn } from './masks';

export interface Retrait {
  date_delivrance: string | null;
  centre_retrait: string | null;
  nom_retirant: string | null;
  /** En clair (decision utilisateur, Q6). */
  tel_retirant: string | null;
  relation_retirant: string | null;
  agent_distributeur: string | null;
}

export interface CarteConsultee {
  sync_id: string;
  noms: string;
  prenoms: string;
  date_naissance: string | null;
  lieu_naissance: string | null;
  contact_masque: string | null;
  site_nom: string | null;
  centre_nom: string | null;
  site_est_celui_de_l_agent: boolean;
  rangement: string | null;
  non_classee: boolean;
  statut: string | null;
  statut_physique: string | null;
  /** null = carte non retiree. */
  retrait: Retrait | null;
}

export interface ReponseLocalisation {
  code: string;
  inversion: boolean;
  tronque: boolean;
  /** TROP_DE_RECHERCHES et QUOTA_JOUR_ATTEINT seulement (CODES_ATTENTE_LISTE). */
  reessayerApresS: number | null;
  resultats: CarteConsultee[];
}

export interface ReponseFiche {
  code: string;
  carte: CarteConsultee | null;
  /** TROP_DE_FICHES seulement (CODES_ATTENTE_FICHE). */
  reessayerApresS: number | null;
}

/**
 * Refus de quota (0024) porteurs d'un delai `reessayer_apres_s` (secondes, entier > 0).
 * Le delai n'est lu QUE pour ces codes : ailleurs il est ignore (null).
 *   liste : TROP_DE_RECHERCHES (60 / 10 min), QUOTA_JOUR_ATTEINT (300 / jour, Africa/Abidjan) ;
 *   fiche : TROP_DE_FICHES (100 / heure glissante).
 */
export const CODES_ATTENTE_LISTE: readonly string[] = ['TROP_DE_RECHERCHES', 'QUOTA_JOUR_ATTEINT'];
export const CODES_ATTENTE_FICHE: readonly string[] = ['TROP_DE_FICHES'];

export const MAX_RESULTATS = 20;
const ILLISIBLE = 'REPONSE_ILLISIBLE';

const objet = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
/** Texte non vide, sinon null. */
const texte = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

function parseCarte(v: unknown): CarteConsultee | null {
  const o = objet(v);
  if (!o) return null;
  const sync = texte(o['sync_id']);
  const delivree = o['delivree'];
  const nonClassee = o['non_classee'];
  const monSite = o['site_est_celui_de_l_agent'];
  if (!sync || typeof delivree !== 'boolean' || typeof nonClassee !== 'boolean' || typeof monSite !== 'boolean') return null;
  return {
    sync_id: sync,
    noms: texte(o['noms']) ?? '',
    prenoms: texte(o['prenoms']) ?? '',
    date_naissance: texte(o['date_naissance']),
    lieu_naissance: texte(o['lieu_naissance']),
    contact_masque: texte(o['contact_masque']),
    site_nom: texte(o['site_nom']),
    centre_nom: texte(o['centre_nom']),
    site_est_celui_de_l_agent: monSite,
    rangement: texte(o['rangement']),
    non_classee: nonClassee,
    statut: texte(o['statut']),
    statut_physique: texte(o['statut_physique']),
    retrait: delivree
      ? {
          date_delivrance: texte(o['date_delivrance']),
          centre_retrait: texte(o['centre_retrait']),
          nom_retirant: texte(o['nom_retirant']),
          tel_retirant: texte(o['tel_retirant']),
          relation_retirant: texte(o['relation_retirant']),
          agent_distributeur: texte(o['agent_distributeur']),
        }
      : null,
  };
}

const echec = (code: string): ReponseLocalisation => ({ code, inversion: false, tronque: false, reessayerApresS: null, resultats: [] });

/** Delai d'attente valide (nombre fini > 0), sinon null : le message prend alors un delai par defaut. */
const delai = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);

export function parseLocalisation(data: unknown): ReponseLocalisation {
  const o = objet(data);
  const code = o ? texte(o['code']) : null;
  if (!o || !code) return echec(ILLISIBLE);
  if (code !== 'OK') {
    return { ...echec(code), reessayerApresS: CODES_ATTENTE_LISTE.includes(code) ? delai(o['reessayer_apres_s']) : null };
  }
  const brut = o['resultats'];
  if (!Array.isArray(brut)) return echec(ILLISIBLE);
  const resultats: CarteConsultee[] = [];
  for (const v of brut.slice(0, MAX_RESULTATS)) {
    const c = parseCarte(v);
    if (!c) return echec(ILLISIBLE);
    resultats.push(c);
  }
  return { code, inversion: o['inversion'] === true, tronque: o['tronque'] === true, reessayerApresS: null, resultats };
}

export function parseFiche(data: unknown): ReponseFiche {
  const o = objet(data);
  const code = o ? texte(o['code']) : null;
  if (!o || !code) return { code: ILLISIBLE, carte: null, reessayerApresS: null };
  if (code !== 'OK') {
    return { code, carte: null, reessayerApresS: CODES_ATTENTE_FICHE.includes(code) ? delai(o['reessayer_apres_s']) : null };
  }
  const carte = parseCarte(o['carte']);
  return carte ? { code, carte, reessayerApresS: null } : { code: ILLISIBLE, carte: null, reessayerApresS: null };
}

// ---- Saisie

export type CriteresLocalisation =
  /** ddnIso : AAAA-MM-JJ, propriete absente quand la date (facultative) n'est pas saisie. */
  { mode: 'NOM'; nom: string; prenoms: string; ddnIso?: string } | { mode: 'TEL'; tel: string };

export interface FormLocalisation {
  onglet: 'NOM' | 'TEL';
  nom: string;
  prenoms: string;
  /** Date de naissance facultative, masque JJ/MM/AAAA (formatDateInput). */
  ddn: string;
  tel: string;
}

export const FORM_LOCALISATION_VIDE: FormLocalisation = { onglet: 'NOM', nom: '', prenoms: '', ddn: '', tel: '' };

export type EtatDdn = 'VIDE' | 'INCOMPLETE' | 'INVALIDE' | 'VALIDE';

/** Etat de la date facultative ; meme validation que l'ecran operateur (parseDdn). */
export function etatDdn(saisie: string): EtatDdn {
  if (saisie === '') return 'VIDE';
  if (saisie.length < 10) return 'INCOMPLETE';
  return parseDdn(saisie) === null ? 'INVALIDE' : 'VALIDE';
}

/** Aide sous le champ date : INCOMPLETE et INVALIDE disent pourquoi la recherche est grisee. */
export const AIDE_DDN: Record<EtatDdn, string> = {
  VIDE: 'Laissez vide si vous ne la connaissez pas. Les « / » s\'ajoutent seuls.',
  INCOMPLETE: 'Date incomplète : tapez les 8 chiffres, ou effacez la date.',
  INVALIDE: 'Cette date n\'existe pas. Vérifiez jour, mois et année, ou effacez la date.',
  VALIDE: 'Seules les cartes avec cette date de naissance seront cherchées.',
};

/** Meme regle que fn_mobile_consult_tel (0024) : indicatif retire s'il reste un numero complet. */
export function telNormalise(saisie: string): string {
  const d = saisie.replace(/\D+/g, '');
  if (d.startsWith('00225') && d.length >= 14) return d.slice(5);
  if (d.startsWith('225') && d.length >= 12) return d.slice(3);
  return d;
}

/** Longueurs minimales du mode NOM, apres trim et espaces reduits (= c_min_pre et « >= 2 » de 0024). */
export const MIN_NOM = 2;
export const MIN_PRENOMS = 3;
/** Aide affichee sous les champs du mode NOM tant que « Chercher la carte » est grise. */
export const AIDE_SAISIE_NOM = `${MIN_NOM} lettres minimum pour le nom, ${MIN_PRENOMS} pour le prénom`;

/** Criteres envoyables, ou null tant que le formulaire est incomplet. */
export function criteresLocalisation(f: FormLocalisation): CriteresLocalisation | null {
  if (f.onglet === 'TEL') {
    const tel = telNormalise(f.tel);
    return tel.length >= 8 && tel.length <= 10 ? { mode: 'TEL', tel } : null;
  }
  const nom = normalizeName(f.nom);
  const prenoms = normalizeName(f.prenoms);
  if (nom.length < MIN_NOM || prenoms.length < MIN_PRENOMS || nom.length > 100 || prenoms.length > 150) return null;
  if (f.ddn === '') return { mode: 'NOM', nom, prenoms };
  // Date commencee : elle doit etre complete et reelle, jamais ignoree en silence.
  const ddnIso = parseDdn(f.ddn);
  return ddnIso === null ? null : { mode: 'NOM', nom, prenoms, ddnIso };
}

// ---- Affichage du lieu

/**
 * Situation de la carte. Valeurs possibles (0001) : statut EN STOCK, DELIVRE, DISTRIBUEE,
 * RETIRE, ANNULE, BROUILLON, DOUBLON ; statut_physique OK, ABSENT, RETROUVE, PERDUE.
 * Seule EN_STOCK autorise a affirmer ou est la carte.
 */
export type Situation = 'RETIREE' | 'DOUBLON' | 'ANNULEE' | 'BROUILLON' | 'PERDUE' | 'ABSENTE' | 'INCONNUE' | 'EN_STOCK';

export function situationDe(c: Pick<CarteConsultee, 'statut' | 'statut_physique' | 'retrait'>): Situation {
  if (c.retrait) return 'RETIREE';
  if (c.statut === 'DOUBLON') return 'DOUBLON';
  if (c.statut === 'ANNULE') return 'ANNULEE';
  if (c.statut === 'BROUILLON') return 'BROUILLON';
  if (c.statut_physique === 'PERDUE') return 'PERDUE';
  if (c.statut_physique === 'ABSENT') return 'ABSENTE';
  const physiqueNormal = c.statut_physique === null || c.statut_physique === 'OK' || c.statut_physique === 'RETROUVE';
  return c.statut === 'EN STOCK' && physiqueNormal ? 'EN_STOCK' : 'INCONNUE';
}

export const ALERTES: Record<Exclude<Situation, 'EN_STOCK' | 'RETIREE'>, { titre: string; texte: string }> = {
  DOUBLON: { titre: '⛔ DÉCLARÉE EN DOUBLON', texte: 'N\'orientez pas la personne pour cette fiche. Voir un administrateur.' },
  ANNULEE: { titre: '⛔ CARTE ANNULÉE', texte: 'Cette carte n\'est pas à remettre. Voir un administrateur.' },
  BROUILLON: { titre: '⚠ SAISIE NON VALIDÉE', texte: 'La fiche n\'est pas terminée : la présence de la carte n\'est pas confirmée.' },
  PERDUE: { titre: '✕ DÉCLARÉE PERDUE', texte: 'La carte n\'a pas été retrouvée. Voir un administrateur.' },
  ABSENTE: { titre: '⚠ SIGNALÉE ABSENTE', texte: 'La carte n\'était pas à sa place. N\'envoyez pas la personne avant vérification.' },
  INCONNUE: { titre: '⚠ SITUATION À VÉRIFIER', texte: 'L\'état de cette carte ne permet pas de dire où elle est. Voir un administrateur.' },
};

/** « centre X » sans doubler le mot quand le nom le contient deja. */
function nomme(mot: 'centre' | 'site', nom: string): string {
  return new RegExp(`^${mot}\\b`, 'i').test(nom) ? nom : `${mot} ${nom}`;
}

/** Phrase de lieu. Hors EN_STOCK : « fiche enregistree », sans affirmer que la carte y est. */
export function phraseLieu(c: Pick<CarteConsultee, 'centre_nom' | 'site_nom'>, presente: boolean): string {
  const site = c.site_nom ? nomme('site', c.site_nom) : 'site non renseigné';
  if (!c.centre_nom) {
    return presente ? `Centre non renseigné (${site})` : `Fiche enregistrée sans centre (${site})`;
  }
  const centre = nomme('centre', c.centre_nom);
  return `${presente ? 'La carte est au' : 'Fiche enregistrée au'} ${centre} (${site})`;
}

/** Date et heure du retrait ; format non ISO affiche tel quel (jamais reinterprete). */
export function dateRetrait(v: string | null): string {
  if (!v) return 'Non renseignée';
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return `${formatIsoDate(v)} (heure non renseignée)`;
  return /^\d{4}-\d{2}-\d{2}[T ]\d/.test(v) ? formatDateTime(v) : v;
}

/** Lien tel: pour UN numero lisible ; null sinon (deux numeros, texte) : affiche sans lien. */
export function lienTel(v: string | null): string | null {
  if (!v) return null;
  const n = v.replace(/[\s.\-()]/g, '');
  return /^\+?\d{8,15}$/.test(n) ? `tel:${n}` : null;
}
