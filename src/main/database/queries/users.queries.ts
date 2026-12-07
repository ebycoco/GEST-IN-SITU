import { getDatabase } from '../connection';
import { hashPassword, verifyPassword } from '../../auth/local-auth';
import { getSupabaseClient } from '../../sync/supabase-client';
import { networkMonitor } from '../../sync/network-monitor';
import { logAction } from './logs.queries';
import { v4 as uuidv4 } from 'uuid';
import { randomInt } from 'crypto';
import log from 'electron-log';
import { enqueueOutbox, scheduleOutboxProcessing, cancelPendingInsert } from '../../sync/outbox.service';
import { insertAuditLog } from './audit.queries';
import { logAudit } from '../../utils/audit';
import { recordPresenceLogin } from '../../sync/presence.service';
import { isLicenseExpired } from '../../../shared/utils/license';
import { normalizeEmail, normalizePhone, validateEmail, validatePhone } from '../../../shared/utils/contact';
import { upsertCloudUser, type UpsertCloudUserAction } from '../../sync/users-sync.helper';

// Rôles que chaque niveau d'administrateur est autorisé à attribuer à un agent.
// Reflète côté serveur la restriction déjà appliquée côté UI (AgentsPage.visibleRoles) :
// un ADMIN_CENTRE ne doit jamais pouvoir créer/promouvoir un ADMIN_CENTRE, un
// ADMINISTRATEUR_SITE ou un SUPER ADMIN. Sans cette vérification serveur, un appel
// direct à l'IPC (hors UI) pouvait contourner la restriction visuelle.
const ASSIGNABLE_ROLES_BY_CREATOR: Record<string, string[]> = {
  'SUPER ADMIN': [
    'SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE',
    'OPERATEUR_VERIFICATION', 'OPERATEUR_SAISIE', 'OPERATEUR_LOGISTIQUE',
    'OPERATEUR_QUALITE', 'OPERATEUR_INVENTAIRE', 'OPERATEUR_APUREMENT', 'AGENT_CONSULTATION_TERRAIN'
  ],
  'ADMINISTRATEUR_SITE': [
    'ADMIN_CENTRE', 'OPERATEUR_VERIFICATION', 'OPERATEUR_SAISIE',
    'OPERATEUR_LOGISTIQUE', 'OPERATEUR_QUALITE', 'OPERATEUR_INVENTAIRE', 'OPERATEUR_APUREMENT',
    'AGENT_CONSULTATION_TERRAIN'
  ],
  'ADMIN_CENTRE': [
    'OPERATEUR_VERIFICATION', 'OPERATEUR_SAISIE',
    'OPERATEUR_LOGISTIQUE', 'OPERATEUR_QUALITE', 'OPERATEUR_INVENTAIRE', 'OPERATEUR_APUREMENT'
  ],
};

function assertRolesAssignable(creatorRole: string, roles: string[]): void {
  const allowed = ASSIGNABLE_ROLES_BY_CREATOR[creatorRole] || [];
  const forbidden = roles.filter(r => !allowed.includes(r));
  if (forbidden.length > 0) {
    throw new Error(`Accès non autorisé : le rôle "${creatorRole}" ne peut pas attribuer le(s) rôle(s) suivant(s) : ${forbidden.join(', ')}.`);
  }
}

// Règle du 2026-11-22 : un SUPER ADMIN l'est par son RÔLE PRINCIPAL (t_users.role) uniquement.
// Le cloud (garde 0007, règle R6) rejette une ligne t_user_roles 'SUPER ADMIN' envoyée par un poste,
// et les règles cloud 0018 ne reconnaissent un SUPER ADMIN que par t_users.role : accepter 'SUPER ADMIN'
// en rôle secondaire ferait diverger le poste et le cloud. Refus quel que soit l'appelant (y compris
// un SUPER ADMIN). La création d'un SUPER ADMIN en rôle principal (SUPER ADMIN, ROOT via
// createSuperAdminAccount) n'est pas concernée. Fonction pure, sans accès base.
const SUPER_ADMIN_SECONDARY_MESSAGE =
  "Le rôle SUPER ADMIN ne peut pas être un rôle secondaire : il doit être le rôle principal du compte.";

function hasSuperAdminAsSecondary(roles: readonly string[], primaryRole: string | null | undefined): boolean {
  return roles.includes('SUPER ADMIN') && primaryRole !== 'SUPER ADMIN';
}

// Rôle principal résultant d'un updateUser avec roles[] (2026-11-22). Le principal ne doit jamais
// changer par simple effet d'ordre de roles[] (GROUP_CONCAT de getUsers non trié) : un `role`
// explicite présent dans roles[] est respecté (l'écran des agents envoie toujours le principal
// actuel, ou le nouveau principal quand l'ancien a été décoché). Sans `role` exploitable : convention
// historique roles[0] inchangée. Fonction pure, sans accès base.
function resolvePrimaryFromRoles(roles: readonly string[], requestedRole: unknown): string {
  return typeof requestedRole === 'string' && requestedRole && roles.includes(requestedRole)
    ? requestedRole
    : roles[0];
}

// ── Helpers LOT 1b (audit agent-9 : logins, cibles SUPER ADMIN) ─────────────────────────
const LOGIN_TAKEN_MESSAGE = "Ce login est déjà utilisé. Choisissez-en un autre.";
const FORBIDDEN_TARGET_MESSAGE = "Accès non autorisé aux données de ce site";
// Compte ROOT de secours (aucune ligne dans t_users) : même constante que handlers.ts/logs.queries.ts
// (redéclarée ici pour éviter un import circulaire vers la couche IPC).
const FAILSAFE_ROOT_ID = 999999;
const ROOT_ONLY_SUPER_ADMIN_RESET_MESSAGE = "Accès non autorisé : seul le compte ROOT de secours peut réinitialiser le mot de passe d'un Super Admin.";

type Db = NonNullable<ReturnType<typeof getDatabase>>;
type LoginMatch = { id_user: number; login: string; sync_id: string; statut_actif: number; site_id: number | null };

/** Login saisi : chaîne obligatoire, trim + normalisation Unicode NFC (forme stockée), non vide. */
function normalizeLoginInput(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error("Le login est obligatoire.");
  const login = raw.trim().normalize('NFC');
  if (!login) throw new Error("Le login est obligatoire.");
  return login;
}

/** Clé d'unicité d'un login : NFC + minuscules Unicode (« É » = « é », NFC = NFD). */
function loginKey(login: string): string {
  return login.normalize('NFC').toLowerCase();
}

/**
 * Comptes dont le login est équivalent (clé NFC + minuscules) à `login`, hors `excludeId`.
 * Impact mémoire : un SELECT de 5 colonnes sur t_users (une ligne par agent, ordre de grandeur
 * de quelques centaines de lignes) puis comparaison en JS, uniquement lors d'une création ou d'un
 * changement de login (opérations d'administration rares, jamais sur le chemin de login).
 * Limite documentée : la contrainte UNIQUE(login) du schéma reste binaire (non modifiée) ;
 * l'unicité « insensible à la casse/Unicode » est donc garantie par cette garde applicative
 * uniquement (les écritures hors users.queries, ex. synchro cloud, ne passent pas par elle).
 */
function findLoginMatches(db: Db, login: string, excludeId?: number): LoginMatch[] {
  const key = loginKey(login);
  const rows = db.prepare('SELECT id_user, login, sync_id, statut_actif, site_id FROM t_users').all() as LoginMatch[];
  return rows.filter(r => r.id_user !== excludeId && loginKey(r.login) === key);
}

/** Le compte détient-il ce rôle (colonne `role` OU ligne t_user_roles) ? Lecture du COMPTE CIBLE. */
function userHoldsRole(db: Db, userId: number, role: string): boolean {
  return !!db.prepare(
    `SELECT 1 FROM t_users u WHERE u.id_user = @uid AND (u.role = @role OR EXISTS (SELECT 1 FROM t_user_roles r WHERE r.id_user = u.id_user AND r.role = @role))`
  ).get({ uid: userId, role });
}

/**
 * Défense en profondeur : un appelant non SUPER ADMIN ne peut jamais viser (modifier, désactiver,
 * supprimer, réinitialiser le mot de passe de) un compte détenant le rôle SUPER ADMIN, même
 * rattaché à son site. N'inspecte que la CIBLE ; le rôle de l'appelant vient du caller de session.
 */
function assertTargetNotSuperAdmin(db: Db, targetId: number, caller?: { role: string }): void {
  if (!caller || caller.role === 'SUPER ADMIN') return;
  if (userHoldsRole(db, targetId, 'SUPER ADMIN')) {
    throw new Error(FORBIDDEN_TARGET_MESSAGE);
  }
}

// ── Compte « consultation terrain » (téléphone, lecture seule) ──────────────────────────
// Un compte ACTIF par site, partagé, rôle EXCLUSIF, sans centre. Mêmes règles que le cloud
// (supabase/migrations/0024 : index unique partiel + trigger 23514) appliquées ici AVANT
// écriture, pour qu'un poste n'enfile pas une ligne que le cloud refusera.
const CONSULTATION_ROLE = 'AGENT_CONSULTATION_TERRAIN';
const CONSULTATION_EXISTS_MESSAGE = "Un compte consultation terrain existe déjà pour ce site";
const CONSULTATION_EXCLUSIVE_MESSAGE =
  "Le rôle consultation terrain est exclusif : il ne peut être combiné à aucun autre rôle.";
const CONSULTATION_CONVERSION_MESSAGE =
  "Un compte existant ne peut pas être converti vers ou depuis le rôle consultation terrain : créez un nouveau compte.";

/** Refuse un second compte consultation ACTIF sur le site (`excludeId` : le compte modifié). Lecture seule. */
function assertNoOtherActiveConsultation(db: Db, siteId: number, excludeId?: number): void {
  const other = db.prepare(
    'SELECT 1 FROM t_users WHERE role = ? AND statut_actif = 1 AND site_id = ? AND id_user IS NOT ? LIMIT 1'
  ).get(CONSULTATION_ROLE, siteId, excludeId ?? null);
  if (other) throw new Error(CONSULTATION_EXISTS_MESSAGE);
}

/**
 * Colonnes à ajouter aux payloads outbox PARTIELS (désactivation, reset de mot de passe) d'un compte
 * consultation : le trigger cloud 0024 est BEFORE INSERT et s'évalue sur la ligne proposée par l'upsert,
 * même si le compte existe déjà ; sans site_id l'envoi serait refusé (23514). Objet vide pour tout autre rôle.
 */
function consultationPayloadScope(role: string, siteId: number | null | undefined): { site_id?: number | null; centre_id?: null } {
  return role === CONSULTATION_ROLE ? { site_id: siteId ?? null, centre_id: null } : {};
}

