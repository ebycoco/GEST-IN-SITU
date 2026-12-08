// Textes affiches pour les reponses du serveur (tests/codes.test.ts).
// Retrait : codes de fn_mobile_delivrer_carte (supabase/migrations/0020, lignes 51-65 et 106-108)
// et de fn_mobile_operateur (0023 : SITE_SUSPENDU, LICENCE_EXPIREE).
// Connexion : reponses de supabase/functions/gis-login/index.ts (401 / 403 / 429 / 503).

export type Variante = 'err' | 'warn' | 'info' | 'off' | 'ok';

export interface Message {
  titre: string;
  texte: string;
  variante: Variante;
}

/** Tous les codes que fn_mobile_delivrer_carte peut renvoyer (0020, 0023) + cas client. */
export const CODES_RETRAIT = [
  'OK',
  'INTROUVABLE',
  'HORS_SITE',
  'HORS_CENTRE',
  'DOUBLON',
  'DEJA_DELIVREE',
  'STATUT_INVALIDE',
  'ABSENTE',
  'RANGEMENT_REQUIS',
  'PARAMETRES_INVALIDES',
  'COMPTE_INACTIF',
  'SITE_SUSPENDU',
  'LICENCE_EXPIREE',
] as const;

const RETRAIT: Record<string, Message> = {
  OK: { titre: 'Retrait enregistré dans le cloud', texte: 'Visible sur les postes à leur prochaine synchronisation.', variante: 'ok' },
  DEJA_DELIVREE: { titre: 'Carte déjà délivrée', texte: 'Ne remettez pas la carte. Si l\'assuré la réclame encore, contactez votre administrateur.', variante: 'err' },
  HORS_CENTRE: { titre: 'Carte d\'un autre centre', texte: 'Cette carte est rangée dans un autre centre. Orientez l\'assuré vers ce centre.', variante: 'err' },
  HORS_SITE: { titre: 'Carte d\'un autre site', texte: 'Vous ne pouvez pas délivrer une carte d\'un autre site.', variante: 'err' },
  DOUBLON: { titre: 'Carte déclarée en doublon', texte: 'Elle ne peut plus être délivrée. Contactez un administrateur.', variante: 'err' },
  ABSENTE: { titre: 'Carte signalée absente ou perdue', texte: 'Délivrance impossible. Contactez votre administrateur.', variante: 'err' },
  RANGEMENT_REQUIS: { titre: 'Rangement d\'urgence obligatoire', texte: 'Cette carte n\'a pas de rangement. Revenez en arrière et saisissez-le.', variante: 'warn' },
  STATUT_INVALIDE: { titre: 'Carte non délivrable', texte: 'Son statut a changé. Relancez la recherche.', variante: 'err' },
  COMPTE_INACTIF: { titre: 'Compte désactivé', texte: 'Votre compte n\'est plus actif. Vous allez être déconnecté.', variante: 'err' },
  SITE_SUSPENDU: { titre: 'Accès suspendu', texte: 'L\'accès de votre site a été suspendu. Vous allez être déconnecté.', variante: 'err' },
  LICENCE_EXPIREE: { titre: 'Licence expirée', texte: 'La licence de votre site a expiré. Vous allez être déconnecté.', variante: 'err' },
  INTROUVABLE: { titre: 'Carte introuvable', texte: 'Cette carte n\'existe plus dans le cloud. Relancez la recherche.', variante: 'err' },
  PARAMETRES_INVALIDES: { titre: 'Informations incomplètes', texte: 'Vérifiez le nom et le téléphone du retirant (10 chiffres). Si la fiche n\'a pas de numéro enregistré, saisissez-en un.', variante: 'warn' },
  OCCUPEE: { titre: 'Carte en cours de traitement', texte: 'Un autre retrait de cette carte est en cours. Rien n\'a été enregistré. Patientez quelques secondes puis confirmez à nouveau.', variante: 'warn' },
  ROLE_NON_AUTORISE: { titre: 'Accès réservé', texte: 'Ce compte n\'a pas accès à cette fonction de l\'application téléphone. Contactez votre administrateur.', variante: 'info' },
};

const INCONNU: Message = {
  titre: 'Réponse inattendue du serveur',
  texte: 'Le retrait n\'a peut-être pas été enregistré. Vérifiez la carte avant toute nouvelle tentative.',
  variante: 'err',
};

export function messageRetrait(code: string): Message {
  return RETRAIT[code] ?? INCONNU;
}

// ---------------------------------------------------------------------------
// Fin de session imposee par le serveur

