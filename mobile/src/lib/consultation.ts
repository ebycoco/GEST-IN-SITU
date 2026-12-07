// Consultation terrain (AGENT_CONSULTATION_TERRAIN) : lecture stricte des reponses de
// fn_mobile_localiser_carte / fn_mobile_fiche_consultation (migration 0024) et regles
// d'affichage du lieu (logique pure, tests/consultation.test.ts).
// Strict : une carte mal formee rend TOUTE la reponse illisible, pour ne jamais afficher
// « aucune carte » ou une liste incomplete a la place d'une anomalie.

import { formatDateTime, formatIsoDate, normalizeName } from './masks';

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
  /** TROP_DE_RECHERCHES seulement. */
  reessayerApresS: number | null;
  resultats: CarteConsultee[];
}

export interface ReponseFiche {
  code: string;
  carte: CarteConsultee | null;
}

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

export function parseLocalisation(data: unknown): ReponseLocalisation {
  const o = objet(data);
  const code = o ? texte(o['code']) : null;
  if (!o || !code) return echec(ILLISIBLE);
  if (code !== 'OK') {
    const s = o['reessayer_apres_s'];
    return { ...echec(code), reessayerApresS: typeof s === 'number' && Number.isFinite(s) && s > 0 ? s : null };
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
  if (!o || !code) return { code: ILLISIBLE, carte: null };
  if (code !== 'OK') return { code, carte: null };
  const carte = parseCarte(o['carte']);
  return carte ? { code, carte } : { code: ILLISIBLE, carte: null };
}

// ---- Saisie

export type CriteresLocalisation = { mode: 'NOM'; nom: string; prenoms: string } | { mode: 'TEL'; tel: string };

export interface FormLocalisation {
  onglet: 'NOM' | 'TEL';
  nom: string;
  prenoms: string;
  tel: string;
}

export const FORM_LOCALISATION_VIDE: FormLocalisation = { onglet: 'NOM', nom: '', prenoms: '', tel: '' };

/** Meme regle que fn_mobile_consult_tel (0024) : indicatif retire s'il reste un numero complet. */
export function telNormalise(saisie: string): string {
  const d = saisie.replace(/\D+/g, '');
  if (d.startsWith('00225') && d.length >= 14) return d.slice(5);
  if (d.startsWith('225') && d.length >= 12) return d.slice(3);
  return d;
}

/** Criteres envoyables, ou null tant que le formulaire est incomplet. */
export function criteresLocalisation(f: FormLocalisation): CriteresLocalisation | null {
  if (f.onglet === 'TEL') {
    const tel = telNormalise(f.tel);
    return tel.length >= 8 && tel.length <= 10 ? { mode: 'TEL', tel } : null;
  }
  const nom = normalizeName(f.nom);
  const prenoms = normalizeName(f.prenoms);
  if (nom.length < 2 || prenoms.length < 2 || nom.length > 100 || prenoms.length > 150) return null;
  return { mode: 'NOM', nom, prenoms };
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