export function seedUserFromCloud(userData: {
  login: string;
  password_hash: string;
  role: string;
  nom_user?: string;
  prenom_user?: string;
  site_id: number;
  centre_id?: number;
  sync_id: string;
}) {
  const db = getDatabase()!;
  db.prepare(`
    INSERT OR IGNORE INTO t_users 
      (login, password_hash, role, nom_user, prenom_user, statut_actif, site_id, centre_id, sync_id, is_dirty)
    VALUES 
      (@login, @password_hash, @role, @nom_user, @prenom_user, 1, @site_id, @centre_id, @sync_id, 0)
  `).run({
    login: userData.login,
    password_hash: userData.password_hash,
    role: userData.role,
    nom_user: userData.nom_user || '',
    prenom_user: userData.prenom_user || '',
    site_id: userData.site_id,
    centre_id: userData.centre_id || null,
    sync_id: userData.sync_id,
  });
}

/**
 * Résout les rôles attribués à un utilisateur (multi-rôles via `t_user_roles`), avec
 * fallback sur son rôle unique (`t_users.role`) si aucune ligne n'existe dans
 * `t_user_roles`. Extrait tel quel de la logique historiquement inline dans
 * `authenticateUser` (zéro changement de comportement) pour être réutilisable par le
 * handler IPC `auth:setActiveRole` (validation serveur du rôle actif demandé).
 */
export function resolveGrantedRoles(userId: number, baseRole: string): string[] {
  const db = getDatabase()!;
  const rolesRows = db.prepare('SELECT role FROM t_user_roles WHERE id_user = ?').all(userId) as { role: string }[];
  let roles = rolesRows.map(r => r.role);
  if (roles.length === 0 && baseRole) {
    roles = [baseRole];
  }
  return roles;
}

export async function authenticateUser(login: string, password: string): Promise<any> {
  const db = getDatabase()!;
  
  const user = db.prepare(`
    SELECT u.id_user, u.login, u.password_hash, u.role, u.nom_user, u.prenom_user, u.site_id, u.centre_id, u.sync_id, u.statut_actif,
           s.is_active AS site_is_active, s.expiry_date AS site_expiry_date, s.is_permanent AS site_is_permanent
    FROM t_users u
    LEFT JOIN t_sites s ON u.site_id = s.id
    WHERE u.login = ? AND u.statut_actif = 1
  `).get(login) as any;

  if (!user) return null;

  const valid = verifyPassword(password, user.password_hash);
  if (!valid) return null;

  // Compte consultation terrain : téléphone uniquement. Refus APRÈS vérification du mot de passe et
  // AVANT toute écriture (last_login, présence, journal) ; l'appelant (auth:login) ne démarre alors ni
  // session ni heartbeat. L'erreur levée n'est pas comptée par l'anti-bruteforce (mot de passe correct).
  if (user.role === CONSULTATION_ROLE) {
    throw new Error('COMPTE_TELEPHONE_UNIQUEMENT');
  }

  // VERIFICATION SITE ACTIF ET LICENCE
  if (user.role !== 'SUPER ADMIN' && user.site_id) {
    if (user.site_is_active === 0) {
      throw new Error('SITE_SUSPENDU');
    }

    if (user.site_is_permanent !== 1 && user.site_expiry_date) {
      // Règle A1 (shared/utils/license.ts) : la date d'échéance est le dernier jour utilisable,
      // blocage seulement à partir du lendemain 00:00 UTC.
      if (isLicenseExpired(user.site_expiry_date, new Date())) {
        throw new Error('LICENCE_EXPIREE');
      }
    }
  }

  const roles = resolveGrantedRoles(user.id_user, user.role);

  if (user.role === 'ADMINISTRATEUR_SITE' && !user.centre_id && user.site_id) {
    const mainCentre = db.prepare(`
      SELECT id FROM t_centres
      WHERE site_id = ?
      ORDER BY numero ASC, id ASC
      LIMIT 1
    `).get(user.site_id) as { id: number } | undefined;
    
    if (mainCentre) {
      user.centre_id = mainCentre.id;
    }
  }

  const token = uuidv4();
  db.prepare("UPDATE t_users SET last_login = datetime('now') WHERE id_user = ?").run(user.id_user);

  // Présence agents (Supabase, fire-and-forget) : câblage du login réel (plan d'impact
  // agent-1-architect-pm validé). recordPresenceLogin() ne retourne JAMAIS de Promise
  // (signature `void`) et catche toute erreur réseau/Supabase en interne (cf.
  // presence.service.ts, décision D2) : NE JAMAIS l'await ici, sous peine d'impacter le
  // temps de réponse du login (100% des connexions passent par cette fonction, avec ou
  // sans réseau).
  recordPresenceLogin({
    sync_id: user.sync_id,
    login: user.login,
    site_id: user.site_id ?? null,
    centre_id: user.centre_id ?? null,
    role: user.role,
  });

  try {
    logAction(user.id_user, user.role, 'LOGIN', `Connexion locale de l'utilisateur ${user.login}`);
  } catch (err) {
    log.error('Failed to log authenticateUser action:', err);
  }

  return {
    id_user: user.id_user,
    login: user.login,
    role: user.role,
    roles: roles,
    nom_user: user.nom_user,
    prenom_user: user.prenom_user,
    site_id: user.site_id,
    centre_id: user.centre_id,
    sessionToken: token
  };
}

export function getUserRoles(userId: number): string[] {
  const db = getDatabase()!;
  const rows = db.prepare('SELECT role FROM t_user_roles WHERE id_user = ?').all(userId) as { role: string }[];
  return rows.map(r => r.role);
}

/**
 * @param options.includeSuperAdmins Réservé au compte ROOT de secours : le HANDLER IPC le déduit de
 *   getSecureCurrentUser() (jamais d'un paramètre renderer, CLAUDE.md §3). Par défaut (absent/false) :
 *   comportement historique inchangé, les comptes SUPER ADMIN sont exclus. Quand actif, les SUPER ADMIN
 *   (souvent sans site ni centre) sont inclus quel que soit le filtre site/centre demandé ; les filtres
 *   continuent de s'appliquer aux autres comptes. Requête unique, aucune charge mémoire supplémentaire.
 */
export function getUsers(siteId?: number, centreId?: number, options?: { includeSuperAdmins?: boolean }) {
  const db = getDatabase()!;
  const includeSA = options?.includeSuperAdmins === true;
  let query = `
    SELECT u.*, c.nom AS centre_nom, s.nom AS site_nom,
      (SELECT GROUP_CONCAT(role, ',') FROM t_user_roles WHERE id_user = u.id_user) as roles_concat
    FROM t_users u
    LEFT JOIN t_centres c ON u.centre_id = c.id
    LEFT JOIN t_sites s ON u.site_id = s.id
    WHERE ${includeSA ? '1 = 1' : "u.role != 'SUPER ADMIN'"} AND u.statut_actif != -1
  `;

  const params: any[] = [];
  if (siteId) {
    query += includeSA ? " AND (u.site_id = ? OR u.role = 'SUPER ADMIN')" : ' AND u.site_id = ?';
    params.push(siteId);
  }
  if (centreId) {
    query += includeSA ? " AND (u.centre_id = ? OR u.role = 'SUPER ADMIN')" : ' AND u.centre_id = ?';
    params.push(centreId);
  }
  
  query += ' ORDER BY u.login';
  
  const users = db.prepare(query).all(...params) as any[];
  
  for (const user of users) {
    user.roles = user.roles_concat ? user.roles_concat.split(',') : [];
    if (user.roles.length === 0 && user.role) {
      user.roles = [user.role];
    }
    // Rôle principal toujours en tête (GROUP_CONCAT non trié) : l'écran des agents déduit le
    // principal de roles[0] après une case cochée/décochée. Secondaires : ordre SQL conservé.
    const primaryIdx = user.role ? user.roles.indexOf(user.role) : -1;
    if (primaryIdx > 0) {
      user.roles = [user.role, ...user.roles.filter((_: string, i: number) => i !== primaryIdx)];
    }
    delete user.roles_concat;
    delete user.password_hash;
  }
  return users;
}