/**
 * Codes de fn_mobile_operateur (0020, 0023), renvoyes par les 3 fonctions du telephone
 * (recherche, remise, vue d'ensemble) AVANT toute lecture ou ecriture de carte : le compte,
 * le site ou la licence ne permettent plus de travailler. Message affiche sur l'ecran de
 * connexion apres la deconnexion immediate (effacement des cartes et des compteurs).
 * Textes site / licence repris de messageConnexion (memes refus que gis-login).
 */
const FIN_SESSION: Record<string, Message> = {
  COMPTE_INACTIF: {
    titre: 'Compte désactivé',
    texte: 'Votre compte n\'est plus actif : vous avez été déconnecté. Contactez votre administrateur.',
    variante: 'err',
  },
  SITE_SUSPENDU: {
    titre: 'Accès suspendu',
    texte: 'L\'accès de votre site a été suspendu : vous avez été déconnecté. Veuillez contacter le Super Administrateur.',
    variante: 'err',
  },
  LICENCE_EXPIREE: {
    titre: 'Licence expirée',
    texte: 'La licence de votre site a expiré : vous avez été déconnecté. Veuillez contacter le super administrateur.',
    variante: 'err',
  },
};

/** Message de deconnexion si `code` impose la fin de session, sinon null. */
export function messageFinSession(code: string): Message | null {
  return Object.prototype.hasOwnProperty.call(FIN_SESSION, code) ? (FIN_SESSION[code] ?? null) : null;
}

// ---------------------------------------------------------------------------
// Consultation terrain (0024)

export const MSG_CONSULTATION = {
  aucune: {
    titre: 'Aucune carte trouvée',
    texte: 'Vérifiez l\'orthographe du nom et des prénoms, ou essayez avec le numéro de téléphone.',
    variante: 'info',
  },
  // La date saisie ecarte toute carte dont la date enregistree differe (0026).
  aucuneAvecDate: {
    titre: 'Aucune carte trouvée',
    texte: 'Essayez sans la date de naissance. Vérifiez aussi l\'orthographe, ou essayez avec le numéro de téléphone.',
    variante: 'info',
  },
  horsLigne: {
    titre: 'Hors-ligne',
    texte: 'La recherche n\'a pas pu être envoyée. Vérifiez votre connexion puis réessayez.',
    variante: 'off',
  },
  serveur: {
    titre: 'Service indisponible',
    texte: 'Le serveur n\'a pas répondu correctement. Réessayez dans un instant.',
    variante: 'err',
  },
  parametres: {
    titre: 'Recherche incomplète',
    texte: 'Saisissez le nom (2 lettres au moins) et le prénom (3 lettres au moins), ou un numéro de 8 à 10 chiffres.',
    variante: 'warn',
  },
  tronque: {
    titre: 'Plus de 20 cartes trouvées',
    texte: 'Seules 20 sont affichées. Précisez la recherche : plus de prénoms, ou le numéro de téléphone.',
    variante: 'warn',
  },
  inversion: {
    titre: 'Nom et prénoms inversés ?',
    texte: 'Ces cartes ont été trouvées en inversant le nom et les prénoms. Vérifiez bien l\'identité.',
    variante: 'warn',
  },
  ficheNonActualisee: {
    titre: 'Fiche non actualisée',
    texte: 'Pas de réponse du serveur : ces informations sont celles de votre recherche.',
    variante: 'off',
  },
  ficheIntrouvable: {
    titre: 'Carte introuvable',
    texte: 'Cette carte n\'est plus dans le cloud. Les informations ci-dessous datent de votre recherche : relancez-la.',
    variante: 'warn',
  },
} as const satisfies Record<string, Message>;

/** TROP_DE_RECHERCHES : attente annoncee en minutes (arrondie au-dessus). */
export function messageTropDeRecherches(secondes: number | null): Message {
  const min = secondes !== null && secondes > 0 ? Math.ceil(secondes / 60) : 10;
  return {
    titre: 'Trop de recherches',
    texte: `La limite est atteinte pour ce compte. Réessayez dans ${min} minute${min > 1 ? 's' : ''}.`,
    variante: 'warn',
  };
}

/**
 * QUOTA_JOUR_ATTEINT (fn_mobile_localiser_carte, 0024) : 300 recherches par jour calendaire
 * (Africa/Abidjan). `secondes` = temps restant jusqu'a minuit, indique en heures (ou
 * « moins d'une heure ») ; sans delai lisible, seul « Réessayez demain » est affiche.
 */
export function messageQuotaJour(secondes: number | null): Message {
  let quand = '';
  if (secondes !== null && secondes > 0) {
    const h = Math.ceil(secondes / 3600);
    quand = secondes < 3600 ? ' (dans moins d\'une heure)' : ` (dans ${h} heure${h > 1 ? 's' : ''} environ)`;
  }
  return {
    titre: 'Limite du jour atteinte',
    texte: `Nombre maximum de recherches atteint pour aujourd'hui sur ce compte. Réessayez demain${quand}.`,
    variante: 'warn',
  };
}