export function createUser(data: Record<string, unknown>, caller: { id_user: number; role: string; site_id?: number; centre_id?: number; login?: string }) {
  const db = getDatabase()!;

  // Sécurité (cloisonnement §3) : cantonnement dérivé du rôle ACTIF de la session serveur
  // (caller, transmis par l'appelant via getSecureCurrentUser()), pas d'une re-requête directe
  // sur t_users — pour un compte multi-rôles ayant changé de rôle actif via setActiveRole(),
  // le rôle "primaire" statique en base pouvait diverger du rôle réellement utilisé.
  const creator = caller;
  if (!creator || !['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE'].includes(creator.role)) {
    throw new Error("Accès non autorisé : Rôle insuffisant pour créer un utilisateur.");
  }

  // Si c'est un ADMIN_CENTRE, on utilise son site et son centre. Si c'est un ADMINISTRATEUR_SITE, on utilise son site. Sinon (SUPER ADMIN), on prend data.site_id
  // (résolu plus bas, une fois le rôle principal connu).
  let targetSiteId: number | null | undefined = (creator.role === 'ADMINISTRATEUR_SITE' || creator.role === 'ADMIN_CENTRE') ? creator.site_id : null;
  let targetCentreId: number | null | undefined = creator.role === 'ADMIN_CENTRE' ? creator.centre_id : (data.centre_id ? Number(data.centre_id) : null);
  // Compte consultation terrain : jamais rattaché à un centre (tout centre_id reçu est ignoré).
  const wantsConsultation = data.role === CONSULTATION_ROLE
    || (Array.isArray(data.roles) && data.roles.includes(CONSULTATION_ROLE));
  if (wantsConsultation) targetCentreId = null;

  if (creator.role === 'ADMINISTRATEUR_SITE' && targetCentreId) {
    const centre = db.prepare('SELECT site_id FROM t_centres WHERE id = ?').get(targetCentreId) as { site_id?: number } | undefined;
    if (!centre || centre.site_id !== creator.site_id) {
      throw new Error("Accès non autorisé : Ce centre n'appartient pas à votre site.");
    }
  }

  // LOT 1b (P0-1) : rôles validés AVANT tout calcul. Le rôle principal (t_users.role, celui qui fait
  // foi au login) doit appartenir aux rôles attribués, et l'ensemble (rôles + principal) est soumis à
  // assertRolesAssignable : un `data.role` isolé (ex. 'SUPER ADMIN') ne contourne plus la liste des rôles.
  if (data.roles !== undefined && (!Array.isArray(data.roles) || data.roles.some(r => typeof r !== 'string'))) {
    throw new Error("Format de rôles invalide.");
  }
  if (data.role !== undefined && typeof data.role !== 'string') {
    throw new Error("Format de rôles invalide.");
  }
  const inputRoles = (data.roles as string[] | undefined) || (data.role ? [data.role as string] : ['OPERATEUR_SAISIE']);
  if (inputRoles.length === 0) {
    throw new Error("Au moins un rôle est requis.");
  }
  if (data.role && !inputRoles.includes(data.role as string)) {
    throw new Error("Le rôle principal doit faire partie des rôles attribués.");
  }
  const primaryRole = (data.role as string) || inputRoles[0];
  assertRolesAssignable(creator.role, [...new Set([...inputRoles, primaryRole])]);
  // Règle 2026-11-22 : 'SUPER ADMIN' en rôle secondaire refusé (aucune écriture avant ce contrôle).
  if (hasSuperAdminAsSecondary(inputRoles, primaryRole)) {
    throw new Error(SUPER_ADMIN_SECONDARY_MESSAGE);
  }
  if (wantsConsultation && [...inputRoles, primaryRole].some(r => r !== CONSULTATION_ROLE)) {
    throw new Error(CONSULTATION_EXCLUSIVE_MESSAGE);
  }

  // Site d'un compte créé par un SUPER ADMIN : un compte dont TOUS les rôles sont SUPER ADMIN n'est
  // rattaché à aucun site (NULL) ; sinon un site existant est obligatoire. L'ancien repli `|| 1`
  // rattachait en silence au site 1, inexistant dans le cloud (compte refusé par les autres postes,
  // cf. plan site_id 2026-10-31). En vue globale (aucun site actif), l'écran n'envoie pas de site :
  // il est alors déduit du centre choisi ; un centre d'un autre site que celui envoyé est refusé.
  if (creator.role === 'SUPER ADMIN') {
    if ([...inputRoles, primaryRole].every(r => r === 'SUPER ADMIN')) {
      targetSiteId = null;
      targetCentreId = null;
    } else {
      const centre = targetCentreId
        ? db.prepare('SELECT site_id FROM t_centres WHERE id = ?').get(targetCentreId) as { site_id: number } | undefined
        : undefined;
      if (targetCentreId && !centre) {
        throw new Error("Centre introuvable.");
      }
      const rawSite = data.site_id;
      const siteId = rawSite === undefined || rawSite === null || rawSite === '' ? centre?.site_id : Number(rawSite);
      if (!Number.isInteger(siteId) || (siteId as number) <= 0 || !db.prepare('SELECT 1 FROM t_sites WHERE id = ?').get(siteId)) {
        throw new Error(wantsConsultation
          ? "Un site existant est obligatoire pour ce rôle : sélectionnez un site dans la barre latérale."
          : "Un site existant est obligatoire pour ce rôle : sélectionnez un site dans la barre latérale ou choisissez un centre.");
      }
      if (centre && centre.site_id !== siteId) {
        throw new Error("Ce centre n'appartient pas au site sélectionné.");
      }
      targetSiteId = siteId as number;
    }
  }
  if (wantsConsultation && !targetSiteId) {
    throw new Error("Un site existant est obligatoire pour ce rôle.");
  }

  // LOT 1b (P2-2) : login normalisé (trim + NFC) et obligatoire.
  const loginValue = normalizeLoginInput(data.login);

  // Contact facultatif : validé + normalisé AVANT toute écriture ('' -> NULL).
  const emailValue = normalizeEmail(data.email);
  const telephoneValue = normalizePhone(data.telephone);
  const contactError = validateEmail(emailValue) || validatePhone(telephoneValue);
  if (contactError) throw new Error(contactError);

  const hash = hashPassword(data.password as string);
  const syncId = uuidv4();

  const transaction = db.transaction(() => {
    // LOT 1 : un login déjà utilisé (comparaison insensible à la casse) est TOUJOURS refusé,
    // sans rien modifier et sans révéler le site/rôle du compte existant (l'ancien « upsert par
    // login » écrasait mot de passe/rôle/site d'un compte existant, y compris d'un autre site
    // ou d'un SUPER ADMIN). Seule exception : un compte supprimé définitivement en attente de
    // purge (statut_actif = -1, soft-delete de hardDeleteUser) reste recréable — sa ligne occupe
    // encore la contrainte UNIQUE(login), elle est donc réutilisée (ancien comportement
    // conservé pour ce seul cas, sync_id préservé pour la propagation cloud).
    // LOT 1b (P2-2) : comparaison NFC + minuscules Unicode côté code (findLoginMatches).
    // LOT 1b (P2-1) : une ligne -1 n'est réutilisable que dans le périmètre de l'appelant.
    const sameLogin = findLoginMatches(db, loginValue);
    if (sameLogin.some(u => u.statut_actif !== -1)) {
      throw new Error(LOGIN_TAKEN_MESSAGE);
    }
    let existing: LoginMatch | undefined;
    if (sameLogin.length === 1) {
      existing = sameLogin[0];
    } else if (sameLogin.length > 1) {
      // Plusieurs lignes supprimées (casse/forme différente) : on ne réutilise que celle dont le
      // login est strictement identique, sinon refus propre (jamais d'erreur UNIQUE brute).
      existing = sameLogin.find(u => u.login === loginValue);
      if (!existing) throw new Error(LOGIN_TAKEN_MESSAGE);
    }
    if (existing && creator.role !== 'SUPER ADMIN') {
      if (existing.site_id !== creator.site_id || userHoldsRole(db, existing.id_user, 'SUPER ADMIN')) {
        throw new Error(LOGIN_TAKEN_MESSAGE);
      }
    }
    // La réutilisation d'une ligne supprimée (-1) est une conversion côté cloud (l'ancienne ligne et
    // ses rôles peuvent encore y exister) : refusée si elle traverse la frontière consultation.
    if (existing && userHoldsRole(db, existing.id_user, CONSULTATION_ROLE) !== wantsConsultation) {
      throw new Error(LOGIN_TAKEN_MESSAGE);
    }
    // Unicité vérifiée dans la transaction d'écriture.
    if (wantsConsultation) assertNoOtherActiveConsultation(db, targetSiteId as number, existing?.id_user);

    const outboxItems: Array<{ id: string; table: string; operation: 'INSERT' | 'UPDATE' | 'DELETE'; payload: Record<string, unknown> }> = [];

    if (existing) {
      const userSyncId = existing.sync_id || syncId;
      const result = db.prepare(`
        UPDATE t_users
        SET login = @login, password_hash = @hash, role = @role, nom_user = @nom_user, prenom_user = @prenom_user,
            statut_actif = 1, centre_id = @centre_id, site_id = @site_id, sync_id = @sync_id, is_dirty = 1,
            email = @email, telephone = @telephone
        WHERE id_user = @id
      `).run({
        // Réinitialisation explicite du contact (NULL si non fourni) : jamais d'héritage de l'ancien compte -1.
        email: emailValue,
        telephone: telephoneValue,
        id: existing.id_user,
        login: loginValue,
        hash,
        role: primaryRole,
        nom_user: data.nom_user || '',
        prenom_user: data.prenom_user || '',
        centre_id: targetCentreId,
        site_id: targetSiteId,
        sync_id: userSyncId
      });

      db.prepare('DELETE FROM t_user_roles WHERE id_user = ?').run(existing.id_user);
      const insertStmt = db.prepare('INSERT INTO t_user_roles (id_user, role) VALUES (?, ?)');
      for (const r of inputRoles) {
        insertStmt.run(existing.id_user, r);
      }

      outboxItems.push({
        id: userSyncId,
        table: 't_users',
        operation: 'UPDATE',
        payload: {
          sync_id: userSyncId,
          login: loginValue,
          password_hash: hash,
          role: primaryRole,
          nom_user: data.nom_user || '',
          prenom_user: data.prenom_user || '',
          site_id: targetSiteId,
          centre_id: targetCentreId,
          statut_actif: 1,
          email: emailValue,
          telephone: telephoneValue,
          updated_at: new Date().toISOString()
        }
      });

      outboxItems.push({
        id: `${userSyncId}_roles_del`,
        table: 't_user_roles',
        operation: 'DELETE',
        payload: { sync_id: userSyncId }
      });

      for (const r of inputRoles) {
        outboxItems.push({
          id: `${userSyncId}_${r}`,
          table: 't_user_roles',
          operation: 'INSERT',
          payload: { user_sync_id: userSyncId, role: r }
        });
      }

      return { result, outboxItems };
    }

    const result = db.prepare(`
      INSERT INTO t_users (login, password_hash, role, nom_user, prenom_user, statut_actif, centre_id, site_id, sync_id, is_dirty, email, telephone)
      VALUES (@login, @hash, @role, @nom_user, @prenom_user, 1, @centre_id, @site_id, @sync_id, 1, @email, @telephone)
    `).run({
      email: emailValue,
      telephone: telephoneValue,
      login: loginValue,
      hash, 
      role: primaryRole, 
      nom_user: data.nom_user || '', 
      prenom_user: data.prenom_user || '', 
      centre_id: targetCentreId, 
      site_id: targetSiteId,
      sync_id: syncId 
    });

    const newUserId = result.lastInsertRowid as number;

    const insertStmt = db.prepare('INSERT INTO t_user_roles (id_user, role) VALUES (?, ?)');
    for (const r of inputRoles) {
      insertStmt.run(newUserId, r);
    }

    outboxItems.push({
      id: syncId,
      table: 't_users',
      operation: 'INSERT',
      payload: {
        sync_id: syncId,
        login: loginValue,
        password_hash: hash,
        role: primaryRole,
        nom_user: data.nom_user || '',
        prenom_user: data.prenom_user || '',
        site_id: targetSiteId,
        centre_id: targetCentreId,
        statut_actif: 1,
        email: emailValue,
        telephone: telephoneValue
      }
    });

    for (const r of inputRoles) {
      outboxItems.push({
        id: `${syncId}_${r}`,
        table: 't_user_roles',
        operation: 'INSERT',
        payload: { user_sync_id: syncId, role: r }
      });
    }

    return { result, outboxItems };
  });
  const txResult = transaction();

  if (txResult.outboxItems && txResult.outboxItems.length > 0) {
    for (const item of txResult.outboxItems) {
      enqueueOutbox(item.id, item.table, item.operation, item.payload);
    }
    if (networkMonitor.getState() === 'ONLINE') {
      scheduleOutboxProcessing();
    }
  }

  insertAuditLog(
    caller.login || creator?.role || 'SYSTEM',
    'AGENT',
    `[CREATION] Agent ${loginValue} créé avec succès.`
  );

  // Couverture CRUD_SYNC_WHITELIST (décision utilisateur validée) : la création (ou
  // réactivation) d'un compte utilisateur devient visible cross-poste via t_logs/logAudit(),
  // en plus de insertAuditLog() ci-dessus (t_audit_log local, inchangé). logAudit() résout
  // elle-même site_id/centre_id via la session serveur active (getSecureCurrentUser) —
  // cohérent avec le cloisonnement P0 déjà appliqué au reste de t_logs.
  logAudit(
    caller.login || creator?.role || 'SYSTEM',
    'UTILISATEUR_CREE',
    JSON.stringify({ login: loginValue, role: primaryRole, site_id: targetSiteId, centre_id: targetCentreId })
  );

  return txResult.result;
}

// ── Création d'un SUPER ADMIN par le compte ROOT (remplace l'ancien auth:registerSuperAdmin) ──
const SUPER_ADMIN_PASSWORD_MIN_LENGTH = 12;
// bcrypt ignore silencieusement les octets au-delà de 72 : on refuse plutôt que de tronquer.
const SUPER_ADMIN_PASSWORD_MAX_BYTES = 72;
const SUPER_ADMIN_LOGIN_PATTERN = /^[\p{L}\p{N}._@-]{3,64}$/u;

/**
 * Crée un compte SUPER ADMIN (site_id/centre_id NULL, rôle SUPER ADMIN en t_users ET t_user_roles).
 * Réservé à la session ROOT de secours (id 999999, rôle actif SUPER ADMIN) : `caller` DOIT venir de
 * getSecureCurrentUser(), jamais du renderer. La confirmation par mot de passe ROOT (et son verrou
 * anti-bruteforce) est faite par le handler IPC avant cet appel.
 *
 * Délègue à createUser() — une seule implémentation du quadriptyque transactionnel : transaction
 * SQLite (t_users is_dirty=1 + t_user_roles), unicité de login NFC/insensible à la casse qui voit aussi
 * les comptes supprimés (LOT 1b), enfilage t_outbox INSERT t_users (hash bcrypt seulement, jamais le
 * mot de passe en clair) + t_user_roles, planification de l'envoi si ONLINE, insertAuditLog + logAudit
 * (login et rôle uniquement). Aucune boucle lourde ; coût mémoire négligeable (une seule ligne).
 * Garde d'alignement de l'outbox : site_id/centre_id NULL => aucune référence à vérifier, envoi non bloqué.
 */
export function createSuperAdminAccount(
  data: { login: unknown; nom_user: unknown; prenom_user?: unknown; password: unknown },
  caller: { id_user?: number; role?: string; login?: string } | null | undefined
): { id_user: number; sync_id: string; login: string } {
  if (!caller || caller.id_user !== FAILSAFE_ROOT_ID || caller.role !== 'SUPER ADMIN') {
    throw new Error("Accès refusé. Seul le compte ROOT peut créer un SUPER ADMIN.");
  }
  const login = normalizeLoginInput(data.login);
  if (!SUPER_ADMIN_LOGIN_PATTERN.test(login)) {
    throw new Error("Identifiant invalide : 3 à 64 caractères (lettres, chiffres, point, tiret, tiret bas, @), sans espace.");
  }
  if (typeof data.nom_user !== 'string' || !data.nom_user.trim()) {
    throw new Error("Le nom est obligatoire.");
  }
  if (data.prenom_user !== undefined && data.prenom_user !== null && typeof data.prenom_user !== 'string') {
    throw new Error("Prénom invalide.");
  }
  if (typeof data.password !== 'string' || data.password.length < SUPER_ADMIN_PASSWORD_MIN_LENGTH) {
    throw new Error(`Le mot de passe doit contenir au moins ${SUPER_ADMIN_PASSWORD_MIN_LENGTH} caractères.`);
  }
  if (Buffer.byteLength(data.password, 'utf8') > SUPER_ADMIN_PASSWORD_MAX_BYTES) {
    throw new Error(`Le mot de passe est trop long (${SUPER_ADMIN_PASSWORD_MAX_BYTES} octets maximum).`);
  }

  createUser(
    {
      login,
      password: data.password,
      nom_user: data.nom_user.trim(),
      prenom_user: typeof data.prenom_user === 'string' ? data.prenom_user.trim() : '',
      role: 'SUPER ADMIN',
      roles: ['SUPER ADMIN']
    },
    { id_user: FAILSAFE_ROOT_ID, role: 'SUPER ADMIN', login: caller.login || 'ROOT' }
  );

  const db = getDatabase()!;
  const created = findLoginMatches(db, login).find(u => u.statut_actif === 1);
  if (!created) throw new Error("Création du SUPER ADMIN non confirmée en base.");

  // Trace d'audit explicite (la ligne générique « [CREATION] Agent … » écrite par createUser ne
  // mentionne pas le rôle). Écriture locale seule dans audit_logs (ni t_outbox ni t_logs). Après coup
  // (la transaction de createUser est déjà validée) : insertAuditLog() capture elle-même ses erreurs
  // d'écriture, le try/catch ci-dessous garantit en plus qu'un échec ne peut jamais faire échouer la
  // création. Ni mot de passe ni hash dans le texte.
  try {
    insertAuditLog(
      caller.login || 'ROOT',
      'AGENT',
      `[CRÉATION SUPER ADMIN] Compte ${login} créé par ROOT (ID ${FAILSAFE_ROOT_ID}).`
    );
  } catch (auditErr) {
    log.warn('[createSuperAdminAccount] Trace d\'audit SUPER ADMIN non écrite (création conservée).', auditErr);
  }
  return { id_user: created.id_user, sync_id: created.sync_id, login };
}

// ── Gardes de sécurité LOT 1 « sécurité des comptes agents » ────────────────────────────
// Appelant de session sécurisée (getSecureCurrentUser()) : id_user + rôle ACTIF + site.
type UserCaller = { id_user?: number; role: string; site_id?: number; centre_id?: number; login?: string };

// Prédicat SQL « le compte u est administrateur de site » (rôle primaire OU rôle additionnel
// t_user_roles) — porte sur le COMPTE CIBLE, pas sur la portée de l'appelant (CLAUDE.md §3).
const IS_SITE_ADMIN_SQL = `(u.role = 'ADMINISTRATEUR_SITE' OR EXISTS (SELECT 1 FROM t_user_roles r WHERE r.id_user = u.id_user AND r.role = 'ADMINISTRATEUR_SITE'))`;

/**
 * Refuse qu'un utilisateur désactive / supprime son PROPRE compte (côté serveur : l'id cible est
 * comparé à l'id de la session sécurisée transmise par le handler). Sans `caller.id_user`
 * (appel interne), aucune vérification (comportement historique inchangé).
 */
export function assertNotSelfTarget(targetId: number, caller?: UserCaller): void {
  if (caller && caller.id_user !== undefined && caller.id_user === targetId) {
    throw new Error("Action refusée : vous ne pouvez pas désactiver ni supprimer votre propre compte.");
  }
}

/**
 * Refuse de retirer le DERNIER administrateur de site actif d'un site (désactivation,
 * suppression ou retrait du rôle ADMINISTRATEUR_SITE). Choix documenté : la règle ne s'applique
 * qu'aux appelants NON SUPER ADMIN (le support SUPER ADMIN n'est jamais bloqué). Sans effet si
 * la cible n'est pas un administrateur de site actuellement actif.
 */
export function assertNotLastSiteAdmin(targetId: number, caller?: UserCaller): void {
  if (!caller || caller.role === 'SUPER ADMIN') return;
  const db = getDatabase()!;
  const target = db.prepare(
    `SELECT u.site_id, u.statut_actif, ${IS_SITE_ADMIN_SQL} AS is_admin FROM t_users u WHERE u.id_user = ?`
  ).get(targetId) as { site_id: number | null; statut_actif: number; is_admin: number } | undefined;
  if (!target || target.statut_actif !== 1 || !target.is_admin || target.site_id == null) return;

  const others = db.prepare(
    `SELECT COUNT(*) AS n FROM t_users u WHERE u.site_id = ? AND u.statut_actif = 1 AND u.id_user != ? AND ${IS_SITE_ADMIN_SQL}`
  ).get(target.site_id, targetId) as { n: number };
  if (others.n === 0) {
    throw new Error("Action refusée : ce compte est le dernier administrateur actif du site. Désignez d'abord un autre administrateur de site.");
  }
}

/** Désactivation / suppression d'un compte : cumul des deux gardes ci-dessus. */
export function assertDeactivationAllowed(targetId: number, caller?: UserCaller): void {
  assertNotSelfTarget(targetId, caller);
  assertNotLastSiteAdmin(targetId, caller);
}

/**
 * LOT 1c (P2-1) : une cible en statut -1 (supprimée définitivement, en attente de purge/sync) est
 * traitée comme inexistante par update/delete/hardDelete/reset — sinon un admin la ressusciterait
 * (statut_actif 1 ou 0) en contournant les règles de recréation de createUser (même site, jamais
 * ex-SUPER ADMIN). Lecture seule, exécutée AVANT toute écriture ; la recréation légitime passe
 * uniquement par createUser (qui lit la ligne -1 par son propre chemin).
 */
function assertTargetNotDeleted(db: ReturnType<typeof getDatabase> & object, id: number): void {
  const r = db.prepare('SELECT statut_actif FROM t_users WHERE id_user = ?').get(id) as { statut_actif?: number } | undefined;
  if (r && r.statut_actif === -1) {
    throw new Error("Utilisateur introuvable.");
  }
}