/**
 * TROP_DE_FICHES (fn_mobile_fiche_consultation, 0024) : 100 fiches par heure glissante.
 * La fiche reste affichee avec les donnees de la liste : seul le rafraichissement a ete
 * refuse (ouverture non journalisee par le serveur). Attente en minutes, arrondie au-dessus.
 */
export function messageTropDeFiches(secondes: number | null): Message {
  const min = secondes !== null && secondes > 0 ? Math.ceil(secondes / 60) : 60;
  return {
    titre: 'Fiche non actualisée',
    texte: `Trop de fiches ouvertes sur ce compte : les informations ci-dessous datent de votre recherche. Actualisation possible dans ${min} minute${min > 1 ? 's' : ''}.`,
    variante: 'warn',
  };
}

/** Refus pour lesquels l'operateur peut revenir au formulaire / recapitulatif. */
export function refusCorrigeable(code: string): boolean {
  return code === 'RANGEMENT_REQUIS' || code === 'PARAMETRES_INVALIDES' || code === 'OCCUPEE';
}

// ---------------------------------------------------------------------------
// Connexion

export type IssueConnexion =
  | { kind: 'ok'; tokenHash: string; otpType: string }
  | { kind: 'invalid' }
  | { kind: 'blocked'; minutes: number }
  | { kind: 'suspended' }
  | { kind: 'licence' }
  | { kind: 'no_site' }
  | { kind: 'service' }
  | { kind: 'offline' }
  | { kind: 'role' }
  | { kind: 'config' };

/**
 * Reponse HTTP de gis-login -> issue. retryAfterHeader = en-tete Retry-After (secondes),
 * expose par la fonction (Access-Control-Expose-Headers).
 */
export function issueGisLogin(status: number, body: unknown, retryAfterHeader: string | null): IssueConnexion {
  const b = body !== null && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  if (status === 200 && b['ok'] === true && typeof b['token_hash'] === 'string' && b['token_hash'] !== '') {
    return { kind: 'ok', tokenHash: b['token_hash'], otpType: typeof b['type'] === 'string' ? b['type'] : 'magiclink' };
  }
  if (status === 429) {
    const brut = typeof b['retry_after'] === 'number' ? b['retry_after'] : Number(retryAfterHeader ?? '');
    const s = Number.isFinite(brut) && brut > 0 ? brut : 60;
    return { kind: 'blocked', minutes: Math.max(1, Math.ceil(s / 60)) };
  }
  if (status === 403) {
    if (b['error'] === 'site_suspended') return { kind: 'suspended' };
    if (b['error'] === 'licence_expired') return { kind: 'licence' };
    if (b['error'] === 'no_site') return { kind: 'no_site' };
    return { kind: 'service' };
  }
  if (status === 401 || status === 400 || status === 413) return { kind: 'invalid' };
  return { kind: 'service' };
}

export function messageConnexion(i: IssueConnexion): Message | null {
  switch (i.kind) {
    case 'ok':
      return null;
    case 'invalid':
      return { titre: 'Connexion échouée', texte: 'Identifiant ou mot de passe incorrect', variante: 'err' };
    case 'blocked':
      return {
        titre: 'Connexion temporairement bloquée',
        texte: `Trop de tentatives de connexion échouées. Réessayez dans ${i.minutes} min.`,
        variante: 'warn',
      };
    case 'suspended':
      return { titre: 'Accès suspendu', texte: 'L\'accès de votre site a été suspendu. Veuillez contacter le Super Administrateur.', variante: 'err' };
    case 'licence':
      return { titre: 'Licence expirée', texte: 'La licence de votre site a expiré. Veuillez contacter le super administrateur.', variante: 'err' };
    case 'no_site':
      return { titre: 'Compte sans site', texte: 'Votre compte n\'est rattaché à aucun site. Contactez votre administrateur.', variante: 'err' };
    case 'offline':
      return { titre: 'Hors-ligne', texte: 'Une connexion Internet est requise. Activez les données mobiles ou le Wi-Fi, puis réessayez.', variante: 'off' };
    case 'role':
      return { titre: 'Accès réservé', texte: 'Ce compte n\'a pas accès à l\'application téléphone. Contactez votre administrateur.', variante: 'info' };
    case 'config':
      return { titre: 'Application mal configurée', texte: 'Adresse du serveur manquante. Contactez votre administrateur.', variante: 'err' };
    case 'service':
      return { titre: 'Service indisponible', texte: 'Le serveur n\'a pas pu traiter la connexion. Réessayez dans un instant.', variante: 'err' };
  }
}