export function updateUser(id: number, data: Record<string, unknown>, creator?: UserCaller) {
  const db = getDatabase()!;

  assertTargetNotDeleted(db, id);
  const targetRow = db.prepare('SELECT site_id, centre_id, role, login, statut_actif FROM t_users WHERE id_user = ?').get(id) as { site_id?: number; centre_id?: number | null; role?: string; login?: string; statut_actif?: number } | undefined;
  const targetIsConsultation = userHoldsRole(db, id, CONSULTATION_ROLE);

  // Compte consultation : géré (mot de passe compris) par SUPER ADMIN ou ADMINISTRATEUR_SITE seulement,
  // d'après le rôle ACTIF de la session (le site de l'appelant est contrôlé juste après).
  if (creator && targetIsConsultation && !['SUPER ADMIN', 'ADMINISTRATEUR_SITE'].includes(creator.role)) {
    throw new Error(FORBIDDEN_TARGET_MESSAGE);
  }

  // LOT 1b (P2-3) : password_hash n'est JAMAIS accepté de l'extérieur — seul le hash calculé ici
  // à partir de data.password (hashPassword) est posé. Aucun appelant interne ne le fournit
  // (le seul appelant de updateUser est le handler users:update).
  delete data.password_hash;

  // LOT 1b (P1-2) : statut_actif validé AVANT toute garde, strictement 0 ou 1 numérique
  // (Number("0x1") === 1 contournait les gardes alors que SQLite aurait stocké le TEXTE ; -1 est
  // réservé à hardDeleteUser). Le type number garanti rend toute normalisation ultérieure inutile.
  if (data.statut_actif !== undefined) {
    const st = data.statut_actif;
    if (typeof st !== 'number' || !Number.isInteger(st) || (st !== 0 && st !== 1)) {
      throw new Error("Valeur de statut invalide.");
    }
  }

  if (creator && creator.role !== 'SUPER ADMIN') {
    if (!targetRow || targetRow.site_id !== creator.site_id) {
      throw new Error(FORBIDDEN_TARGET_MESSAGE);
    }
    // LOT 1b (P1-1) : cible SUPER ADMIN interdite à un non-SUPER ADMIN (même rattachée au site).
    assertTargetNotSuperAdmin(db, id, creator);

    // LOT 1b (P1-3) : un ADMIN_CENTRE reste cantonné à SON centre et ne vise ni un administrateur de
    // site ni un autre ADMIN_CENTRE. Le centre de l'appelant vient du caller de session.
    if (creator.role === 'ADMIN_CENTRE') {
      if (creator.centre_id == null || targetRow.centre_id !== creator.centre_id
          || userHoldsRole(db, id, 'ADMINISTRATEUR_SITE') || userHoldsRole(db, id, 'ADMIN_CENTRE')) {
        throw new Error(FORBIDDEN_TARGET_MESSAGE);
      }
      if (data.centre_id !== undefined) {
        const c = data.centre_id;
        if (c !== null && c !== '' && c !== 0 && Number(c) !== creator.centre_id) {
          throw new Error("Accès non autorisé : cet agent doit rester dans votre centre.");
        }
        data.centre_id = creator.centre_id; // centre forcé
      }
    }
  }

  // Règle ROOT (2026-11-01) : poser un mot de passe sur un compte détenant SUPER ADMIN (colonne role
  // OU t_user_roles de la CIBLE) est réservé au compte ROOT de secours, comme resetAgentPassword.
  // Sans cette garde, un SUPER ADMIN (qui saute toutes les gardes ci-dessus) contournait la règle via
  // users:update { password }. Même test de présence que le hachage plus bas (`data.password` truthy).
  // Exceptions : modifier SON PROPRE compte (cible = appelant) reste permis ; les autres champs
  // (nom, etc.) d'un autre SUPER ADMIN restent modifiables ; appel interne sans creator inchangé.
  // Garde LOCALE : assertTargetNotSuperAdmin (partagé) n'est pas modifié. Aucune écriture avant ce contrôle.
  if (creator && data.password && creator.id_user !== id) {
    const callerIsRoot = creator.id_user === FAILSAFE_ROOT_ID && creator.role === 'SUPER ADMIN';
    if (!callerIsRoot && userHoldsRole(db, id, 'SUPER ADMIN')) {
      throw new Error(creator.role === 'SUPER ADMIN' ? ROOT_ONLY_SUPER_ADMIN_RESET_MESSAGE : FORBIDDEN_TARGET_MESSAGE);
    }
  }

  // ── Validations préalables (aucune écriture avant qu'elles passent toutes) ──────────
  // Rôles : seuls les rôles NOUVELLEMENT attribués (absents des rôles actuels de la cible)
  // sont soumis à assertRolesAssignable. Un rôle déjà détenu (ex. ADMINISTRATEUR_SITE
  // renvoyé tel quel par le formulaire alors que sa case est masquée) n'est jamais refusé,
  // mais un rôle que l'appelant ne peut pas attribuer ne peut toujours pas être AJOUTÉ.
  // data.role seul (sans roles[]) est validé de la même façon (élévation SUPER ADMIN fermée).
  if (data.roles !== undefined && !Array.isArray(data.roles)) {
    throw new Error("Format de rôles invalide.");
  }
  const inputRoles = data.roles as string[] | undefined;
  if (inputRoles && inputRoles.length === 0) {
    throw new Error("Au moins un rôle est requis.");
  }
  if (creator) {
    const requested = new Set<string>(inputRoles ?? []);
    if (typeof data.role === 'string' && data.role) requested.add(data.role);
    const current = new Set<string>(getUserRoles(id));
    if (targetRow?.role) current.add(targetRow.role);
    assertRolesAssignable(creator.role, [...requested].filter(r => !current.has(r)));

    // Retrait du rôle ADMINISTRATEUR_SITE au dernier administrateur du site : refusé.
    if (inputRoles && !inputRoles.includes('ADMINISTRATEUR_SITE')) {
      assertNotLastSiteAdmin(id, creator);
    }
    // Désactivation (statut_actif != 1) : auto-désactivation + dernier administrateur.
    if (data.statut_actif !== undefined && data.statut_actif !== 1) {
      assertDeactivationAllowed(id, creator);
    }
    // Centre : tout appelant non SUPER ADMIN ne peut affecter qu'un centre de SON site.
    if (creator.role !== 'SUPER ADMIN' && data.centre_id) {
      const centre = db.prepare('SELECT site_id FROM t_centres WHERE id = ?').get(Number(data.centre_id)) as { site_id?: number } | undefined;
      if (!centre || centre.site_id !== creator.site_id) {
        throw new Error("Accès non autorisé : Ce centre n'appartient pas à votre site.");
      }
    }
    // Site : changement réservé au SUPER ADMIN, vers un site existant.
    if (data.site_id !== undefined) {
      if (creator.role !== 'SUPER ADMIN') {
        if (Number(data.site_id) !== targetRow?.site_id) {
          throw new Error("Accès non autorisé : seul un SUPER ADMIN peut changer le site d'un agent.");
        }
        delete data.site_id; // valeur identique à l'actuelle : champ ignoré
      } else if (!db.prepare('SELECT 1 FROM t_sites WHERE id = ?').get(Number(data.site_id))) {
        throw new Error("Site cible introuvable.");
      }
    }
  }

  // Règle 2026-11-22 : 'SUPER ADMIN' ne peut pas DEVENIR un rôle secondaire par modification, quel
  // que soit l'appelant. État final calculé comme l'écriture plus bas : rôles = roles[] envoyés (sinon
  // lignes t_user_roles actuelles, non touchées) ; principal = resolvePrimaryFromRoles (data.role s'il
  // figure dans roles[], sinon roles[0]) si roles[] est envoyé, sinon data.role, sinon le principal actuel.
  // Compte HISTORIQUE détenant déjà SUPER ADMIN en secondaire : non bloqué (pas de modification ni
  // de suppression automatique de ses données), comportement d'écriture antérieur inchangé.
  // Lectures seules, avant toute écriture.
  {
    const finalRoles = inputRoles ?? getUserRoles(id);
    const finalPrimary = inputRoles
      ? resolvePrimaryFromRoles(inputRoles, data.role)
      : (typeof data.role === 'string' && data.role ? data.role : targetRow?.role);
    if (hasSuperAdminAsSecondary(finalRoles, finalPrimary)
        && !hasSuperAdminAsSecondary(getUserRoles(id), targetRow?.role)) {
      throw new Error(SUPER_ADMIN_SECONDARY_MESSAGE);
    }
  }

  // Consultation terrain : ni conversion, ni second rôle, ni centre ; unicité par site à la
  // réactivation ou au changement de site. Lectures seules, avant toute écriture.
  {
    const requestedRoles = [...(inputRoles ?? []), ...(typeof data.role === 'string' && data.role ? [data.role] : [])];
    if (!targetIsConsultation) {
      if (requestedRoles.includes(CONSULTATION_ROLE)) throw new Error(CONSULTATION_CONVERSION_MESSAGE);
    } else {
      if (requestedRoles.some(r => r !== CONSULTATION_ROLE)) {
        throw new Error(requestedRoles.includes(CONSULTATION_ROLE) ? CONSULTATION_EXCLUSIVE_MESSAGE : CONSULTATION_CONVERSION_MESSAGE);
      }
      if (data.centre_id !== undefined) {
        if (data.centre_id !== null && data.centre_id !== '' && data.centre_id !== 0) {
          throw new Error("Le compte consultation terrain n'est rattaché à aucun centre.");
        }
        data.centre_id = null;
      }
      const finalStatut = data.statut_actif ?? targetRow?.statut_actif;
      const finalSite = data.site_id !== undefined ? Number(data.site_id) : targetRow?.site_id;
      if (finalStatut === 1 && (targetRow?.statut_actif !== 1 || finalSite !== targetRow?.site_id)) {
        if (!finalSite) throw new Error("Un site existant est obligatoire pour ce rôle.");
        assertNoOtherActiveConsultation(db, finalSite, id);
      }
    }
  }

  // Login : trim + NFC, non vide, unicité NFC/minuscules Unicode (hors le compte lui-même) — LOT 1b P2-2.
  if (data.login !== undefined) {
    const newLogin = normalizeLoginInput(data.login);
    data.login = newLogin;
    if (newLogin !== targetRow?.login && findLoginMatches(db, newLogin, id).length > 0) {
      throw new Error(LOGIN_TAKEN_MESSAGE);
    }
  }

  // Contact (email/téléphone) : validé + normalisé AVANT toute écriture. Une clé n'est conservée
  // que si elle diffère de la valeur locale actuelle (après normalisation) : une clé absente ou
  // inchangée est retirée de data -> ni colonne posée, ni clé dans le payload outbox.
  let contactChanged = false;
  if (data.email !== undefined || data.telephone !== undefined) {
    const current = db.prepare('SELECT email, telephone FROM t_users WHERE id_user = ?').get(id) as { email?: string | null; telephone?: string | null } | undefined;
    // P1-A : on normalise et on compare à la valeur locale AVANT de valider. Une valeur inchangée
    // (y compris un contact historique invalide, ex. téléphone sans '+') est ignorée sans validation
    // et n'est jamais réécrite ; toute valeur qui DIFFÈRE reste validée (aucune valeur invalide écrite).
    if (data.email !== undefined) {
      const email = normalizeEmail(data.email);
      if (email === normalizeEmail(current?.email)) {
        delete data.email;
      } else {
        const err = validateEmail(email);
        if (err) throw new Error(err);
        data.email = email;
        contactChanged = true;
      }
    }
    if (data.telephone !== undefined) {
      const tel = normalizePhone(data.telephone);
      if (tel === normalizePhone(current?.telephone)) {
        delete data.telephone;
      } else {
        const err = validatePhone(tel);
        if (err) throw new Error(err);
        data.telephone = tel;
        contactChanged = true;
      }
    }
    // Une seule des deux clés modifiée : le payload outbox porte les deux (valeurs locales à jour).
    if (contactChanged) {
      data.email = data.email !== undefined ? data.email : normalizeEmail(current?.email);
      data.telephone = data.telephone !== undefined ? data.telephone : normalizePhone(current?.telephone);
    }
  }

  if (data.password) {
    data.password_hash = hashPassword(data.password as string);
    delete data.password;
  }

  if (inputRoles) {
    data.role = resolvePrimaryFromRoles(inputRoles, data.role);
  }
  delete data.roles;

  // sync_id, is_dirty et last_login ne sont plus modifiables via cette fonction : sync_id est
  // l'identité de sync, is_dirty est déjà forcé à 1 par la requête, last_login est écrit par
  // authenticateUser. site_id n'atteint ce point que pour un SUPER ADMIN (validé ci-dessus)
  // ou un appel interne sans creator (comportement historique).
  const allowedUserColumns = [
    'login', 'password_hash', 'role', 'nom_user', 'prenom_user',
    'statut_actif', 'site_id', 'centre_id', 'email', 'telephone'
  ];

  const filteredKeys = Object.keys(data).filter(k => allowedUserColumns.includes(k));
  
  const transaction = db.transaction(() => {
    // ── 0. Récupération du sync_id courant de l'utilisateur ──────────────────────
    // login inclus ici pour le message d'audit final : data.login n'est présent que si
    // l'appel modifiait justement le login (rare), sinon le login réel doit être relu.
    const user = db.prepare('SELECT sync_id, login FROM t_users WHERE id_user = ?').get(id) as { sync_id: string; login: string } | undefined;

    let result = { changes: 0 };
    const outboxItems: Array<{ id: string; table: string; operation: 'INSERT' | 'UPDATE' | 'DELETE'; payload: Record<string, unknown> }> = [];

    if (filteredKeys.length > 0) {
      const fields = filteredKeys.map(k => `${k} = @${k}`).join(', ');
      const params: Record<string, unknown> = {};
      filteredKeys.forEach(k => {
        params[k] = data[k];
      });
      params.id = id;
      
      // ── 1. Mise à jour locale immédiate ─────────────────────────────────────────
      try {
        result = db.prepare(`UPDATE t_users SET ${fields}, updated_at = datetime('now'), is_dirty = 1 WHERE id_user = @id`).run(params);
      } catch (err: any) {
        console.error("ERREUR SQL:", err);
        throw err;
      }
      if (result.changes === 0) {
        throw new Error("Utilisateur introuvable ou aucune donnée n'a été modifiée.");
      }
    }

    if (inputRoles) {
      try {
        db.prepare('DELETE FROM t_user_roles WHERE id_user = ?').run(id);
        const insertStmt = db.prepare('INSERT INTO t_user_roles (id_user, role) VALUES (?, ?)');
        for (const r of inputRoles) {
          insertStmt.run(id, r);
        }
        db.prepare("UPDATE t_users SET is_dirty = 1, updated_at = datetime('now') WHERE id_user = ?").run(id);
      } catch (err: any) {
        console.error("ERREUR SQL:", err);
        throw err;
      }
      result.changes = 1;
    }

    // ── 2. Enfilage outbox UPDATE (après confirmation des changements SQLite) ───
    if (user?.sync_id && result.changes > 0) {
      let updatedUser;
      try {
        updatedUser = db.prepare(
          'SELECT login, password_hash, role, nom_user, prenom_user, statut_actif, site_id, centre_id FROM t_users WHERE id_user = ?'
        ).get(id) as any;
      } catch (err: any) {
        console.error("ERREUR SQL:", err);
        throw err;
      }

      // P1-B : enqueueOutbox REMPLACE le payload d'une entrée en attente (pas de fusion). Si une
      // entrée t_users PENDING/ERROR existe pour ce sync_id et porte un contact (modifié hors
      // ligne), et que cet appel ne change pas le contact, on reporte ces deux clés (valeurs de
      // l'entrée en attente) dans le nouveau payload pour ne pas les perdre. Lecture seule,
      // dans la transaction ; toute erreur de lecture/parsing -> aucun report (comportement
      // historique). Sans contact en attente, le payload reste strictement identique.
      let pendingContact: { email?: string | null; telephone?: string | null } | null = null;
      if (!contactChanged) {
        try {
          const pending = db.prepare(
            "SELECT payload FROM t_outbox WHERE id = ? AND table_name = 't_users' AND status IN ('PENDING','ERROR')"
          ).get(user.sync_id) as { payload?: string } | undefined;
          if (pending?.payload) {
            const prev = JSON.parse(pending.payload) as Record<string, unknown>;
            if ('email' in prev || 'telephone' in prev) {
              pendingContact = {
                ...('email' in prev ? { email: normalizeEmail(prev.email) } : {}),
                ...('telephone' in prev ? { telephone: normalizePhone(prev.telephone) } : {})
              };
            }
          }
        } catch (e) {
          console.error('[updateUser] Lecture du contact en attente (outbox) impossible, aucun report :', e);
        }
      }

      outboxItems.push({
        id: user.sync_id,
        table: 't_users',
        operation: 'UPDATE',
        payload: {
          sync_id: user.sync_id,
          ...updatedUser,
          // Contact : inclus UNIQUEMENT si modifié dans cet appel (sinon payload strictement
          // inchangé -> un toggle de statut ne pousse jamais un contact local périmé),
          // ou reporté depuis une entrée outbox en attente (P1-B).
          ...(contactChanged ? { email: data.email as string | null, telephone: data.telephone as string | null } : {}),
          ...(pendingContact ?? {}),
          updated_at: new Date().toISOString()
        }
      });

      if (inputRoles) {
        outboxItems.push({
          id: `${user.sync_id}_roles_del`,
          table: 't_user_roles',
          operation: 'DELETE',
          payload: { sync_id: user.sync_id }
        });

        for (const r of inputRoles) {
          outboxItems.push({
            id: `${user.sync_id}_${r}`,
            table: 't_user_roles',
            operation: 'INSERT',
            payload: { user_sync_id: user.sync_id, role: r }
          });
        }
      }
    }

    return { result, outboxItems, user };
  });
  const txResult = transaction();

  if (txResult.outboxItems && txResult.outboxItems.length > 0) {
    for (const item of txResult.outboxItems) {
      enqueueOutbox(item.id, item.table, item.operation, item.payload);
    }
    if (networkMonitor.getState() === 'ONLINE') {
      scheduleOutboxProcessing();
    }
  }

  insertAuditLog(
    creator?.login || creator?.role || 'SYSTEM',
    'AGENT',
    // Jamais d'email/téléphone dans l'audit : seule la mention « contact modifié ».
    `[MODIFICATION] Agent ID ${id} (Login: ${txResult.user?.login || (data.login as string | undefined) || 'Inconnu'}) mis à jour avec succès.${contactChanged ? ' Contact modifié.' : ''}`
  );

  return txResult.result;
}

export function deleteUser(id: number, creator?: UserCaller) {
  const db = getDatabase()!;

  if (creator && !['SUPER ADMIN', 'ADMINISTRATEUR_SITE'].includes(creator.role)) {
    throw new Error("Accès non autorisé : Rôle insuffisant pour désactiver un agent.");
  }

  assertTargetNotDeleted(db, id); // LOT 1c (P2-1) : cible -1 = introuvable (deleteUser la repasserait à 0)

  if (creator && creator.role !== 'SUPER ADMIN') {
    const target = db.prepare('SELECT site_id FROM t_users WHERE id_user = ?').get(id) as { site_id?: number } | undefined;
    if (!target || target.site_id !== creator.site_id) {
      throw new Error("Accès non autorisé aux données de ce site");
    }
    // LOT 1b (P1-1) : cible SUPER ADMIN interdite à un non-SUPER ADMIN.
    assertTargetNotSuperAdmin(db, id, creator);
  }

  // LOT 1 : pas d'auto-désactivation, pas de retrait du dernier administrateur de site.
  assertDeactivationAllowed(id, creator);

  // Trace d'audit
  const user = db.prepare('SELECT sync_id, login, password_hash, role, site_id FROM t_users WHERE id_user = ?').get(id) as { sync_id: string; login: string; password_hash: string; role: string; site_id: number | null } | undefined;
  if (user) {
    insertAuditLog(
      creator?.login || 'ADMIN',
      'VALIDATION',
      `[SUPPRESSION] Par ${creator?.login || 'ADMIN'} sur t_users (ID: ${id})`
    );
  }

  // Soft-delete local immédiat (statut_actif = 0)
  const result = db.prepare("UPDATE t_users SET statut_actif = 0, updated_at = datetime('now'), is_dirty = 1 WHERE id_user = ?").run(id);
  if (result.changes === 0) {
    throw new Error("Accès non autorisé aux données de ce site");
  }

  if (user?.sync_id) {
    // Payload t_users : login/password_hash/role obligatoires (NOT NULL côté Supabase,
    // voir invariant documenté sur enqueueOutbox — remplacement intégral du payload en
    // attente, jamais une fusion).
    enqueueOutbox(user.sync_id, 't_users', 'UPDATE', {
      sync_id: user.sync_id,
      login: user.login,
      password_hash: user.password_hash,
      role: user.role,
      ...consultationPayloadScope(user.role, user.site_id),
      statut_actif: 0,
      updated_at: new Date().toISOString()
    });
    if (networkMonitor.getState() === 'ONLINE') {
      scheduleOutboxProcessing();
    }
  }

  return result;
}

export type HardDeleteOutcome = 'deleted' | 'deactivated';

/**
 * L2-3 : heuristique PRUDENTE d'activité métier locale d'un agent (en cas de doute : activité).
 * Lecture seule, deux requêtes bornées par LIMIT 1 :
 *  1. t_cartes.created_by = id local (indexé) ;
 *  2. t_cartes : login de l'agent dans agent_saisie / agent_distributeur / agent_signalement_absence /
 *     agent_resolution_absence / doublon_declare_par / doublon_annule_par / apurement_correction_par /
 *     apurement_annulation_par (colonnes texte non indexées : un seul balayage, arrêt au 1er hit) ;
 *  3. t_logs de l'agent (id_user ou login_user) dont l'action n'est pas 'LOGIN'.
 * Les ids locaux et cloud étant indépendants, ce test ne prédit pas toujours le 23503 cloud
 * (filet prévu séparément côté outbox).
 */
function agentHasBusinessActivity(db: ReturnType<typeof getDatabase> & object, id: number, login: string): boolean {
  if (db.prepare('SELECT 1 FROM t_cartes WHERE created_by = ? LIMIT 1').get(id)) return true;
  if (db.prepare(`SELECT 1 FROM t_cartes WHERE
      agent_saisie = @l COLLATE NOCASE OR agent_distributeur = @l COLLATE NOCASE
      OR agent_signalement_absence = @l COLLATE NOCASE OR agent_resolution_absence = @l COLLATE NOCASE
      OR doublon_declare_par = @l COLLATE NOCASE OR doublon_annule_par = @l COLLATE NOCASE
      OR apurement_correction_par = @l COLLATE NOCASE OR apurement_annulation_par = @l COLLATE NOCASE
      LIMIT 1`).get({ l: login })) return true;
  if (db.prepare("SELECT 1 FROM t_logs WHERE (id_user = @i OR login_user = @l) AND action <> 'LOGIN' LIMIT 1").get({ i: id, l: login })) return true;
  return false;
}

export function hardDeleteUser(id: number, creator?: UserCaller): { changes: number; outcome: HardDeleteOutcome } {
  const db = getDatabase()!;

  if (creator && !['SUPER ADMIN', 'ADMINISTRATEUR_SITE'].includes(creator.role)) {
    throw new Error("Accès non autorisé : Rôle insuffisant pour supprimer définitivement un agent.");
  }

  assertTargetNotDeleted(db, id); // LOT 1c (P2-1) : cible déjà -1 = introuvable (évite un DELETE outbox redondant)

  if (creator && creator.role !== 'SUPER ADMIN') {
    const target = db.prepare('SELECT site_id FROM t_users WHERE id_user = ?').get(id) as { site_id?: number } | undefined;
    if (!target || target.site_id !== creator.site_id) {
      throw new Error("Accès non autorisé aux données de ce site");
    }
    // LOT 1b (P1-1) : cible SUPER ADMIN interdite à un non-SUPER ADMIN.
    assertTargetNotSuperAdmin(db, id, creator);
  }

  // LOT 1 : pas d'auto-suppression, pas de retrait du dernier administrateur de site.
  assertDeactivationAllowed(id, creator);

  const user = db.prepare('SELECT sync_id, login, password_hash, role, site_id FROM t_users WHERE id_user = ?').get(id) as { sync_id: string | null; login: string; password_hash: string; role: string; site_id: number | null } | undefined;
  if (!user) return { changes: 0, outcome: 'deleted' as HardDeleteOutcome };
  const userSyncId = user.sync_id;

  // L2-3 : un agent ayant une activité métier locale n'est JAMAIS supprimé (le DELETE cloud
  // échouerait en 23503 sur les FK t_cartes.created_by / t_logs.id_user et laisserait une ligne
  // zombie -1). On le désactive à la place (statut 0, UPDATE outbox comme deleteUser) ; idempotent
  // si l'agent est déjà désactivé. Les gardes ci-dessus (rôle, site, auto, dernier admin, SUPER
  // ADMIN, cible -1) ont déjà été appliquées. Lecture seule + une écriture : pas de transaction
  // supplémentaire nécessaire (même modèle que deleteUser).
  if (agentHasBusinessActivity(db, id, user.login)) {
    insertAuditLog(
      creator?.login || 'ADMIN',
      'VALIDATION',
      `[DESACTIVATION] Par ${creator?.login || 'ADMIN'} sur t_users (ID: ${id}) : suppression définitive remplacée par une désactivation (activité enregistrée).`
    );
    const upd = db.prepare("UPDATE t_users SET statut_actif = 0, updated_at = datetime('now'), is_dirty = 1 WHERE id_user = ?").run(id);
    if (upd.changes === 0) {
      throw new Error("Accès non autorisé aux données de ce site");
    }
    if (userSyncId) {
      // Si l'INSERT de l'agent est encore en attente (jamais synchronisé), on y reporte
      // statut_actif = 0 (enqueueOutbox remplace le payload intégralement : un UPDATE partiel
      // écraserait l'INSERT et perdrait site_id/etc.). Sinon : UPDATE au payload t_users complet.
      const pendingInsert = db.prepare("SELECT payload FROM t_outbox WHERE id = ? AND table_name = 't_users' AND operation = 'INSERT' AND status = 'PENDING'").get(userSyncId) as { payload: string } | undefined;
      let queued = false;
      if (pendingInsert) {
        try {
          const p = JSON.parse(pendingInsert.payload) as Record<string, unknown>;
          enqueueOutbox(userSyncId, 't_users', 'INSERT', { ...p, statut_actif: 0 });
          queued = true;
        } catch {
          queued = false; // payload illisible : repli sur l'UPDATE complet ci-dessous
        }
      }
      if (!queued) {
        enqueueOutbox(userSyncId, 't_users', 'UPDATE', {
          sync_id: userSyncId,
          login: user.login,
          password_hash: user.password_hash,
          role: user.role,
          ...consultationPayloadScope(user.role, user.site_id),
          statut_actif: 0,
          updated_at: new Date().toISOString()
        });
      }
      if (networkMonitor.getState() === 'ONLINE') {
        scheduleOutboxProcessing();
      }
    }
    return { changes: upd.changes, outcome: 'deactivated' as HardDeleteOutcome };
  }

  // Trace d'audit
  insertAuditLog(
    creator?.login || 'ADMIN',
    'VALIDATION',
    `[SUPPRESSION] Par ${creator?.login || 'ADMIN'} sur t_users (ID: ${id})`
  );

  // Marquer temporairement en local comme supprimé (statut_actif = -1, is_dirty = -1)
  const result = db.prepare("UPDATE t_users SET statut_actif = -1, is_dirty = -1, updated_at = datetime('now') WHERE id_user = ?").run(id);
  if (result.changes === 0) {
    throw new Error("Accès non autorisé aux données de ce site");
  }

  // Enfilage outbox DELETE
  if (userSyncId) {
    const wasLocalOnly = cancelPendingInsert(userSyncId, 't_users');
    if (!wasLocalOnly) {
      enqueueOutbox(userSyncId, 't_users', 'DELETE', { sync_id: userSyncId });
      if (networkMonitor.getState() === 'ONLINE') {
        scheduleOutboxProcessing();
      }
    } else {
      // Si l'utilisateur n'a jamais été synchronisé, suppression physique immédiate.
      // t_logs(id_user) référence t_users(id_user) sans ON DELETE (FK canonique, V72) : les logs
      // de l'agent sont détachés (id_user = NULL, login conservé dans login_user) avant la
      // suppression, le tout dans une seule transaction (aucun état partiel). is_dirty de t_logs
      // non modifié : sa propagation passe uniquement par t_outbox, ce détachement reste local.
      // UPDATE conditionné à l'existence d'une ligne : sur une FK t_logs encore cassée, un UPDATE
      // de t_logs lèverait « no such table » (même garde que purgeLocalUserAfterCloudDelete).
      db.transaction(() => {
        if (db.prepare('SELECT 1 FROM t_logs WHERE id_user = ? LIMIT 1').get(id)) {
          db.prepare('UPDATE t_logs SET id_user = NULL WHERE id_user = ?').run(id);
        }
        db.prepare('DELETE FROM t_user_roles WHERE id_user = ?').run(id);
        db.prepare('DELETE FROM t_users WHERE id_user = ?').run(id);
      })();
    }
  }

  return { ...result, outcome: 'deleted' as HardDeleteOutcome };
}

// SEC fix : génère un mot de passe temporaire aléatoire, unique par appel, communicable
// à l'oral (8 caractères, alphabet restreint sans caractères ambigus 0/O, 1/l/I).
// Utilise crypto.randomInt (CSPRNG Node natif) plutôt qu'un ad-hoc Math.random()
// afin de garantir l'imprévisibilité du mot de passe temporaire.
function generateTemporaryPassword(): string {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  let pwd = '';
  for (let i = 0; i < 8; i++) {
    pwd += alphabet[randomInt(alphabet.length)];
  }
  return pwd;
}

export function resetAgentPassword(targetUserId: number, caller: { id_user: number; role: string; site_id?: number }): { success: boolean; temporaryPassword: string } {
  const db = getDatabase()!;

  // Sécurité (cloisonnement §3) : cantonnement dérivé du rôle ACTIF de la session serveur
  // (caller, transmis par l'appelant via getSecureCurrentUser()), pas d'une re-requête directe
  // sur t_users — pour un compte multi-rôles ayant changé de rôle actif via setActiveRole(),
  // le rôle "primaire" statique en base pouvait diverger du rôle réellement utilisé.
  if (!caller || !['SUPER ADMIN', 'ADMINISTRATEUR_SITE'].includes(caller.role)) {
    throw new Error("Accès non autorisé : Rôle insuffisant pour réinitialiser un mot de passe.");
  }
  
  const target = db.prepare('SELECT site_id, login, sync_id, role FROM t_users WHERE id_user = ?').get(targetUserId) as { site_id?: number; login: string; sync_id: string; role: string } | undefined;
  if (!target) {
    throw new Error("L'agent cible n'existe pas.");
  }
  assertTargetNotDeleted(db, targetUserId); // LOT 1c (P2-1) : cible -1 = introuvable, aucun reset de mot de passe

  if (caller.role === 'ADMINISTRATEUR_SITE' && caller.site_id !== target.site_id) {
    throw new Error("Accès non autorisé : L'agent cible n'appartient pas à votre site.");
  }
  // Règle ROOT (2026-10-31) : seule la session du compte ROOT de secours (id 999999, rôle actif
  // SUPER ADMIN, issue de getSecureCurrentUser()) peut réinitialiser le mot de passe d'un SUPER ADMIN.
  // ROOT peut aussi viser un ADMINISTRATEUR_SITE de n'importe quel site (aucune borne de site).
  // - ADMINISTRATEUR_SITE -> SUPER ADMIN : refusé (message LOT 1b historique, inchangé).
  // - SUPER ADMIN normal  -> SUPER ADMIN : refusé (resserrement : l'ancien assertTargetNotSuperAdmin
  //   laissait passer tout appelant SUPER ADMIN). Garde LOCALE à cette fonction : assertTargetNotSuperAdmin
  //   n'est pas modifié car partagé avec updateUser/deleteUser/hardDeleteUser.
  // userHoldsRole inspecte la CIBLE (colonne role OU t_user_roles), jamais l'appelant.
  const callerIsRoot = caller.id_user === FAILSAFE_ROOT_ID && caller.role === 'SUPER ADMIN';
  if (!callerIsRoot && userHoldsRole(db, targetUserId, 'SUPER ADMIN')) {
    throw new Error(
      caller.role === 'SUPER ADMIN'
        ? ROOT_ONLY_SUPER_ADMIN_RESET_MESSAGE
        : FORBIDDEN_TARGET_MESSAGE
    );
  }

  // SEC fix : l'ancienne implémentation réutilisait une valeur FIXE (DEFAULT_TEMP_PASSWORD
  // ou 'cnam2026!'), identique à chaque réinitialisation pour tout agent — un attaquant
  // connaissant cette constante pouvait se connecter à la place de n'importe quel agent
  // fraîchement réinitialisé. Générer un mot de passe aléatoire unique par appel.
  // Le mot de passe en clair n'est JAMAIS persisté ni loggé : seul son hash (ci-dessous)
  // est écrit en base/outbox, et le clair n'est retourné qu'une fois à l'appelant IPC
  // pour affichage immédiat côté renderer (cf. handlers.ts / AgentsPage.tsx).
  const newPasswordPlain = generateTemporaryPassword();
  const hash = hashPassword(newPasswordPlain);
  
  // ── 1. Mise à jour locale immédiate ─────────────────────────────────────────
  db.prepare(`
    UPDATE t_users
    SET password_hash = ?, is_dirty = 1, updated_at = datetime('now')
    WHERE id_user = ?
  `).run(hash, targetUserId);

  logAction(caller.id_user, caller.role, 'RESET_PASSWORD', `Réinitialisation du mot de passe de l'agent ${target.login} (${targetUserId})`);

  // Trace d'audit (audit_logs, distinct de t_logs ci-dessus — les deux mécanismes
  // coexistent délibérément dans ce fichier, cf. deleteUser/hardDeleteUser pour
  // insertAuditLog seul et les autres mutations pour logAction seul).
  insertAuditLog(
    caller.role,
    'AGENT',
    `[RÉINITIALISATION MOT DE PASSE] Agent ID ${targetUserId} (Login: ${target.login}) — mot de passe réinitialisé par ${caller.role} (ID ${caller.id_user}).`
  );

  // ── 2. Enfilage outbox UPDATE (remplacement du push Supabase direct) ───────
  // L'ancien push asynchrone Supabase était fragile (pas de réessai en cas
  // d'échec réseau). Le pattern outbox garantit la synchro différée.
  if (target.sync_id) {
    // Payload t_users : login/password_hash/role obligatoires (NOT NULL côté Supabase,
    // voir invariant documenté sur enqueueOutbox — remplacement intégral du payload en
    // attente, jamais une fusion). `login` était déjà en scope (target.login) mais absent
    // du payload — oubli corrigé ici.
    enqueueOutbox(target.sync_id, 't_users', 'UPDATE', {
      sync_id: target.sync_id,
      login: target.login,
      password_hash: hash,
      role: target.role,
      ...consultationPayloadScope(target.role, target.site_id),
      updated_at: new Date().toISOString()
    });
    if (networkMonitor.getState() === 'ONLINE') {
      scheduleOutboxProcessing();
    }
  }

  return { success: true, temporaryPassword: newPasswordPlain };
}

export function updateSelfProfile(userId: number, data: { nom_user?: string; prenom_user?: string; email?: string; telephone?: string; password?: string; login?: string }): { success: boolean } {
  const db = getDatabase()!;

  const user = db.prepare('SELECT role, sync_id, login, password_hash FROM t_users WHERE id_user = ?').get(userId) as { role: string; sync_id: string; login: string; password_hash: string } | undefined;
  if (!user) {
    throw new Error("Utilisateur non trouvé.");
  }

  if (user.role === 'SUPER ADMIN') {
    throw new Error("La modification autonome du compte Super Admin est désactivée.");
  }
  // Compte partagé : aucun agent ne doit pouvoir en changer le mot de passe ou le profil.
  if (userHoldsRole(db, userId, CONSULTATION_ROLE)) {
    throw new Error("La modification autonome du compte consultation terrain est désactivée.");
  }

  const updateData: Record<string, unknown> = {};
  if (data.nom_user !== undefined)    updateData.nom_user    = data.nom_user;
  if (data.prenom_user !== undefined) updateData.prenom_user = data.prenom_user;
  if (data.email !== undefined)       updateData.email       = data.email;
  if (data.telephone !== undefined)   updateData.telephone   = data.telephone;

  if (data.password) {
    updateData.password_hash = hashPassword(data.password);
  }

  // Modification de l'identifiant de connexion (login) : réservée au rôle
  // ADMINISTRATEUR_SITE, ne jamais faire confiance au seul filtrage visuel du
  // renderer. Validation d'unicité obligatoire avant écriture pour éviter une
  // erreur SQLite brute (`UNIQUE constraint failed`) non gérée côté UI.
  if (data.login !== undefined) {
    if (user.role !== 'ADMINISTRATEUR_SITE') {
      throw new Error("Seul un Administrateur de Site peut modifier son identifiant de connexion.");
    }
    const newLogin = data.login.trim();
    if (!newLogin) {
      throw new Error("L'identifiant de connexion ne peut pas être vide.");
    }
    if (newLogin !== user.login) {
      const collision = db.prepare('SELECT id_user FROM t_users WHERE login = ? AND id_user != ?').get(newLogin, userId);
      if (collision) {
        throw new Error("Cet identifiant est déjà utilisé par un autre compte.");
      }
      updateData.login = newLogin;
    }
  }

  const allowedSelfProfileColumns = ['nom_user', 'prenom_user', 'email', 'telephone', 'password_hash', 'login'];
  const filteredKeys = Object.keys(updateData).filter(k => allowedSelfProfileColumns.includes(k));

  if (filteredKeys.length === 0) {
    return { success: true };
  }

  const fields = filteredKeys.map(k => `${k} = @${k}`).join(', ');
  const params: Record<string, unknown> = {};
  filteredKeys.forEach(k => {
    params[k] = updateData[k];
  });
  params.userId = userId;

  // ── 1. Mise à jour locale immédiate ─────────────────────────────────────────
  db.prepare(`
    UPDATE t_users 
    SET ${fields}, is_dirty = 1, updated_at = datetime('now')
    WHERE id_user = @userId
  `).run(params);

  logAction(userId, user.role, 'UPDATE_PROFILE', `Mise à jour autonome du profil de l'utilisateur ${user.login}`);

  // ── 2. Enfilage outbox UPDATE (remplacement du push Supabase direct) ───────
  // L'ancienne implémentation async était fragile : en cas de déconnexion au
  // moment du push, la modification était perdue. Le pattern outbox garantit
  // la synchro différée dès le retour du réseau, sans risque de perte.
  if (user.sync_id) {
    // Payload t_users : login/password_hash/role obligatoires (NOT NULL côté Supabase,
    // voir invariant documenté sur enqueueOutbox — remplacement intégral du payload en
    // attente, jamais une fusion). role et login déjà disponibles via `user` ; password_hash
    // ajouté ici via `user.password_hash` pour couvrir le cas où l'utilisateur ne change pas
    // son mot de passe dans cet appel (updateData ne le contient alors pas). Le spread
    // `...updateData` prime sur ces valeurs de repli lorsque le champ a réellement changé.
    const outboxPayload: Record<string, unknown> = {
      sync_id: user.sync_id,
      login: user.login,
      password_hash: user.password_hash,
      role: user.role,
      ...updateData,
      updated_at: new Date().toISOString()
    };
    enqueueOutbox(user.sync_id, 't_users', 'UPDATE', outboxPayload);
    if (networkMonitor.getState() === 'ONLINE') {
      scheduleOutboxProcessing();
    }
  }

  return { success: true };
}

export async function pullAgentsFromCloud(siteId: number, centreId?: number): Promise<{ success: boolean; count: number; message?: string; skipped?: number; conflicts?: number; summary?: Record<UpsertCloudUserAction, number> }> {
  const db = getDatabase()!;
  const supabase = getSupabaseClient();
  if (!supabase) {
    log.warn('[pullAgentsFromCloud] Client Supabase non disponible.');
    return { success: false, count: 0, message: 'Client Supabase non disponible.' };
  }

  log.info(`[pullAgentsFromCloud] Récupération manuelle des agents pour le site ${siteId} (filtrage par centre local) depuis Supabase...`);

  try {
    const readAt = Date.now(); // début de lecture cloud : garde « local plus récent » du helper
    const { data: cloudUsers, error } = await supabase
      .from('t_users')
      .select('login, password_hash, role, nom_user, prenom_user, email, telephone, site_id, centre_id, sync_id, statut_actif')
      .eq('site_id', siteId);

    if (error) {
      log.error(`[pullAgentsFromCloud] Erreur Supabase : ${error.message}`);
      return { success: false, count: 0, message: error.message };
    }

    if (!cloudUsers || cloudUsers.length === 0) {
      return { success: true, count: 0, message: "Aucun agent trouvé sur Supabase pour ce site." };
    }

    // Récupérer les rôles multiples pour ces agents
    const syncIds = cloudUsers.map(u => u.sync_id).filter(id => id);
    let cloudRoles: any[] = [];
    if (syncIds.length > 0) {
      const { data: rolesData, error: rolesError } = await supabase
        .from('t_user_roles')
        .select('user_sync_id, role')
        .in('user_sync_id', syncIds);

      if (!rolesError && rolesData) {
        cloudRoles = rolesData;
      } else if (rolesError) {
        log.warn(`[pullAgentsFromCloud] Erreur lors de la récupération des rôles multiples : ${rolesError.message}`);
      }
    }

    // Grouper les rôles par user_sync_id
    const rolesMap = new Map<string, string[]>();
    for (const r of cloudRoles) {
      const roles = rolesMap.get(r.user_sync_id) || [];
      roles.push(r.role);
      rolesMap.set(r.user_sync_id, roles);
    }

    // LOT 2 / L2-1b : chaque ligne passe par upsertCloudUser (savepoint par ligne, jamais d'exception) ;
    // aucune transaction englobante : une ligne en échec/conflit n'annule pas les autres.
    // Low-Memory : traitement par chunks de 200 avec cession de la boucle d'événements entre chunks.
    const summary: Record<UpsertCloudUserAction, number> = {
      inserted: 0, updated: 0, adopted: 0, renamed: 0,
      skipped_dirty: 0, skipped_pending_outbox: 0, skipped_deleted: 0,
      skipped_conflict: 0, skipped_invalid: 0
    };
    const centreNameStmt = db.prepare('SELECT nom FROM t_centres WHERE id = ?');
    const updateContactStmt = db.prepare('UPDATE t_users SET email = ?, telephone = ? WHERE id_user = ?');
    const CHUNK = 200;

    for (let i = 0; i < cloudUsers.length; i += CHUNK) {
      for (const u of cloudUsers.slice(i, i + CHUNK)) {
        // Centre : inexistant localement -> NULL (évite FOREIGN KEY) ; ADMIN_CENTRE : remap par nom vers son centre.
        let finalCentreId: number | null = u.centre_id || null;
        if (finalCentreId) {
          const cloudCentre = centreNameStmt.get(finalCentreId) as { nom: string } | undefined;
          if (!cloudCentre) {
            log.warn(`[pullAgentsFromCloud] Le centre ${finalCentreId} n'existe pas localement. L'utilisateur ${u.login} sera importé sans centre pour l'instant.`);
            finalCentreId = null;
          } else if (centreId) {
            const adminCentre = centreNameStmt.get(centreId) as { nom: string } | undefined;
            if (adminCentre && cloudCentre.nom.toUpperCase().trim() === adminCentre.nom.toUpperCase().trim()) {
              finalCentreId = centreId;
            }
          }
        }

        const rolesForUser = u.sync_id ? rolesMap.get(u.sync_id) : undefined;
        const res = upsertCloudUser(db, {
          login: u.login,
          password_hash: u.password_hash,
          role: u.role,
          nom_user: u.nom_user,
          prenom_user: u.prenom_user,
          site_id: u.site_id,
          centre_id: finalCentreId,
          statut_actif: u.statut_actif,
          sync_id: u.sync_id,
          roles: rolesForUser && rolesForUser.length > 0 ? rolesForUser : undefined
        }, { statutFromCloud: true, readAt });
        summary[res.action]++;

        // email/telephone ne sont pas gérés par le helper : complément uniquement pour une ligne réellement écrite.
        if ((res.action === 'inserted' || res.action === 'updated' || res.action === 'renamed' || res.action === 'adopted') && res.id_user !== undefined) {
          try {
            updateContactStmt.run(u.email || null, u.telephone || null, res.id_user);
          } catch (contactErr: any) {
            log.warn(`[pullAgentsFromCloud] email/téléphone non mis à jour pour "${u.login}" : ${contactErr.message || contactErr}`);
          }
        }
      }
      if (i + CHUNK < cloudUsers.length) await new Promise<void>(resolve => setImmediate(resolve));
    }

    const count = summary.inserted + summary.updated + summary.adopted + summary.renamed;
    const skipped = summary.skipped_dirty + summary.skipped_pending_outbox + summary.skipped_deleted + summary.skipped_invalid;
    const conflicts = summary.skipped_conflict;
    // Résumé sans donnée sensible (jamais de password_hash).
    log.info(`[pullAgentsFromCloud] Site ${siteId} : ${JSON.stringify(summary)} (count=${count}).`);
    return { success: true, count, skipped, conflicts, summary };
  } catch (e: any) {
    log.error(`[pullAgentsFromCloud] Exception : ${e.message || e}`);
    return { success: false, count: 0, message: e.message || String(e) };
  }
}

