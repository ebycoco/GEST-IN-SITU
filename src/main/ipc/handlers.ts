import { ipcMain, dialog, app, BrowserWindow, shell } from 'electron';
import { v4 as uuidv4 } from 'uuid';

import * as queries from '../database/queries';
import { getDbPath, getDatabase, getBackupDir, closeDatabase, initDatabase } from '../database/connection';
import { verifyPassword } from '../auth/local-auth';
import { createReadStream, openSync, readSync, closeSync, copyFileSync, existsSync, statSync } from 'fs';
import { snapshotDatabase, performRestore, RestoreOutcome } from '../database/recovery';
import { SCHEMA_VERSION } from '../database/schema';
import { join, basename } from 'path';
import log from 'electron-log';
import * as readline from 'readline';
import { Worker } from 'worker_threads';
import { networkMonitor } from '../sync/network-monitor';
import { syncEngine } from '../sync/sync-engine';
import { runBulkUpload, cancelBulkUpload } from '../sync/bulk-uploader';
import { runDownstream, runLogsDownstream, SiteNotFoundError } from '../sync/downstream';
import { getSupabaseClient } from '../sync/supabase-client';
import { startSessionHeartbeat, stopSessionHeartbeat, getCurrentUserLogin, getSecureCurrentUser, setActiveRole, getCurrentGrantedRoles } from '../auth/session-heartbeat';
import { logAudit, CRUD_SYNC_WHITELIST } from '../utils/audit';
import { deleteCentre } from '../database/queries/hierarchy.queries';
import { runStatsWorker } from '../database/queries/stats.queries';
import { normalizeDate } from '../../shared/utils/date';
import { formatNumSecu } from '../../shared/utils/numSecu';
import { isValidCalendarDateFlexible } from '../../shared/utils/validators';
import { enqueueOutbox, cancelPendingInsert, scheduleOutboxProcessing, processOutboxPending, getOutboxPendingCount, getOutboxCountByStatus, getOutboxErrorIds, getOutboxActionableCount, getOutboxMisalignedCount, isOutboxProcessing } from '../sync/outbox.service';
import { mapCardPayload } from '../sync/payload-mapper';
import { classifyImportOutcome, isSupportedImportFile, UNSUPPORTED_IMPORT_FILE_MESSAGE } from '../import/import-outcome';
import { getAgentsPresence, recordPresenceLogout } from '../sync/presence.service';
import { listClientVersions, reportClientVersionAfterLogin } from '../sync/client-version.service';
import type { PostesVersionsResult } from '../../shared/types';
import { readAutoDownstreamPreference, readStoredAutoDownstream, resolveAutoDownstreamPreference } from '../sync/auto-downstream-preference';
import { listPendingDoubleDeliveryAlerts, acknowledgeDoubleDeliveryAlert, resolveDoubleDeliveryScope, DOUBLE_DELIVERY_ROLES } from '../sync/double-delivery-alert';

const FAILSAFE_ROOT_ID = 999999;

/**
 * Empreinte bcrypt valide ($2a$/$2b$/$2y$, coût sur 2 chiffres, 53 caractères de sel+hash).
 * Toute autre forme (texte en clair, valeur tronquée) est rejetée : ROOT reste alors désactivé.
 */
const BCRYPT_HASH_PATTERN = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;

/**
 * Retourne l'empreinte bcrypt du compte ROOT, ou '' si absente/invalide (ROOT désactivé).
 * - Poste installé (app.isPackaged) : UNIQUEMENT la valeur figée à la compilation
 *   (BAKED_FAILSAFE_ROOT_PASSWORD_HASH, bloc `define` de electron.vite.config.ts) —
 *   l'environnement d'exécution est IGNORÉ (un utilisateur local ne peut pas injecter sa propre empreinte).
 * - Hors paquet (dev, tests, e2e) : la variable d'environnement d'exécution
 *   FAILSAFE_ROOT_PASSWORD_HASH l'emporte (les specs injectent une empreinte jetable), avec
 *   repli sur la valeur figée.
 */
function resolveRootPasswordHash(): string {
  const baked = process.env.BAKED_FAILSAFE_ROOT_PASSWORD_HASH || '';
  const runtime = process.env.FAILSAFE_ROOT_PASSWORD_HASH || '';
  const candidate = app.isPackaged ? baked : (runtime || baked);
  return BCRYPT_HASH_PATTERN.test(candidate) ? candidate : '';
}

/** Compare le mot de passe saisi à l'empreinte ROOT ; toute erreur bcrypt = refus (jamais d'exception). */
function isRootPasswordValid(password: unknown, rootHash: string): boolean {
  if (typeof password !== 'string' || password.length === 0) return false;
  try {
    return verifyPassword(password, rootHash);
  } catch (err) {
    log.error('[SECURITY] Vérification de l\'empreinte ROOT impossible :', err);
    return false;
  }
}
let activeImportsCount = 0;
export function isImportActive(): boolean {
  return activeImportsCount > 0;
}

/**
 * Cette vérification s'effectue côté serveur (Main Process) pour parer toute usurpation
 * de rôle venant du Renderer.
 */
function verifyUserRole(userId: number | null | undefined, allowedRoles: string[]): boolean {
  if (userId === undefined || userId === null) return false;
  
  // ROOT Failsafe local bypass
  if (userId === FAILSAFE_ROOT_ID) {
    return allowedRoles.includes('SUPER ADMIN');
  }

  try {
    const db = getDatabase();
    if (!db) return false;

    // 1. Vérification dans la table principale t_users
    const user = db.prepare('SELECT role, statut_actif FROM t_users WHERE id_user = ?').get(userId) as { role: string; statut_actif: number } | undefined;
    if (!user || user.statut_actif !== 1) return false;

    if (allowedRoles.includes(user.role)) return true;

    // 2. Vérification dans la table t_user_roles (rôles multiples)
    const roles = db.prepare('SELECT role FROM t_user_roles WHERE id_user = ?').all(userId) as { role: string }[];
    return roles.some(r => allowedRoles.includes(r.role));
  } catch (err) {
    log.error(`[verifyUserRole] Échec de la validation de rôle pour l'utilisateur ID ${userId} :`, err);
    return false;
  }
}

/**
 * Dérive le site_id RÉELLEMENT applicable à une lecture (listing/recherche paginée) à partir
 * de la session serveur, jamais du siteId brut envoyé par le renderer — même pattern que
 * `cartes:getRecordForCorrection` (seul SUPER ADMIN peut légitimement consulter un site
 * différent du sien ; tout autre rôle est silencieusement recadré sur son propre site_id,
 * transparent pour l'UI légitime qui n'envoie de toute façon jamais un autre site).
 * Sécurité : sans cette substitution, un siteId forgé côté renderer (contournement UI) permet
 * de lire noms/prénoms/date de naissance/num_secu/contact d'un autre site (cloisonnement §3).
 */
function resolveScopedSiteId(siteId: number | undefined | null): number {
  const secureUser = getSecureCurrentUser();
  if (!secureUser) throw new Error("Session invalide.");
  if (secureUser.role === 'SUPER ADMIN') {
    if (siteId === undefined || siteId === null) {
      throw new Error("REJETÉ : site_id requis pour cette opération.");
    }
    return Number(siteId);
  }
  if (secureUser.site_id === undefined || secureUser.site_id === null) {
    throw new Error("Session invalide : site_id introuvable pour cet utilisateur.");
  }
  return secureUser.site_id;
}

/**
 * Masque les champs sensibles (num_secu, contact) avant écriture dans `t_audit_log` — même
 * fonction que `qualite:corrigerFormat` appliquait localement (désormais partagée pour éviter
 * toute divergence entre les points d'audit qui journalisent ces champs).
 */
function maskSensitiveField(champ: string, val: string | null | undefined): string {
  if (!val) return 'Vide';
  if (champ === 'num_secu') return val.length > 4 ? `*********${val.slice(-4)}` : '***';
  if (champ === 'contact') return val.length > 4 ? `******${val.slice(-4)}` : '***';
  return val;
}

// Anti-bruteforce pour hierarchy:verifyPassword, auth:login et database:import : verrouille une identité après un nombre
// d'échecs successifs, sur une fenêtre glissante (protection locale, en mémoire du process).
const VERIFY_PASSWORD_MAX_ATTEMPTS = 5;
const VERIFY_PASSWORD_WINDOW_MS = 5 * 60 * 1000; // 5 minutes
const VERIFY_PASSWORD_LOCKOUT_MS = 5 * 60 * 1000; // 5 minutes
const verifyPasswordAttempts: Map<string, { count: number; firstAttempt: number; lockedUntil?: number }> = new Map();
// Clé fixe du compteur de database:import (aucune identité disponible à l'écran de connexion).
const DATABASE_IMPORT_ATTEMPT_KEY = 'database:import';
// Clé fixe du compteur de confirmation par mot de passe ROOT (hierarchy:verifyPassword session ROOT,
// users:createSuperAdmin). Clé réservée (non normalisée comme un login).
const ROOT_VERIFY_ATTEMPT_KEY = 'verifyPassword:root';

function isVerifyPasswordLocked(key: string): number {
  const entry = verifyPasswordAttempts.get(key);
  if (!entry || !entry.lockedUntil) return 0;
  const remaining = entry.lockedUntil - Date.now();
  return remaining > 0 ? remaining : 0;
}

function registerVerifyPasswordAttempt(key: string, success: boolean): void {
  if (success) {
    verifyPasswordAttempts.delete(key);
    return;
  }
  const now = Date.now();
  const entry = verifyPasswordAttempts.get(key);
  if (!entry || now - entry.firstAttempt > VERIFY_PASSWORD_WINDOW_MS) {
    verifyPasswordAttempts.set(key, { count: 1, firstAttempt: now });
    return;
  }
  entry.count += 1;
  if (entry.count >= VERIFY_PASSWORD_MAX_ATTEMPTS) {
    entry.lockedUntil = now + VERIFY_PASSWORD_LOCKOUT_MS;
    log.warn(`[SECURITY] Verrouillage anti-bruteforce déclenché pour '${key}' après ${entry.count} échecs de vérification de mot de passe.`);
  }
}

/** Message français affiché quand une identité est verrouillée (durée restante arrondie à la minute supérieure). */
function formatLockoutMessage(remainingMs: number, what: string): string {
  const minutes = Math.max(1, Math.ceil(remainingMs / 60000));
  return `Trop de tentatives ${what} échouées. Réessayez dans ${minutes} minute${minutes > 1 ? 's' : ''}.`;
}

/**
 * Correctif P1 (plan d'impact validé — fenêtre de course suppression hiérarchie / outbox) :
 * bornes du poll sur `isOutboxProcessing()` avant une suppression destructrice de site/centre
 * (hierarchy:deleteSite, handleDeleteCentreLogic). Même style que OUTBOX_LOCK_MAX_RETRIES /
 * OUTBOX_LOCK_RETRY_DELAY_MS (sync:startBulk, plus bas dans ce fichier), adapté à ce cas :
 * attendre qu'un cycle processOutboxPending() déjà en vol se termine avant de déclencher
 * cancelPendingInsert() en cascade, pour éviter qu'un upsert Supabase réussisse juste après
 * coup et laisse une ligne fantôme orpheline côté cloud (cf. outbox.service.ts, isOutboxProcessing).
 * 20 × 500ms = 10s max — largement suffisant pour un lot OUTBOX_BATCH_SIZE=50 en conditions
 * réseau normales, sans jamais bloquer indéfiniment (log d'avertissement si dépassé, la
 * suppression se poursuit ensuite).
 */
const OUTBOX_DELETE_LOCK_MAX_RETRIES = 20;
const OUTBOX_DELETE_LOCK_RETRY_DELAY_MS = 500;

// Variables globales pour le suivi anti-fuite (en mémoire)
const rechercheHistoriqueConsultations: Map<string, { id_carte: number; timestamp: number }[]> = new Map();

// Purge automatique de la map pour éviter la fuite mémoire (toutes les 30 min)
setInterval(() => {
  const limit = Date.now() - 30 * 60 * 1000;
  for (const [key, list] of rechercheHistoriqueConsultations) {
    const filtered = list.filter(e => e.timestamp > limit);
    if (filtered.length === 0) {
      rechercheHistoriqueConsultations.delete(key);
    } else {
      rechercheHistoriqueConsultations.set(key, filtered);
    }
  }
}, 30 * 60 * 1000);

export function registerIpcHandlers(mainWindow: BrowserWindow): void {
  // Écouteur de changement d'état réseau pour notifier le Renderer
  networkMonitor.on('change', async ({ newState }) => {
    try {
      const db = getDatabase();
      let queueCount = 0;
      if (db) {
        const row = db.prepare("SELECT COUNT(*) as count FROM t_sync_queue WHERE synced = 0").get() as { count: number } | undefined;
        queueCount = row ? row.count : 0;
      }
      
      let lastSync = 'Jamais';
      if (db) {
        const row = db.prepare("SELECT value FROM t_config WHERE key = 'last_downstream_sync'").get() as { value: string } | undefined;
        if (row && row.value) lastSync = row.value;
      }

      mainWindow.webContents.send('sync:status-changed', {
        state: newState,
        lastSync,
        queueCount
      });
    } catch (err) {
      log.error('Failed to send sync status change to renderer:', err);
    }
  });
  // AUTH
  ipcMain.handle('auth:login', async (event, login: string, password: string) => {
    // Anti-bruteforce (2026-10-31) : même mécanisme en mémoire que hierarchy:verifyPassword
    // (5 échecs sur 5 min -> verrou 5 min), clé = login normalisé (ROOT compris). Purement local,
    // la connexion hors ligne n'est pas affectée. Seuls les refus d'identifiants comptent comme
    // échec ; une connexion réussie remet le compteur à zéro.
    const loginAttemptKey = `auth:login:${typeof login === 'string' ? login.trim().toLowerCase() : ''}`;
    const loginLockRemainingMs = isVerifyPasswordLocked(loginAttemptKey);
    if (loginLockRemainingMs > 0) {
      log.warn(`[SECURITY] Connexion bloquée pour '${loginAttemptKey}' (verrouillage anti-bruteforce actif, ${Math.ceil(loginLockRemainingMs / 1000)}s restantes).`);
      throw new Error(`TROP_DE_TENTATIVES: ${formatLockoutMessage(loginLockRemainingMs, 'de connexion')}`);
    }
    try {
      // ── LOGIQUE ROOT FAILSAFE SECURISEE DANS LE MAIN PROCESS ──
      // Le compte ROOT est vérifié par EMPREINTE bcrypt (jamais de mot de passe en clair dans le
      // code, le bundle ou l'environnement) : FAILSAFE_ROOT_PASSWORD_HASH, figée à la compilation
      // (electron.vite.config.ts) et générée par `node scripts/set-root-password.mjs`.
      // Empreinte absente ou non bcrypt : ROOT DÉSACTIVÉ. Le verrou anti-bruteforce
      // (clé auth:login:root) reste appliqué : contrôle en amont + compteur d'échecs ci-dessous.
      if (login && login.trim().toLowerCase() === 'root') {
        const rootHash = resolveRootPasswordHash();
        if (!rootHash) {
          log.warn('[SECURITY] Tentative de connexion ROOT refusée : empreinte FAILSAFE_ROOT_PASSWORD_HASH absente ou invalide (compte désactivé).');
          registerVerifyPasswordAttempt(loginAttemptKey, false);
          return null;
        }
        if (isRootPasswordValid(password, rootHash)) {
          registerVerifyPasswordAttempt(loginAttemptKey, true);
          log.warn('🚨 [SECURITY] Connexion failsafe de l\'utilisateur ROOT sollicitée.');
          try {
            queries.logAction(FAILSAFE_ROOT_ID, 'SUPER ADMIN', 'ROOT_LOGIN', 'Connexion de secours failsafe ROOT effectuée.');
            queries.insertAuditLog('root', 'CONNEXION', 'Connexion de secours failsafe ROOT effectuée.');
          } catch (logErr) {
            log.error('Failed to log ROOT login action:', logErr);
          }

          const rootUser = {
            id_user: FAILSAFE_ROOT_ID,
            login: 'ROOT',
            role: 'SUPER ADMIN',
            nom_user: 'ROOT',
            prenom_user: 'FAILSAFE',
            site_id: null,
            centre_id: null,
            sessionToken: 'ROOT-FAILSAFE-TOKEN-' + Date.now()
          };
          // Sécurité (P0-2, correctif compagnon) : établit une vraie session serveur
          // pour ROOT, exactement comme le fait le chemin d'authentification normal
          // ci-dessous (startSessionHeartbeat). Avant ce correctif, ce chemin ne
          // l'appelait JAMAIS : getSecureCurrentUser() ne reflétait donc jamais un
          // login ROOT réel, ce qui aurait cassé le bypass légitime de db:purge /
          // db:emergency-purge une fois ces handlers migrés vers getSecureCurrentUser()
          // (ils ne dérivaient plus l'identité que d'un paramètre client falsifiable).
          startSessionHeartbeat(rootUser, rootUser.sessionToken);
          // Versions des postes : déclaration en tâche de fond (void, jamais await).
          reportClientVersionAfterLogin();
          return rootUser;
        }
      }

      const user = await queries.authenticateUser(login, password);
      // Refus d'identifiants (null) = échec compté ; succès = remise à zéro. Les erreurs levées
      // (licence, site suspendu, session active, erreur BDD) ne sont pas comptées.
      registerVerifyPasswordAttempt(loginAttemptKey, !!(user && user.sessionToken));
      if (user && user.sessionToken) {
        startSessionHeartbeat(user, user.sessionToken);
        // Versions des postes : déclaration en tâche de fond (void, jamais await). L'identité
        // (sync_id utilisateur + t_sites.sync_id) est relue dans la session serveur au moment
        // de l'envoi, jamais les id locaux numériques.
        reportClientVersionAfterLogin();
        queries.insertAuditLog(user.login, 'CONNEXION', `Connexion réussie de l'utilisateur ${user.login}.`);

        // Préférence "Envoi Automatique" des cartes (upstream, t_cartes uniquement) —
        // lue une fois au login, avec repli conditionné au rôle de connexion si aucune
        // ligne n'existe encore en base (défaut désactivé pour ADMINISTRATEUR_SITE, qui
        // réalise les imports massifs — voir aussi sync:getAutoUpstream, même formule).
        // Contrairement à auto_downstream_<id_user> ci-dessous, ne dépend pas de site_id :
        // le gating s'applique via SyncEngine.setCardsAutoUpstreamEnabled(), qui ne
        // nécessite aucun siteId.
        try {
          const db = getDatabase();
          if (db) {
            const upstreamPref = db.prepare("SELECT value FROM t_config WHERE key = ?").get(`auto_upstream_${user.id_user}`) as { value: string } | undefined;
            const cardsAutoUpstreamEnabled = upstreamPref ? upstreamPref.value === 'true' : (user.role !== 'ADMINISTRATEUR_SITE');
            syncEngine.setCardsAutoUpstreamEnabled(cardsAutoUpstreamEnabled);
          }
        } catch (upstreamPrefErr) {
          log.warn('Failed to read auto_upstream preference:', upstreamPrefErr);
        }

        if (user.site_id) {
          try {
            const db = getDatabase();
            if (db) {
              // P1-1 (2026-11-24) : résolution partagée (auto-downstream-preference.ts). Valeur
              // explicite respectée ; clé absente -> défaut par rôle ACTIF de la session serveur
              // (activé pour OPERATEUR_VERIFICATION). Rôle lu sur getSecureCurrentUser() (posé
              // par startSessionHeartbeat ci-dessus), jamais sur t_users (CLAUDE.md §3).
              const activeRole = getSecureCurrentUser()?.role ?? user.role;
              if (readAutoDownstreamPreference(db, user.id_user, activeRole)) {
                syncEngine.startAutoDownstreamTimer(user.site_id);
              }
            }
          } catch (prefErr) {
            log.warn('Failed to read auto_downstream preference:', prefErr);
          }

          // Cycle dédié comptes/rôles (3 min, sécurité) — TOUJOURS actif, indépendant
          // de la préférence de confort `auto_downstream_<id_user>` ci-dessus (celle-ci
          // ne pilote que le cycle cartes de 2h). Un rôle retiré/modifié côté Cloud doit
          // se répercuter rapidement sur ce poste, même sans opt-in de l'utilisateur.
          syncEngine.startUserAccountsSyncTimer(user.site_id);
        }
      }
      return user;
    }
    catch (e: any) {
      log.error('Auth error', e);
      if (e.message === 'SESSION_ACTIVE') {
        throw new Error('SESSION_ACTIVE');
      }
      if (e.message === 'LICENCE_EXPIREE') {
        throw new Error('LICENCE_EXPIREE');
      }
      if (e.message === 'SITE_SUSPENDU') {
        throw new Error('SITE_SUSPENDU');
      }
      // Compte consultation terrain : refusé sur le poste par authenticateUser(), aucune session ouverte.
      if (e.message === 'COMPTE_TELEPHONE_UNIQUEMENT') {
        throw e;
      }
      return null;
    }
  });

  ipcMain.handle('auth:logout', async (_, login: string) => {
    // Présence agents (Supabase, fire-and-forget) : capturé AVANT tout nettoyage de session
    // (stopSessionHeartbeat() efface getSecureCurrentUser() plus bas) — recordPresenceLogout()
    // a besoin du sync_id de la session qui se termine, indisponible une fois le nettoyage
    // effectué (le fire-and-forget réel ne s'exécute qu'ensuite, via setImmediate, cf.
    // presence.service.ts décision D2 : l'identité doit donc être capturée ici, pas au
    // moment où le setImmediate() interne se déclenche).
    const presenceSyncId = getSecureCurrentUser()?.sync_id ?? null;
    try {
      syncEngine.stopAutoDownstreamTimer();
      syncEngine.stopUserAccountsSyncTimer();
      // Réinitialise le gating "Envoi Automatique" des cartes à son état neutre (actif)
      // pour éviter qu'une préférence désactivée (ex: ADMINISTRATEUR_SITE) ne survive à
      // la déconnexion et s'applique par erreur à un traitement outbox résiduel avant
      // qu'un prochain login ne la résolve à nouveau explicitement.
      syncEngine.setCardsAutoUpstreamEnabled(true);
      await stopSessionHeartbeat();
      // NE JAMAIS await recordPresenceLogout() (signature `void`, catche toute erreur en
      // interne — cf. presence.service.ts D2). No-op si sync_id indisponible (ex. ROOT
      // failsafe, ou aucune session serveur active au moment de l'appel).
      if (presenceSyncId) {
        recordPresenceLogout(presenceSyncId);
      }
      if (login) {
        queries.insertAuditLog(login, 'DECONNEXION', `Déconnexion volontaire de l'utilisateur ${login}.`);
      }
      return true;
    } catch (e) {
      log.error('Logout error', e);
      return false;
    }
  });

  // Changement du rôle ACTIF de la session (compte multi-rôles, via RoleSelectorPage après
  // connexion). Correctif du bug de cantonnement centre : sans ce handler, `getSecureCurrentUser().role`
  // restait figé sur le rôle DE CONNEXION pour toute la session, cassant le cantonnement de
  // plusieurs handlers pour tout compte dont le rôle actif diffère du rôle de connexion.
  // Validation serveur stricte : le rôle demandé doit faire partie des rôles réellement
  // attribués au compte (t_user_roles), jamais approuvé sur simple confiance du renderer.
  ipcMain.handle('auth:setActiveRole', async (_, requestedRole: string) => {
    try {
      const secureUser = getSecureCurrentUser();
      if (!secureUser) throw new Error("Session invalide.");

      const granted = secureUser.id_user === FAILSAFE_ROOT_ID
        ? ['SUPER ADMIN']
        : queries.resolveGrantedRoles(secureUser.id_user, secureUser.loginRole ?? secureUser.role);

      if (!granted.includes(requestedRole)) {
        log.warn(`[SECURITY] Changement de rôle actif refusé : ${secureUser.login} → ${requestedRole} (rôles autorisés: ${granted.join(',')})`);
        throw new Error("Accès refusé : ce rôle ne fait pas partie des rôles attribués à ce compte.");
      }

      // Capture du rôle actif AVANT mutation : getSecureCurrentUser() renvoie une référence
      // partagée sur l'objet singleton `secureCurrentUser` (pas une copie), et setActiveRole()
      // mute `role` sur ce même objet en place (session-heartbeat.ts). Sans cette capture
      // préalable, lire `secureUser.role` après l'appel à setActiveRole() renverrait déjà le
      // NOUVEAU rôle (requestedRole), faussant la transition journalisée dans ROLE_SWITCH.
      const previousActiveRole = secureUser.role;
      setActiveRole(requestedRole);
      queries.insertAuditLog(secureUser.login, 'ROLE_SWITCH', `${previousActiveRole} → ${requestedRole}`);

      // Correctif P1 (audit agent-9) : le gating "Envoi Automatique" des cartes
      // (SyncEngine.cardsAutoUpstreamEnabled / miroir outbox.service.ts) n'était mis à
      // jour qu'au login/logout/sync:setAutoUpstream — jamais lors d'un changement de
      // rôle actif en cours de session (compte multi-rôles). Résultat : un compte qui
      // n'a jamais explicitement touché le toggle voyait l'UI (sync:getAutoUpstream,
      // qui recalcule déjà correctement son repli sur le rôle ACTIF) refléter l'état
      // attendu (désactivé pour ADMINISTRATEUR_SITE) alors que le moteur réel continuait
      // d'envoyer automatiquement en arrière-plan — exactement le scénario que la
      // fonctionnalité devait empêcher. Même formule de repli que sync:getAutoUpstream /
      // le login (handlers.ts ci-dessus), mais basée sur le NOUVEAU rôle actif
      // (requestedRole), pas sur le rôle de connexion.
      try {
        const db = getDatabase();
        if (db) {
          const upstreamPref = db.prepare("SELECT value FROM t_config WHERE key = ?").get(`auto_upstream_${secureUser.id_user}`) as { value: string } | undefined;
          const cardsAutoUpstreamEnabled = upstreamPref ? upstreamPref.value === 'true' : (requestedRole !== 'ADMINISTRATEUR_SITE');
          syncEngine.setCardsAutoUpstreamEnabled(cardsAutoUpstreamEnabled);
        }
      } catch (upstreamPrefErr) {
        log.warn('Failed to read auto_upstream preference on role switch:', upstreamPrefErr);
      }

      // P1-1 (2026-11-24) : même réévaluation pour la "Récupération automatique des cartes",
      // UNIQUEMENT quand le compte n'a jamais fait de choix explicite (clé absente) — un choix
      // explicite a déjà été appliqué au login et ne dépend pas du rôle. Cas visé : compte
      // multi-rôles connecté avec un autre rôle principal, qui choisit OPERATEUR_VERIFICATION
      // (le timer doit démarrer) ou qui le quitte (le timer doit s'arrêter, comme l'affiche
      // sync:getAutoDownstream). start/stop sont idempotents (sync-engine.ts).
      try {
        const db = getDatabase();
        if (db && readStoredAutoDownstream(db, secureUser.id_user) === undefined) {
          if (resolveAutoDownstreamPreference(undefined, requestedRole)) {
            if (secureUser.site_id) syncEngine.startAutoDownstreamTimer(secureUser.site_id);
          } else {
            syncEngine.stopAutoDownstreamTimer();
          }
        }
      } catch (downstreamPrefErr) {
        log.warn('Failed to re-evaluate auto_downstream preference on role switch:', downstreamPrefErr);
      }

      return { success: true, activeRole: requestedRole };
    } catch (e: any) {
      log.error('IPC Error: auth:setActiveRole', e);
      return { success: false, message: e.message || 'Erreur lors du changement de rôle.' };
    }
  });

  // Instantané en lecture seule de la session serveur courante (getSecureCurrentUser()), à
  // la demande — destiné à checkAuth() (étape ultérieure, hors périmètre ici) pour permettre
  // au renderer de rafraîchir son état local (nom/prénom/rôles) sans attendre une fermeture/
  // réouverture de l'app. Forme alignée sur l'objet `user` déjà retourné par auth:login
  // (mêmes noms de champs) pour rester cohérent côté consommateur. Ne mute rien, ne
  // déclenche aucun rafraîchissement DB — se contente de refléter l'état déjà en mémoire.
  ipcMain.handle('auth:getSessionSnapshot', async () => {
    try {
      const secureUser = getSecureCurrentUser();
      if (!secureUser) return null;

      const roles = getCurrentGrantedRoles() ?? secureUser.roles ?? [secureUser.role];

      return {
        id_user: secureUser.id_user,
        login: secureUser.login,
        role: secureUser.role,
        roles,
        nom_user: secureUser.nom_user,
        prenom_user: secureUser.prenom_user,
        site_id: secureUser.site_id,
        centre_id: secureUser.centre_id
      };
    } catch (e) {
      log.error('IPC Error: auth:getSessionSnapshot', e);
      return null;
    }
  });

  // auth:registerSuperAdmin retiré (audit 2026-10-26 B-04 : signUp Supabase public + insert cloud sans session).
  // Remplacé par users:createSuperAdmin (réservé à la session ROOT).

  // PRESENCE DES AGENTS (lecture directe Supabase, cf. presence.service.ts décision D3).
  // Réservé SUPER ADMIN (tous sites) et ADMINISTRATEUR_SITE (son site uniquement — dérivé
  // de getSecureCurrentUser(), jamais d'un paramètre client falsifiable, même pattern que
  // les autres handlers de ce fichier).
  ipcMain.handle('presence:getAgents', async () => {
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE'])) {
      log.warn('[SECURITY] Acces refuse a presence:getAgents : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour effectuer cette opération.");
    }
    try {
      // Correctif (audit agent-9) : ne jamais laisser un ADMINISTRATEUR_SITE avec un
      // site_id orphelin/null (compte désynchronisé après suppression de site, cf.
      // migration schema.ts ~ligne 3398) tomber sur siteId=null — valeur par ailleurs
      // réservée à "tous sites" pour SUPER ADMIN, ce qui romprait le cloisonnement site
      // (§3 CLAUDE.md). Même garde-fou que resolveScopedSiteId() plus haut dans ce fichier.
      let siteId: number | null;
      if (secureUser.role === 'SUPER ADMIN') {
        siteId = null;
      } else {
        if (secureUser.site_id === undefined || secureUser.site_id === null) {
          throw new Error("Session invalide : site_id introuvable pour cet utilisateur.");
        }
        siteId = secureUser.site_id;
      }
      return await getAgentsPresence({ siteId });
    } catch (e) {
      log.error('IPC Error: presence:getAgents', e);
      throw e;
    }
  });

  // VERSIONS DES POSTES (écran SUPER ADMIN, docs/PLAN_ECRAN_VERSIONS_POSTES.md).
  // Lecture directe Supabase (RPC 0010) via listClientVersions(), sync_id traduits en local.
  // Accès : session serveur obligatoire, rôle ACTIF = SUPER ADMIN (getSecureCurrentUser(),
  // CLAUDE.md §3) ET verifyUserRole (compte actif portant ce rôle). Aucun paramètre accepté
  // du renderer. Jamais d'exception vers le renderer : réponse structurée { success:false, error }.
  ipcMain.handle('versions:getPostes', async (): Promise<PostesVersionsResult> => {
    const secureUser = getSecureCurrentUser();
    if (!secureUser || secureUser.role !== 'SUPER ADMIN' || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN'])) {
      log.warn(`[SECURITY] Acces refuse a versions:getPostes : ${secureUser ? `role actif ${secureUser.role} (id ${secureUser.id_user})` : 'aucune session'}.`);
      return { success: false, error: 'FORBIDDEN' };
    }
    try {
      const result = await listClientVersions();
      if (!result.success) return result;
      // Import paresseux (même pattern que exceljs/jspdf plus bas) : auto-updater.ts tire
      // electron-updater, non chargeable hors Electron (tests Vitest de ce fichier). Le module
      // est déjà chargé par index.ts en production : aucun coût réel.
      const { getLastKnownLatestVersion } = await import('../auto-updater');
      return {
        ...result,
        latestVersion: getLastKnownLatestVersion(),
        currentVersion: app.getVersion()
      };
    } catch (e) {
      log.error('IPC Error: versions:getPostes', e);
      return { success: false, error: 'INTERNAL' };
    }
  });

  // DEBUG
  ipcMain.handle('debug:getAllAnomalies', async () => {
    try {
      const db = getDatabase();
      if (!db) return [];

      // Sécurité (cloisonnement §3) : cantonnement dérivé du rôle ACTIF de la session serveur
      // (getSecureCurrentUser()), pas d'une re-requête directe sur t_users (rôle "primaire"
      // statique, potentiellement différent du rôle actif pour un compte multi-rôles).
      const gateUser = getSecureCurrentUser();
      if (!gateUser || !verifyUserRole(gateUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE'])) {
        throw new Error("Accès refusé. Réservé aux administrateurs.");
      }

      const siteId = gateUser.role === 'SUPER ADMIN' ? null : gateUser.site_id;
      const query = siteId 
        ? 'SELECT * FROM t_import_anomalies WHERE site_id = ? ORDER BY id DESC LIMIT 500'
        : 'SELECT * FROM t_import_anomalies ORDER BY id DESC LIMIT 500';
        
      const anomalies = siteId ? db.prepare(query).all(siteId) : db.prepare(query).all();
      return anomalies;
    } catch (e) {
      log.error('IPC Error: debug:getAllAnomalies', e);
      throw e;
    }
  });

  // CARTES
  ipcMain.handle('cartes:getPage', async (_, offset, limit, filters) => {
    // Sécurité (P1) : handler auparavant dépourvu de tout verifyUserRole. Périmètre = union des
    // 3 écrans appelants (TableCartesPage.tsx /table-cartes, CartesPage.tsx /cartes et
    // /admin-centre/cartes, MesBrouillonsView.tsx /agent-saisie/brouillons), tel que défini par
    // leurs ProtectedRoute respectives dans App.tsx.
    const gateUser = getSecureCurrentUser();
    if (!gateUser || !verifyUserRole(gateUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE', 'OPERATEUR_SAISIE'])) {
      log.warn('[SECURITY] Acces refuse a cartes:getPage : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour effectuer cette opération.");
    }
    try {
      // Sécurité (cloisonnement §3) : le recadrage site_id doit s'appliquer à TOUT rôle
      // non-SUPER-ADMIN (ADMIN_CENTRE, OPERATEUR_*, etc.), pas seulement ADMINISTRATEUR_SITE.
      // resolveScopedSiteId dérive le site réel de la session serveur (getSecureCurrentUser),
      // en ignorant tout site_id forgé côté renderer.
      const secureUser = getSecureCurrentUser();
      const db = getDatabase();
      let finalFilters = filters || {};
      if (secureUser && secureUser.role !== 'SUPER ADMIN') {
        const scopedSiteId = resolveScopedSiteId(filters?.site_id);
        finalFilters = {
          ...finalFilters,
          site_id: String(scopedSiteId)
        };
        if (finalFilters.centre_id && db) {
          const centre = db.prepare('SELECT site_id FROM t_centres WHERE id = ?').get(Number(finalFilters.centre_id)) as { site_id: number } | undefined;
          if (!centre || centre.site_id !== scopedSiteId) {
            finalFilters.centre_id = '';
          }
        }
        // Sécurité (cloisonnement §3, P0-2) : la validation ci-dessus ne garantissait que
        // l'appartenance du centre_id fourni au bon SITE, jamais qu'il correspondait au centre
        // de la session ADMIN_CENTRE — un appel sans filtre centre_id (ou avec un centre_id
        // d'un autre centre du même site) retournait toutes les cartes du site entier. Forcé
        // ici sur le centre réel de la session serveur pour ce rôle spécifiquement.
        // ADMINISTRATEUR_SITE et SUPER ADMIN conservent leur portée actuelle (site entier /
        // multi-site).
        if (secureUser.role === 'ADMIN_CENTRE') {
          finalFilters.centre_id = secureUser.centre_id != null ? String(secureUser.centre_id) : '';
        }
      }
      // Sécurité (isolation intra-site) : un OPERATEUR_SAISIE ne doit jamais pouvoir lister les
      // brouillons d'un autre agent de saisie via ce handler générique. MesBrouillonsView.tsx
      // envoie déjà created_by=lui-même légitimement ; on réimpose ici la valeur côté serveur
      // (non falsifiable) pour ce cas précis, sans affecter les autres usages (CartesPage.tsx
      // n'expose jamais le statut BROUILLON dans son filtre UI).
      if (secureUser && secureUser.role === 'OPERATEUR_SAISIE' && finalFilters.statut === 'BROUILLON') {
        finalFilters = { ...finalFilters, created_by: String(secureUser.id_user) };
      }
      return queries.getCartesPage(offset, limit, finalFilters);
    }
    catch (e) { log.error('IPC Error: cartes:getPage', e); throw e; }
  });


  ipcMain.handle('cartes:search', async (_, query, limit, filters) => {
    // Sécurité (P1) : handler auparavant dépourvu de tout verifyUserRole. Périmètre = union des
    // 3 écrans appelants (VerificationSearchPage /admin-centre/recherche, RechercheView.tsx
    // /agent-verification/recherche, SearchPage.tsx /search), tel que défini par leurs
    // ProtectedRoute respectives dans App.tsx.
    const gateUser = getSecureCurrentUser();
    if (!gateUser || !verifyUserRole(gateUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE', 'OPERATEUR_VERIFICATION'])) {
      log.warn('[SECURITY] Acces refuse a cartes:search : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour effectuer cette opération.");
    }
    const userLogin = getCurrentUserLogin() || 'SYSTEM';
    try {
      const db = getDatabase();
      let finalFilters = filters || {};
      // Sécurité (cloisonnement §3) : le cantonnement doit refléter le rôle ACTIF de la session
      // serveur en cours (gateUser, déjà obtenu ci-dessus via getSecureCurrentUser()), pas le
      // rôle "primaire" statique de t_users — pour un compte multi-rôles ayant changé de rôle
      // actif via setActiveRole(), une re-requête SQL directe sur t_users pouvait diverger de
      // la session réelle et casser (ou contourner) ce cantonnement.
      if (gateUser && gateUser.role !== 'SUPER ADMIN') {
        finalFilters = {
          ...finalFilters,
          site_id: String(gateUser.site_id)
        };
        if (finalFilters.centre_id && db) {
          const centre = db.prepare('SELECT site_id FROM t_centres WHERE id = ?').get(Number(finalFilters.centre_id)) as { site_id: number } | undefined;
          if (!centre || centre.site_id !== gateUser.site_id) {
            finalFilters.centre_id = '';
          }
        }
        // Sécurité (cloisonnement §3, P0-5) : fuite PII confirmée en usage 100% normal (pas
        // de forgeage requis) — une recherche nom+date de naissance depuis
        // /admin-centre/recherche remontait la fiche complète (téléphone, n° CMU en clair)
        // d'un bénéficiaire d'un AUTRE centre du même site, faute de filtre centre_id
        // serveur. Recadré ici sur le centre réel de l'utilisateur (non falsifiable) —
        // périmètre strict pour ADMIN_CENTRE, sans option d'élargissement (aucun sélecteur
        // équivalent n'existe pour ce rôle ailleurs dans l'appli, contrairement à
        // SUPER ADMIN/ADMINISTRATEUR_SITE qui restent scopés site entier).
        if (gateUser.role === 'ADMIN_CENTRE') {
          finalFilters.centre_id = gateUser.centre_id != null ? String(gateUser.centre_id) : '';
        }
      }
      const results = await queries.searchCartesFTS(query, limit, finalFilters);
      
      // Audit de la recherche
      setImmediate(() => {
        logAudit(userLogin, 'VERIFICATION_RECHERCHE', {
          critere_utilise: filters ? Object.keys(filters).join(', ') : 'none',
          valeur_recherchee: query
        });

        // Anti-Fuite : Si la recherche renvoie plus de 100 résultats
        if (results && results.length > 100) {
          logAudit(userLogin, 'VERIFICATION_ABUS_RECHERCHE', {
            login: userLogin,
            motif: `Recherche retournant un volume anormal de résultats (${results.length} résultats)`,
            critere: query
          });
        }
      });

      return results;
    }
    catch (e) { log.error('IPC Error: cartes:search', e); throw e; }
  });

  ipcMain.handle('cartes:searchAllRecords', async (_, siteId, filters, limit) => {
    // Sécurité (P1) : handler auparavant dépourvu de tout verifyUserRole. Périmètre exclusif
    // au portail Qualité (GlobalSearchView.tsx, route /agent-qualite/*), aligné sur ProtectedRoute.
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'OPERATEUR_QUALITE'])) {
      log.warn('[SECURITY] Acces refuse a cartes:searchAllRecords : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour effectuer cette opération.");
    }
    try {
      const effectiveSiteId = resolveScopedSiteId(siteId);
      const userLogin = getCurrentUserLogin() || 'SYSTEM';
      const results = await queries.searchAllRecords(effectiveSiteId, filters, limit);

      setImmediate(() => {
        logAudit(userLogin, 'RECHERCHE_UNIVERSELLE', {
          site_id: effectiveSiteId,
          critere_utilise: filters ? Object.keys(filters).join(', ') : 'none'
        });
      });

      return results;
    } catch (e) {
      log.error('IPC Error: cartes:searchAllRecords', e);
      throw e;
    }
  });

  ipcMain.handle('cartes:searchCloudEmergency', async (_, query: string, filters: any = {}) => {
    // Sécurité (P0) : handler auparavant dépourvu de tout contrôle de rôle (ni
    // getSecureCurrentUser(), ni verifyUserRole()), contrairement à ses handlers voisins
    // (cartes:pullSingleCard juste en dessous, action de rapatriement consécutive logique à
    // cette recherche). Même périmètre de rôles ici.
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE', 'OPERATEUR_VERIFICATION'])) {
      log.warn('[SECURITY] Acces refuse a cartes:searchCloudEmergency : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour effectuer cette recherche.");
    }
    try {
      const supabase = getSupabaseClient();
      if (!supabase) throw new Error("Supabase non configuré.");

      const userLogin = getCurrentUserLogin() || 'SYSTEM';
      let targetSiteId = filters.site_id;
      let targetCentreId: number | null = null;

      if (secureUser.role !== 'SUPER ADMIN') {
        targetSiteId = secureUser.site_id;
      }

      if (!targetSiteId) {
        log.warn(`[SECURITY] Tentative de recherche cloud sans site_id par ${userLogin}`);
        throw new Error("REJETÉ : site_id obligatoire pour la recherche cloud.");
      }

      const queryTokens = query.trim().split(/\s+/).filter(Boolean);
      const nomToken = queryTokens[0] || '';
      const prenomToken = queryTokens.slice(1).join(' ') || '';

      let req = supabase.from('t_cartes').select('*');

      if (nomToken) req = req.ilike('noms', nomToken);
      if (prenomToken) req = req.ilike('prenoms', `%${prenomToken}%`);
      if (filters.date_de_naissance) req = req.eq('date_naissance', filters.date_de_naissance);

      if (filters.contact) {
        const cleanContact = filters.contact.replace(/%/g, '');
        if (cleanContact) req = req.ilike('contact', `%${cleanContact}%`);
      }

      req = req.eq('id_site', Number(targetSiteId));

      // Sécurité (cloisonnement §3, P0) : même logique que cartes:search (ci-dessus) — pour
      // ADMIN_CENTRE, recadrage strict sur le centre réel de la session serveur (non
      // falsifiable, jamais depuis filters.centre_id fourni par le client), afin d'éviter la
      // même fuite PII (téléphone, n° CMU en clair) via ce fallback cloud d'urgence.
      if (secureUser.role === 'ADMIN_CENTRE') {
        targetCentreId = secureUser.centre_id != null ? Number(secureUser.centre_id) : null;
        req = req.eq('id_centre', targetCentreId);
      }

      const { data, error } = await req.limit(5);
      if (error) {
        log.error('Supabase error in searchCloudEmergency:', error);
        return [];
      }
      return data || [];
    } catch (e) {
      log.error('IPC Error: cartes:searchCloudEmergency', e);
      return [];
    }
  });

  ipcMain.handle('cartes:pullSingleCard', async (_, cardData: any) => {
    try {
      const secureUser = getSecureCurrentUser();
      if (!secureUser) throw new Error("Session invalide.");
      if (!verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE', 'OPERATEUR_VERIFICATION'])) {
        log.warn(`[SECURITY] Tentative de pullSingleCard refusée pour l'utilisateur ID ${secureUser.id_user} (rôle non autorisé)`);
        throw new Error("Accès refusé pour cette opération.");
      }

      const resolvedSiteId = secureUser.role === 'SUPER ADMIN'
        ? (cardData.id_site || cardData.site_id || null)
        : secureUser.site_id;

      if (!resolvedSiteId) {
        throw new Error("REJETÉ : site_id introuvable pour cette opération.");
      }

      const db = getDatabase();
      if (!db) throw new Error("Database non connectée");

      const existingById = db.prepare('SELECT * FROM t_cartes WHERE sync_id = ?').get(cardData.sync_id) as any;
      if (existingById) return { success: true, carte: existingById };

      const cleDbl = cardData.cle_doublon;
      if (cleDbl) {
        const existingByCle = db.prepare('SELECT * FROM t_cartes WHERE cle_doublon = ? AND is_dirty != -1').get(cleDbl) as any;
        if (existingByCle) return { success: true, carte: existingByCle };
      }

      const stmt = db.prepare(`
        INSERT INTO t_cartes (
          sync_id, noms, prenoms, date_de_naissance, lieu_de_naissance, contact,
          num_secu, lieu_enrolement, rangement, statut, date_delivrance, agent_saisie,
          statut_physique, site_id, centre_id, poste_id, cle_doublon, cle_doublon_flex,
          created_at, updated_at, is_dirty
        ) VALUES (
          @sync_id, @noms, @prenoms, @date_de_naissance, @lieu_de_naissance, @contact,
          @num_secu, @lieu_enrolement, @rangement, @statut, @date_delivrance, @agent_saisie,
          @statut_physique, @site_id, @centre_id, @poste_id, @cle_doublon, @cle_doublon_flex,
          @created_at, @updated_at, 0
        )
      `);
      
      stmt.run({
        sync_id: cardData.sync_id,
        noms: cardData.noms || '',
        prenoms: cardData.prenoms || '',
        date_de_naissance: cardData.date_naissance || cardData.date_de_naissance || null,
        lieu_de_naissance: cardData.lieu_naissance || cardData.lieu_de_naissance || null,
        contact: cardData.contact || null,
        num_secu: cardData.num_secu || null,
        lieu_enrolement: cardData.lieu_enrolement || null,
        rangement: cardData.rangement || null,
        statut: cardData.statut || 'EN STOCK',
        date_delivrance: cardData.date_delivrance || null,
        agent_saisie: cardData.agent_saisie || null,
        statut_physique: cardData.statut_physique || 'OK',
        site_id: resolvedSiteId,
        centre_id: cardData.id_centre || cardData.centre_id || null,
        poste_id: cardData.id_poste || cardData.poste_id || null,
        cle_doublon: cardData.cle_doublon || null,
        cle_doublon_flex: cardData.cle_doublon_flex || null,
        created_at: cardData.created_at || new Date().toISOString(),
        updated_at: cardData.updated_at || new Date().toISOString()
      });

      const newCard = db.prepare('SELECT * FROM t_cartes WHERE sync_id = ?').get(cardData.sync_id);
      return { success: true, carte: newCard };
    } catch (e) {
      log.error('IPC Error: cartes:pullSingleCard', e);
      throw e;
    }
  });

  ipcMain.handle('cartes:getRecordForCorrection', async (_, originalId, recordType, siteId?: number) => {
    try {
      const userLogin = getCurrentUserLogin() || 'SYSTEM';
      const secureUser = getSecureCurrentUser();
      if (!secureUser) throw new Error("Session invalide.");
      if (!verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'OPERATEUR_QUALITE'])) {
        log.warn(`[SECURITY] Tentative de getRecordForCorrection refusée pour l'utilisateur ID ${secureUser.id_user} (rôle non autorisé)`);
        throw new Error("Accès refusé pour cette opération.");
      }
      const effectiveSiteId = secureUser.role === 'SUPER ADMIN' ? siteId : secureUser.site_id;
      const result = await queries.getRecordForCorrection(originalId, recordType, effectiveSiteId);

      setImmediate(() => {
        if (result) {
          logAudit(userLogin, 'CONSULTATION_CORRECTION', {
            type_enregistrement: recordType,
            id: originalId
          });
        }
      });
      
      return result;
    } catch (e) {
      log.error('IPC Error: cartes:getRecordForCorrection', e);
      throw e;
    }
  });

  ipcMain.handle('cartes:getById', async (_, id) => {
    const userLogin = getCurrentUserLogin() || 'SYSTEM';
    try {
      // Sécurité : currentUser dérivé de la session serveur (jamais du renderer) pour que
      // getCarteById applique son filtrage site_id (cloisonnement §3) aux rôles non-SUPER-ADMIN.
      const secureUser = getSecureCurrentUser();
      const carte = await queries.getCarteById(id, secureUser ?? undefined) as any;
      
      if (carte) {
        setImmediate(() => {
          // Audit de la consultation
          logAudit(userLogin, 'VERIFICATION_CONSULTATION', {
            id_beneficiaire: carte.id_carte, // id de la carte / bénéficiaire
            id_carte: carte.id_carte
          });

          // Anti-Fuite : Si un utilisateur consulte plus de 20 dossiers différents en moins de 10 minutes
          const now = Date.now();
          const dixMinutesMs = 10 * 60 * 1000;
          
          if (!rechercheHistoriqueConsultations.has(userLogin)) {
            rechercheHistoriqueConsultations.set(userLogin, []);
          }
          
          const historique = rechercheHistoriqueConsultations.get(userLogin)!;
          // Nettoyer l'historique de plus de 10 minutes
          const historiqueFiltre = historique.filter(item => now - item.timestamp < dixMinutesMs);
          
          // Ajouter la consultation courante si elle n'est pas déjà présente dans les dernières minutes (éviter doublons immédiats)
          if (!historiqueFiltre.some(item => item.id_carte === id)) {
            historiqueFiltre.push({ id_carte: id, timestamp: now });
          }
          
          rechercheHistoriqueConsultations.set(userLogin, historiqueFiltre);

          if (historiqueFiltre.length > 20) {
            logAudit(userLogin, 'VERIFICATION_ABUS_RECHERCHE', {
              login: userLogin,
              motif: `Consultation excessive de dossiers différents (${historiqueFiltre.length} dossiers en moins de 10 minutes)`
            });
          }
        });
      }

      return carte; 
    }
    catch (e) { log.error('IPC Error: cartes:getById', e); throw e; }
  });
  ipcMain.handle('cartes:create', async (_, data, currentUser) => {
    // Sécurité (P0) : identité et périmètre dérivés exclusivement de la session serveur (non
    // falsifiable via IPC) — currentUser (renderer) n'est plus utilisé, ni pour le contrôle de
    // rôle ni pour l'audit. Le lookup DB par login (potentiellement forgé ou inexistant côté
    // renderer) est supprimé : il pouvait soit correspondre à un vrai SUPER ADMIN (contrôle de
    // site jamais appliqué), soit à une chaîne inexistante (bloc if silencieusement jamais
    // exécuté, `user` undefined). Handler auparavant dépourvu de tout verifyUserRole. Périmètre
    // aligné sur l'unique appelant réel : SaisiePage.tsx en mode 'create' (sans
    // onSubmitOverride), monté par AgentSaisie/views/NouvelleSaisieView.tsx, route
    // /agent-saisie/nouvelle (App.tsx ligne ~131) — OPERATEUR_SAISIE, SUPER ADMIN,
    // ADMINISTRATEUR_SITE. ADMIN_CENTRE n'est PAS membre de cette route (vérifié), donc
    // volontairement exclu ici malgré sa présence dans le périmètre d'autres handlers cartes:*.
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'OPERATEUR_SAISIE'])) {
      log.warn('[SECURITY] Acces refuse a cartes:create : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour créer une carte.");
    }
    const userLogin = secureUser.login || 'SYSTEM';
    try {
      if (secureUser.role !== 'SUPER ADMIN') {
        // Sécurité anti-contournement : forcer le site_id de la session serveur, quel que soit
        // le rôle (pas uniquement ADMINISTRATEUR_SITE), pour empêcher tout appel IPC forgé
        // d'écrire une carte dans un site étranger.
        data.site_id = secureUser.site_id;

        if (data.centre_id) {
          const db = getDatabase();
          const centre = db?.prepare('SELECT site_id FROM t_centres WHERE id = ?').get(Number(data.centre_id)) as { site_id: number } | undefined;
          if (!centre || centre.site_id !== secureUser.site_id) {
            throw new Error("Opération non autorisée : Le centre de travail n'appartient pas à votre périmètre.");
          }
        }
      }

      const siteId = Number(data.site_id);
      if (!siteId) throw new Error("site_id manquant ou invalide.");

      // Normalisation des dates reçues avant validation
      if (data && typeof data === 'object') {
        if (data.date_de_naissance) {
          data.date_de_naissance = normalizeDate(String(data.date_de_naissance));
        }
        if (data.date_naissance) {
          data.date_naissance = normalizeDate(String(data.date_naissance));
        }
      }

      log.info(`[User Action] Création d'une nouvelle carte CMU pour ${data.noms} ${data.prenoms} par ${userLogin}`);
      const res = await queries.createCarte(data, siteId);
      logAudit(
        userLogin,
        'CARTE_SAISIE',
        JSON.stringify({
          id_carte: res.id,
          sync_id: res.sync_id,
          site_id: siteId,
          centre_id: data.centre_id || null,
          matricule_agent: data.agent_saisie || userLogin,
          noms: data.noms,
          prenoms: data.prenoms
        })
      );
      return res;
    }
    catch (e) { log.error('IPC Error: cartes:create', e); throw e; }
  });
  ipcMain.handle('cartes:update', async (_, id, data) => {
    // Securite : identite et perimetre derives exclusivement de la session serveur (non
    // falsifiable via IPC) - currentUser (renderer) n'est plus utilise, ni pour le controle
    // de role ni pour le scoping site/centre applique par queries.updateCarte.
    const secureUser = getSecureCurrentUser();
    const userLogin = secureUser?.login || getCurrentUserLogin() || 'SYSTEM';
    const userId = secureUser?.id_user;
    if (!userId || !verifyUserRole(userId, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE', 'OPERATEUR_QUALITE', 'OPERATEUR_SAISIE'])) {
      throw new Error("Accès refusé. Privilèges insuffisants pour modifier cette carte.");
    }
    try {
      const res = await queries.updateCarte(id, data, secureUser);
      // Sécurité : masquage des champs sensibles avant écriture dans t_audit_log — même
      // fonction (`maskSensitiveField`) que celle appliquée par qualite:corrigerFormat, pour
      // ne jamais journaliser num_secu/contact en clair.
      const champsDataMasked: Record<string, unknown> = { ...data };
      if ('num_secu' in champsDataMasked) {
        champsDataMasked.num_secu = maskSensitiveField('num_secu', data.num_secu);
      }
      for (const champTel of ['contact', 'num_retirant', 'contact_retirant']) {
        if (champTel in champsDataMasked) {
          champsDataMasked[champTel] = maskSensitiveField('contact', data[champTel]);
        }
      }
      // updateCarte() ajoute à `data` les clés anti-doublon, qui contiennent le contact en clair.
      delete champsDataMasked.cle_doublon;
      delete champsDataMasked.cle_doublon_flex;
      logAudit(
        userLogin,
        'CARTE_MODIFICATION',
        JSON.stringify({
          id_carte: id,
          champs_modifies: Object.keys(data),
          champs_data: champsDataMasked
        })
      );
      return res;
    }
    catch (e) { log.error('IPC Error: cartes:update', e); throw e; }
  });
  ipcMain.handle('cartes:delete', async (_, id) => {
    // Securite : identite derivee exclusivement de la session serveur (non falsifiable via IPC).
    const secureUser = getSecureCurrentUser();
    const userId = secureUser?.id_user;
    // Note : OPERATEUR_SAISIE est autorisé ici au niveau du rôle ; la restriction fine
    // (suppression limitée à ses propres brouillons BROUILLON) est appliquée par queries.deleteCarte.
    if (!userId || !verifyUserRole(userId, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE', 'OPERATEUR_QUALITE', 'OPERATEUR_SAISIE'])) {
      throw new Error("Accès refusé. Privilèges insuffisants pour supprimer une carte.");
    }
    const userLogin = secureUser?.login || getCurrentUserLogin() || 'SYSTEM';
    try { 
      const res = await queries.deleteCarte(id, secureUser);
      logAudit(
        userLogin,
        'CARTE_SUPPRESSION',
        JSON.stringify({
          id_carte: id,
          raison_suppression: 'Supprimé par l\'opérateur/superviseur'
        })
      );
      return res;
    }
    catch (e) { log.error('IPC Error: cartes:delete', e); throw e; }
  });
  
  ipcMain.handle('cartes:countDrafts', async (_, siteId, currentUser) => {
    // Sécurité (P0) : identité et site dérivés exclusivement de la session serveur (non
    // falsifiable via IPC) — currentUser (renderer) n'est plus utilisé. Périmètre aligné sur
    // la route /agent-saisie (App.tsx, ligne ~131) : OPERATEUR_SAISIE, SUPER ADMIN,
    // ADMINISTRATEUR_SITE (ADMIN_CENTRE n'est PAS membre de cette route, exclu volontairement).
    // site_id forcé via resolveScopedSiteId (même pattern que cartes:getAbsences) pour empêcher
    // un siteId forgé de compter les brouillons d'un site étranger.
    try {
      const secureUser = getSecureCurrentUser();
      if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'OPERATEUR_SAISIE'])) {
        return 0;
      }
      return queries.countDrafts(resolveScopedSiteId(siteId), secureUser.id_user);
    } catch (e) {
      log.error('IPC Error: cartes:countDrafts', e); throw e;
    }
  });

  ipcMain.handle('cartes:publishDrafts', async (_, siteId, currentUser) => {
    // Sécurité (P0) : identité, site et login d'audit dérivés exclusivement de la session
    // serveur — currentUser (renderer) n'est plus utilisé, ni pour le contrôle de rôle ni pour
    // logAudit. Même périmètre de rôles que cartes:countDrafts ci-dessus.
    try {
      const secureUser = getSecureCurrentUser();
      if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'OPERATEUR_SAISIE'])) {
        throw new Error("Accès refusé. Privilèges insuffisants pour publier ces brouillons.");
      }
      const scopedSiteId = resolveScopedSiteId(siteId);
      const res = queries.publishDrafts(scopedSiteId, secureUser.id_user);
      logAudit(
        secureUser.login || 'SYSTEM',
        'CARTE_PUBLICATION_BROUILLONS',
        JSON.stringify({
          site_id: scopedSiteId,
          published_count: res.publishedCount,
          skipped_count: res.skippedInvalidDateCount
        })
      );
      return res;
    } catch (e) {
      log.error('IPC Error: cartes:publishDrafts', e); throw e;
    }
  });

  // CMU HANDLERS
  ipcMain.handle('cmu:searchCarte', async (_, query, limit, filters, currentUser) => {
    const userLogin = currentUser?.login || getCurrentUserLogin() || 'SYSTEM';
    try {
      // Sécurité (cloisonnement §3) : force le site_id réel de la session serveur pour tout
      // rôle non-SUPER-ADMIN, même pattern que cartes:search (finalFilters ci-dessus).
      let finalFilters = filters || {};
      const secureUser = getSecureCurrentUser();
      if (secureUser && secureUser.role !== 'SUPER ADMIN') {
        finalFilters = {
          ...finalFilters,
          site_id: String(resolveScopedSiteId(finalFilters.site_id))
        };
      }
      const res = await queries.searchCartesFTS(query, limit, finalFilters);
      const count = Array.isArray(res) ? res.length : 0;
      
      setImmediate(() => {
        try {
          const parts: string[] = [];
          if (query && query.trim()) {
            const q = query.trim();
            parts.push(`nom: ${q.charAt(0)}...${q.charAt(q.length - 1)} (taille: ${q.length})`);
          }
          if (filters) {
            if (filters.date_de_naissance) {
              const partsDdn = filters.date_de_naissance.split('-');
              if (partsDdn.length === 3) {
                parts.push(`ddn: ${partsDdn[0]}-XX-XX`);
              } else {
                parts.push(`ddn: XX-XX-XX`);
              }
            }
            if (filters.lieu_de_naissance) {
              parts.push(`lieu: ${filters.lieu_de_naissance}`);
            }
            if (filters.contact) {
              const clean = filters.contact.replace(/%/g, '');
              parts.push(`contact: ...${clean.slice(-4)}`);
            }
          }
          const critere = parts.join(', ') || 'aucun';

          logAudit(
            userLogin,
            'CMU_RECHERCHE',
            JSON.stringify({
              critere,
              resultat_count: count
            })
          );
          
          if (count > 100) {
            logAudit(
              userLogin,
              'RECHERCHE_SUSPECTE',
              JSON.stringify({
                critere,
                resultat_count: count,
                message: "Volume de resultats anormalement eleve (> 100)"
              })
            );
          }
        } catch (auditErr) {
          log.error('Failed to log audit for cmu:searchCarte', auditErr);
        }
      });
      
      return res;
    } catch (e) {
      log.error('IPC Error: cmu:searchCarte', e);
      throw e;
    }
  });

  ipcMain.handle('cmu:getDossierComplet', async (_, id, currentUser) => {
    const userLogin = currentUser?.login || getCurrentUserLogin() || 'SYSTEM';
    try {
      // Sécurité : currentUser dérivé de la session serveur (jamais du renderer) pour que
      // getCarteById applique son filtrage site_id (cloisonnement §3) aux rôles non-SUPER-ADMIN.
      const secureUser = getSecureCurrentUser();
      const carte = await queries.getCarteById(id, secureUser ?? undefined) as any;
      if (carte) {
        setImmediate(() => {
          try {
            logAudit(
              userLogin,
              'CMU_CONSULTATION_DOSSIER',
              JSON.stringify({
                id_carte: id,
                numero_cmu: carte.num_secu || 'N/A'
              })
            );
          } catch (auditErr) {
            log.error('Failed to log audit for cmu:getDossierComplet', auditErr);
          }
        });
      }
      return carte;
    } catch (e) {
      log.error('IPC Error: cmu:getDossierComplet', e);
      throw e;
    }
  });

  ipcMain.handle('cmu:createCarte', async (_, data, currentUser) => {
    const userLogin = currentUser?.login || getCurrentUserLogin() || 'SYSTEM';
    try {
      const siteId = Number(data.site_id);
      if (!siteId) throw new Error("site_id manquant ou invalide.");
      const res = await queries.createCarte(data, siteId);
      logAudit(
        userLogin,
        'CMU_SAISIE',
        JSON.stringify({
          id_carte: res.id,
          numero_cmu: data.num_secu || 'N/A',
          date_saisie: new Date().toISOString()
        })
      );
      return res;
    } catch (e) {
      log.error('IPC Error: cmu:createCarte', e);
      throw e;
    }
  });

  ipcMain.handle('cmu:saveNewDossier', async (_, data, currentUser) => {
    const userLogin = currentUser?.login || getCurrentUserLogin() || 'SYSTEM';
    let id_carte: number | undefined;
    try {
      const siteId = Number(data.site_id);
      if (!siteId) throw new Error("site_id manquant ou invalide.");
      const res = await queries.createCarte(data, siteId);
      id_carte = Number(res.id);

      logAudit(
        userLogin,
        'CMU_NOUVELLE_SAISIE',
        JSON.stringify({
          id_carte: id_carte,
          numero_cmu: data.num_secu || 'N/A',
          centre_id: data.centre_id || null
        })
      );
      return res;
    } catch (e: any) {
      log.error('IPC Error: cmu:saveNewDossier', e);
      logAudit(
        userLogin,
        'ERREUR_SAISIE',
        JSON.stringify({
          numero_cmu: data?.num_secu || 'N/A',
          error: e.message || String(e)
        })
      );
      throw e;
    }
  });

  ipcMain.handle('cmu:uploadDocument', async (_, idCarteOrData, typeDoc, fileName, currentUser) => {
    let id_carte: any;
    let type_document: any;
    let nom_fichier: any;
    let user = currentUser;

    if (idCarteOrData && typeof idCarteOrData === 'object') {
      id_carte = idCarteOrData.id_carte;
      type_document = idCarteOrData.type_document;
      nom_fichier = idCarteOrData.nom_fichier;
      user = typeDoc;
    } else {
      id_carte = idCarteOrData;
      type_document = typeDoc;
      nom_fichier = fileName;
    }

    const userLogin = user?.login || getCurrentUserLogin() || 'SYSTEM';
    logAudit(
      userLogin,
      'CMU_UPLOAD_DOC',
      JSON.stringify({
        id_carte,
        type_document,
        nom_fichier
      })
    );
    return { success: true };
  });

  ipcMain.handle('cmu:validateDossier', async (_, idCarteOrData, conformite, currentUser) => {
    let id_carte: any;
    let isConform: any;
    let user = currentUser;

    if (idCarteOrData && typeof idCarteOrData === 'object') {
      id_carte = idCarteOrData.id_carte;
      isConform = idCarteOrData.conformite;
      user = conformite;
    } else {
      id_carte = idCarteOrData;
      isConform = conformite;
    }

    const userLogin = user?.login || getCurrentUserLogin() || 'SYSTEM';
    logAudit(
      userLogin,
      'CMU_VALIDATION_SAISIE',
      JSON.stringify({
        id_carte,
        conformite: !!isConform
      })
    );
    return { success: true };
  });

  ipcMain.handle('cmu:updateCarte', async (_, id, data) => {
    // Securite : identite et perimetre derives exclusivement de la session serveur (non
    // falsifiable via IPC) - currentUser (renderer) n'est plus utilise, ni pour le controle
    // de role ni pour le scoping site/centre applique par queries.updateCarte.
    const secureUser = getSecureCurrentUser();
    const userLogin = secureUser?.login || getCurrentUserLogin() || 'SYSTEM';
    const userId = secureUser?.id_user;
    if (!userId || !verifyUserRole(userId, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE', 'OPERATEUR_QUALITE', 'OPERATEUR_SAISIE'])) {
      throw new Error("Accès refusé. Privilèges insuffisants pour modifier cette carte.");
    }
    try {
      const res = await queries.updateCarte(id, data, secureUser);
      // Sécurité : masquage des champs sensibles avant écriture dans t_audit_log — même
      // fonction (`maskSensitiveField`) que celle appliquée par cartes:update, pour ne jamais
      // journaliser num_secu en clair. Ce handler est le chemin RÉELLEMENT emprunté par
      // CorrectionSidePanel.onSave (portail Qualité : Dates Invalides, Doublons Probables ->
      // Identification, Recherche Universelle -> Modifier), voir preload/index.ts:74-75
      // (`cartes.updateCarte` route vers le canal IPC `cmu:updateCarte`, pas `cartes:update`).
      logAudit(
        userLogin,
        'CMU_MODIFICATION',
        JSON.stringify({
          id_carte: id,
          numero_cmu: 'num_secu' in data ? maskSensitiveField('num_secu', data.num_secu) : 'N/A',
          champs_modifies: Object.keys(data)
        })
      );
      return res;
    } catch (e) {
      log.error('IPC Error: cmu:updateCarte', e);
      throw e;
    }
  });

  ipcMain.handle('cmu:updateStatus', async (_, id, currentStatus, newStatus, reason, currentUser) => {
    const userLogin = currentUser?.login || getCurrentUserLogin() || 'SYSTEM';
    try {
      const db = getDatabase();
      let numeroCmu = 'N/A';
      if (db) {
        const row = db.prepare("SELECT num_secu FROM t_cartes WHERE id_carte = ?").get(id) as { num_secu: string } | undefined;
        if (row && row.num_secu) numeroCmu = row.num_secu;
      }

      const res = await queries.updateCarte(id, { statut: newStatus }, currentUser);
      logAudit(
        userLogin,
        'CMU_CHANGEMENT_STATUT',
        JSON.stringify({
          id_carte: id,
          numero_cmu: numeroCmu,
          ancien_statut: currentStatus,
          nouveau_statut: newStatus,
          motif: reason
        })
      );
      return res;
    } catch (e) {
      log.error('IPC Error: cmu:updateStatus', e);
      throw e;
    }
  });

  ipcMain.handle('cmu:printCarte', async (_, id, machineId, currentUser) => {
    const userLogin = currentUser?.login || getCurrentUserLogin() || 'SYSTEM';
    try {
      const db = getDatabase();
      let numeroCmu = 'N/A';
      if (db) {
        const row = db.prepare("SELECT num_secu FROM t_cartes WHERE id_carte = ?").get(id) as { num_secu: string } | undefined;
        if (row && row.num_secu) numeroCmu = row.num_secu;
      }

      logAudit(
        userLogin,
        'CMU_IMPRESSION',
        JSON.stringify({
          id_carte: id,
          numero_cmu: numeroCmu,
          machine_id: machineId
        })
      );
      return { success: true };
    } catch (e) {
      log.error('IPC Error: cmu:printCarte', e);
      throw e;
    }
  });

  ipcMain.handle('cmu:deleteCarte', async (_, id, reason) => {
    // Securite : identite derivee exclusivement de la session serveur (non falsifiable via IPC).
    const secureUser = getSecureCurrentUser();
    const userId = secureUser?.id_user;
    if (!userId || !verifyUserRole(userId, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE', 'OPERATEUR_QUALITE', 'OPERATEUR_SAISIE'])) {
      throw new Error("Accès refusé. Privilèges insuffisants pour supprimer une carte.");
    }
    const userLogin = secureUser?.login || getCurrentUserLogin() || 'SYSTEM';
    try {
      const db = getDatabase();
      let numeroCmu = 'N/A';
      if (db) {
        const row = db.prepare("SELECT num_secu FROM t_cartes WHERE id_carte = ?").get(id) as { num_secu: string } | undefined;
        if (row && row.num_secu) numeroCmu = row.num_secu;
      }

      const res = await queries.deleteCarte(id, secureUser);
      logAudit(
        userLogin,
        'CMU_SUPPRESSION',
        JSON.stringify({
          id_carte: id,
          numero_cmu: numeroCmu,
          raison: reason
        })
      );
      return res;
    } catch (e) {
      log.error('IPC Error: cmu:deleteCarte', e);
      throw e;
    }
  });

  ipcMain.handle('cartes:delivrer', async (_, id, data) => {
    // Securite : identite et perimetre derives exclusivement de la session serveur (non
    // falsifiable via IPC) - currentUser (renderer) n'est plus utilise du tout.
    const secureSession = getSecureCurrentUser();
    const resolvedUser = secureSession ? {
      id_user: secureSession.id_user,
      login: secureSession.login,
      role: secureSession.role,
      site_id: secureSession.site_id,
      centre_id: secureSession.centre_id
    } : null;

    const userId = resolvedUser?.id_user;
    if (!userId || !verifyUserRole(userId, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE', 'OPERATEUR_VERIFICATION'])) {
      log.warn('[SECURITY] Acces refuse a cartes:delivrer : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour délivrer une carte.");
    }
    try {
      const res = await queries.delivrerCarte(id, data, resolvedUser);
      queries.insertAuditLog(
        resolvedUser?.login || 'SYSTEM',
        'RETRAIT',
        `Retrait de la carte ID ${id} par le retirant ${data.nom_retirant} (N° pièce: ${data.num_retirant}). Agent distributeur: ${data.agent_distributeur}. Montant: N/A (service gratuit).`
      );
      // Couverture CRUD_SYNC_WHITELIST (décision utilisateur validée) : en plus de
      // insertAuditLog() ci-dessus (t_audit_log local, inchangé), la délivrance devient
      // visible cross-poste via t_logs/logAudit(). Action distincte de 'RETRAIT' pour ne pas
      // altérer le libellé déjà utilisé par insertAuditLog.
      logAudit(
        resolvedUser?.login || 'SYSTEM',
        'CARTE_DELIVREE',
        JSON.stringify({
          id_carte: id,
          nom_retirant: data.nom_retirant,
          num_retirant: data.num_retirant,
          agent_distributeur: data.agent_distributeur
        })
      );
      return res;
    }
    catch (e) { log.error('IPC Error: cartes:delivrer', e); throw e; }
  });

  ipcMain.handle('cartes:declarerDoublon', async (_, id, motif) => {
    // Sécurité : identité et périmètre dérivés exclusivement de la session serveur (non
    // falsifiable via IPC), calqué sur cartes:delivrer — currentUser (renderer) n'est jamais
    // utilisé. Deux usages légitimes : Opérateur Vérification (le requérant affirme déjà
    // détenir la carte, faite ailleurs — SearchResults.tsx/DeliveryModal.tsx) et Opérateur
    // Apurement (cahier d'émargement rétroactif — InventaireApurement.tsx, bouton gaté par rôle
    // côté UI). Rôles admin inclus pour permettre une déclaration directe sans détour opérateur.
    const secureSession = getSecureCurrentUser();
    const resolvedUser = secureSession ? {
      id_user: secureSession.id_user,
      login: secureSession.login,
      role: secureSession.role,
      site_id: secureSession.site_id,
      centre_id: secureSession.centre_id
    } : null;

    const userId = resolvedUser?.id_user;
    if (!userId || !verifyUserRole(userId, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE', 'OPERATEUR_VERIFICATION', 'OPERATEUR_APUREMENT'])) {
      log.warn('[SECURITY] Acces refuse a cartes:declarerDoublon : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour déclarer cette carte en doublon.");
    }

    const motifTrimmed = typeof motif === 'string' ? motif.trim() : '';
    if (!motifTrimmed) {
      throw new Error("Le motif de la déclaration de doublon est obligatoire.");
    }

    try {
      const res = await queries.declarerDoublon(id, motifTrimmed, resolvedUser as any);
      queries.insertAuditLog(
        resolvedUser?.login || 'SYSTEM',
        'CARTE_DOUBLON_DECLAREE',
        `Carte ID ${id} déclarée en doublon par ${resolvedUser?.login || 'SYSTEM'}. Motif : ${motifTrimmed}`
      );
      // Couverture CRUD_SYNC_WHITELIST (même pattern que cartes:delivrer ci-dessus) : en plus de
      // insertAuditLog() ci-dessus (t_audit_log local), la déclaration devient visible
      // cross-poste via t_logs/logAudit().
      logAudit(
        resolvedUser?.login || 'SYSTEM',
        'CARTE_DOUBLON_DECLAREE',
        JSON.stringify({ id_carte: id, motif: motifTrimmed })
      );
      return res;
    }
    catch (e) { log.error('IPC Error: cartes:declarerDoublon', e); throw e; }
  });

  ipcMain.handle('cartes:annulerDoublon', async (_, id, motifAnnulation) => {
    // Sécurité : identité et périmètre dérivés exclusivement de la session serveur. Annulation
    // volontairement réservée aux rôles d'administration (plan validé) : jamais l'opérateur qui
    // a déclaré le doublon, pour garder une séparation des responsabilités sur une action à
    // fort impact (redonne une carte délivrable).
    const secureSession = getSecureCurrentUser();
    const resolvedUser = secureSession ? {
      id_user: secureSession.id_user,
      login: secureSession.login,
      role: secureSession.role,
      site_id: secureSession.site_id,
      centre_id: secureSession.centre_id
    } : null;

    const userId = resolvedUser?.id_user;
    if (!userId || !verifyUserRole(userId, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE'])) {
      log.warn('[SECURITY] Acces refuse a cartes:annulerDoublon : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour annuler cette déclaration de doublon.");
    }

    const motifAnnulationTrimmed = typeof motifAnnulation === 'string' ? motifAnnulation.trim() : '';
    if (!motifAnnulationTrimmed) {
      throw new Error("Le motif de l'annulation est obligatoire.");
    }

    try {
      const res = await queries.annulerDeclarationDoublon(id, motifAnnulationTrimmed, resolvedUser as any);
      queries.insertAuditLog(
        resolvedUser?.login || 'SYSTEM',
        'CARTE_DOUBLON_ANNULEE',
        `Déclaration de doublon annulée pour la carte ID ${id} par ${resolvedUser?.login || 'SYSTEM'}. Motif : ${motifAnnulationTrimmed}`
      );
      logAudit(
        resolvedUser?.login || 'SYSTEM',
        'CARTE_DOUBLON_ANNULEE',
        JSON.stringify({ id_carte: id, motif_annulation: motifAnnulationTrimmed })
      );
      return res;
    }
    catch (e) { log.error('IPC Error: cartes:annulerDoublon', e); throw e; }
  });

  ipcMain.handle('cartes:transferer', async (_, id, data) => {
    // Sécurité (P0) : identité et périmètre dérivés exclusivement de la session serveur (non
    // falsifiable via IPC) — currentUser (renderer) n'est plus utilisé. Ce handler n'avait
    // auparavant aucun verifyUserRole. Périmètre aligné sur l'usage légitime (CartesPage.tsx,
    // bouton "Transférer la carte" masqué pour OPERATEUR_SAISIE), même liste que cartes:delivrer
    // hors rôles de recherche/vérification qui ne transfèrent pas.
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE'])) {
      log.warn('[SECURITY] Acces refuse a cartes:transferer : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour transférer une carte.");
    }
    try {
      const res = await queries.transfererCarte(id, data, secureUser);
      queries.insertAuditLog(secureUser.login || 'SYSTEM', 'CARTE_TRANSFEREE', `Transfert carte ${id} vers le centre ${data.centre_id}`);
      // Couverture CRUD_SYNC_WHITELIST (décision utilisateur validée) : en plus de
      // insertAuditLog() ci-dessus (t_audit_log local, inchangé), le transfert devient visible
      // cross-poste via t_logs/logAudit().
      logAudit(
        secureUser.login || 'SYSTEM',
        'CARTE_TRANSFEREE',
        JSON.stringify({ id_carte: id, centre_id_destination: data.centre_id })
      );
      return res;
    }
    catch (e) { log.error('IPC Error: cartes:transferer', e); throw e; }
  });
  ipcMain.handle('cartes:signalerAbsence', async (_, id, agentLogin, agentInfo, commentaire = '', currentUser?: any) => {
    // Sécurité (P0) : le cloisonnement site appliqué par queries.signalerAbsence() reposait
    // sur currentUser.role fourni par le renderer (falsifiable via appel IPC direct — un
    // role: 'SUPER ADMIN' forgé faisait sauter le filtre site_id). Identité et rôle désormais
    // dérivés exclusivement de la session serveur. Périmètre aligné sur l'unique appelant
    // réel (useVerificationSearch.ts, consommé par VerificationSearchPage/index.tsx route
    // /admin-centre/recherche [ADMIN_CENTRE] et AgentVerification/views/RechercheView.tsx route
    // /agent-verification/recherche [OPERATEUR_VERIFICATION, SUPER ADMIN, ADMINISTRATEUR_SITE,
    // ADMIN_CENTRE] — App.tsx). agentLogin (identité utilisée pour l'audit/le filtrage de
    // scope) est désormais forcé depuis la session serveur ; agentInfo reste tel quel car il
    // ne sert qu'au libellé d'affichage de la notification, jamais à une décision de sécurité.
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE', 'OPERATEUR_VERIFICATION'])) {
      log.warn('[SECURITY] Acces refuse a cartes:signalerAbsence : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour signaler cette absence.");
    }
    const secureAgentLogin = secureUser.login || agentLogin;
    try {
      const res: any = await queries.signalerAbsence(id, secureAgentLogin, agentInfo, commentaire, secureUser);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('sync:updated-data', { type: 'ABSENCE_SIGNALEE', centre_id: res?.centre_id ?? null });
      }
      return res;
    }
    catch (e) { log.error('IPC Error: cartes:signalerAbsence', e); throw e; }
  });
  ipcMain.handle('cartes:getAbsences', async (_, siteId?: number) => {
    // Sécurité (cloisonnement §3, P1) : siteId dérivé de la session serveur — un siteId omis
    // ou forgé côté renderer renvoyait auparavant TOUT le système (getAbsencesReportees ne
    // filtre que si un siteId non-null/undefined est fourni).
    try { return queries.getAbsencesReportees(resolveScopedSiteId(siteId)); }
    catch (e) { log.error('IPC Error: cartes:getAbsences', e); throw e; }
  });
  ipcMain.handle('cartes:getAbsencesCentre', async (_, centreId: number) => {
    try {
      // Sécurité (cloisonnement §3, P0-3) : centreId dérivé de la session serveur pour tout
      // rôle non-SUPER ADMIN / non-ADMINISTRATEUR_SITE (ADMIN_CENTRE en particulier) — un
      // centreId forgé côté renderer permettait auparavant de lire les absences signalées
      // (avec statut/rangement) d'un centre étranger.
      const secureUser = getSecureCurrentUser();
      const effectiveCentreId = (secureUser && secureUser.role !== 'SUPER ADMIN' && secureUser.role !== 'ADMINISTRATEUR_SITE')
        ? (secureUser.centre_id ?? centreId)
        : centreId;
      return queries.getAbsencesCentre(effectiveCentreId);
    }
    catch (e) { log.error('IPC Error: cartes:getAbsencesCentre', e); throw e; }
  });
  ipcMain.handle('cartes:getAbsencesCentreCount', async (_, centreId: number) => {
    try {
      // Sécurité (cloisonnement §3) : même pattern exact que cartes:getAbsencesCentre
      // ci-dessus — centreId dérivé de la session serveur, jamais du paramètre client.
      // Comptage dédié pour la tuile stat "Anomalies / Absent" alignée sur le palier
      // d'escalade CENTRE réellement actionnable dans la file d'attente de traitement.
      const secureUser = getSecureCurrentUser();
      const effectiveCentreId = (secureUser && secureUser.role !== 'SUPER ADMIN' && secureUser.role !== 'ADMINISTRATEUR_SITE')
        ? (secureUser.centre_id ?? centreId)
        : centreId;
      return queries.getAbsencesCentreCount(effectiveCentreId);
    }
    catch (e) { log.error('IPC Error: cartes:getAbsencesCentreCount', e); throw e; }
  });
  ipcMain.handle('cartes:getEscaladesResoluesCentre', async (_, centreId: number) => {
    try {
      // Sécurité (cloisonnement §3) : même pattern exact que cartes:getAbsencesCentre
      // ci-dessus — centreId dérivé de la session serveur pour tout rôle non-SUPER ADMIN /
      // non-ADMINISTRATEUR_SITE (ADMIN_CENTRE en particulier), jamais du paramètre client.
      const secureUser = getSecureCurrentUser();
      const effectiveCentreId = (secureUser && secureUser.role !== 'SUPER ADMIN' && secureUser.role !== 'ADMINISTRATEUR_SITE')
        ? (secureUser.centre_id ?? centreId)
        : centreId;
      return queries.getEscaladesResoluesCentre(effectiveCentreId);
    }
    catch (e) { log.error('IPC Error: cartes:getEscaladesResoluesCentre', e); throw e; }
  });
  ipcMain.handle('cartes:getAbsencesSite', async (_, siteId?: number) => {
    // Sécurité (cloisonnement §3, P1) : idem cartes:getAbsences.
    try { return queries.getAbsencesSite(resolveScopedSiteId(siteId)); }
    catch (e) { log.error('IPC Error: cartes:getAbsencesSite', e); throw e; }
  });
  ipcMain.handle('cartes:getAbsencesSiteCount', async (_, siteId?: number) => {
    // Sécurité (cloisonnement §3) : idem cartes:getAbsencesSite. Comptage dédié pour la/les
    // tuile(s) stat "Anomalies / Absent" alignée sur le palier d'escalade SITE réellement
    // actionnable dans la file d'attente de traitement.
    try { return queries.getAbsencesSiteCount(resolveScopedSiteId(siteId)); }
    catch (e) { log.error('IPC Error: cartes:getAbsencesSiteCount', e); throw e; }
  });
  ipcMain.handle('cartes:escaladerAuSite', async (_, id: number) => {
    // Sécurité (P0) : identité et périmètre dérivés exclusivement de la session serveur (non
    // falsifiable via IPC) — currentUser (renderer) n'est plus utilisé. Handler auparavant
    // dépourvu de tout verifyUserRole ; escaladerAuSite() ne filtrait pas non plus par site.
    // Périmètre aligné sur l'usage légitime (AdminQueuePage.tsx, route protégée SUPER ADMIN /
    // ADMINISTRATEUR_SITE / ADMIN_CENTRE).
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE'])) {
      log.warn('[SECURITY] Acces refuse a cartes:escaladerAuSite : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour escalader ce signalement.");
    }
    try {
      const res = await queries.escaladerAuSite(id, secureUser);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('sync:updated-data', { type: 'ABSENCE_ESCALADEE' });
      }
      return res;
    }
    catch (e) { log.error('IPC Error: cartes:escaladerAuSite', e); throw e; }
  });
  ipcMain.handle('cartes:getAgentAbsences', async (_, agent: string, siteId?: number) => {
    // Sécurité (cloisonnement §3, P1) : idem cartes:getAbsences.
    try { return queries.getAgentAbsences(agent, resolveScopedSiteId(siteId)); }
    catch (e) { log.error('IPC Error: cartes:getAgentAbsences', e); throw e; }
  });
  ipcMain.handle('cartes:getSignalementsResolus', async (_, agent: string, siteId?: number) => {
    // Sécurité (cloisonnement §3, P1) : idem cartes:getAbsences.
    try { return queries.getSignalementsResolus(agent, resolveScopedSiteId(siteId)); }
    catch (e) { log.error('IPC Error: cartes:getSignalementsResolus', e); throw e; }
  });
  
  ipcMain.handle('cartes:archiveSignalement', async (_, id: number, agentLogin: string) => {
    // Sécurité (P1) : login_user dérivé exclusivement de la session serveur — agentLogin
    // (paramètre renderer, état React non signé) n'est plus utilisé pour la logique serveur.
    // Handler auparavant dépourvu de tout verifyUserRole. Périmètre aligné sur les deux
    // appelants réels (mêmes composants, même pattern que cartes:signalerAbsence ci-dessus) :
    // VerificationSearchPage/components/ResolusTab.tsx, monté par VerificationSearchPage/index.tsx
    // (route /admin-centre/recherche, ADMIN_CENTRE) et AgentVerification/views/SignalementsView.tsx
    // (route /agent-verification/signalements — OPERATEUR_VERIFICATION, SUPER ADMIN,
    // ADMINISTRATEUR_SITE, ADMIN_CENTRE) ; et AdminQueuePage/components/EscaladesResoluesTab.tsx,
    // monté par AdminQueuePage.tsx (routes /admin-centre/queue et /admin/queue — SUPER ADMIN,
    // ADMINISTRATEUR_SITE, ADMIN_CENTRE).
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE', 'OPERATEUR_VERIFICATION'])) {
      log.warn('[SECURITY] Acces refuse a cartes:archiveSignalement : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour archiver ce signalement.");
    }
    try { return queries.archiveSignalement(id, secureUser.login || agentLogin); }
    catch (e) { log.error('IPC Error: cartes:archiveSignalement', e); throw e; }
  });

  ipcMain.handle('cartes:getArchivedSignalements', async (_, agentLogin: string) => {
    // Sécurité (P1) : même correctif que cartes:archiveSignalement ci-dessus — login_user
    // dérivé exclusivement de la session serveur, même périmètre de rôles.
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE', 'OPERATEUR_VERIFICATION'])) {
      log.warn('[SECURITY] Acces refuse a cartes:getArchivedSignalements : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour consulter ces signalements archivés.");
    }
    try { return queries.getArchivedSignalements(secureUser.login || agentLogin); }
    catch (e) { log.error('IPC Error: cartes:getArchivedSignalements', e); throw e; }
  });
  ipcMain.handle('cartes:resoudreAbsence', async (_, id, data) => {
    // Sécurité (P0) : identité et périmètre dérivés exclusivement de la session serveur —
    // le handler ignorait auparavant totalement le currentUser (même client-fourni), et donc
    // n'activait jamais le filtrage site_id déjà supporté par queries.resoudreAbsence().
    // Périmètre aligné sur l'usage légitime (AdminQueuePage.tsx).
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE'])) {
      log.warn('[SECURITY] Acces refuse a cartes:resoudreAbsence : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour résoudre ce signalement.");
    }
    try {
      const res = await queries.resoudreAbsence(id, data, secureUser);
      queries.insertAuditLog(
        secureUser.login || data.agent || 'ADMIN',
        'VALIDATION',
        `Validation/Résolution d'absence physique pour la carte ID ${id}. Nouveau rangement : ${data.rangement}.`
      );
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('sync:updated-data', { type: 'ABSENCE_RESOLUE' });
      }
      return res;
    }
    catch (e) { log.error('IPC Error: cartes:resoudreAbsence', e); throw e; }
  });
  ipcMain.handle('cartes:declarerPerdue', async (_, id) => {
    // Sécurité (P0) : idem cartes:resoudreAbsence — currentUser (renderer) n'est plus utilisé,
    // le filtrage site_id déjà supporté par queries.declarerPerdue() est désormais activé.
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE'])) {
      log.warn('[SECURITY] Acces refuse a cartes:declarerPerdue : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour déclarer cette carte perdue.");
    }
    try {
      const res = await queries.declarerPerdue(id, secureUser);
      queries.insertAuditLog(
        secureUser.login || 'ADMIN',
        'VALIDATION',
        `Déclaration de perte validée pour la carte ID ${id}.`
      );
      if (mainWindow && !mainWindow.isDestroyed()) {
        // Type distinct de ABSENCE_RESOLUE (retrouvée) : declarerPerdue() est une issue
        // définitive de perte, pas une résolution positive — TopBar.tsx affichait auparavant
        // "retrouvée et relocalisée" à tort sur cet événement (bug source, voir plan d'impact
        // agent-1). ResolusTab.tsx/EscaladesResoluesTab.tsx écoutent ce nouveau type pour leur
        // rafraîchissement temps réel.
        mainWindow.webContents.send('sync:updated-data', { type: 'ABSENCE_PERDUE_CONFIRMEE' });
      }
      return res;
    }
    catch (e) { log.error('IPC Error: cartes:declarerPerdue', e); throw e; }
  });
  ipcMain.handle('cartes:getHistoriquePertes', async (_, siteId?: number) => {
    // Sécurité (cloisonnement §3, P1) : idem cartes:getAbsences.
    try { return queries.getHistoriquePertes(resolveScopedSiteId(siteId)); }
    catch (e) { log.error('IPC Error: cartes:getHistoriquePertes', e); throw e; }
  });
  ipcMain.handle('cartes:reactiverCarte', async (_, id, nouveauRangement) => {
    // Sécurité (P0) : identité dérivée exclusivement de la session serveur — l'ancien
    // currentUser (renderer) était falsifiable et directement injecté dans le filtrage
    // site_id de queries.reactiverCarte(). Handler auparavant dépourvu de tout verifyUserRole.
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE'])) {
      log.warn('[SECURITY] Acces refuse a cartes:reactiverCarte : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour réactiver cette carte.");
    }
    try {
      const res = await queries.reactiverCarte(id, nouveauRangement, secureUser);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('sync:updated-data', { type: 'CARTE_RETROUVEE' });
      }
      return res;
    }
    catch (e) { log.error('IPC Error: cartes:reactiverCarte', e); throw e; }
  });
  ipcMain.handle('cartes:getInvalidDates', async (_, siteId?: number, offset = 0, limit = 50, query?: string) => {
    // Sécurité (P1) : handler auparavant dépourvu de tout verifyUserRole. Périmètre exclusif
    // au portail Qualité (InvalidFormatView.tsx, route /agent-qualite/*), aligné sur ProtectedRoute.
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'OPERATEUR_QUALITE'])) {
      log.warn('[SECURITY] Acces refuse a cartes:getInvalidDates : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour effectuer cette opération.");
    }
    try { return queries.getInvalidDateRecords(resolveScopedSiteId(siteId), offset, limit, query); }
    catch (e) { log.error('IPC Error: cartes:getInvalidDates', e); throw e; }
  });
  ipcMain.handle('cartes:getDatesVidesPage', async (_, siteId?: number, offset = 0, limit = 50, query?: string) => {
    // Sécurité (P1) : handler auparavant dépourvu de tout verifyUserRole. Périmètre exclusif
    // au portail Qualité (InvalidFormatView.tsx, route /agent-qualite/*), aligné sur ProtectedRoute.
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'OPERATEUR_QUALITE'])) {
      log.warn('[SECURITY] Acces refuse a cartes:getDatesVidesPage : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour effectuer cette opération.");
    }
    try { return queries.getDatesVidesPage(resolveScopedSiteId(siteId), offset, limit, query); }
    catch (e) { log.error('IPC Error: cartes:getDatesVidesPage', e); throw e; }
  });
  ipcMain.handle('cartes:updateDate', async (_, id, newDate) => {
    // Sécurité (P0) : handler auparavant totalement dépourvu de contrôle (ni rôle, ni site) —
    // écriture libre sur une donnée d'identité sensible (date de naissance) par simple id.
    // Périmètre aligné sur cartes:searchCombinedInventaire (ci-dessous), updateDate étant très
    // probablement l'action d'édition consécutive à cette même recherche/anomalie de date invalide.
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['OPERATEUR_APUREMENT', 'OPERATEUR_INVENTAIRE', 'ADMINISTRATEUR_SITE', 'SUPER ADMIN'])) {
      log.warn('[SECURITY] Acces refuse a cartes:updateDate : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour modifier cette fiche.");
    }
    try {
      if (secureUser.role !== 'SUPER ADMIN') {
        const db = getDatabase();
        // queries.updateDateDeNaissance() cible soit une anomalie DLQ (t_import_anomalies),
        // soit directement une fiche déjà importée (t_cartes.id_carte), selon l'origine de
        // l'id fourni — le contrôle de site doit donc couvrir les deux tables, à l'identique
        // de la fonction elle-même (voir cartes.queries.ts, non modifiée ici).
        const anomaly = db?.prepare('SELECT site_id FROM t_import_anomalies WHERE id = ?').get(id) as { site_id: number } | undefined;
        const carte = anomaly ? undefined : (db?.prepare('SELECT site_id FROM t_cartes WHERE id_carte = ?').get(id) as { site_id: number } | undefined);
        const targetSiteId = anomaly ? anomaly.site_id : carte?.site_id;
        if (targetSiteId == null || targetSiteId !== secureUser.site_id) {
          log.warn(`[SECURITY] Tentative de cartes:updateDate refusée pour l'utilisateur ID ${secureUser.id_user} (fiche hors site).`);
          throw new Error("Accès refusé : cette fiche n'appartient pas à votre site.");
        }
      }
      // Audit 2026-10-26 (point 9) : normalisation (JJ/MM/AAAA -> AAAA-MM-JJ) puis validation
      // calendaire AVANT toute écriture ; une date invalide est refusée avec une erreur claire.
      const dateNormalisee = normalizeDate(String(newDate ?? ''));
      if (!isValidCalendarDateFlexible(dateNormalisee)) {
        throw new Error('Date de naissance invalide ou inexistante dans le calendrier.');
      }
      return queries.updateDateDeNaissance(id, dateNormalisee);
    }
    catch (e) { log.error('IPC Error: cartes:updateDate', e); throw e; }
  });
  ipcMain.handle('cartes:getDoublonsPage', async (_, siteId, offset, limit, query, filters) => {
    // Sécurité (P1) : handler auparavant dépourvu de tout verifyUserRole. Périmètre exclusif
    // au portail Qualité (DoublonsView.tsx, route /agent-qualite/*), aligné sur ProtectedRoute.
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'OPERATEUR_QUALITE'])) {
      log.warn('[SECURITY] Acces refuse a cartes:getDoublonsPage : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour effectuer cette opération.");
    }
    try { return queries.getDoublonsStrictsPage(resolveScopedSiteId(siteId), offset, limit, query, filters); }
    catch (e) { log.error('IPC Error: cartes:getDoublonsPage', e); throw e; }
  });
  ipcMain.handle('cartes:getDoublonsProbablesPage', async (_, siteId, offset, limit, query, filters) => {
    // Sécurité (P1) : handler auparavant dépourvu de tout verifyUserRole. Périmètre exclusif
    // au portail Qualité (DoublonsView.tsx, route /agent-qualite/*), aligné sur ProtectedRoute.
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'OPERATEUR_QUALITE'])) {
      log.warn('[SECURITY] Acces refuse a cartes:getDoublonsProbablesPage : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour effectuer cette opération.");
    }
    try { return queries.getDoublonsProbablesPage(resolveScopedSiteId(siteId), offset, limit, query, filters); }
    catch (e) { log.error('IPC Error: cartes:getDoublonsProbablesPage', e); throw e; }
  });
  ipcMain.handle('cartes:getSansNumSecuPage', async (_, siteId, offset, limit, query, filters) => {
    // Sécurité (P1) : handler auparavant dépourvu de tout verifyUserRole. Périmètre exclusif
    // au portail Qualité (MissingDataView.tsx, route /agent-qualite/*), aligné sur ProtectedRoute.
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'OPERATEUR_QUALITE'])) {
      log.warn('[SECURITY] Acces refuse a cartes:getSansNumSecuPage : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour effectuer cette opération.");
    }
    try { return queries.getSansNumSecuPage(resolveScopedSiteId(siteId), offset, limit, query, filters); }
    catch (e) { log.error('IPC Error: cartes:getSansNumSecuPage', e); throw e; }
  });
  ipcMain.handle('cartes:getSansRangementPage', async (_, siteId, offset, limit, query, filters, sortOrder) => {
    // Sécurité (P1) : handler auparavant dépourvu de tout verifyUserRole. Périmètre partagé :
    // portail Qualité (MissingDataView.tsx, route /agent-qualite/*) + nouvelle page "Sans
    // rangement" du portail OPERATEUR_LOGISTIQUE (InventaireSansRangement.tsx, plan validé) —
    // OPERATEUR_LOGISTIQUE ajouté ci-dessous (ajout pur, aucun rôle existant retiré).
    // sortOrder ('recent'|'oldest', optionnel) simplement relayé vers la query.
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'OPERATEUR_QUALITE', 'OPERATEUR_LOGISTIQUE'])) {
      log.warn('[SECURITY] Acces refuse a cartes:getSansRangementPage : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour effectuer cette opération.");
    }
    try { return queries.getSansRangementPage(resolveScopedSiteId(siteId), offset, limit, query, filters, sortOrder); }
    catch (e) { log.error('IPC Error: cartes:getSansRangementPage', e); throw e; }
  });
  ipcMain.handle('cartes:getSansNomPage', async (_, siteId, offset, limit, query, filters) => {
    // Sécurité (P1) : handler auparavant dépourvu de tout verifyUserRole. Périmètre exclusif
    // au portail Qualité (MissingDataView.tsx, route /agent-qualite/*), aligné sur ProtectedRoute.
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'OPERATEUR_QUALITE'])) {
      log.warn('[SECURITY] Acces refuse a cartes:getSansNomPage : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour effectuer cette opération.");
    }
    try { return queries.getSansNomPage(resolveScopedSiteId(siteId), offset, limit, query, filters); }
    catch (e) { log.error('IPC Error: cartes:getSansNomPage', e); throw e; }
  });
  ipcMain.handle('cartes:getSansPrenomPage', async (_, siteId, offset, limit, query, filters) => {
    // Sécurité (P1) : handler auparavant dépourvu de tout verifyUserRole. Périmètre exclusif
    // au portail Qualité (MissingDataView.tsx, route /agent-qualite/*), aligné sur ProtectedRoute.
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'OPERATEUR_QUALITE'])) {
      log.warn('[SECURITY] Acces refuse a cartes:getSansPrenomPage : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour effectuer cette opération.");
    }
    try { return queries.getSansPrenomPage(resolveScopedSiteId(siteId), offset, limit, query, filters); }
    catch (e) { log.error('IPC Error: cartes:getSansPrenomPage', e); throw e; }
  });
  ipcMain.handle('cartes:getSansContactPage', async (_, siteId, offset, limit, query) => {
    // Sécurité (P1) : handler auparavant dépourvu de tout verifyUserRole. Périmètre exclusif
    // au portail Qualité (MissingDataView.tsx, route /agent-qualite/*), aligné sur ProtectedRoute.
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'OPERATEUR_QUALITE'])) {
      log.warn('[SECURITY] Acces refuse a cartes:getSansContactPage : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour effectuer cette opération.");
    }
    try { return queries.getSansContactPage(resolveScopedSiteId(siteId), offset, limit, query); }
    catch (e) { log.error('IPC Error: cartes:getSansContactPage', e); throw e; }
  });
  ipcMain.handle('cartes:getSansLieuNaissancePage', async (_, siteId, offset, limit, query) => {
    // Sécurité (P1) : handler auparavant dépourvu de tout verifyUserRole. Périmètre exclusif
    // au portail Qualité (MissingDataView.tsx, route /agent-qualite/*), aligné sur ProtectedRoute.
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'OPERATEUR_QUALITE'])) {
      log.warn('[SECURITY] Acces refuse a cartes:getSansLieuNaissancePage : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour effectuer cette opération.");
    }
    try { return queries.getSansLieuNaissancePage(resolveScopedSiteId(siteId), offset, limit, query); }
    catch (e) { log.error('IPC Error: cartes:getSansLieuNaissancePage', e); throw e; }
  });
  ipcMain.handle('cartes:getSansLieuEnrolementPage', async (_, siteId, offset, limit, query) => {
    // Sécurité (aligné sur les handlers voisins ci-dessus) : même garde RBAC + cantonnement
    // site (resolveScopedSiteId dérive du rôle actif via getSecureCurrentUser(), cf. CLAUDE.md §3).
    // Périmètre exclusif au portail Qualité (MissingDataView.tsx, route /agent-qualite/*).
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'OPERATEUR_QUALITE'])) {
      log.warn('[SECURITY] Acces refuse a cartes:getSansLieuEnrolementPage : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour effectuer cette opération.");
    }
    try { return queries.getSansLieuEnrolementPage(resolveScopedSiteId(siteId), offset, limit, query); }
    catch (e) { log.error('IPC Error: cartes:getSansLieuEnrolementPage', e); throw e; }
  });
  ipcMain.handle('cartes:updateQuickFields', async (_, id, fields) => {
    // Sécurité (P0) : handler auparavant totalement dépourvu de contrôle (ni rôle, ni site).
    // Vérification identique dans l'esprit à qualite:corrigerFormat (même famille d'action :
    // correction ponctuelle de champs sur une carte), sans toucher à la fonction partagée
    // queries.updateQuickFields() elle-même — utilisée aussi par le flux de correction Qualité
    // (déjà validé en amont côté site avant son propre appel, voir qualite:corrigerFormat).
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'OPERATEUR_QUALITE'])) {
      log.warn('[SECURITY] Acces refuse a cartes:updateQuickFields : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour modifier cette fiche.");
    }
    try {
      if (secureUser.role !== 'SUPER ADMIN') {
        const db = getDatabase();
        const card = db?.prepare('SELECT site_id FROM t_cartes WHERE id_carte = ?').get(id) as { site_id: number } | undefined;
        if (!card || card.site_id !== secureUser.site_id) {
          throw new Error("Accès refusé : cette fiche n'appartient pas à votre site.");
        }
      }
      return queries.updateQuickFields(id, fields, secureUser);
    }
    catch (e) { log.error('IPC Error: cartes:updateQuickFields', e); throw e; }
  });
  ipcMain.handle('cartes:searchQuickLogistique', async (_, siteId, critere, dateNaissance, lieuNaissance) => {
    // Sécurité (cloisonnement §3) : aligné sur cartes:searchCombinedInventaire ci-dessous —
    // le site_id doit venir de la session serveur, jamais du renderer tel quel.
    // Sécurité (P1) : handler auparavant dépourvu de tout verifyUserRole. Périmètre exclusif
    // à InventaireLogistique.tsx (route "/inventaire", ProtectedRoute correspondante).
    // dateNaissance/lieuNaissance : filtres facultatifs de levée de doute homonymes (AND),
    // ajoutés sans changer le comportement quand ils sont absents.
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'OPERATEUR_INVENTAIRE', 'OPERATEUR_LOGISTIQUE'])) {
      log.warn('[SECURITY] Acces refuse a cartes:searchQuickLogistique : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour effectuer cette opération.");
    }
    try { return queries.searchQuickLogistique(resolveScopedSiteId(siteId), critere, dateNaissance, lieuNaissance); }
    catch (e) { log.error('IPC Error: cartes:searchQuickLogistique', e); throw e; }
  });
  ipcMain.handle('cartes:updateRangementEtFiche', async (_, id, fields) => {
    // Sécurité (P0) : handler auparavant totalement dépourvu de contrôle (ni rôle, ni site).
    // Périmètre aligné sur l'usage légitime (InventaireLogistique.tsx, route "inventaire").
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'OPERATEUR_INVENTAIRE', 'OPERATEUR_LOGISTIQUE'])) {
      log.warn('[SECURITY] Acces refuse a cartes:updateRangementEtFiche : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour modifier cette fiche.");
    }
    try {
      if (secureUser.role !== 'SUPER ADMIN') {
        const db = getDatabase();
        const card = db?.prepare('SELECT site_id FROM t_cartes WHERE id_carte = ?').get(id) as { site_id: number } | undefined;
        if (!card || card.site_id !== secureUser.site_id) {
          throw new Error("Accès refusé : cette fiche n'appartient pas à votre site.");
        }
      }
      return queries.updateRangementEtFiche(id, fields, secureUser);
    }
    catch (e) { log.error('IPC Error: cartes:updateRangementEtFiche', e); throw e; }
  });

  // Détection des cartes "mal-centrées" (nouvelle page dédiée, portail OPERATEUR_LOGISTIQUE,
  // plan validé) — même périmètre de rôles et même pattern resolveScopedSiteId que
  // stats:getInventaireOverview ci-dessus (handlers.ts:~5791) : siteId n'est qu'indicatif pour
  // SUPER ADMIN, tout autre rôle est recadré serveur sur son propre site_id. Décision produit
  // validée : le HANDLER reste ouvert aux 4 rôles du hub (SUPER ADMIN, ADMINISTRATEUR_SITE,
  // OPERATEUR_INVENTAIRE, OPERATEUR_LOGISTIQUE) — même si la PAGE renderer elle-même n'est
  // routée/affichée que pour OPERATEUR_LOGISTIQUE (App.tsx/Sidebar.tsx).
  ipcMain.handle('cartes:getCartesMalCentrees', (_, siteId?: number) => {
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'OPERATEUR_INVENTAIRE', 'OPERATEUR_LOGISTIQUE'])) {
      log.warn('[SECURITY] Acces refuse a cartes:getCartesMalCentrees : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour effectuer cette opération.");
    }
    try {
      const scopedSiteId = resolveScopedSiteId(siteId);
      return queries.getCartesMalCentrees(scopedSiteId);
    } catch (e) {
      log.error('IPC Error: cartes:getCartesMalCentrees', e);
      throw e;
    }
  });

  // Correction du centre_id d'une carte mal-centrée (plan validé) — identité et périmètre
  // dérivés exclusivement de la session serveur (getSecureCurrentUser), jamais d'un currentUser
  // fourni par le renderer, même modèle que cartes:declarerDoublon ci-dessus. Le cloisonnement
  // site est de toute façon revérifié dans queries.corrigerCentreCarte() elle-même (même
  // transaction que la lecture de la carte, élimine tout TOCTOU), ce handler ne fait que le
  // gate grossier (liste de rôles autorisés à *tenter* l'action) — même périmètre que
  // cartes:updateRangementEtFiche ci-dessus.
  ipcMain.handle('cartes:corrigerCentreCarte', async (_, id: number) => {
    const secureSession = getSecureCurrentUser();
    const resolvedUser = secureSession ? {
      id_user: secureSession.id_user,
      login: secureSession.login,
      role: secureSession.role,
      site_id: secureSession.site_id,
      centre_id: secureSession.centre_id
    } : null;

    const userId = resolvedUser?.id_user;
    if (!userId || !verifyUserRole(userId, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'OPERATEUR_INVENTAIRE', 'OPERATEUR_LOGISTIQUE'])) {
      log.warn('[SECURITY] Acces refuse a cartes:corrigerCentreCarte : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour corriger le centre de cette carte.");
    }

    try {
      const res = await queries.corrigerCentreCarte(id, resolvedUser as any);
      queries.insertAuditLog(
        resolvedUser?.login || 'SYSTEM',
        'CENTRE_CARTE_CORRIGE',
        `Centre corrigé pour la carte ID ${id} par ${resolvedUser?.login || 'SYSTEM'} (détection "cartes mal-centrées").`
      );
      // Pas de logAudit()/CRUD_SYNC_WHITELIST ici (choix documenté, cf. rapport agent-3) : la
      // visibilité cross-poste via t_logs + is_dirty=1 est déjà assurée directement dans
      // queries.corrigerCentreCarte() (action 'CENTRE_CARTE_CORRIGE', même modèle que
      // signalerAbsence()/absence.queries.ts) — ajouter aussi 'CENTRE_CARTE_CORRIGE' à
      // CRUD_SYNC_WHITELIST dupliquerait cette même ligne t_logs (une fois ici via logAudit(),
      // une fois déjà faite dans la transaction), ce qui n'est pas souhaitable.
      return res;
    }
    catch (e) { log.error('IPC Error: cartes:corrigerCentreCarte', e); throw e; }
  });

  ipcMain.handle('cartes:searchCombinedInventaire', async (_, siteId, queryNomsPrenoms, dateNaissance, lieuNaissance) => {
    // Sécurité (P0) : handler auparavant totalement dépourvu de contrôle de rôle (seul le
    // site était filtré). Même périmètre de rôles que cartes:updateApurementHistorique
    // (InventaireApurement.tsx, route "inventaire"), puisque cette recherche alimente cet écran.
    // OPERATEUR_QUALITE ajouté : ce même handler est aussi appelé par IdentificationGuidee.tsx
    // (portail Qualité, montée par AgentQualiteLayout.tsx) — sans ce rôle dans la liste, la
    // recherche globale d'identification y échouait systématiquement par "Accès refusé".
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'OPERATEUR_INVENTAIRE', 'OPERATEUR_LOGISTIQUE', 'OPERATEUR_APUREMENT', 'OPERATEUR_QUALITE'])) {
      log.warn('[SECURITY] Acces refuse a cartes:searchCombinedInventaire : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour effectuer cette recherche.");
    }
    try { return queries.searchCombinedInventaire(resolveScopedSiteId(siteId), queryNomsPrenoms, dateNaissance, lieuNaissance); }
    catch (e) { log.error('IPC Error: cartes:searchCombinedInventaire', e); throw e; }
  });
  ipcMain.handle('cartes:updateApurementHistorique', async (_, id, fields) => {
    // Sécurité (P0) : handler auparavant totalement dépourvu de contrôle (ni rôle, ni site).
    // Périmètre aligné sur l'usage légitime (InventaireApurement.tsx, route "inventaire").
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'OPERATEUR_INVENTAIRE', 'OPERATEUR_LOGISTIQUE', 'OPERATEUR_APUREMENT'])) {
      log.warn('[SECURITY] Acces refuse a cartes:updateApurementHistorique : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour modifier cette fiche.");
    }
    try {
      if (secureUser.role !== 'SUPER ADMIN') {
        const db = getDatabase();
        const card = db?.prepare('SELECT site_id FROM t_cartes WHERE id_carte = ?').get(id) as { site_id: number } | undefined;
        if (!card || card.site_id !== secureUser.site_id) {
          throw new Error("Accès refusé : cette fiche n'appartient pas à votre site.");
        }
      }
      return queries.updateApurementHistorique(id, fields);
    }
    catch (e) { log.error('IPC Error: cartes:updateApurementHistorique', e); throw e; }
  });

  // Correction/annulation d'un émargement Apurement erroné (plan validé) — Cas B : la carte
  // reste correctement identifiée (DELIVRE inchangé), seules les informations du retirant
  // étaient erronées. Sécurité : identité et périmètre dérivés exclusivement de la session
  // serveur (jamais du paramètre client), même modèle que cartes:declarerDoublon ci-dessus.
  // RBAC mixte à fenêtre de tolérance (§3 plan) : OPERATEUR_APUREMENT peut corriger ses propres
  // émargements le jour même, sinon réservé aux rôles admin — la vérification fine (même agent +
  // même jour) est faite dans queries.corrigerApurementRetirant, dans la même transaction que la
  // lecture de la carte (élimine tout TOCTOU) ; ce handler ne fait que le gate grossier
  // (liste de rôles autorisés à *tenter* l'action).
  ipcMain.handle('cartes:corrigerApurement', async (_, id, fields, motif) => {
    const secureSession = getSecureCurrentUser();
    const resolvedUser = secureSession ? {
      id_user: secureSession.id_user,
      login: secureSession.login,
      role: secureSession.role,
      site_id: secureSession.site_id,
      centre_id: secureSession.centre_id
    } : null;

    const userId = resolvedUser?.id_user;
    if (!userId || !verifyUserRole(userId, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE', 'OPERATEUR_APUREMENT'])) {
      log.warn('[SECURITY] Acces refuse a cartes:corrigerApurement : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour corriger cet émargement.");
    }

    const motifTrimmed = typeof motif === 'string' ? motif.trim() : '';
    if (!motifTrimmed) {
      throw new Error("Le motif de la correction est obligatoire.");
    }

    try {
      const { result, before } = await queries.corrigerApurementRetirant(id, fields, motifTrimmed, resolvedUser as any);
      queries.insertAuditLog(
        resolvedUser?.login || 'SYSTEM',
        'CARTE_APUREMENT_CORRIGEE',
        `Émargement Apurement corrigé pour la carte ID ${id} par ${resolvedUser?.login || 'SYSTEM'}. Motif : ${motifTrimmed}`
      );
      // Couverture CRUD_SYNC_WHITELIST (même pattern que cartes:declarerDoublon ci-dessus) :
      // visible cross-poste via t_logs/logAudit(), en plus de insertAuditLog() (t_audit_log
      // local). `before` (valeurs avant correction) part dans le JSON `details`, même convention
      // que declarerDoublon pour statut_avant_doublon.
      logAudit(
        resolvedUser?.login || 'SYSTEM',
        'CARTE_APUREMENT_CORRIGEE',
        JSON.stringify({ id_carte: id, motif: motifTrimmed, before, after: fields })
      );
      return result;
    }
    catch (e) { log.error('IPC Error: cartes:corrigerApurement', e); throw e; }
  });

  // Correction/annulation d'un émargement Apurement erroné (plan validé) — Cas A : mauvaise
  // carte déchargée, annulation complète (retour à EN STOCK). Même architecture RBAC que
  // cartes:corrigerApurement ci-dessus.
  ipcMain.handle('cartes:annulerApurement', async (_, id, motif) => {
    const secureSession = getSecureCurrentUser();
    const resolvedUser = secureSession ? {
      id_user: secureSession.id_user,
      login: secureSession.login,
      role: secureSession.role,
      site_id: secureSession.site_id,
      centre_id: secureSession.centre_id
    } : null;

    const userId = resolvedUser?.id_user;
    if (!userId || !verifyUserRole(userId, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE', 'OPERATEUR_APUREMENT'])) {
      log.warn('[SECURITY] Acces refuse a cartes:annulerApurement : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour annuler cet émargement.");
    }

    const motifTrimmed = typeof motif === 'string' ? motif.trim() : '';
    if (!motifTrimmed) {
      throw new Error("Le motif de l'annulation est obligatoire.");
    }

    try {
      const { result, before } = await queries.annulerApurementDechargement(id, motifTrimmed, resolvedUser as any);
      queries.insertAuditLog(
        resolvedUser?.login || 'SYSTEM',
        'CARTE_APUREMENT_ANNULEE',
        `Émargement Apurement annulé pour la carte ID ${id} par ${resolvedUser?.login || 'SYSTEM'}. Motif : ${motifTrimmed}`
      );
      logAudit(
        resolvedUser?.login || 'SYSTEM',
        'CARTE_APUREMENT_ANNULEE',
        JSON.stringify({ id_carte: id, motif_annulation: motifTrimmed, before })
      );
      return result;
    }
    catch (e) { log.error('IPC Error: cartes:annulerApurement', e); throw e; }
  });

  ipcMain.handle('cartes:inventairePhysiqueScan', async (_, identifiant, rangement) => {
    // Sécurité (P0) : handler auparavant totalement dépourvu de contrôle (ni rôle, ni site).
    // Recherche par identifiant (num_secu) : le filtrage de site est délégué à
    // queries.updateCarteRangementAndStatusRapid() (voir cartes.queries.ts), seul appelant de
    // cette fonction — signature étendue en conséquence avec un currentUser optionnel.
    // Périmètre aligné sur l'usage légitime (InventairePhysiqueScan.tsx, route "inventaire").
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'OPERATEUR_INVENTAIRE', 'OPERATEUR_LOGISTIQUE'])) {
      log.warn('[SECURITY] Acces refuse a cartes:inventairePhysiqueScan : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour effectuer cette opération.");
    }
    try { return queries.updateCarteRangementAndStatusRapid(identifiant, rangement, secureUser); }
    catch (e) { log.error('IPC Error: cartes:inventairePhysiqueScan', e); throw e; }
  });

  // ─── CACHE MEMOIZATION POUR stats:get ───
  // Evite les appels concurrents (React StrictMode) et ajoute un TTL de 15s.
  const STATS_CACHE_TTL_MS = 15000;
  let statsCache: { [key: string]: { promise: Promise<any>; timestamp: number } } = {};

  ipcMain.handle('stats:get', async (_, siteId, centreId?: number, forceRefresh?: boolean) => {
    try {
      // Sécurité : le périmètre site/centre est imposé par la session serveur pour tout rôle
      // non-SUPER ADMIN (défense en profondeur, non falsifiable via IPC).
      const secureUser = getSecureCurrentUser();
      if (secureUser && secureUser.role !== 'SUPER ADMIN') {
        siteId = secureUser.site_id ?? siteId;
        if (secureUser.role === 'ADMIN_CENTRE') {
          centreId = secureUser.centre_id ?? centreId;
        }
      }
      const cacheKey = `${siteId}_${centreId || 'all'}`;
      const now = Date.now();

      // Retourner la promesse en cours (résout le problème des requêtes concurrentes)
      // OU le résultat en cache s'il a moins de 15 secondes
      // ─── Contournement explicite du cache (forceRefresh) ────────────────────
      // Bug P1 (agent-13) : un clic sur "Actualiser" pouvait recevoir une réponse
      // vieille de jusqu'à STATS_CACHE_TTL_MS sans aucune indication de péremption.
      // Quand forceRefresh === true, on ignore volontairement une entrée de cache
      // encore valide et on recalcule un résultat frais pour CET appel précis.
      // Le résultat frais est néanmoins toujours ré-écrit dans statsCache[cacheKey]
      // plus bas (comportement inchangé) : d'éventuels appels concurrents dans les
      // millisecondes suivantes (chargement initial, autres composants montés en
      // parallèle) continuent de bénéficier normalement de la mémoïsation.
      if (!forceRefresh && statsCache[cacheKey] && (now - statsCache[cacheKey].timestamp < STATS_CACHE_TTL_MS)) {
        return await statsCache[cacheKey].promise;
      }

      const promise = new Promise((resolve, reject) => {
        setImmediate(async () => {
          try {
            const db = getDatabase();
            if (db) {
              const tableCheck = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='t_import_anomalies'").get();
              if (!tableCheck) {
                log.warn("[IPC stats:get] La table 't_import_anomalies' n'existe pas encore. Retour d'un etat sain degrade.");
                resolve({
                  total: 0, en_stock: 0, distribuees: 0, absentes: 0,
                  sans_num_secu: 0, sans_rangement: 0, dates_invalides: 0,
                  doublons_stricts: 0, doublons_probables: 0,
                  distribParJour: [], distribParCentre: [], anomalies: []
                });
                return;
              }
            }

            // ─── CHRONO SQLITE : stats:get ────────────────────────────────────────
            const statsStart = performance.now();
            const res = await queries.getStats(siteId, centreId);
            const statsDuration = performance.now() - statsStart;
            if (statsDuration > 200) {
              log.warn(`[LENTEUR SQLITE] Requête stats:get a pris ${statsDuration.toFixed(2)} ms (seuil 200 ms dépassé)`);
            }
            // ────────────────────────────────────────────────────────────────────────
            resolve(res);
          } catch (e: any) {
            log.error('Erreur SQL dans stats:get, retour format degrade', e);
            resolve({ anomalies: [], error: e.message });
          }
        });
      });

      statsCache[cacheKey] = { promise, timestamp: now };
      return await promise;
    }
    catch (e) {
      log.error('IPC Error: stats:get exception globale', e);
      return { anomalies: [] };
    }
  });
  ipcMain.handle('stats:getCentre', async (_, centreId, siteId) => {
    try {
      // Sécurité (cloisonnement §3, P0-1) : centreId/siteId dérivés de la session serveur pour
      // tout rôle non-SUPER ADMIN via scopeSiteCentreToSession (même helper que
      // stats:getSiteSaisieToday etc. plus bas dans ce fichier — fonction hoistée, utilisable
      // ici malgré sa déclaration plus loin dans registerIpcHandlers). Un centreId/siteId
      // forgés côté renderer permettaient auparavant à un ADMIN_CENTRE de lire les stats
      // agrégées (en stock/distribuées/absentes) de n'importe quel autre centre, y compris
      // d'un site étranger.
      const scoped = scopeSiteCentreToSession(Number(siteId), centreId !== undefined && centreId !== null ? Number(centreId) : undefined);
      const effectiveCentreId = scoped.centreId ?? centreId;
      return await queries.getCentreStats(effectiveCentreId, scoped.siteId);
    }
    catch (e) { log.error('IPC Error: stats:getCentre', e); throw e; }
  });
  // Badge « cartes du centre » (useDashboardStats) : remplace stats:get(site, centre) dont seul
  // `total` était lu (calcul complet des 8 requêtes du worker). Un seul COUNT(*) synchrone
  // identique à `total` (voir getCentreCardsCount). Cloisonnement §3 : site/centre dérivés de
  // getSecureCurrentUser() pour tout rôle non-SUPER ADMIN ; session absente ou rôle non autorisé
  // => erreur (le renderer retombe sur null, comportement inchangé du badge).
  ipcMain.handle('stats:getCentreCardsCount', (_, siteId?: number, centreId?: number) => {
    try {
      const scope = queries.resolveCentreCardsCountScope(getSecureCurrentUser(), siteId, centreId);
      if (!scope) {
        log.warn('[SECURITY] Acces refuse a stats:getCentreCardsCount : session invalide ou role non autorise.');
        throw new Error('Accès refusé. Privilèges insuffisants pour effectuer cette opération.');
      }
      return queries.getCentreCardsCount(scope.siteId, scope.centreId);
    }
    catch (e) { log.error('IPC Error: stats:getCentreCardsCount', e); throw e; }
  });
  ipcMain.handle('stats:getCentreOperateurs', async (_, centreId) => {
    try {
      // Sécurité (cloisonnement §3, P0-1) : même correctif que stats:getCentre ci-dessus.
      const secureUser = getSecureCurrentUser();
      const effectiveCentreId = (secureUser && secureUser.role === 'ADMIN_CENTRE')
        ? (secureUser.centre_id ?? centreId)
        : centreId;
      return queries.getCentreOperateurCadence(effectiveCentreId);
    }
    catch (e) { log.error('IPC Error: stats:getCentreOperateurs', e); throw e; }
  });
  ipcMain.handle('stats:getGlobal', async () => {
    try { return queries.getGlobalStats(); }
    catch (e) { log.error('IPC Error: stats:getGlobal', e); throw e; }
  });
  // Sécurité (cloisonnement §3, correctif fuite cross-site) : même politique que
  // scopeSiteCentreToSession / stats:getApurementCardsTodayPaginated plus bas dans ce fichier —
  // pour tout rôle non-SUPER ADMIN, l'agent et le site effectifs sont TOUJOURS dérivés de la
  // session serveur réelle (getSecureCurrentUser()), jamais des paramètres client (falsifiables).
  // Avant ce correctif, un agent authentifié pouvait consulter les stats/la liste "cardsToday"
  // de n'importe quel autre agent/site en passant son propre agentUsername/siteId en paramètre
  // IPC. SUPER ADMIN conserve sa liberté de consultation existante (aucun appelant SUPER ADMIN
  // trouvé pour ces deux handlers à ce jour — useVerificationStats n'est consommé que par
  // AgentVerification/views/Overview.tsx et ApurementOverview.tsx, tous deux avec l'utilisateur
  // connecté lui-même).
  ipcMain.handle('stats:getVerification', async (_, agentUsername, siteId) => {
    try {
      const secureUser = getSecureCurrentUser();
      const scoped = scopeSiteCentreToSession(siteId);
      const effectiveAgentUsername = (secureUser && secureUser.role !== 'SUPER ADMIN') ? secureUser.login : agentUsername;
      return queries.getVerificationStats(effectiveAgentUsername, scoped.siteId);
    }
    catch (e) { log.error('IPC Error: stats:getVerification', e); throw e; }
  });
  ipcMain.handle('stats:getCardsToday', async (_, agentUsername, siteId) => {
    try {
      const secureUser = getSecureCurrentUser();
      const scoped = scopeSiteCentreToSession(siteId);
      const effectiveAgentUsername = (secureUser && secureUser.role !== 'SUPER ADMIN') ? secureUser.login : agentUsername;
      return queries.getVerificationCardsToday(effectiveAgentUsername, scoped.siteId);
    }
    catch (e) { log.error('IPC Error: stats:getCardsToday', e); throw e; }
  });
  // Portail Vérification — liste paginée du "travail du jour" (Vue d'ensemble). Même politique
  // de cantonnement que stats:getVerification/stats:getCardsToday ci-dessus : agent et site
  // effectifs toujours dérivés de la session serveur réelle pour tout rôle non-SUPER ADMIN.
  ipcMain.handle('stats:getVerificationCardsTodayPaginated', async (_, agentUsername, siteId, page?: number, pageSize?: number) => {
    try {
      const secureUser = getSecureCurrentUser();
      const scoped = scopeSiteCentreToSession(siteId);
      const effectiveAgentUsername = (secureUser && secureUser.role !== 'SUPER ADMIN') ? secureUser.login : agentUsername;
      return queries.getVerificationCardsTodayPaginated(effectiveAgentUsername, scoped.siteId, page ?? 0, pageSize ?? 20);
    }
    catch (e) { log.error('IPC Error: stats:getVerificationCardsTodayPaginated', e); throw e; }
  });
  ipcMain.handle('stats:getUnsyncedCardsCount', async (_, siteId: number) => {
    try { return queries.getUnsyncedCardsCount(siteId); }
    catch (e) { log.error('IPC Error: stats:getUnsyncedCardsCount', e); throw e; }
  });

  ipcMain.handle('stats:getUnsyncedConformeCardsCount', async (_, siteId: number) => {
    try { return queries.getUnsyncedConformeCardsCount(siteId); }
    catch (e) { log.error('IPC Error: stats:getUnsyncedConformeCardsCount', e); throw e; }
  });

  // Cartes conformes modifiées en local sans ligne d'outbox (voir stats.queries.ts) : alimente
  // l'affichage du bouton « Envoyer les corrections » quand l'envoi automatique est actif.
  // Cloisonnement §3 : site dérivé de la session serveur (resolveScopedSiteId) ; ADMIN_CENTRE
  // cantonné à son centre, comme sync:startBulk qui enverra réellement ces cartes.
  ipcMain.handle('stats:getUnsyncedConformeOrphanCardsCount', async (_, siteId: number, options?: { allowMissing?: boolean; onlyModified?: boolean }) => {
    try {
      const secureUser = getSecureCurrentUser();
      if (!secureUser) return 0;
      const centreId = secureUser.role === 'ADMIN_CENTRE' && secureUser.centre_id ? secureUser.centre_id : null;
      // Mêmes options que le clic du portail (voir usePushButtonVisibility) : compteur = ensemble envoyé.
      // Absence d'options = mode le plus strict (allowMissing false) : jamais de sur-comptage.
      const sendOptions = { allowMissing: options?.allowMissing === true, onlyModified: options?.onlyModified === true };
      return queries.getUnsyncedConformeOrphanCardsCount(resolveScopedSiteId(siteId), centreId, sendOptions);
    }
    catch (e) { log.error('IPC Error: stats:getUnsyncedConformeOrphanCardsCount', e); return 0; }
  });

  ipcMain.handle('stats:getDetailedSyncStats', async (_, siteId: number) => {
    // Sécurité (cloisonnement §3, P1) : siteId dérivé de la session serveur pour tout rôle
    // non-SUPER ADMIN (resolveScopedSiteId) — même famille de faiblesse que P0-1/P0-4, gravité
    // moindre (compteurs de synchro is_dirty, pas de données nominatives).
    try { return queries.getDetailedSyncStats(resolveScopedSiteId(siteId)); }
    catch (e) { log.error('IPC Error: stats:getDetailedSyncStats', e); throw e; }
  });
  ipcMain.handle('stats:getUnsyncedUsersCount', async (_, siteId: number) => {
    try { return queries.getUnsyncedUsersCount(siteId); }
    catch (e) { log.error('IPC Error: stats:getUnsyncedUsersCount', e); throw e; }
  });
  // Sécurité (cloisonnement §3) : siteId dérivé de la session serveur pour tout rôle
  // non-SUPER ADMIN (resolveScopedSiteId), même politique que stats:getDetailedSyncStats.
  ipcMain.handle('stats:getUnsyncedCentresCount', async (_, siteId: number) => {
    try { return queries.getUnsyncedCentresCount(resolveScopedSiteId(siteId)); }
    catch (e) { log.error('IPC Error: stats:getUnsyncedCentresCount', e); throw e; }
  });


  // IMPORT - File selection
  ipcMain.handle('import:selectFile', async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [
        // P1-C : seul le CSV est réellement lu (aperçu et worker lisent le fichier en texte) ;
        // proposer xlsx/xls laissait importer des octets binaires comme des données.
        { name: 'Fichiers CSV', extensions: ['csv'] }
      ]
    });
    return result.canceled ? null : result.filePaths[0];
  });

  // Détecteur d'encodage pour supporter UTF-8 et Windows-1252 (Latin1)
  function detectEncoding(filePath: string): 'utf8' | 'latin1' {
    try {
      const fd = openSync(filePath, 'r');
      const buffer = Buffer.alloc(102400);
      const bytesRead = readSync(fd, buffer, 0, 102400, 0);
      closeSync(fd);
      
      const slice = buffer.subarray(0, bytesRead);
      const str = slice.toString('utf8');
      const reencoded = Buffer.from(str, 'utf8');
      
      if (slice.equals(reencoded)) {
        return 'utf8';
      }
      return 'latin1';
    } catch (e) {
      return 'utf8';
    }
  }

  // IMPORT - Preview (only reads first 1000 rows + counts total)
  ipcMain.handle('import:parseCSV', async (_, filePath: string) => {
    if (!isSupportedImportFile(filePath)) {
      return { rows: [], headers: [], total: 0, error: UNSUPPORTED_IMPORT_FILE_MESSAGE };
    }
    try {
      const rows: any[] = [];
      let headers: string[] = [];
      let total = 0;

      const encoding = detectEncoding(filePath);
      log.info(`[MAIN PROCESS] Preview encoding resolved to: ${encoding}`);
      const fileStream = createReadStream(filePath, { encoding });
      const rl = readline.createInterface({ input: fileStream, crlfDelay: Infinity });
      let lineCount = 0;
      let sep = ',';

      for await (const line of rl) {
        if (!line.trim()) continue;
        if (lineCount === 0) {
          sep = line.includes(';') ? ';' : ',';
          headers = line.split(sep).map(h => h.trim().replace(/"/g, ''));
        } else {
          if (rows.length < 1000) {
            const cols = line.split(sep).map(c => c.trim().replace(/^"|"$/g, ''));
            const row: Record<string, string> = {};
            headers.forEach((h, i) => {
              row[h.toLowerCase().replace(/\s+/g, '_')] = cols[i] || '';
            });
            rows.push(row);
          }
          total++; // AUD-002 : Compter TOUTES les lignes de données sans limite (ne jamais break)
        }
        lineCount++;
      }

      return { rows, headers, total };
    } catch (e) {
      log.error('File parse error', e);
      return { rows: [], headers: [], error: String(e) };
    }
  });

  // IMPORT - Utilities
  ipcMain.handle('import:clearTemp', (_, siteId) => {
    if (siteId === undefined || siteId === null) {
      throw new Error('siteId requis pour nettoyer la table temporaire d\'import.');
    }
    // Sécurité (P0) : cantonnement rôle/site manquant par omission — les handlers voisins
    // (import:getAnomalies, clearAnomalies, etc.) appellent tous assertQualiteAccessOnSite,
    // pas celui-ci. assertQualiteAccessOnSite est définie juste après ce handler ; JS/TS
    // hoiste les déclarations de fonction, donc l'appel ici est valide.
    assertQualiteAccessOnSite(Number(siteId));
    return queries.clearImportTemp(Number(siteId));
  });

  // Rôles autorisés à consulter/modifier les anomalies d'import (module Qualité + Admin)
  const QUALITE_ROLES = ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'OPERATEUR_QUALITE'];

  function assertQualiteAccessOnSite(siteId: number | undefined | null) {
    const secureUser = getSecureCurrentUser();
    if (!secureUser) throw new Error("Session invalide.");
    if (!verifyUserRole(secureUser.id_user, QUALITE_ROLES)) {
      log.warn(`[SECURITY] Accès qualité refusé pour l'utilisateur ID ${secureUser.id_user} (rôle non autorisé)`);
      throw new Error("Accès refusé pour cette opération.");
    }
    if (secureUser.role !== 'SUPER ADMIN' && siteId !== undefined && siteId !== null && Number(siteId) !== secureUser.site_id) {
      log.warn(`[SECURITY] Accès qualité hors-site refusé pour l'utilisateur ID ${secureUser.id_user}`);
      throw new Error("Accès refusé : ce site n'est pas le vôtre.");
    }
    return secureUser;
  }

  ipcMain.handle('import:getAnomalies', (_, siteId, offset = 0, limit = 50, query?: string) => {
    if (siteId === undefined || siteId === null) {
      throw new Error('siteId requis.');
    }
    assertQualiteAccessOnSite(siteId);
    return queries.getImportAnomalies(Number(siteId), offset, limit, query);
  });
  ipcMain.handle('import:clearAnomalies', (_, siteId) => {
    if (siteId === undefined || siteId === null) {
      throw new Error('siteId requis.');
    }
    assertQualiteAccessOnSite(siteId);
    return queries.clearImportAnomalies(Number(siteId));
  });

  ipcMain.handle('import:countEmptyAnomalies', (_, siteId) => {
    assertQualiteAccessOnSite(siteId);
    return queries.countEmptyAnomalies(Number(siteId));
  });

  ipcMain.handle('import:deleteEmptyAnomalies', (_, siteId) => {
    assertQualiteAccessOnSite(siteId);
    return queries.deleteEmptyAnomalies(Number(siteId));
  });

  ipcMain.handle('import:deleteAnomaly', (_, id) => {
    if (id === undefined || id === null) {
      throw new Error('id requis.');
    }
    const db = getDatabase()!;
    const anomaly = db.prepare('SELECT site_id FROM t_import_anomalies WHERE id = ?').get(Number(id)) as { site_id?: number } | undefined;
    assertQualiteAccessOnSite(anomaly?.site_id);
    return queries.deleteImportAnomaly(Number(id));
  });

  ipcMain.handle('import:updateAnomalyField', (_, id: number, field: string, value: string) => {
    try {
      const db = getDatabase()!;
      const allowedFields = ['noms', 'prenoms', 'date_de_naissance', 'lieu_de_naissance', 'contact', 'num_secu', 'rangement'];
      if (!allowedFields.includes(field)) {
        throw new Error(`Champ non autorisé: ${field}`);
      }
      // Revalidation serveur des formats (même regex que qualite:corrigerFormat) : ne pas se
      // reposer uniquement sur la validation du formulaire client (ExpandedAnomalyDetails).
      if (field === 'num_secu' && value && !/^\d{13}$/.test(value)) {
        throw new Error('Le numéro de sécurité sociale doit faire exactement 13 chiffres.');
      }
      if (field === 'contact' && value && !/^\d{10}$/.test(value)) {
        throw new Error('Le contact doit faire exactement 10 chiffres locaux.');
      }
      const anomaly = db.prepare('SELECT site_id FROM t_import_anomalies WHERE id = ?').get(Number(id)) as { site_id?: number } | undefined;
      assertQualiteAccessOnSite(anomaly?.site_id);
      const stmt = db.prepare(`UPDATE t_import_anomalies SET ${field} = ? WHERE id = ?`);
      stmt.run(value, id);
      return { success: true };
    } catch (e) {
      log.error('IPC Error: import:updateAnomalyField', e);
      throw e;
    }
  });

  // QUALITE & ASSAINISSEMENT HANDLERS
  ipcMain.handle('qualite:fusionnerDoublons', async (event, payload: { id_carte_source: number; id_carte_cible: number; champs_fusionnes: string[] }) => {
    const userLogin = getCurrentUserLogin() || 'SYSTEM';
    const { id_carte_source, id_carte_cible } = payload;
    try {
      const secureUser = getSecureCurrentUser();
      if (!secureUser) throw new Error("Session invalide.");
      if (!verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'OPERATEUR_QUALITE'])) {
        log.warn(`[SECURITY] Tentative de fusionnerDoublons refusée pour l'utilisateur ID ${secureUser.id_user} (rôle non autorisé)`);
        throw new Error("Accès refusé pour cette opération.");
      }

      const db = getDatabase();
      if (!db) throw new Error('Base de données indisponible');

      const sourceCard = db.prepare('SELECT * FROM t_cartes WHERE id_carte = ?').get(id_carte_source) as any;
      const targetCard = db.prepare('SELECT * FROM t_cartes WHERE id_carte = ?').get(id_carte_cible) as any;

      // Idempotence : si la source n'existe plus, l'opération a déjà été exécutée
      if (!sourceCard) {
        return { success: true, changes: 0 };
      }

      if (!targetCard) {
        throw new Error("Carte cible introuvable.");
      }

      if (sourceCard.site_id !== targetCard.site_id) {
        throw new Error("Fusion refusée : la carte source et la carte cible n'appartiennent pas au même site.");
      }

      if (secureUser.role !== 'SUPER ADMIN' && sourceCard.site_id !== secureUser.site_id) {
        log.warn(`[SECURITY] Tentative de fusion hors-site refusée pour l'utilisateur ID ${secureUser.id_user}`);
        throw new Error("Accès refusé : ces cartes n'appartiennent pas à votre site.");
      }

      const mergedFields: string[] = [];
      const updates: string[] = [];
      const params: any[] = [];

      if (!targetCard.num_secu && sourceCard.num_secu) {
        updates.push('num_secu = ?');
        params.push(sourceCard.num_secu);
        mergedFields.push('num_secu');
      }
      if ((!targetCard.rangement || targetCard.rangement === 'NON CLASSE') && sourceCard.rangement && sourceCard.rangement !== 'NON CLASSE') {
        updates.push('rangement = ?');
        params.push(sourceCard.rangement);
        mergedFields.push('rangement');
      }

      db.transaction(() => {
        let targetUpdatePending = false;
        if (updates.length > 0) {
          params.push(id_carte_cible);
          db.prepare(`UPDATE t_cartes SET ${updates.join(', ')}, updated_at = datetime('now'), is_dirty = 1 WHERE id_carte = ?`).run(...params);
          const updatedTarget = db.prepare('SELECT * FROM t_cartes WHERE id_carte = ?').get(id_carte_cible) as any;
          if (updatedTarget && updatedTarget.sync_id) {
             // Volontairement pas de try/catch ici : si la validation échoue (payload invalide),
             // toute la transaction (y compris la suppression de la source) doit être annulée
             // pour éviter de perdre les champs fusionnés côté Supabase. mapCardPayload() n'est
             // appelé ici que pour cette validation/abandon volontaire — son résultat MAPPÉ (clés
             // Supabase id_site/id_centre) ne doit PAS être ce qui est enfilé : outbox.service.ts
             // applique déjà mapCardPayload() lui-même au moment de l'envoi, et l'appliquer une
             // seconde fois sur un payload déjà mappé fait échouer la validation "site_id
             // manquant" à coup sûr (double-mapping, bug confirmé sur le même pattern ailleurs).
             mapCardPayload(updatedTarget);
             enqueueOutbox(updatedTarget.sync_id, 't_cartes', 'UPDATE', updatedTarget);
             targetUpdatePending = true;
          }
        }

        // Soft delete de la carte source + propagation Supabase
        db.prepare("UPDATE t_cartes SET is_dirty = -1, updated_at = datetime('now') WHERE id_carte = ?").run(id_carte_source);
        if (sourceCard.sync_id) {
          const wasLocalOnly = cancelPendingInsert(sourceCard.sync_id, 't_cartes');
          if (!wasLocalOnly) {
            // Le "depends_on" n'a de sens que s'il existe réellement une mise à jour cible en attente ;
            // sinon on pointerait vers un id d'outbox inexistant, ce qui neutralise la garde anti-race.
            enqueueOutbox(sourceCard.sync_id, 't_cartes', 'DELETE', { sync_id: sourceCard.sync_id }, targetUpdatePending ? targetCard.sync_id : null);
            if (networkMonitor.getState() === 'ONLINE') scheduleOutboxProcessing();
          } else {
            // S'il n'avait jamais été synchronisé (INSERT annulé), on peut le supprimer physiquement pour libérer l'espace
            db.prepare('DELETE FROM t_cartes WHERE id_carte = ?').run(id_carte_source);
          }
        }
      })();

      logAudit(
        userLogin,
        'QUALITE_FUSION',
        JSON.stringify({
          id_carte_source,
          id_carte_cible,
          champs_fusionnes: mergedFields,
          raison: 'Fusion de doublons pour assainissement'
        })
      );

      return { success: true, changes: 1 };
    } catch (e) {
      log.error('IPC Error: qualite:fusionnerDoublons', e);
      throw e;
    }
  });

  ipcMain.handle('qualite:corrigerFormat', async (event, payload: { id_carte: number; source: queries.QualiteCorrectionSource; champ_corrige: string; valeur_avant: string; valeur_apres: string }) => {
    const userLogin = getCurrentUserLogin() || 'SYSTEM';
    // Audit 2026-10-26 (point 8) : `source` désigne la table de la fiche (t_cartes ou
    // t_import_anomalies), dont les numéros se chevauchent. Validée dans corrigerFormatQualite().
    const { id_carte, source, champ_corrige, valeur_avant } = payload;
    // Audit 2026-10-26 (point 9) : une date de naissance saisie JJ/MM/AAAA doit être stockée
    // en ISO (AAAA-MM-JJ). On normalise AVANT toute validation/idempotence/écriture/audit, et
    // `valeur_apres` désigne ensuite partout la valeur normalisée. Les autres champs sont
    // inchangés (valeur brute).
    const valeur_apres: string = (payload.champ_corrige === 'date_de_naissance' && payload.valeur_apres)
      ? normalizeDate(String(payload.valeur_apres))
      : payload.valeur_apres;

    // Whitelist de sécurité : seuls ces champs peuvent être modifiés via ce canal
    const CHAMPS_AUTORISES = ['date_de_naissance', 'num_secu', 'rangement', 'noms', 'prenoms', 'contact', 'lieu_de_naissance', 'lieu_enrolement'];
    if (!CHAMPS_AUTORISES.includes(champ_corrige)) {
      log.error(`[SÉCURITÉ] Tentative de modification d'un champ non autorisé : '${champ_corrige}' par ${userLogin}`);
      throw new Error(`Champ non autorisé : ${champ_corrige}`);
    }

    // Revalidation serveur des formats (ne pas se reposer uniquement sur la validation du formulaire client)
    if (champ_corrige === 'num_secu' && valeur_apres && !/^\d{13}$/.test(valeur_apres)) {
      throw new Error('Le numéro de sécurité sociale doit faire exactement 13 chiffres.');
    }
    if (champ_corrige === 'contact' && valeur_apres && !/^\d{10}$/.test(valeur_apres)) {
      throw new Error('Le contact doit faire exactement 10 chiffres locaux.');
    }
    if (champ_corrige === 'date_de_naissance' && valeur_apres && !isValidCalendarDateFlexible(valeur_apres)) {
      throw new Error('Date de naissance invalide ou inexistante dans le calendrier.');
    }

    try {
      const secureUser = getSecureCurrentUser();
      if (!secureUser) throw new Error("Session invalide.");
      if (!verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'OPERATEUR_QUALITE'])) {
        log.warn(`[SECURITY] Tentative de corrigerFormat refusée pour l'utilisateur ID ${secureUser.id_user} (rôle non autorisé)`);
        throw new Error("Accès refusé pour cette opération.");
      }

      // Audit 2026-10-26 (point 8) : logique déplacée dans corrigerFormatQualite() (testable) —
      // lecture de la SEULE table indiquée par `source`, contrôle de site sur la fiche réellement
      // visée (rôle/site issus de getSecureCurrentUser(), §3), transfert systématique d'une
      // anomalie vers t_cartes (carte identifiée par lastInsertRowid), le tout dans une seule
      // transaction SQLite avec l'enfilage outbox. Fiche introuvable → success:false (plus de
      // « succès » quand rien n'a été corrigé).
      let result: queries.QualiteCorrectionResult;
      try {
        result = queries.corrigerFormatQualite({ source, id: id_carte, champ: champ_corrige, valeur_apres, currentUser: secureUser });
      } catch (err) {
        if (err instanceof Error && err.message.includes("n'appartient pas à votre site")) {
          log.warn(`[SECURITY] Tentative de correction hors-site refusée pour l'utilisateur ID ${secureUser.id_user}`);
        }
        throw err;
      }

      if (result.changes > 0) {
        logAudit(
          userLogin,
          'QUALITE_CORRECTION',
          JSON.stringify({
            // id_carte = carte réellement corrigée (ou créée par transfert), pour que la
            // jointure d'affichage « Travail du jour » (stats.queries.ts) retrouve la fiche.
            id_carte: result.id_carte,
            source,
            id_fiche_origine: id_carte,
            champ_corrige,
            valeur_avant: maskSensitiveField(champ_corrige, valeur_avant),
            valeur_apres: maskSensitiveField(champ_corrige, valeur_apres),
            raison: "Correction de format d'une carte"
          })
        );
      }

      return result;
    } catch (e) {
      log.error('IPC Error: qualite:corrigerFormat', e);
      throw e;
    }
  });

  ipcMain.handle('qualite:supprimerIncoherences', async (event, payload: { type_incoherence: string; site_id: number }) => {
    const userLogin = getCurrentUserLogin() || 'SYSTEM';
    const { type_incoherence, site_id } = payload;
    try {
      // Sécurité (P0) : sans ce garde, site_id venait intégralement du payload client
      // sans aucune vérification de rôle ni de cantonnement — même pattern que les
      // handlers voisins import:getAnomalies/clearAnomalies/etc. juste au-dessus.
      assertQualiteAccessOnSite(site_id);
      const db = getDatabase();
      if (!db) throw new Error('Base de données indisponible');

      let deletedCount = 0;

      db.transaction(() => {
        if (type_incoherence === 'DATES_INVALIDES') {
          const res = db.prepare('DELETE FROM t_import_anomalies WHERE site_id = ?').run(site_id);
          deletedCount = res.changes;
        } else if (type_incoherence === 'SANS_SECU') {
          const cardsToDel = db.prepare("SELECT id_carte, sync_id FROM t_cartes WHERE site_id = ? AND (num_secu IS NULL OR num_secu = '')").all(site_id) as any[];
          for (const c of cardsToDel) {
            db.prepare("UPDATE t_cartes SET is_dirty = -1, updated_at = datetime('now') WHERE id_carte = ?").run(c.id_carte);
            if (c.sync_id) {
              const wasLocalOnly = cancelPendingInsert(c.sync_id, 't_cartes');
              if (!wasLocalOnly) {
                enqueueOutbox(c.sync_id, 't_cartes', 'DELETE', { sync_id: c.sync_id });
              } else {
                db.prepare('DELETE FROM t_cartes WHERE id_carte = ?').run(c.id_carte);
              }
            }
          }
          deletedCount = cardsToDel.length;
        } else if (type_incoherence === 'SANS_RANGEMENT') {
          const cardsToDel = db.prepare("SELECT id_carte, sync_id FROM t_cartes WHERE site_id = ? AND (rangement IS NULL OR rangement = '' OR rangement = 'NON CLASSE')").all(site_id) as any[];
          for (const c of cardsToDel) {
            db.prepare("UPDATE t_cartes SET is_dirty = -1, updated_at = datetime('now') WHERE id_carte = ?").run(c.id_carte);
            if (c.sync_id) {
              const wasLocalOnly = cancelPendingInsert(c.sync_id, 't_cartes');
              if (!wasLocalOnly) {
                enqueueOutbox(c.sync_id, 't_cartes', 'DELETE', { sync_id: c.sync_id });
              } else {
                db.prepare('DELETE FROM t_cartes WHERE id_carte = ?').run(c.id_carte);
              }
            }
          }
          deletedCount = cardsToDel.length;
        }
      })();
      
      if (deletedCount > 0 && type_incoherence !== 'DATES_INVALIDES' && networkMonitor.getState() === 'ONLINE') {
        scheduleOutboxProcessing();
      }

      // Idempotence : si aucun enregistrement n'est supprimé, on ne logue pas
      if (deletedCount === 0) {
        return { success: true, deleted: 0 };
      }

      logAudit(
        userLogin,
        'QUALITE_NETTOYAGE',
        JSON.stringify({
          nombre_enregistrements_supprimes: deletedCount,
          type_incoherence,
          raison: 'Nettoyage des incohérences de la base'
        })
      );

      if (deletedCount > 50) {
        logAudit(
          userLogin,
          'QUALITE_MASSE',
          JSON.stringify({
            message: `Alerte : Opération de qualité de masse affectant ${deletedCount} lignes`,
            nombre_enregistrements_supprimes: deletedCount,
            type_incoherence
          })
        );
      }

      return { success: true, deleted: deletedCount };
    } catch (e) {
      log.error('IPC Error: qualite:supprimerIncoherences', e);
      throw e;
    }
  });

  // IMPORT - Process file using Worker Thread (NON-BLOCKING!)
  // Sécurité (même défaut que P0-2, corrigé ici) : ce handler recevait auparavant un
  // `userId` optionnel FOURNI PAR LE CLIENT (ImportPage.tsx envoyait user?.id_user, une
  // valeur d'état renderer falsifiable) et le passait DIRECTEMENT à verifyUserRole(), qui
  // court-circuite intégralement sa vérification pour userId === FAILSAFE_ROOT_ID (999999)
  // — un compte quelconque pouvait donc forger userId=999999 pour importer des cartes en
  // masse avec des privilèges SUPER ADMIN, sans jamais s'être authentifié via le vrai login
  // ROOT. L'identité est désormais dérivée exclusivement de la session serveur réelle.
  ipcMain.handle('import:processFile', (_, filePath: string, agent: string, totalEstimate: number, siteId?: number, _userId?: number, excludedRowIndices?: number[]) => {
    return new Promise((resolve, reject) => {
      const secureUser = getSecureCurrentUser();
      const resolvedUserId = secureUser?.id_user;
      if (!resolvedUserId || !verifyUserRole(resolvedUserId, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE'])) {
        return reject(new Error("Accès refusé. Privilèges insuffisants pour importer des données."));
      }
      // Cloisonnement (même pattern que hierarchy:getCentres/P0-1) : un ADMINISTRATEUR_SITE
      // ne peut importer que sur son propre site, quel que soit le siteId envoyé par le
      // renderer.
      if (secureUser!.role !== 'SUPER ADMIN') {
        siteId = secureUser!.site_id ?? undefined;
      }
      // P1-C : défense serveur, un appel IPC direct ne doit pas pouvoir faire lire un binaire.
      if (!isSupportedImportFile(filePath)) {
        return reject(new Error(UNSUPPORTED_IMPORT_FILE_MESSAGE));
      }

      // Resolve the path to better-sqlite3 native module
      let sqlitePath: string;
      try {
        sqlitePath = require.resolve('better-sqlite3');
      } catch {
        sqlitePath = 'better-sqlite3';
      }

      // Path to our worker script
      const workerPath = join(__dirname, 'workers', 'import-worker.js');

      log.info(`Starting import worker: ${workerPath}`);
      log.info(`SQLite path: ${sqlitePath}`);
      log.info(`DB path: ${getDbPath()}`);
      log.info(`File: ${filePath}, Total estimate: ${totalEstimate}`);

      // Construction de la table de routage dynamique par centre du site admin
      let routingTable: any[] = [];
      try {
        if (siteId) {
          routingTable = queries.getCentresWithPrefixes(Number(siteId));
          log.info(`Centres routing table resolved for site ID ${siteId}:`, routingTable.map(c => `${c.nom} -> ${c.prefixe_rangement}`));
        }
      } catch (err) {
        log.error('Failed to resolve centres routing table for import', err);
      }

      // Suspendre le moteur de sync pour éviter les conflits de verrou SQLite pendant l'import
      syncEngine.pause();

      activeImportsCount++;
      let hasDecremented = false;
      const decrement = () => {
        if (!hasDecremented) {
          activeImportsCount = Math.max(0, activeImportsCount - 1);
          hasDecremented = true;
        }
      };

      // ─── ANTI-FREEZE THROTTLE (Couche 1) ────────────────────────────────────
      // Limite les émissions IPC de progression à 1 toutes les 200ms.
      // Quand la fenêtre n'a pas le focus (utilisateur sur Chrome/Edge),
      // Chromium suspend le Renderer et accumule les messages IPC. Au retour,
      // la rafale provoque le freeze "Ne répond pas" de Windows 11.
      // La solution : bufferiser la dernière valeur et flusher au retour du focus.
      const IMPORT_THROTTLE_MS = 200;
      let importLastSentAt = 0;
      let importBufferedProgress = -1;

      const flushImportProgress = () => {
        if (importBufferedProgress >= 0 && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('import:progress', importBufferedProgress);
          importBufferedProgress = -1;
        }
      };

      // Listener focus : envoi unique de la valeur bufferisée au retour de l'utilisateur
      const onMainWindowFocus = () => flushImportProgress();
      mainWindow.on('focus', onMainWindowFocus);
      // ────────────────────────────────────────────────────────────────────────

      const worker = new Worker(workerPath, {
        workerData: {
          sqlitePath,
          dbPath: getDbPath(),
          filePath,
          agent,
          siteId,
          routingTable,
          totalEstimate: totalEstimate || 220000,
          // P0 fix : index (0-based) des lignes retirées de l'aperçu par l'utilisateur
          // (corbeille), à sauter dans la boucle du Worker sans les compter dans les
          // statistiques du Bilan de Migration. Cf. import-worker.js pour l'invariant
          // d'alignement des index avec lineCount.
          excludedRowIndices: excludedRowIndices || []
        }
      });

      worker.on('message', (msg: any) => {
        if (msg.type === 'progress') {
          // Throttle : on bufferise toujours la dernière valeur
          importBufferedProgress = msg.value;
          const now = Date.now();
          // N'émettre que si la fenêtre est visible ET que l'intervalle est écoulé
          const windowFocused = !mainWindow.isDestroyed() && mainWindow.isFocused();
          if (windowFocused && (now - importLastSentAt) >= IMPORT_THROTTLE_MS) {
            importLastSentAt = now;
            mainWindow.webContents.send('import:progress', importBufferedProgress);
            importBufferedProgress = -1;
          }
        } else if (msg.type === 'done') {
          // Nettoyage du listener focus et flush final
          mainWindow.removeListener('focus', onMainWindowFocus);
          flushImportProgress();
          log.info('Import worker completed', msg.result);
          queries.insertAuditLog(
            agent || 'ADMIN',
            'IMPORT_CARTE',
            `Importation réussie de ${msg.result.inserted || 0} cartes. Doublons détectés : ${msg.result.duplicates || 0}.`
          );
          // Correctif 1 (visibilité Journal d'activité) : une seule ligne t_logs agrégée par
          // job d'import, résumant créations/mises à jour/complétions automatiques. Reste
          // strictement locale (pas d'enqueueOutbox) — même modèle que downstream.ts:360-363
          // (résumé SYNC_UPDATE). Les mutations t_cartes elles-mêmes sont déjà propagées
          // carte-par-carte via t_outbox par le worker (outboxUpsertStmt) ; republier ce
          // résumé serait redondant et échouerait côté mapCardPayload() (payload minimal,
          // pas une carte complète).
          try {
            const totalTouched = (msg.result.inserted || 0) + (msg.result.updated || 0) +
              (msg.result.completed || 0) + (msg.result.completedN2 || 0);
            if (totalTouched > 0) {
              const db = getDatabase()!;
              db.prepare(`
                INSERT INTO t_logs (id_user, login_user, action, detail, valeur_apres, sync_id, is_dirty, site_id)
                VALUES (NULL, ?, 'IMPORT_MAJ_CARTES', ?, '{"read": false}', ?, 1, ?)
              `).run(
                agent || 'SYSTEM',
                `Réimport : ${msg.result.inserted || 0} carte(s) créée(s), ${msg.result.updated || 0} mise(s) à jour, ` +
                `${(msg.result.completed || 0) + (msg.result.completedN2 || 0)} complétée(s) automatiquement.`,
                uuidv4(),
                (siteId !== undefined && siteId !== null) ? Number(siteId) : null
              );
            }
          } catch (err) {
            log.error('Failed to record import t_logs summary:', err);
          }
          decrement();
          syncEngine.resume();
          // P1-C : bilan SUCCES / PARTIEL / ECHEC calculé ici (source de vérité), affiché tel quel
          // par ImportPage — plus de « succès » inconditionnel à 100 % de rejets.
          resolve({ ...msg.result, outcome: classifyImportOutcome(msg.result || {}) });
        } else if (msg.type === 'error') {
          mainWindow.removeListener('focus', onMainWindowFocus);
          log.error('Import worker error', msg.error);
          decrement();
          syncEngine.resume();
          reject(new Error(msg.error));
        }
      });

      worker.on('error', (err) => {
        mainWindow.removeListener('focus', onMainWindowFocus);
        log.error('Worker thread error', err);
        decrement();
        syncEngine.resume();
        reject(err);
      });

      worker.on('exit', (code) => {
        mainWindow.removeListener('focus', onMainWindowFocus);
        decrement();
        if (code !== 0) {
          log.error(`Worker exited with code ${code}`);
          syncEngine.resume();
          reject(new Error(`Worker stopped with exit code ${code}`));
        }
      });
    });
  });

  // EXPORT - S\u00E9curit\u00E9 (P0, audit RBAC) : les 4 handlers d'export ci-dessous exposaient
  // queries.getExportRows() sans aucune v\u00E9rification de r\u00F4le ni cantonnement site forc\u00E9.
  // getExportRows() ne filtre par site_id QUE si filters.site_id est renseign\u00E9 (base
  // WHERE 1=1) : un appel IPC direct (hors route React /export) sans ce param\u00E8tre, ou
  // avec un site_id forg\u00E9, exposait les cartes de tous les sites (donn\u00E9es nominatives
  // sensibles : num_secu, contact, noms, prenoms, date_de_naissance) \u00E0 tout compte
  // authentifi\u00E9 quel que soit son r\u00F4le. assertExportAccess() restaure : (1) un contr\u00F4le
  // de r\u00F4le (SUPER ADMIN / ADMINISTRATEUR_SITE uniquement) et (2) un cantonnement
  // site_id forc\u00E9 au site de l'utilisateur pour tout r\u00F4le non-SUPER-ADMIN, en \u00E9crasant
  // toute valeur re\u00E7ue du client. Le cas SUPER ADMIN sans site actif (export "tous
  // sites", cf. ExportPage.tsx) reste volontairement pr\u00E9serv\u00E9 : filters.site_id n'est
  // alors pas forc\u00E9.
  function assertExportAccess(filters?: Record<string, string>): Record<string, string> {
    const secureUser = getSecureCurrentUser();
    if (!secureUser) throw new Error("Session invalide.");
    if (!verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE'])) {
      log.warn(`[SECURITY] Acc\u00E8s export refus\u00E9 pour l'utilisateur ID ${secureUser.id_user} (r\u00F4le non autoris\u00E9)`);
      throw new Error("Acc\u00E8s refus\u00E9 pour cette op\u00E9ration.");
    }
    const scopedFilters = { ...(filters || {}) };
    if (secureUser.role !== 'SUPER ADMIN') {
      scopedFilters.site_id = String(secureUser.site_id);
    }
    return scopedFilters;
  }

  // EXPORT - CSV with save dialog
  ipcMain.handle('export:csv', async (_, filters?: Record<string, string>) => {
    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Exporter les cartes en CSV',
      defaultPath: `cartes_export_${new Date().toISOString().slice(0, 10)}.csv`,
      filters: [
        { name: 'Fichier CSV', extensions: ['csv'] },
        { name: 'Tous', extensions: ['*'] }
      ]
    });
    if (result.canceled || !result.filePath) return { success: false, reason: 'cancelled' };

    try {
      const scopedFilters = assertExportAccess(filters);
      const rows = queries.getExportRows(scopedFilters) as Record<string, unknown>[];
      if (rows.length === 0) return { success: false, reason: 'no_data' };

      // id_carte est un identifiant technique interne (nécessaire à marquerCartesExporte
      // ci-dessous) : il ne doit jamais apparaître dans le fichier CSV remis à un tiers.
      const headers = Object.keys(rows[0]).filter(h => h !== 'id_carte');
      const csvLines = [
        headers.join(';'),
        ...rows.map(r => headers.map(h => {
          // Affichage/export seul : n° sécu jamais en notation scientifique (base inchangée).
          const raw = h === 'num_secu' ? formatNumSecu(String(r[h] ?? '')) : String(r[h] ?? '');
          // Anti-notation-scientifique Excel (test COM réel du 2026-09-05) : num_secu (13
          // chiffres) est réinterprété par Excel comme un nombre à l'ouverture d'un CSV et
          // affiché en notation scientifique ("1,2346E+12"), cause plausible et démontrée
          // de la corruption constatée sur 384 cartes (export → ouverture/sauvegarde Excel
          // → réimport). Le préfixe ="valeur" est une formule Excel qui renvoie la chaîne
          // littérale telle quelle : Excel l'affiche en texte sans jamais altérer la
          // valeur réelle. N'est PAS appliqué aux autres colonnes numériques-like
          // (contact : normalisé à 10 chiffres, sous le seuil d'affichage scientifique
          // d'Excel ; num_retirant : champ libre non normalisé, sans validation stricte
          // en aval — aucun risque démontré ne justifie d'y toucher).
          // import-worker.js (fn stripExcelTextGuard, cf. cette même fonction) neutralise
          // ce préfixe si ce même export CSV est réimporté tel quel par l'application, afin
          // de ne jamais déclencher une fausse anomalie NUM_SECU_INVALIDE.
          const val = (h === 'num_secu' && raw) ? `="${raw}"` : raw;
          const escaped = val.replace(/"/g, '""');
          return `"${escaped}"`;
        }).join(';'))
      ];

      // P0-5 (audit export, Low-Memory \u00A72) : writeFileSync bloquait le Main Process (donc toute
      // l'UI, freeze constat\u00E9 sur postes 8 Go) le temps d'\u00E9crire un export "Toute la base"
      // volumineux. fs.promises.writeFile est d\u00E9j\u00E0 le pattern retenu par le handler PDF
      // (ligne ~3277 de ce m\u00EAme fichier) \u2014 repris ici pour coh\u00E9rence.
      const fsPromises = (await import('fs')).promises;
      await fsPromises.writeFile(result.filePath, '\uFEFF' + csvLines.join('\r\n'), 'utf-8');

      if (scopedFilters?.incremental === 'true') {
        const ids = rows.map(r => r.id_carte as number);
        const secureUser = getSecureCurrentUser();
        queries.marquerCartesExporte(ids, secureUser ? { id_user: secureUser.id_user, login: secureUser.login } : undefined);
      }

      log.info(`Export CSV: ${rows.length} rows to ${result.filePath}`);
      return { success: true, count: rows.length, path: result.filePath };
    } catch (e) {
      log.error('Export CSV error', e);
      return { success: false, reason: String(e) };
    }
  });

  // EXPORT - Excel with save dialog (using exceljs)
  ipcMain.handle('export:excel', async (_, filters?: Record<string, string>) => {
    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Exporter les cartes en Excel',
      defaultPath: `cartes_export_${new Date().toISOString().slice(0, 10)}.xlsx`,
      filters: [
        { name: 'Classeur Excel', extensions: ['xlsx'] },
        { name: 'Tous', extensions: ['*'] }
      ]
    });
    if (result.canceled || !result.filePath) return { success: false, reason: 'cancelled' };

    try {
      const scopedFilters = assertExportAccess(filters);
      const rows = queries.getExportRows(scopedFilters) as Record<string, unknown>[];
      if (rows.length === 0) return { success: false, reason: 'no_data' };

      const exceljsModule = await import('exceljs');
      const ExcelJS = exceljsModule.default || exceljsModule;
      const workbook = new ExcelJS.Workbook();
      const worksheet = workbook.addWorksheet('Cartes CMU');

      // id_carte est un identifiant technique interne (nécessaire à marquerCartesExporte
      // plus bas) : il ne doit jamais apparaître dans le classeur Excel remis à un tiers.
      const headers = Object.keys(rows[0]).filter(h => h !== 'id_carte');
      worksheet.columns = headers.map(h => ({
        header: h.toUpperCase().replace(/_/g, ' '),
        key: h,
        width: h === 'noms' || h === 'prenoms' ? 25 : 18
      }));

      // P0-5 (audit export, Low-Memory §2) : rows.forEach(addRow) sans découpage bloquait le
      // Main Process (donc toute l'UI) le temps de peupler un export "Toute la base" volumineux.
      // Chunké par lots de 500 avec un setImmediate entre chaque lot pour rendre la main à
      // l'Event Loop (pattern documenté dans le skill low-memory-patterns).
      const EXPORT_EXCEL_CHUNK_SIZE = 500;
      for (let i = 0; i < rows.length; i += EXPORT_EXCEL_CHUNK_SIZE) {
        const chunk = rows.slice(i, i + EXPORT_EXCEL_CHUNK_SIZE);
        // num_secu : conversion d'affichage (jamais de notation scientifique), base inchangée.
        chunk.forEach(r => worksheet.addRow('num_secu' in r ? { ...r, num_secu: formatNumSecu(r.num_secu as string | null) } : r));
        if (i + EXPORT_EXCEL_CHUNK_SIZE < rows.length) {
          await new Promise<void>(resolveChunk => setImmediate(resolveChunk));
        }
      }

      // Style header row
      const headerRow = worksheet.getRow(1);
      headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      headerRow.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FF1E293B' } // Slate color header
      };

      await workbook.xlsx.writeFile(result.filePath);

      if (scopedFilters?.incremental === 'true') {
        const ids = rows.map(r => r.id_carte as number);
        const secureUser = getSecureCurrentUser();
        queries.marquerCartesExporte(ids, secureUser ? { id_user: secureUser.id_user, login: secureUser.login } : undefined);
      }

      log.info(`Export Excel: ${rows.length} rows to ${result.filePath}`);
      return { success: true, count: rows.length, path: result.filePath };
    } catch (e) {
      log.error('Export Excel error', e);
      return { success: false, reason: String(e) };
    }
  });

  // EXPORT - PDF with save dialog
  ipcMain.handle('export:pdf', async (_, filters?: Record<string, string>) => {
    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Exporter la liste d\'émargement en PDF',
      defaultPath: `LISTE_EMARGEMENT_${new Date().toISOString().slice(0, 10)}.pdf`,
      filters: [
        { name: 'Document PDF', extensions: ['pdf'] },
        { name: 'Tous', extensions: ['*'] }
      ]
    });
    if (result.canceled || !result.filePath) return { success: false, reason: 'cancelled' };

    try {
      const scopedFilters = assertExportAccess(filters);
      const sendProgress = async (val: number) => {
        if (!mainWindow.isDestroyed()) {
          mainWindow.webContents.send('export:pdf-progress', val);
          await new Promise(resolve => setTimeout(resolve, 20));
        }
      };

      await sendProgress(10);
      const rows = queries.getExportRows(scopedFilters) as Record<string, unknown>[];
      if (rows.length === 0) return { success: false, reason: 'no_data' };

      await sendProgress(30);
      const { jsPDF } = await import('jspdf');
      const autotableModule = await import('jspdf-autotable');
      const autoTable = (autotableModule as any).default?.default || (autotableModule as any).default || autotableModule;

      await sendProgress(50);

      // Create PDF in landscape format
      const doc = new jsPDF({
        orientation: 'landscape',
        unit: 'mm',
        format: 'a4'
      });

      // Document Title & Context metadata
      doc.setFontSize(18);
      doc.setTextColor(30, 41, 59); // slate-800
      doc.text("LISTE DE CONTRÔLE ET D'ÉMARGEMENT - CARTES CMU", 14, 18);

      const selectedStatut = scopedFilters?.statut || 'TOUS';
      const selectedRangement = scopedFilters?.rangement || 'ALL';

      let siteName = 'TOUS LES SITES';
      if (scopedFilters?.site_id) {
        const db = getDatabase();
        if (db) {
          const siteRow = db.prepare("SELECT nom FROM t_sites WHERE id = ?").get(Number(scopedFilters.site_id)) as { nom: string } | undefined;
          if (siteRow) siteName = siteRow.nom;
        }
      }

      doc.setFontSize(10);
      doc.setTextColor(100, 116, 139); // slate-500
      doc.text(`Site : ${siteName.toUpperCase()}  |  Filtre : ${selectedStatut}  |  Rangement : ${selectedRangement === 'ALL' ? 'Tous' : selectedRangement}`, 14, 25);
      doc.text(`Date de génération : ${new Date().toLocaleDateString('fr-FR')}  |  Nombre de cartes : ${rows.length}`, 14, 30);

      // Define columns
      const columns = [
        { header: 'N°', dataKey: 'index' },
        { header: 'NOM DE FAMILLE', dataKey: 'noms' },
        { header: 'PRÉNOM(S)', dataKey: 'prenoms' },
        { header: 'DATE NAISS.', dataKey: 'date_de_naissance' },
        { header: 'RANGEMENT', dataKey: 'rangement' },
        { header: 'CONTACT', dataKey: 'contact' },
        { header: 'ÉMARGEMENT / SIGNATURE', dataKey: 'emargement' }
      ];

      // Format data
      const body = rows.map((r: any, idx: number) => ({
        index: idx + 1,
        noms: (r.noms || '').toUpperCase(),
        prenoms: (r.prenoms || '').toUpperCase(),
        date_de_naissance: r.date_de_naissance || '—',
        rangement: r.rangement || 'NON CLASSE',
        contact: r.contact || '—',
        emargement: '' // Empty cell for manual signature
      }));

      await sendProgress(70);

      // Génération de la table FTS asynchrone pour ne pas bloquer l'Event Loop
      await new Promise<void>((resolveTable) => {
        setImmediate(() => {
          autoTable(doc, {
            columns: columns,
            body: body,
            startY: 35,
            theme: 'grid',
            styles: {
              fontSize: 9,
              cellPadding: 3,
              textColor: [30, 41, 59],
              lineColor: [226, 232, 240], // Light slate gray borders
              lineWidth: 0.2
            },
            headStyles: {
              fillColor: [30, 41, 59], // dark slate-800
              textColor: [255, 255, 255],
              fontSize: 9,
              fontStyle: 'bold'
            },
            columnStyles: {
              index: { cellWidth: 10 },
              noms: { cellWidth: 45 },
              prenoms: { cellWidth: 50 },
              date_de_naissance: { cellWidth: 30 },
              rangement: { cellWidth: 35 },
              contact: { cellWidth: 45 },
              emargement: { cellWidth: 55 } // Wide space for manual signature
            },
            didDrawPage: (data: any) => {
              // Footer page number
              const totalPages = doc.getNumberOfPages();
              doc.setFontSize(8);
              doc.setTextColor(148, 163, 184);
              doc.text(
                `Page ${data.pageNumber} sur ${totalPages}`,
                doc.internal.pageSize.width - 25,
                doc.internal.pageSize.height - 10
              );
            }
          });
          resolveTable();
        });
      });

      await sendProgress(90);

      // Save PDF file locally asynchronement
      const buffer = doc.output('arraybuffer');
      const fs = await import('fs');
      await fs.promises.writeFile(result.filePath, Buffer.from(buffer));

      if (scopedFilters?.incremental === 'true') {
        const ids = rows.map(r => r.id_carte as number);
        const secureUser = getSecureCurrentUser();
        queries.marquerCartesExporte(ids, secureUser ? { id_user: secureUser.id_user, login: secureUser.login } : undefined);
      }

      await sendProgress(100);
      log.info(`Export PDF: ${rows.length} rows to ${result.filePath}`);
      return { success: true, count: rows.length, path: result.filePath };
    } catch (e) {
      log.error('Export PDF error', e);
      return { success: false, reason: String(e) };
    }
  });

  // EXPORT - RANGEMENTS
  // Sécurité (P1, cloisonnement §3) : siteId dérivé de la session serveur — même pattern que
  // cartes:getAbsences/cartes:getAgentAbsences ci-dessus. Un siteId omis ou forgé à 0/null
  // renvoyait auparavant la nomenclature des rangements de tous les sites.
  // P1-2 (audit export) : un SUPER ADMIN sans site actif (export "tous sites", cf.
  // ExportPage.tsx) se voyait rejeter par resolveScopedSiteId() ("site_id requis"), alors que
  // getExportRows() gère déjà nativement ce même cas (site_id non forcé = tous sites). Portée
  // strictement limitée à ce canal : resolveScopedSiteId() elle-même n'est pas touchée (utilisée
  // par ~30 autres handlers).
  ipcMain.handle('cartes:getRangements', (_, siteId?: number) => {
    const secureUser = getSecureCurrentUser();
    if (!secureUser) throw new Error("Session invalide.");
    if (secureUser.role === 'SUPER ADMIN' && (siteId === undefined || siteId === null)) {
      return queries.getDistinctRangements(undefined);
    }
    return queries.getDistinctRangements(resolveScopedSiteId(siteId));
  });
  // P0-3 (audit export) : seul canal de la famille export:* sans contrôle d'accès (les 4 autres
  // passent tous par assertExportAccess()). Vérifié : aucun appel côté src/renderer (canal
  // inutilisé actuellement), corrigé quand même par cohérence/défense en profondeur — non
  // supprimé sans validation explicite (cf. consigne de la tâche).
  // P1-C (audit export, cloisonnement §3) : assertExportAccess() ne contrôlait que le rôle de
  // l'appelant, pas l'appartenance des id_carte reçus au site de cet appelant — un
  // ADMINISTRATEUR_SITE aurait en théorie pu marquer comme exportées des cartes d'un autre site
  // via des id_carte forgés (canal toujours inutilisé côté UI, corrigé par défense en
  // profondeur). filtrerIdsCartesParSite() exclut silencieusement les ids hors-site pour tout
  // rôle non-SUPER-ADMIN ; le SUPER ADMIN n'est volontairement pas restreint, cohérent avec
  // assertExportAccess() qui ne le cantonne pas non plus sur les autres canaux export.
  ipcMain.handle('export:marquerExporte', (_, ids: number[]) => {
    assertExportAccess();
    const secureUser = getSecureCurrentUser();
    const scopedIds = secureUser && secureUser.role !== 'SUPER ADMIN'
      ? queries.filtrerIdsCartesParSite(ids, secureUser.site_id)
      : ids;
    return queries.marquerCartesExporte(scopedIds, secureUser ? { id_user: secureUser.id_user, login: secureUser.login } : undefined);
  });
  ipcMain.handle('export:getRows', (_, filters?: Record<string, string>) => {
    const rows = queries.getExportRows(assertExportAccess(filters)) as Record<string, unknown>[];
    // Affichage seul : n° sécu jamais en notation scientifique (base inchangée).
    return rows.map(r => ('num_secu' in r ? { ...r, num_secu: formatNumSecu(r.num_secu as string | null) } : r));
  });

  // EXPORT - Centralized generateFile with Audit & Alerts
  ipcMain.handle('export:generateFile', async (event, format: 'csv' | 'excel' | 'pdf', filters?: Record<string, string>) => {
    let result: { success: boolean; count?: number; path?: string; reason?: string };
    
    // Récupérer le listener correspondant pour exécuter l'export
    const listeners = ipcMain.listeners(`export:${format}`);
    if (listeners && listeners.length > 0) {
      result = await (listeners[0] as any)(event, filters);
    } else {
      return { success: false, reason: 'unsupported_format' };
    }

    if (result && result.success && result.path) {
      const volume_lignes = result.count || 0;
      const nom_fichier_partiel = basename(result.path);
      const userLogin = getCurrentUserLogin();

      // Log asynchrone découplé via setImmediate
      setImmediate(() => {
        try {
          logAudit(
            userLogin,
            'EXPORT_DONNEES',
            JSON.stringify({
              format,
              type_donnees: filters?.statut || 'ALL',
              volume_lignes,
              chemin_destination_partiel: nom_fichier_partiel
            })
          );

          if (volume_lignes > 5000) {
            logAudit(
              userLogin,
              'EXPORT_MASSIF_ALERTE',
              JSON.stringify({
                format,
                type_donnees: filters?.statut || 'ALL',
                volume_lignes,
                chemin_destination_partiel: nom_fichier_partiel,
                message: 'Alerte : Export massif supérieur à 5000 lignes.'
              })
            );
          }
        } catch (auditErr) {
          log.error('Erreur lors de la journalisation asynchrone de l\'export :', auditErr);
        }
      });
    }

    return result;
  });

  // EXPORT - downloadBackup with Audit
  ipcMain.handle('export:downloadBackup', async () => {
    const db = getDatabase();
    if (!db) {
      return { success: false, reason: 'database_not_available' };
    }

    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Télécharger la sauvegarde de la base de données SQL',
      defaultPath: `gest_in_situ_backup_${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.db`,
      filters: [
        { name: 'Base de données SQLite', extensions: ['db', 'sqlite'] },
        { name: 'Tous', extensions: ['*'] }
      ]
    });

    if (result.canceled || !result.filePath) {
      return { success: false, reason: 'cancelled' };
    }

    try {
      // Exécution de la sauvegarde SQL
      await db.backup(result.filePath);

      const stats = statSync(result.filePath);
      const taille_mo = Number((stats.size / (1024 * 1024)).toFixed(2));
      const timestamp = Date.now();
      const userLogin = getCurrentUserLogin();

      // Log asynchrone découplé via setImmediate
      setImmediate(() => {
        try {
          logAudit(
            userLogin,
            'EXPORT_BACKUP_SQL',
            JSON.stringify({
              taille_fichier_mo: taille_mo,
              timestamp_backup: timestamp
            })
          );
        } catch (auditErr) {
          log.error('Erreur lors de la journalisation asynchrone du backup SQL :', auditErr);
        }
      });

      log.info(`Backup download SQL: ${taille_mo} MB saved to ${result.filePath}`);
      return { success: true, path: result.filePath, taille_mo, timestamp };
    } catch (e) {
      log.error('Download backup SQL error', e);
      return { success: false, reason: String(e) };
    }
  });

  // USERS
  ipcMain.handle('users:getAll', (_, siteId?: number, centreId?: number) => {
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE'])) {
      log.warn('[SECURITY] Accès refusé à users:getAll : session invalide ou rôle non autorisé.');
      throw new Error("Accès refusé. Privilèges administrateur requis pour consulter les utilisateurs.");
    }
    // Le périmètre site/centre est imposé par la session sécurisée : un ADMINISTRATEUR_SITE ou
    // ADMIN_CENTRE ne peut jamais voir les agents d'un autre site/centre, quels que soient les
    // paramètres envoyés par le renderer.
    const scopedSiteId = secureUser.role !== 'SUPER ADMIN' ? secureUser.site_id : siteId;
    const scopedCentreId = secureUser.role === 'ADMIN_CENTRE' ? secureUser.centre_id : centreId;
    // Seul le compte ROOT de secours (session serveur id 999999, rôle actif SUPER ADMIN) reçoit aussi
    // les comptes SUPER ADMIN, pour pouvoir réinitialiser leur mot de passe. Déduit EXCLUSIVEMENT de
    // getSecureCurrentUser() : aucun paramètre renderer ne peut l'activer (§3). Les autres rôles,
    // SUPER ADMIN normal compris, gardent le filtre historique.
    const isRootSession = secureUser.id_user === FAILSAFE_ROOT_ID && secureUser.role === 'SUPER ADMIN';
    return queries.getUsers(scopedSiteId, scopedCentreId, { includeSuperAdmins: isRootSession });
  });
  ipcMain.handle('users:getProfile', async (_, login: string) => {
    // Sécurité (P2) : ce handler n'avait aucune vérification — tout compte authentifié
    // pouvait consulter le profil (rôle, site_id, centre_id) de n'importe quel autre
    // utilisateur en connaissant son login (énumération possible). Aucun appelant renderer
    // câblé à ce jour (canal exposé mais inutilisé côté UI) — restriction a minima : session
    // valide requise, et périmètre limité au site de l'appelant pour tout rôle non-SUPER-ADMIN
    // (cloisonnement §3), comme le reste des lectures de ce fichier.
    const secureUser = getSecureCurrentUser();
    if (!secureUser) {
      log.warn('[SECURITY] Acces refuse a users:getProfile : session invalide.');
      return null;
    }
    const db = getDatabase();
    if (!db) return null;
    if (secureUser.role === 'SUPER ADMIN') {
      return db.prepare('SELECT id_user, login, role, nom_user, prenom_user, site_id, centre_id, sync_id FROM t_users WHERE login = ?').get(login);
    }
    return db.prepare('SELECT id_user, login, role, nom_user, prenom_user, site_id, centre_id, sync_id FROM t_users WHERE login = ? AND site_id = ?').get(login, secureUser.site_id);
  });
  ipcMain.handle('users:create', async (_, data) => {
    // SECURITY fix : l'identité de l'appelant doit venir de la session sécurisée
    // (Main Process), jamais d'un paramètre transmis par le Renderer.
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE'])) {
      log.warn('[SECURITY] Accès refusé à users:create : session invalide ou rôle non autorisé.');
      throw new Error("Accès refusé. Privilèges administrateur requis pour créer un agent.");
    }
    // createUser appelle déjà insertAuditLog en interne — pas de doublon ici (C-3 fix)
    const res = await queries.createUser(data, secureUser);
    return res;
  });
  // Création d'un SUPER ADMIN — RÉSERVÉE à la session ROOT de secours (id 999999, rôle actif SUPER ADMIN).
  // Défense en profondeur : (1) la décision « ROOT » vient de getSecureCurrentUser() uniquement ;
  // (2) le mot de passe ROOT est REVÉRIFIÉ ici (empreinte bcrypt) avec le verrou anti-bruteforce
  // partagé avec hierarchy:verifyPassword (clé ROOT_VERIFY_ATTEMPT_KEY) — on ne se repose pas sur la
  // modale du renderer. Ni le mot de passe du nouveau compte ni celui de ROOT ne sont journalisés.
  // Écriture : transaction + outbox via queries.createSuperAdminAccount (site_id/centre_id NULL).
  ipcMain.handle('users:createSuperAdmin', async (_, payload: { login?: unknown; nom_user?: unknown; prenom_user?: unknown; password?: unknown; rootPassword?: unknown }) => {
    const secureUser = getSecureCurrentUser();
    if (!secureUser || secureUser.id_user !== FAILSAFE_ROOT_ID || secureUser.role !== 'SUPER ADMIN') {
      log.warn('[SECURITY] Accès refusé à users:createSuperAdmin : réservé à la session ROOT.');
      throw new Error("Accès refusé. Seul le compte ROOT peut créer un SUPER ADMIN.");
    }
    const lockRemaining = isVerifyPasswordLocked(ROOT_VERIFY_ATTEMPT_KEY);
    if (lockRemaining > 0) {
      log.warn(`[SECURITY] users:createSuperAdmin bloqué (verrouillage anti-bruteforce actif, ${Math.ceil(lockRemaining / 1000)}s restantes).`);
      throw new Error(`Trop de tentatives de confirmation échouées. Réessayez dans ${Math.ceil(lockRemaining / 60000)} minute(s).`);
    }
    const rootHash = resolveRootPasswordHash();
    const rootValid = rootHash !== '' && isRootPasswordValid(payload?.rootPassword, rootHash);
    registerVerifyPasswordAttempt(ROOT_VERIFY_ATTEMPT_KEY, rootValid);
    if (!rootValid) {
      log.warn('[SECURITY] users:createSuperAdmin refusé : mot de passe ROOT de confirmation incorrect.');
      throw new Error("Mot de passe ROOT incorrect.");
    }
    try {
      const created = queries.createSuperAdminAccount(
        { login: payload?.login, nom_user: payload?.nom_user, prenom_user: payload?.prenom_user, password: payload?.password },
        secureUser
      );
      return { success: true, id_user: created.id_user, login: created.login };
    } catch (e) {
      log.error('IPC Error: users:createSuperAdmin', (e as Error)?.message);
      throw e;
    }
  });
  ipcMain.handle('users:update', async (_, id, data) => {
    // SECURITY fix : l'identité/le rôle de l'appelant (et donc le périmètre site/centre
    // vérifié dans updateUser) doivent provenir de la session sécurisée, pas d'un objet
    // "currentUser" fourni par le Renderer (falsifiable, et de toute façon jamais transmis
    // par le pont preload — la vérification C-1 précédente était donc toujours contournée).
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE'])) {
      log.warn('[SECURITY] Accès refusé à users:update : session invalide ou rôle non autorisé.');
      throw new Error("Accès refusé. Privilèges administrateur requis pour modifier un agent.");
    }
    // Copie des rôles envoyés AVANT updateUser : celui-ci reçoit le même objet `data` et en
    // supprime `roles` (delete data.roles), le journal ci-dessous lisait donc toujours [].
    const rolesEnvoyes: string[] | undefined = Array.isArray(data.roles) ? [...data.roles] : undefined;
    const res = await queries.updateUser(id, data, secureUser);
    const userLogin = secureUser.login || 'SYSTEM';

    setImmediate(() => {
      // Déterminer s'il y a eu un changement de rôle ou attribution de droits
      const nouveauRole = data.role || (rolesEnvoyes && rolesEnvoyes[0]) || '';

      logAudit(userLogin, 'SYS_MODIF_DROITS', {
        login_agent: data.login || `ID_${id}`,
        nouveau_role: nouveauRole,
        droits_ajoutes: rolesEnvoyes || []
      });

      // Alerte de sécurité pour élévation de privilège vers un rôle d'administration
      if (nouveauRole === 'ADMIN' || nouveauRole === 'SUPER ADMIN' || nouveauRole === 'ADMINISTRATEUR_SITE' || nouveauRole === 'ADMIN_CENTRE') {
        logAudit(userLogin, 'SYS_ELEVATION_PRIVILEGE', {
          login: userLogin,
          cible: data.login || `ID_${id}`,
          nouveau_role: nouveauRole
        });
      }
    });

    queries.insertAuditLog(
      userLogin,
      'VALIDATION',
      `Modification du compte utilisateur ID ${id} (${data.login ? 'login : ' + data.login : 'champs mis à jour'}).`
    );
    return res;
  });
  ipcMain.handle('users:delete', async (_, id) => {
    // SECURITY fix : idem users:update — l'appelant vient de la session sécurisée.
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE'])) {
      log.warn('[SECURITY] Accès refusé à users:delete : session invalide ou rôle non autorisé.');
      throw new Error("Accès refusé. Privilèges administrateur requis pour désactiver un agent.");
    }
    const res = await queries.deleteUser(id, secureUser);
    queries.insertAuditLog(
      secureUser.login || 'ADMIN',
      'VALIDATION',
      `Désactivation du compte utilisateur ID ${id}.`
    );
    // Couverture CRUD_SYNC_WHITELIST (décision utilisateur validée) : la désactivation d'un
    // compte utilisateur devient visible cross-poste via t_logs/logAudit(), en plus de
    // insertAuditLog() ci-dessus (t_audit_log local, inchangé).
    logAudit(
      secureUser.login || 'ADMIN',
      'UTILISATEUR_SUPPRIME',
      JSON.stringify({ id_user: id, type: 'desactivation' })
    );
    return res;
  });
  ipcMain.handle('users:hardDelete', async (_, id) => {
    // SECURITY fix : vérifier le rôle de l'appelant via la session sécurisée. L'ancienne
    // implémentation lisait currentUser?.id_user, un paramètre jamais transmis par le
    // pont preload : verifyUserRole recevait donc toujours `undefined` et refusait
    // systématiquement l'action, y compris pour un SUPER ADMIN légitime.
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE'])) {
      throw new Error("Accès non autorisé : rôle insuffisant pour supprimer définitivement un agent.");
    }
    const res = await queries.hardDeleteUser(id, secureUser);
    // L2-3 : si l'agent a une activité métier, hardDeleteUser l'a DÉSACTIVÉ (outcome 'deactivated')
    // au lieu de le supprimer : l'audit doit refléter la désactivation réelle, pas une suppression.
    if (res.outcome === 'deactivated') {
      queries.insertAuditLog(
        secureUser.login || 'ADMIN',
        'VALIDATION',
        `Désactivation du compte utilisateur ID ${id} (suppression définitive impossible : activité enregistrée).`
      );
      // Même événement/type que users:delete (désactivation) — type déjà présent dans la whitelist.
      logAudit(
        secureUser.login || 'ADMIN',
        'UTILISATEUR_SUPPRIME',
        JSON.stringify({ id_user: id, type: 'desactivation' })
      );
      return res;
    }
    queries.insertAuditLog(
      secureUser.login || 'ADMIN',
      'VALIDATION',
      `Suppression physique définitive de l'utilisateur ID ${id}.`
    );
    // Couverture CRUD_SYNC_WHITELIST (décision utilisateur validée) : la suppression physique
    // définitive d'un compte utilisateur devient visible cross-poste via t_logs/logAudit(), en
    // plus de insertAuditLog() ci-dessus (t_audit_log local, inchangé).
    logAudit(
      secureUser.login || 'ADMIN',
      'UTILISATEUR_SUPPRIME',
      JSON.stringify({ id_user: id, type: 'suppression_definitive' })
    );
    return res;
  });
  ipcMain.handle('auth:resetAgentPassword', (_, targetUserId: number) => {
    // SECURITY fix : callerUserId ne doit jamais venir du Renderer (authStore falsifiable) —
    // seule la session sécurisée fait foi pour identifier qui déclenche la réinitialisation.
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE'])) {
      throw new Error("Accès non autorisé : rôle insuffisant pour réinitialiser un mot de passe.");
    }
    // Le mot de passe temporaire en clair transite une seule fois, dans cette réponse
    // IPC ponctuelle, pour affichage immédiat côté renderer. Il n'est ni loggé ni persisté.
    return queries.resetAgentPassword(targetUserId, secureUser);
  });

  // LOGS
  ipcMain.handle('logs:get', (_, offset, limit, filters) => queries.getLogs(offset, limit, filters));
  ipcMain.handle('logs:add', (_, _userId, _login, action, detail) => {
    // Sécurité (P2, audit agent-9-senior-auditor) : ce handler acceptait userId/login bruts
    // venus du renderer sans dérivation de la session sécurisée, contrairement aux autres
    // handlers d'écriture d'audit de ce fichier — queries.logAction() écrit pourtant dans
    // t_logs (table synchronisée Supabase, is_dirty=1) avec ces valeurs non vérifiées. Aucun
    // appelant renderer câblé à ce jour (canal exposé mais inutilisé côté UI) — restriction a
    // minima, même pattern que users:getProfile ci-dessus : l'identité (userId/login) est
    // dérivée exclusivement de getSecureCurrentUser(), les paramètres userId/login du renderer
    // sont ignorés pour l'identité (action/detail restent des données métier légitimes du log).
    const secureUser = getSecureCurrentUser();
    if (!secureUser) {
      log.warn('[SECURITY] Accès refusé à logs:add : session invalide.');
      return;
    }
    return queries.logAction(secureUser.id_user, secureUser.login, action, detail);
  });
  
  ipcMain.handle('logs:consultation', async (_, offset: number, limit: number, filters?: any) => {
    const userLogin = getCurrentUserLogin() || 'SYSTEM';
    const filtres_utilises = filters || {};
    const page_consultée = Math.floor(offset / limit) + 1;
    const db = getDatabase();
    if (!db) throw new Error("Base de données indisponible");

    const detailsObj = { filtres_utilises, page_consultée };
    const detailsStr = JSON.stringify(detailsObj);

    // Éviter la boucle infinie si la lecture déclenche une écriture qui déclencherait une lecture
    // On n'enregistre le log de consultation que s'il n'y a pas de doublon identique récent (5 secondes)
    const duplicate = db.prepare(`
      SELECT id FROM t_audit_log 
      WHERE utilisateur = ? AND action = 'SYSTEM_LOG_CONSULTATION' AND details = ? AND date_creation > datetime('now', '-5 seconds')
    `).get(userLogin, detailsStr);

    if (!duplicate) {
      logAudit(userLogin, 'SYSTEM_LOG_CONSULTATION', detailsObj);
    }

    // Sécurité (cloisonnement §3, P0-6) : t_audit_log (celle réellement peuplée par logAudit(),
    // utilisée partout dans le code applicatif — à ne pas confondre avec la table `audit_logs`,
    // quasi vide, lue par le handler audit:getPage) ne stocke pas de colonne site_id/centre_id,
    // seulement le login (`utilisateur`) de l'auteur de l'action. Le cantonnement est donc
    // dérivé ici par jointure sur t_users.login — limite acceptée : reflète le site_id/centre_id
    // ACTUEL de l'auteur (au moment de la consultation), pas nécessairement celui au moment de
    // l'action historique (ex. si l'auteur a changé de centre depuis). Une vraie colonne
    // site_id/centre_id sur t_audit_log avec backfill résoudrait cette limite mais constitue une
    // migration de schéma hors du périmètre de cette intervention (domaine agent-4-db-sync).
    // Avant ce correctif, cette requête n'avait AUCUNE clause WHERE : tout rôle (y compris
    // ADMIN_CENTRE) voyait l'historique d'audit complet de TOUS les sites/centres. SUPER ADMIN
    // conserve la vue globale existante.
    const secureUser = getSecureCurrentUser();

    // ── Union t_audit_log (local) + t_logs (CRUD synchronisé cross-poste) ──────────────────
    // Les actions de CRUD_SYNC_WHITELIST (src/main/utils/audit.ts) sont désormais écrites EN
    // DOUBLE par logAudit() : t_audit_log (comme avant) ET t_logs (nouveau, synchronisé
    // Supabase). Pour éviter d'afficher deux fois la même action réalisée sur CE poste, la
    // branche t_audit_log EXCLUT ces actions ; t_logs devient la source unique pour elles —
    // locales ET rapatriées des autres postes via runLogsDownstream (downstream.ts). t_logs
    // utilise ses vraies colonnes site_id/centre_id (plus précises que la jointure ci-dessus).
    const crudActions = Array.from(CRUD_SYNC_WHITELIST);
    const crudPlaceholders = crudActions.map(() => '?').join(',');

    let whereAudit = '';
    const paramsAudit: any[] = [];
    if (secureUser && secureUser.role !== 'SUPER ADMIN') {
      whereAudit = 'WHERE utilisateur IN (SELECT login FROM t_users WHERE site_id = ?';
      paramsAudit.push(secureUser.site_id);
      if (secureUser.role === 'ADMIN_CENTRE') {
        whereAudit += ' AND centre_id = ?';
        paramsAudit.push(secureUser.centre_id);
      }
      whereAudit += ')';
    }
    whereAudit += (whereAudit ? ' AND ' : 'WHERE ') + `action NOT IN (${crudPlaceholders})`;
    paramsAudit.push(...crudActions);

    let whereLogs = `WHERE action IN (${crudPlaceholders})`;
    const paramsLogs: any[] = [...crudActions];
    if (secureUser && secureUser.role !== 'SUPER ADMIN') {
      whereLogs += ' AND site_id = ?';
      paramsLogs.push(secureUser.site_id);
      if (secureUser.role === 'ADMIN_CENTRE') {
        whereLogs += ' AND centre_id = ?';
        paramsLogs.push(secureUser.centre_id);
      }
    }

    const countAuditRow = db.prepare(`SELECT COUNT(*) as count FROM t_audit_log ${whereAudit}`).get(...paramsAudit) as any;
    const countLogsRow = db.prepare(`SELECT COUNT(*) as count FROM t_logs ${whereLogs}`).get(...paramsLogs) as any;
    const total = (countAuditRow ? countAuditRow.count : 0) + (countLogsRow ? countLogsRow.count : 0);

    // id_log décalé de +1 000 000 000 dans la vue unifiée : évite toute collision avec les id
    // (compteur AUTOINCREMENT indépendant) de t_audit_log. Sécurité : le bouton "Supprimer"
    // (audit:delete → queries.deleteAuditLog, hors périmètre de cette intervention) cible
    // exclusivement `DELETE FROM t_audit_log WHERE id = ?` — avec cet id décalé (jamais atteint
    // par le compteur réel de t_audit_log), un clic sur une ligne issue de t_logs reste un
    // no-op sûr plutôt que de risquer de supprimer par erreur une ligne t_audit_log différente
    // dont l'id coïnciderait. `source` permet au renderer de désactiver ce bouton pour ces lignes.
    // datetime(...) normalise l'horodatage pour un ORDER BY correct malgré les deux formats
    // distincts en présence : "YYYY-MM-DD HH:MM:SS" (date_creation/date_heure écrits localement
    // via datetime('now')) vs ISO8601 à séparateur "T" (date_heure rapatrié de Supabase
    // TIMESTAMPTZ) — sans cette normalisation, un tri purement lexical sur la chaîne brute
    // intercalerait incorrectement les entrées cross-poste par rapport aux entrées locales du
    // même jour.
    const rows = db.prepare(`
      SELECT id, operator_id, action_type, details, timestamp, source FROM (
        SELECT
          id AS id,
          utilisateur AS operator_id,
          action AS action_type,
          details AS details,
          datetime(date_creation) AS timestamp,
          'local' AS source
        FROM t_audit_log
        ${whereAudit}
        UNION ALL
        SELECT
          id_log + 1000000000 AS id,
          login_user AS operator_id,
          action AS action_type,
          detail AS details,
          datetime(date_heure) AS timestamp,
          'sync' AS source
        FROM t_logs
        ${whereLogs}
      )
      ORDER BY timestamp DESC
      LIMIT ? OFFSET ?
    `).all(...paramsAudit, ...paramsLogs, limit, offset);

    return { rows, total };
  });

  ipcMain.handle('logs:export', async (_, payload?: { periode_export?: string }) => {
    const userLogin = getCurrentUserLogin() || 'SYSTEM';
    const periode_export = payload?.periode_export || 'Toute la période';
    const db = getDatabase();
    if (!db) throw new Error("Base de données indisponible");

    const rows = db.prepare(`SELECT * FROM t_audit_log ORDER BY date_creation DESC`).all() as any[];
    const nombre_lignes_exportées = rows.length;

    logAudit(
      userLogin,
      'SYSTEM_LOG_EXPORT',
      { periode_export, nombre_lignes_exportées }
    );

    const result = await dialog.showSaveDialog({
      title: 'Exporter le Journal d\'Audit',
      defaultPath: join(app.getPath('desktop'), `export_journaux_audit_${Date.now()}.csv`),
      filters: [{ name: 'Fichiers CSV', extensions: ['csv'] }]
    });

    if (!result.canceled && result.filePath) {
      const headers = 'ID,Utilisateur,Action,Details,Date Creation\n';
      const csvContent = headers + rows.map(r => {
        const detailsEscaped = typeof r.details === 'string' ? r.details.replace(/"/g, '""') : JSON.stringify(r.details).replace(/"/g, '""');
        return `${r.id},"${r.utilisateur}","${r.action}","${detailsEscaped}","${r.date_creation}"`;
      }).join('\n');

      const { writeFileSync } = require('fs');
      writeFileSync(result.filePath, csvContent, 'utf-8');

      return { success: true, filePath: result.filePath, nombre_lignes_exportées };
    }

    return { success: false, canceled: true };
  });

  ipcMain.handle('logs:purge', async (_, payload?: { periode_purge?: string }) => {
    // Sécurité (P0) : SUPER ADMIN ou ADMINISTRATEUR_SITE uniquement, dérivé de la session
    // serveur réelle (getSecureCurrentUser()) — jamais d'un rôle client falsifiable. Avant ce
    // correctif, aucune vérification serveur n'existait ; seule protection : un dialog natif
    // côté renderer, qui n'est pas une barrière de sécurité. Reflète l'intention métier déjà
    // présente côté UI (LogsPage.tsx : bouton visible seulement pour ces deux rôles).
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE'])) {
      throw new Error("Accès refusé. Seul le SUPER ADMIN ou l'ADMINISTRATEUR_SITE peut purger le journal d'audit.");
    }

    const agent = getCurrentUserLogin() || 'system';
    const periode_purge = payload?.periode_purge || 'Toute la période';

    // Loguer immédiatement l'alerte critique sur tentative
    logAudit(
      agent,
      'SYSTEM_LOG_PURGE_CRITIQUE',
      { agent, periode_purge }
    );

    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'warning',
      buttons: ['Annuler', 'Confirmer la Purge'],
      defaultId: 0,
      cancelId: 0,
      title: 'Confirmation de purge critique',
      message: 'Êtes-vous absolument sûr de vouloir purger les journaux système ?',
      detail: 'Cette action est irréversible et sera enregistrée comme une alerte critique.'
    });

    if (choice !== 1) {
      return { success: false, error: 'Purge annulée par l\'utilisateur.' };
    }

    try {
      const db = getDatabase();
      if (!db) throw new Error("Base de données indisponible");

      const countBefore = (db.prepare('SELECT COUNT(*) as count FROM t_audit_log').get() as any).count;
      db.prepare('DELETE FROM t_audit_log').run();
      const nombre_lignes_supprimées = countBefore;

      logAudit(
        agent,
        'SYSTEM_LOG_PURGE',
        { periode_purge, nombre_lignes_supprimées }
      );

      return { success: true, nombre_lignes_supprimées };
    } catch (err: any) {
      log.error('Erreur lors de la purge des logs:', err);
      return { success: false, error: err.message };
    }
  });

  // HIERARCHY
  ipcMain.handle('hierarchy:getSites', async () => {
    // Sécurité (P0-1) : identité dérivée exclusivement de la session serveur réelle
    // (getSecureCurrentUser(), jamais falsifiable depuis le renderer). Tout rôle
    // non-SUPER-ADMIN est cantonné à son propre site — même pattern que
    // hierarchy:getCentres, seul lieu où il est nécessaire de rester permissif au
    // niveau rôle (Sidebar/TopBar/ExportPage/SaisiePage/VerificationSearchPage
    // appellent tous ce canal, quel que soit le rôle, uniquement pour afficher le
    // nom du site courant). Avant ce correctif, AUCUNE vérification n'existait :
    // tout compte authentifié recevait la liste complète de tous les sites.
    try {
      const secureUser = getSecureCurrentUser();
      if (!secureUser) {
        throw new Error("Session invalide.");
      }
      const sites = queries.getSites() as any[];
      if (secureUser.role === 'SUPER ADMIN') return sites;
      return sites.filter((s) => s.id === secureUser.site_id);
    }
    catch (e) { log.error('IPC Error: hierarchy:getSites', e); throw e; }
  });
  ipcMain.handle('hierarchy:getSitesSummary', async () => {
    // Sécurité (P1-2) : même pattern que hierarchy:getSites juste au-dessus (P0-1). Avant ce
    // correctif, AUCUNE vérification n'existait : tout compte authentifié recevait le résumé
    // (compteurs + login de l'ADMINISTRATEUR_SITE) de tous les sites, tous confondus.
    try {
      const secureUser = getSecureCurrentUser();
      if (!secureUser) {
        throw new Error("Session invalide.");
      }
      const summary = queries.getSitesSummary() as any[];
      if (secureUser.role === 'SUPER ADMIN') return summary;
      return summary.filter((s) => s.id === secureUser.site_id);
    }
    catch (e) { log.error('IPC Error: hierarchy:getSitesSummary', e); throw e; }
  });
  ipcMain.handle('hierarchy:createSite', async (_, data) => {
    // Sécurité (P0-1) : SUPER ADMIN uniquement, dérivé de la session serveur réelle
    // — jamais du paramètre client `currentUser` (falsifiable, ex: {role:'SUPER ADMIN'}
    // envoyé directement par un renderer compromis). Business : SitesPage.tsx ne
    // propose la création de site qu'à SUPER ADMIN (onglet "Sites" jamais rendu pour
    // un autre rôle) — aucune régression pour l'UI légitime.
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN'])) {
      throw new Error("Accès refusé. Seul le SUPER ADMIN peut créer un site.");
    }
    try { return queries.createSite(data); }
    catch (e) { log.error('IPC Error: hierarchy:createSite', e); throw e; }
  });
  ipcMain.handle('hierarchy:updateSite', async (_, id, data) => {
    // Sécurité (P0-1) : SUPER ADMIN uniquement, dérivé de la session serveur réelle.
    // L'ancien contrôle se basait sur getCurrentUserLogin() (jamais vérifié pour
    // BLOQUER un rôle non-SUPER-ADMIN — seulement pour retirer nom/code de `data`,
    // laissant passer is_active/max_centres/expiry_date/is_permanent sur N'IMPORTE
    // QUEL site pour N'IMPORTE QUEL compte authentifié). Business : handleSecureAction
    // (SitesPage.tsx) n'appelle updateSite que depuis l'onglet "Sites", exclusivement
    // rendu pour SUPER ADMIN — aucune régression pour l'UI légitime.
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN'])) {
      throw new Error("Accès refusé. Seul le SUPER ADMIN peut modifier un site.");
    }
    try {
      return queries.updateSite(id, data);
    }
    catch (e) { log.error('IPC Error: hierarchy:updateSite', e); throw e; }
  });
  ipcMain.handle('hierarchy:deleteSite', async (_, id) => {
    // Sécurité (P0-1) : SUPER ADMIN uniquement, dérivé de la session serveur réelle.
    // Avant ce correctif, AUCUNE vérification n'existait sur ce handler — cascade
    // destructrice complète (cartes, users, centres, postes, logs) accessible à tout
    // compte authentifié, quel que soit son rôle ou son site.
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN'])) {
      throw new Error("Accès refusé. Seul le SUPER ADMIN peut supprimer un site.");
    }
    try {
      // Correctif P1 (plan d'impact validé) : attendre la fin d'un éventuel cycle
      // processOutboxPending() déjà en vol avant la suppression destructrice — évite
      // que cancelPendingInsert() (déclenché en cascade par queries.deleteSite) supprime
      // une entrée t_outbox PENDING pendant qu'un upsert Supabase est déjà en réseau pour
      // cette même entrée (cf. isOutboxProcessing(), outbox.service.ts).
      for (let i = 0; i < OUTBOX_DELETE_LOCK_MAX_RETRIES && isOutboxProcessing(); i++) {
        await new Promise((resolve) => setTimeout(resolve, OUTBOX_DELETE_LOCK_RETRY_DELAY_MS));
      }
      if (isOutboxProcessing()) {
        log.warn(`[hierarchy:deleteSite] Suppression du site ${id} lancée alors qu'un traitement outbox est toujours en cours après ${OUTBOX_DELETE_LOCK_MAX_RETRIES} tentatives (verrou persistant ?).`);
      }
      // Point critique : AUCUN await entre la vérification isOutboxProcessing() ci-dessus
      // et l'appel destructeur ci-dessous — Node.js étant mono-thread, cela garantit
      // qu'aucun nouveau processOutboxPending() ne peut démarrer entre les deux.
      return queries.deleteSite(id);
    }
    catch (e) { log.error('IPC Error: hierarchy:deleteSite', e); throw e; }
  });
  ipcMain.handle('hierarchy:resetAdminPassword', async (_, siteId, pass) => {
    // Sécurité (P0-1) : SUPER ADMIN uniquement, dérivé de la session serveur réelle.
    // Avant ce correctif, AUCUNE vérification n'existait sur ce handler — réinitialisation
    // du mot de passe de l'administrateur de N'IMPORTE QUEL site accessible à tout compte
    // authentifié, quel que soit son rôle ou son site. Business : GovernanceView.tsx
    // (dashboard/index.tsx, isGovernanceView) n'est rendu que pour SUPER ADMIN — aucune
    // régression pour l'UI légitime.
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN'])) {
      throw new Error("Accès refusé. Seul le SUPER ADMIN peut réinitialiser le mot de passe d'un administrateur de site.");
    }
    try { return queries.resetSiteAdminPassword(siteId, pass); }
    catch (e) { log.error('IPC Error: hierarchy:resetAdminPassword', e); throw e; }
  });
  ipcMain.handle('hierarchy:verifyPassword', async (_, password, loginOverride?: string, actionName?: string) => {
    try {
      const actionLabel = actionName ? ` (action : '${actionName}')` : '';

      // Session ROOT de secours (id 999999, rôle actif SUPER ADMIN, AUCUNE ligne dans t_users) :
      // la confirmation se fait contre l'empreinte bcrypt ROOT, pas contre t_users (où le login
      // 'ROOT' n'existe pas -> le bon mot de passe était refusé). La décision « l'appelant est
      // ROOT » vient EXCLUSIVEMENT de la session serveur (getSecureCurrentUser), jamais du
      // `loginOverride` fourni par le renderer : un autre appelant envoyant 'ROOT' + le mot de
      // passe ROOT reste dans la branche t_users ci-dessous (-> faux). Verrou anti-bruteforce
      // dédié (clé fixe), mêmes seuils que le reste du fichier ; jamais de mot de passe journalisé.
      const sessionUser = getSecureCurrentUser();
      if (sessionUser && sessionUser.id_user === FAILSAFE_ROOT_ID && sessionUser.role === 'SUPER ADMIN') {
        const lockRemaining = isVerifyPasswordLocked(ROOT_VERIFY_ATTEMPT_KEY);
        if (lockRemaining > 0) {
          log.warn(`[SECURITY] Vérification du mot de passe ROOT bloquée${actionLabel} (verrouillage anti-bruteforce actif, ${Math.ceil(lockRemaining / 1000)}s restantes).`);
          // Verrou actif : erreur explicite (même format que auth:login) au lieu de `false`, pour ne pas
          // faire croire à un mauvais mot de passe. Aucune information sur la validité du mot de passe
          // n'est révélée (le mot de passe n'est pas évalué pendant le verrou).
          throw new Error(`TROP_DE_TENTATIVES: ${formatLockoutMessage(lockRemaining, 'de confirmation')}`);
        }
        const rootHash = resolveRootPasswordHash();
        const rootValid = rootHash !== '' && isRootPasswordValid(password, rootHash);
        log.info(`[hierarchy:verifyPassword] Vérification du mot de passe ROOT${actionLabel} : ${rootValid ? 'valide' : 'refusée'}.`);
        registerVerifyPasswordAttempt(ROOT_VERIFY_ATTEMPT_KEY, rootValid);
        return rootValid;
      }

      const login = loginOverride || getCurrentUserLogin();
      const attemptKey = login || 'SUPERADMIN_FALLBACK';

      const lockRemainingMs = isVerifyPasswordLocked(attemptKey);
      if (lockRemainingMs > 0) {
        log.warn(`[SECURITY] Tentative de vérification de mot de passe bloquée pour '${attemptKey}'${actionLabel} (verrouillage anti-bruteforce actif, ${Math.ceil(lockRemainingMs / 1000)}s restantes).`);
        // Verrou actif : erreur explicite (voir branche ROOT ci-dessus) ; les appelants existants
        // ont tous un try/catch, le comportement hors verrou (true/false) reste inchangé.
        throw new Error(`TROP_DE_TENTATIVES: ${formatLockoutMessage(lockRemainingMs, 'de confirmation')}`);
      }

      let isValid: boolean;
      if (login) {
        log.info(`[hierarchy:verifyPassword] Vérification du mot de passe pour l'utilisateur '${login}'${actionLabel}.`);
        isValid = await queries.verifyUserPassword(login, password);
      } else {
        log.warn(`[hierarchy:verifyPassword] Aucun login fourni${actionLabel}, fallback sur verifySuperAdminPassword.`);
        isValid = await queries.verifySuperAdminPassword(password);
      }

      registerVerifyPasswordAttempt(attemptKey, isValid);
      return isValid;
    }
    catch (e) { log.error('IPC Error: hierarchy:verifyPassword', e); throw e; }
  });
  ipcMain.handle('hierarchy:getCentres', async (_, siteId) => {
    try {
      let finalSiteId = siteId;
      // Sécurité (cloisonnement §3) : cantonnement dérivé du rôle ACTIF de la session serveur
      // (getSecureCurrentUser()), pas d'une re-requête directe sur t_users — tout rôle
      // non-SUPER ADMIN est cantonné à son propre site, quel que soit le siteId envoyé par le
      // renderer (pas uniquement ADMINISTRATEUR_SITE).
      const secureUser = getSecureCurrentUser();
      if (secureUser && secureUser.role !== 'SUPER ADMIN') {
        finalSiteId = secureUser.site_id ?? undefined;
      }
      return queries.getCentres(finalSiteId);
    }
    catch (e) { log.error('IPC Error: hierarchy:getCentres', e); throw e; }
  });
  ipcMain.handle('hierarchy:getCentreById', async (_, id) => {
    try { return queries.getCentreById(id); }
    catch (e) { log.error('IPC Error: hierarchy:getCentreById', e); throw e; }
  });

  ipcMain.handle('hierarchy:createCentre', async (_, data) => {
    console.log("Données reçues pour createCentre:", data);
    // Sécurité (P0-1) : rôle et site_id dérivés de la session serveur réelle. Tout
    // rôle non-SUPER-ADMIN est recadré de force sur son propre site_id (même pattern
    // que hierarchy:getCentres), quel que soit le site_id envoyé par le renderer —
    // avant ce correctif, AUCUNE vérification n'existait sur ce handler.
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE'])) {
      throw new Error("Accès refusé. Privilèges administrateur requis pour créer un centre.");
    }
    if (secureUser.role !== 'SUPER ADMIN') {
      if (secureUser.site_id === undefined || secureUser.site_id === null) {
        throw new Error("Session invalide : site_id introuvable pour cet utilisateur.");
      }
      data.site_id = secureUser.site_id;
    }
    const currentUser = getCurrentUserLogin() || 'system';
    let siteNom = 'Inconnu';
    try {
      const db = getDatabase();
      if (db) {
        const site = db.prepare('SELECT nom FROM t_sites WHERE id = ?').get(data.site_id) as { nom: string } | undefined;
        if (site) {
          siteNom = site.nom;
        }
      }

      if (data && (data.numero === undefined || data.numero === null)) {
        // Récupérer les centres existants pour ce site
        const centres = queries.getCentres(data.site_id) as any[];
        const usedNumbers = new Set(centres.map((c: any) => c.numero));
        let nextNum = 1;
        for (let i = 1; i <= 4; i++) {
          if (!usedNumbers.has(i)) {
            nextNum = i;
            break;
          }
        }
        data.numero = nextNum;
        console.log(`[IPC] Numéro de centre non fourni ou nul. Attribution automatique du numéro : ${nextNum}`);
      }
      const res = await queries.createCentre(data);

      setImmediate(() => {
        logAudit(
          currentUser,
          'SYS_CREATION_CENTRE',
          {
            nom_centre: data.nom,
            localisation: data.lieu || '',
            capacite_max: 5000 // Capacité standard ou configurée par défaut
          }
        );
      });
      return res;
    }
    catch (e: any) {
      log.error('IPC Error: hierarchy:createCentre', e);
      logAudit(
        currentUser,
        'CREATION_CENTRE_ERREUR',
        `Échec de création du centre "${data?.nom || 'Inconnu'}" sur le site "${siteNom}". Erreur: ${e.message || String(e)}`
      );
      throw e;
    }
  });

  ipcMain.handle('hierarchy:updateCentre', async (_, id, data) => {
    // Sécurité (P0-1) : rôle dérivé de la session serveur réelle — avant ce correctif,
    // AUCUNE vérification n'existait sur ce handler (ni rôle, ni site cible).
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE'])) {
      throw new Error("Accès refusé. Privilèges administrateur requis pour modifier un centre.");
    }
    const currentUser = getCurrentUserLogin() || 'system';
    let siteNom = 'Inconnu';
    let oldCentreNom = 'Inconnu';
    try {
      const db = getDatabase();
      if (db) {
        const centre = db.prepare('SELECT c.nom, c.site_id, s.nom as site_nom FROM t_centres c LEFT JOIN t_sites s ON c.site_id = s.id WHERE c.id = ?').get(id) as { nom: string; site_id: number; site_nom: string } | undefined;
        if (centre) {
          oldCentreNom = centre.nom;
          siteNom = centre.site_nom || 'Inconnu';

          // Sécurité (P0-1) : le centre ciblé doit appartenir au site de l'appelant
          // pour tout rôle non-SUPER-ADMIN.
          if (secureUser.role !== 'SUPER ADMIN' && centre.site_id !== secureUser.site_id) {
            throw new Error("Accès refusé. Vous ne pouvez pas modifier un centre d'un autre site.");
          }
        }

        // Validation du préfixe de rangement
        const num = data.numero !== undefined ? Number(data.numero) : null;
        const nom = data.nom ? String(data.nom) : null;
        let finalNum = num;
        let finalNom = nom;
        const centreDb = db.prepare('SELECT numero, nom, prefixe_rangement FROM t_centres WHERE id = ?').get(id) as { numero: number; nom: string; prefixe_rangement: string | null } | undefined;
        if (centreDb) {
          if (finalNum === null) finalNum = centreDb.numero;
          if (finalNom === null) finalNom = centreDb.nom;
          
          const finalPrefix = data.prefixe_rangement !== undefined ? data.prefixe_rangement : centreDb.prefixe_rangement;
          const isPrincipal = finalNum === 1 || (finalNom && finalNom.toUpperCase().includes('PRINCIPAL'));
          if (!isPrincipal && (!finalPrefix || !String(finalPrefix).trim())) {
            throw new Error("Le préfixe de rangement est obligatoire pour les centres secondaires.");
          }
        }
      }
      const res = await queries.updateCentre(id, data);

      // Synchro Supabase en tâche de fond (try-catch asynchrone non-bloquant)
      if (db) {
        const centreDb = db.prepare('SELECT sync_id FROM t_centres WHERE id = ?').get(id) as { sync_id: string } | undefined;
        if (centreDb && centreDb.sync_id) {
          const supabase = getSupabaseClient();
          if (supabase) {
            const updateData: any = {};
            if (data.nom) updateData.nom = data.nom;
            if (data.numero !== undefined) updateData.numero = data.numero;
            if (data.prefixe_rangement !== undefined) updateData.prefixe_rangement = data.prefixe_rangement;
            
            (async () => {
              try {
                // S'assurer que le champ code est absent de la requête de modification directe vers Supabase
                delete updateData.code;
                const { error } = await supabase.from('t_centres').update(updateData).eq('sync_id', centreDb.sync_id);
                if (error) log.error(`[Sync] Erreur lors de la mise à jour du centre ${id} sur Supabase:`, error.message);
                else log.info(`[Sync] Centre ${id} mis à jour avec succès sur Supabase.`);
              } catch (err: any) {
                log.error(`[Sync] Exception lors de la mise à jour du centre ${id} sur Supabase:`, err);
              }
            })();
          }
        }
      }

      logAudit(
        currentUser,
        'MODIFICATION_CENTRE',
        `Modification réussie du centre "${oldCentreNom}" (nouveau nom: "${data.nom || oldCentreNom}") sur le site "${siteNom}"`
      );
      return res;
    }
    catch (e: any) {
      log.error('IPC Error: hierarchy:updateCentre', e);
      logAudit(
        currentUser,
        'MODIFICATION_CENTRE_ERREUR',
        `Échec de modification du centre "${oldCentreNom}" sur le site "${siteNom}". Erreur: ${e.message || String(e)}`
      );
      throw e;
    }
  });

  const handleDeleteCentreLogic = async (id: number) => {
    // Sécurité (P0-1) : rôle et site cible dérivés de la session serveur réelle —
    // avant ce correctif, ce handler (partagé par hierarchy:deleteCentre ET
    // centre:delete) n'effectuait AUCUNE vérification de rôle ni de site.
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE'])) {
      throw new Error("Accès refusé. Privilèges administrateur requis pour supprimer un centre.");
    }
    const currentUser = getCurrentUserLogin() || 'system';
    let siteNom = 'Inconnu';
    let centreNom = 'Inconnu';
    try {
      const db = getDatabase();
      if (db) {
        const centre = db.prepare('SELECT c.nom, c.numero, c.site_id, s.nom as site_nom FROM t_centres c LEFT JOIN t_sites s ON c.site_id = s.id WHERE c.id = ?').get(id) as { nom: string; numero: number; site_id: number; site_nom: string } | undefined;
        if (centre) {
          centreNom = centre.nom;
          siteNom = centre.site_nom || 'Inconnu';

          // Sécurité (P0-1) : le centre ciblé doit appartenir au site de l'appelant
          // pour tout rôle non-SUPER-ADMIN.
          if (secureUser.role !== 'SUPER ADMIN' && centre.site_id !== secureUser.site_id) {
            throw new Error("Accès refusé. Vous ne pouvez pas supprimer un centre d'un autre site.");
          }

          // Sécurité stricte pour le centre principal
          const isPrincipal = centre.numero === 1 || (centre.nom && centre.nom.toUpperCase().includes('PRINCIPAL'));
          if (isPrincipal) {
            throw new Error("Suppression du centre principal interdite");
          }
        }
      }

      // Supprimer de Supabase en tâche de fond
      if (db) {
        const centreDb = db.prepare('SELECT sync_id FROM t_centres WHERE id = ?').get(id) as { sync_id: string } | undefined;
        if (centreDb && centreDb.sync_id) {
          const supabase = getSupabaseClient();
          if (supabase) {
            (async () => {
              try {
                const { error } = await supabase.from('t_centres').delete().eq('sync_id', centreDb.sync_id);
                if (error) log.error(`[Sync] Erreur lors de la suppression du centre ${id} sur Supabase:`, error.message);
                else log.info(`[Sync] Centre ${id} supprimé avec succès de Supabase.`);
              } catch (err: any) {
                log.error(`[Sync] Exception lors de la suppression du centre ${id} sur Supabase:`, err);
              }
            })();
          }
        }
      }

      // Correctif P1 (plan d'impact validé) : attendre la fin d'un éventuel cycle
      // processOutboxPending() déjà en vol avant la suppression destructrice — évite
      // que cancelPendingInsert() (déclenché en cascade par queries.deleteCentre) supprime
      // une entrée t_outbox PENDING pendant qu'un upsert Supabase est déjà en réseau pour
      // cette même entrée (cf. isOutboxProcessing(), outbox.service.ts). N'interfère pas
      // avec le DELETE Supabase fire-and-forget ci-dessus (portée différente : celui-ci
      // vise le centre lui-même, pas les entrées t_outbox en file).
      for (let i = 0; i < OUTBOX_DELETE_LOCK_MAX_RETRIES && isOutboxProcessing(); i++) {
        await new Promise((resolve) => setTimeout(resolve, OUTBOX_DELETE_LOCK_RETRY_DELAY_MS));
      }
      if (isOutboxProcessing()) {
        log.warn(`[handleDeleteCentreLogic] Suppression du centre ${id} lancée alors qu'un traitement outbox est toujours en cours après ${OUTBOX_DELETE_LOCK_MAX_RETRIES} tentatives (verrou persistant ?).`);
      }
      // Point critique : AUCUN await entre la vérification isOutboxProcessing() ci-dessus
      // et l'appel destructeur ci-dessous — Node.js étant mono-thread, cela garantit
      // qu'aucun nouveau processOutboxPending() ne peut démarrer entre les deux.
      const res = await queries.deleteCentre(id);

      logAudit(
        currentUser,
        'SUPPRESSION_CENTRE',
        `Suppression réussie du centre "${centreNom}" sur le site "${siteNom}"`
      );
      return res;
    }
    catch (e: any) {
      log.error('IPC Error: handleDeleteCentreLogic', e);
      logAudit(
        currentUser,
        'SUPPRESSION_CENTRE_ERREUR',
        `Échec de suppression du centre "${centreNom}" sur le site "${siteNom}". Erreur: ${e.message || String(e)}`
      );
      throw e;
    }
  };

  ipcMain.handle('hierarchy:deleteCentre', async (_, id) => {
    return handleDeleteCentreLogic(id);
  });

  ipcMain.handle('centre:delete', async (_, id) => {
    return handleDeleteCentreLogic(id);
  });

  ipcMain.handle('hierarchy:getPostes', async (_, centreId) => {
    try { return queries.getPostes(centreId); }
    catch (e) { log.error('IPC Error: hierarchy:getPostes', e); throw e; }
  });

  // CONFIG
  ipcMain.handle('config:get', (_, key) => queries.getConfig(key));
  ipcMain.handle('config:set', async (_, key, value) => {
    // Sécurité (P1-4) : canal orphelin côté renderer actuellement (aucun appelant confirmé
    // par grep sur src/renderer), mais reste invocable directement et écrit dans t_config
    // (config globale, non cantonnée par site). Garde de rôle ajoutée par précaution.
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN'])) {
      throw new Error("Accès refusé. Seul le SUPER ADMIN peut modifier la configuration système.");
    }
    const userLogin = getCurrentUserLogin() || 'SYSTEM';
    const res = await queries.setConfig(key, value);
    setImmediate(() => {
      logAudit(userLogin, 'SYS_PARAM_GLOBAL', {
        cle_parametre: key,
        nouvelle_valeur: value
      });
    });
    return res;
  });
  ipcMain.handle('config:getAll', () => queries.getAllConfig());

  // APP INFO
  ipcMain.handle('app:getName', () => app.getName());
  ipcMain.handle('app:getVersion', () => app.getVersion());
  ipcMain.handle('app:getDbPath', () => getDbPath());
  ipcMain.handle('app:exportLogs', async () => {
    const userLogin = getCurrentUserLogin() || 'SYSTEM';
    try {
      const sourcePath = log.transports.file.getFile().path;
      const defaultDest = 'gest-in-situ-diagnostic.log';
      const result = await dialog.showSaveDialog({
        title: 'Exporter les logs de diagnostic',
        defaultPath: join(app.getPath('desktop'), defaultDest),
        filters: [{ name: 'Fichiers Log', extensions: ['log'] }]
      });

      if (!result.canceled && result.filePath) {
        copyFileSync(sourcePath, result.filePath);
        logAudit(userLogin, 'PROFIL_EXPORT_DONNEES', { format: 'log', timestamp: Date.now() });
        return { success: true, message: 'Logs exportés avec succès !', filePath: result.filePath };
      }
      return { success: false, canceled: true };
    } catch (e: any) {
      log.error('IPC Error: app:exportLogs', e);
      return { success: false, error: e.message || String(e) };
    }
  });

  ipcMain.handle('db:purge', async (_, siteId) => {
    // Sécurité (P0-2) : identité dérivée EXCLUSIVEMENT de la session serveur réelle
    // (getSecureCurrentUser()), jamais du paramètre client `currentUser` (falsifiable
    // -- un ADMINISTRATEUR_SITE normal pouvait forger {id_user: 999999, role: 'SUPER
    // ADMIN'} pour contourner le controle de cloisonnement ci-dessous, sans jamais
    // s'etre authentifie via le vrai login ROOT). Si getSecureCurrentUser() renvoie
    // id_user === FAILSAFE_ROOT_ID, c'est que la session serveur a reellement ete
    // etablie via un vrai login ROOT (mot de passe verifie cote serveur, voir
    // auth:login) -- le bypass reste alors legitime.
    const secureUser = getSecureCurrentUser();
    // Suspendre temporairement le sync engine pour éviter des écritures concurrentes
    // (SyncEngine) pendant la fenêtre où les triggers FTS5 sont absents (DROP/DELETE brut/
    // recréation) -- même correctif et même justification que db:emergency-purge ci-dessous.
    // NOTE : pause()/resume() n'arrête QUE le timer syncTimer (upstream 30s-5min) — il ne
    // touche ni cardsShortTimer, ni userSyncTimer, ni downstreamTimer, qui continuent de
    // tick pendant la purge. acquireGlobalSyncLock() ci-dessous (posé après les vérifications
    // RBAC) est le mécanisme réellement vérifié par TOUS les cycles périodiques (et par
    // isBulkUploading) — les deux mécanismes sont complémentaires, pas redondants : conservés
    // tous les deux (P1 audit agent-9, commit 58055e8 — acquireGlobalSyncLock()/
    // releaseGlobalSyncLock() existaient déjà mais n'étaient appelés nulle part).
    syncEngine.pause();
    let globalLockAcquired = false;
    try {
      const userId = secureUser?.id_user;
      if (!userId || !verifyUserRole(userId, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE'])) {
        throw new Error("Accès refusé. Vous devez être administrateur pour purger la base de données.");
      }

      // Si l'utilisateur est administrateur de site, on vérifie que siteId correspond à son site_id
      // Sécurité (cloisonnement §3) : cantonnement dérivé du rôle ACTIF de la session serveur
      // (secureUser, déjà obtenu via getSecureCurrentUser() plus haut), pas d'une re-requête
      // directe sur t_users.
      if (userId !== FAILSAFE_ROOT_ID) {
        if (secureUser && secureUser.role === 'ADMINISTRATEUR_SITE' && secureUser.site_id !== Number(siteId)) {
          throw new Error("Accès refusé. Vous ne pouvez pas purger les données d'un autre site.");
        }
      }

      // Verrou mutuel avec le SyncEngine (P1 audit agent-9) : refuse la purge si une
      // synchronisation/un transfert de masse est en cours (isSyncing, isDownstreamRunning,
      // isBulkUploading) ou si un autre verrou global est déjà posé — évite une purge
      // pendant qu'un Worker Thread (upload-worker.js/download-worker.js) écrit encore sur
      // la même base SQLite.
      if (!syncEngine.acquireGlobalSyncLock('PURGE_LOCALE')) {
        throw new Error("Une synchronisation ou un transfert vers le cloud est en cours. Veuillez patienter avant de lancer cette opération.");
      }
      globalLockAcquired = true;

      // ─── LOG AVANT ACTION DESTRUCTRICE ──────────────────────────────────────
      log.info(`[PURGE LOCALE] Initialisation de la purge de la base de données locale pour le site ID ${siteId} par l'utilisateur '${secureUser?.login}'.`);
      const purgeStartTime = performance.now();
      // ───────────────────────────────────────────────────────────────────────────

      queries.insertAuditLog(
        secureUser?.login || 'ADMIN',
        'VALIDATION',
        `Purge de la base de données locale (cartes et historique associé) pour le site ID ${siteId}.`
      );
      // ─── ANTI-FREEZE THROTTLE — purge progress (Couche 1) ─────────────────────────
      const PURGE_THROTTLE_MS = 200;
      let purgeLastSentAt = 0;
      let purgeBuffered = -1;
      const onPurgeFocus = () => {
        if (purgeBuffered >= 0 && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('db:purge-progress', purgeBuffered);
          purgeBuffered = -1;
        }
      };
      mainWindow.on('focus', onPurgeFocus);
      // ───────────────────────────────────────────────────────────────────────────
      try {
        const res = await queries.purgeLocalDatabase(Number(siteId), (percent) => {
          purgeBuffered = percent;
          const now = Date.now();
          const focused = !mainWindow.isDestroyed() && mainWindow.isFocused();
          if (focused && (now - purgeLastSentAt) >= PURGE_THROTTLE_MS) {
            purgeLastSentAt = now;
            mainWindow.webContents.send('db:purge-progress', purgeBuffered);
            purgeBuffered = -1;
          }
        });
        // ─── LOG APRÈS SUCCÈS ───────────────────────────────────────────────────────
        const purgeDuration = (performance.now() - purgeStartTime).toFixed(2);
        log.info(`[PURGE LOCALE] Purge locale réussie. Reconstruction du schéma effectuée en ${purgeDuration} ms pour le site ID ${siteId}.`);
        // AUD-004 : Audit log post-succes (logAudit)
        logAudit(
          secureUser?.login || 'ADMIN',
          'PURGE_LOCALE',
          `Purge locale reussie pour le site ID ${siteId}. ${(res as any)?.count ?? 0} cartes supprimees.`
        );
        // ──────────────────────────────────────────────────────────────────────
        return res;
      } finally {
        mainWindow.removeListener('focus', onPurgeFocus);
        // Flush final
        if (purgeBuffered >= 0 && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('db:purge-progress', purgeBuffered);
        }
      }
    }
    catch (e) {
      log.error(`[PURGE LOCALE] ÉCHEC CRITIQUE de la purge locale pour le site ID ${siteId} :`, e);
      throw e;
    } finally {
      // Libération garantie du verrou global (succès, erreur catchée ci-dessus, ou exception
      // imprévue) — UNIQUEMENT si réellement acquis plus haut (jamais si acquireGlobalSyncLock
      // a refusé : on ne doit jamais lever un verrou détenu légitimement par une autre
      // opération). Même garantie que le bloc finally ajouté à sync:startBulk (commit 58055e8).
      if (globalLockAcquired) {
        syncEngine.releaseGlobalSyncLock('PURGE_LOCALE');
      }
      // Reprise garantie du sync engine (symétrique à db:emergency-purge ci-dessous).
      syncEngine.resume();
      log.info(`[PURGE LOCALE] Purge locale exécutée, synchronisation réactivée pour le site ID ${siteId}.`);
    }
  });

  ipcMain.handle('db:emergency-purge', async (event, siteId) => {
    // Sécurité (P0-2) : identité dérivée EXCLUSIVEMENT de la session serveur réelle,
    // jamais du paramètre client `currentUser` (falsifiable) -- même correctif et
    // même justification que db:purge ci-dessus.
    const secureUser = getSecureCurrentUser();
    // Suspendre temporairement le sync engine pour éviter des verrous SQLite concurrents (Database is locked)
    // NOTE : pause()/resume() n'arrête QUE syncTimer (upstream 30s-5min) — voir commentaire
    // détaillé équivalent dans db:purge ci-dessus. acquireGlobalSyncLock() ci-dessous couvre
    // TOUS les cycles périodiques (y compris isBulkUploading) ; les deux sont conservés,
    // complémentaires et non redondants (P1 audit agent-9, commit 58055e8).
    syncEngine.pause();
    // ─── LOG AVANT ACTION DESTRUCTRICE ──────────────────────────────────────
    log.info(`[MAINTENANCE] Initialisation de la réparation forcée (Emergency Purge) pour le site ID ${siteId} par l'utilisateur '${secureUser?.login}'.`);
    const repairStartTime = performance.now();
    // ────────────────────────────────────────────────────────────────────────
    let globalLockAcquired = false;
    try {
      const userId = secureUser?.id_user;
      if (!userId || !verifyUserRole(userId, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE'])) {
        throw new Error("Accès refusé. Privilèges administrateur requis pour la purge forcée.");
      }

      // Sécurité (cloisonnement §3) : cantonnement dérivé du rôle ACTIF de la session serveur
      // (secureUser, déjà obtenu via getSecureCurrentUser() plus haut), pas d'une re-requête
      // directe sur t_users.
      if (userId !== FAILSAFE_ROOT_ID) {
        if (secureUser && secureUser.role === 'ADMINISTRATEUR_SITE' && secureUser.site_id !== Number(siteId)) {
          throw new Error("Accès refusé. Vous ne pouvez pas purger les données d'un autre site.");
        }
      }

      // Verrou mutuel avec le SyncEngine (P1 audit agent-9) : refuse la réparation forcée si
      // une synchronisation/un transfert de masse est en cours — même garde que db:purge.
      if (!syncEngine.acquireGlobalSyncLock('PURGE_URGENCE')) {
        throw new Error("Une synchronisation ou un transfert vers le cloud est en cours. Veuillez patienter avant de lancer cette opération.");
      }
      globalLockAcquired = true;

      // Gestion du throttle et buffer de la progression FTS5/Purge d'urgence
      const PURGE_THROTTLE_MS = 200;
      let purgeLastSentAt = 0;
      let purgeBuffered = -1;
      const onPurgeFocus = () => {
        if (purgeBuffered >= 0 && !event.sender.isDestroyed()) {
          event.sender.send('db:purge-progress', purgeBuffered);
          purgeBuffered = -1;
        }
      };
      const win = BrowserWindow.fromWebContents(event.sender);
      if (win) {
        win.on('focus', onPurgeFocus);
      }

      try {
        const res = await queries.emergencyPurge(Number(siteId), (percent) => {
          purgeBuffered = percent;
          const now = Date.now();
          const focused = win ? (!win.isDestroyed() && win.isFocused()) : false;
          if (focused && (now - purgeLastSentAt) >= PURGE_THROTTLE_MS) {
            purgeLastSentAt = now;
            if (!event.sender.isDestroyed()) {
              event.sender.send('db:purge-progress', purgeBuffered);
            }
            purgeBuffered = -1;
          }
        });
        // ─── LOG APRÈS SUCCÈS ────────────────────────────────────────────────────
        const repairDuration = (performance.now() - repairStartTime).toFixed(2);
        log.info(`[MAINTENANCE] Réparation forcée terminée avec succès pour le site ID ${siteId} en ${repairDuration} ms.`);
        // ──────────────────────────────────────────────────────────────────────
        return res;
      } finally {
        if (win) {
          win.removeListener('focus', onPurgeFocus);
        }
        if (purgeBuffered >= 0 && !event.sender.isDestroyed()) {
          event.sender.send('db:purge-progress', purgeBuffered);
        }
      }
    } catch (e) {
      log.error(`[MAINTENANCE] ÉCHEC CRITIQUE de la réparation forcée pour le site ID ${siteId} :`, e);
      throw e;
    } finally {
      // Libération garantie du verrou global — uniquement si réellement acquis plus haut
      // (jamais si acquireGlobalSyncLock a refusé). Même garantie que sync:startBulk
      // (commit 58055e8) et db:purge ci-dessus.
      if (globalLockAcquired) {
        syncEngine.releaseGlobalSyncLock('PURGE_URGENCE');
      }
      // Reprise garantie du sync engine
      syncEngine.resume();
      log.info(`[MAINTENANCE] Réparation forcée exécutée, synchronisation réactivée pour le site ID ${siteId}.`);
    }
  });
  ipcMain.handle('db:getCardCount', async (_, siteId?: number) => {
    try {
      // Sécurité/cloisonnement (P1) : identité dérivée de la session serveur réelle
      // (getSecureCurrentUser()), même pattern que sync:getCloudCartesCount ci-dessus. Un
      // SUPER ADMIN peut passer un siteId explicite (lié à son site actif) ; tout autre rôle
      // est forcé sur son propre site_id, sans possibilité de le contourner via le paramètre
      // client. Si aucune session sécurisée n'est disponible, on retombe sur le comportement
      // historique (comptage global) pour ne pas casser l'appel existant côté renderer.
      const secureUser = getSecureCurrentUser();
      if (!secureUser) return queries.getLocalCardCount();
      const effectiveSiteId = secureUser.role === 'SUPER ADMIN'
        ? (siteId !== undefined && siteId !== null ? Number(siteId) : undefined)
        : secureUser.site_id;
      return queries.getLocalCardCount(effectiveSiteId);
    }
    catch (e) { log.error('IPC Error: db:getCardCount', e); throw e; }
  });

  // MAINTENANCE
  ipcMain.handle('maintenance:analyzeUploadedLogs', async () => {
    try {
      const result = await dialog.showOpenDialog({
        title: 'Sélectionner le fichier de logs',
        filters: [{ name: 'Fichiers Log', extensions: ['log', 'txt'] }],
        properties: ['openFile']
      });

      if (result.canceled || result.filePaths.length === 0) {
        return { success: false, error: 'canceled' };
      }

      const filePath = result.filePaths[0];
      const fs = require('fs');
      const content = fs.readFileSync(filePath, 'utf-8');
      
      const lines = content.split('\n');
      const errorLines = lines.filter((l: string) => l.toLowerCase().includes('error') || l.toLowerCase().includes('exception') || l.toLowerCase().includes('failed'));
      
      let problemDescription = "Aucune erreur majeure détectée.";
      let detailedExplanation = "Le journal ne contient pas de traces d'erreur explicites.";
      let prompt = "";

      if (errorLines.length > 0) {
        problemDescription = "Des erreurs ont été détectées dans les logs de diagnostic.";
        detailedExplanation = "Les lignes suivantes contiennent des mots-clés d'erreur (error, exception, failed) :\n\n" + errorLines.slice(-10).join('\n');
        
        prompt = `[CONSIGNE IMPÉRATIVE DE PRODUCTION]\n- URGENT : Voici les erreurs extraites des logs de diagnostic :\n${errorLines.slice(-20).join('\n')}\n- OBJECTIF : Diagnostiquer la cause racine et proposer un plan de correction.\n- PAS DE 'npm run build'. Utilise uniquement 'npx tsc --noEmit'.`;
      }

      return { success: true, problemDescription, detailedExplanation, prompt };
    } catch (e: any) {
      log.error('IPC Error: maintenance:analyzeUploadedLogs', e);
      return { success: false, error: e.message || String(e) };
    }
  });

  // MAINTENANCE
  ipcMain.handle('maintenance:clearAll', async (event) => {
    // Sécurité : identité dérivée exclusivement de la session serveur (non falsifiable via IPC).
    const secureUser = getSecureCurrentUser();
    const userLogin = secureUser?.login || getCurrentUserLogin() || 'SYSTEM_SUPERADMIN';
    try {
      const userId = secureUser?.id_user;
      if (!userId || !verifyUserRole(userId, ['SUPER ADMIN'])) {
        log.warn('[SECURITY] Accès refusé à maintenance:clearAll : session invalide ou rôle non autorisé.');
        throw new Error("Accès refusé. Rôle SUPER ADMIN requis pour effacer toutes les données.");
      }

      const db = getDatabase()!;
      const totalCountRow = db.prepare("SELECT COUNT(*) as count FROM t_cartes").get() as { count: number } | undefined;
      const totalCount = totalCountRow ? totalCountRow.count : 0;

      log.info(`[MAINTENANCE] Initialisation de maintenance:clearAll (effacement total de toutes les cartes) par l'utilisateur '${userLogin}'.`);
      const clearAllStart = performance.now();
      queries.clearDatabaseCartes(undefined);
      event.sender.send('maintenance-progress', 100);
      const clearAllDuration = (performance.now() - clearAllStart).toFixed(2);
      log.info(`[MAINTENANCE] maintenance:clearAll réussi. Toutes les cartes ont été effacées en ${clearAllDuration} ms.`);
      
      setImmediate(() => {
        logAudit(userLogin, 'SUPERADMIN_PURGE_CLOUD', {
          type_purge: 'all_local_sites',
          volume_donnees_supprimees: totalCount
        });
        logAudit(userLogin, 'SUPERADMIN_ACTION_CRITIQUE', {
          login: userLogin,
          action: 'purge_totale_locale',
          volume_total_purge: totalCount
        });
      });

      return { success: true };
    } catch (e) {
      log.error('[MAINTENANCE] ÉCHEC CRITIQUE de maintenance:clearAll :', e);
      throw e;
    }
  });
  ipcMain.handle('maintenance:clearDatabaseCartes', async (event, siteId) => {
    // Sécurité : identité dérivée exclusivement de la session serveur (non falsifiable via IPC).
    const secureUser = getSecureCurrentUser();
    const userLogin = secureUser?.login || getCurrentUserLogin() || 'SYSTEM_SUPERADMIN';
    try {
      const userId = secureUser?.id_user;
      if (!userId || !verifyUserRole(userId, ['SUPER ADMIN'])) {
        log.warn('[SECURITY] Accès refusé à maintenance:clearDatabaseCartes : session invalide ou rôle non autorisé.');
        throw new Error("Accès refusé. Rôle SUPER ADMIN requis.");
      }

      const db = getDatabase()!;
      const siteCountRow = db.prepare("SELECT COUNT(*) as count FROM t_cartes WHERE site_id = ?").get(siteId) as { count: number } | undefined;
      const siteCount = siteCountRow ? siteCountRow.count : 0;

      log.info(`[MAINTENANCE] Initialisation de maintenance:clearDatabaseCartes pour le site ID ${siteId} par l'utilisateur '${userLogin}'.`);
      const clearSiteStart = performance.now();
      queries.clearDatabaseCartes(siteId);
      event.sender.send('maintenance-progress', 100);
      const clearSiteDuration = (performance.now() - clearSiteStart).toFixed(2);
      log.info(`[MAINTENANCE] maintenance:clearDatabaseCartes réussi pour le site ID ${siteId} en ${clearSiteDuration} ms.`);
      
      setImmediate(() => {
        logAudit(userLogin, 'SUPERADMIN_PURGE_CLOUD', {
          type_purge: `local_site_${siteId}`,
          volume_donnees_supprimees: siteCount
        });
        logAudit(userLogin, 'SUPERADMIN_ACTION_CRITIQUE', {
          login: userLogin,
          action: `purge_locale_site_${siteId}`,
          volume_total_purge: siteCount
        });
      });

      return { success: true };
    } catch (e) {
      log.error(`[MAINTENANCE] ÉCHEC CRITIQUE de maintenance:clearDatabaseCartes pour le site ID ${siteId} :`, e);
      throw e;
    }
  });
  ipcMain.handle('maintenance:clearCloudCartes', async (event, siteId: number, confirmed: boolean) => {
    // Sécurité : identité dérivée exclusivement de la session serveur (non falsifiable via IPC).
    const secureUser = getSecureCurrentUser();
    const userLogin = secureUser?.login || getCurrentUserLogin() || 'ADMIN';
    // Verrou mutuel avec le SyncEngine (P1 audit agent-9, commit 58055e8) : acquireGlobalSyncLock()/
    // releaseGlobalSyncLock() existaient déjà (documentées pour protéger "les opérations
    // destructrices, ex: purge cloud") mais n'étaient appelées nulle part. Contrairement à
    // db:purge/db:emergency-purge, ce handler n'appelait auparavant AUCUN mécanisme de
    // protection (ni pause()/resume(), ni verrou) — la purge Supabase pouvait donc démarrer
    // pendant qu'un transfert de masse (Worker Thread upload-worker.js) écrivait encore sur
    // la même base SQLite locale.
    let globalLockAcquired = false;
    try {
      if (confirmed !== true) {
        throw new Error("Confirmation explicite requise pour purger les cartes sur le Cloud.");
      }
      const userId = secureUser?.id_user;
      if (!userId || !verifyUserRole(userId, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE'])) {
        log.warn('[SECURITY] Accès refusé à maintenance:clearCloudCartes : session invalide ou rôle non autorisé.');
        throw new Error("Accès refusé. Privilèges administrateur requis pour la purge Cloud.");
      }

      const db = getDatabase()!;
      // Sécurité (cloisonnement §3) : cantonnement dérivé du rôle ACTIF de la session serveur
      // (secureUser, déjà obtenu via getSecureCurrentUser() plus haut), pas d'une re-requête
      // directe sur t_users.
      if (userId !== FAILSAFE_ROOT_ID) {
        if (secureUser && secureUser.role === 'ADMINISTRATEUR_SITE' && secureUser.site_id !== Number(siteId)) {
          throw new Error("Accès refusé. Vous ne pouvez pas purger les données d'un autre site.");
        }
      }

      if (!siteId || isNaN(Number(siteId))) {
        throw new Error("siteId obligatoire et valide requis pour la purge Cloud.");
      }

      if (!syncEngine.acquireGlobalSyncLock('PURGE_CLOUD')) {
        throw new Error("Une synchronisation ou un transfert vers le cloud est en cours. Veuillez patienter avant de lancer cette opération.");
      }
      globalLockAcquired = true;

      // Comptage du nombre de cartes locales associées à ce site pour donner un volume estimatif à l'audit
      const localCountRow = db.prepare("SELECT COUNT(*) as count FROM t_cartes WHERE site_id = ?").get(siteId) as { count: number } | undefined;
      const localCount = localCountRow ? localCountRow.count : 0;

      // 1. Sauvegarde automatique locale asynchrone avant purge (pour libérer la boucle d'événements)
      const backupDir = getBackupDir();
      const backupPath = join(backupDir, `backup_pre_cloud_purge_${Date.now()}.db`);
      log.info(`[PURGE CLOUD] Sauvegarde de sécurité locale avant purge vers : ${backupPath}`);
      await new Promise<void>((resolve, reject) => {
        setImmediate(() => {
          try {
            db.backup(backupPath);
            log.info(`[PURGE CLOUD] Sauvegarde locale réussie.`);
            resolve();
          } catch (err) {
            log.error(`[PURGE CLOUD] Échec de la sauvegarde locale :`, err);
            reject(err);
          }
        });
      });

      logAudit(
        userLogin,
        'PURGE_CLOUD_SUPABASE_INIT',
        JSON.stringify({ site_id: siteId, estimated_local_count: localCount, backup_path: backupPath, confirmed })
      );

      log.info(`[PURGE CLOUD] Initialisation de la purge Supabase pour le site ID ${siteId} par l'utilisateur '${userLogin}'.`);
      const cloudPurgeStart = performance.now();
      const supabase = getSupabaseClient();
      if (!supabase) {
        log.error('[PURGE CLOUD] Client Supabase non disponible — purge annulée.');
        return { success: false };
      }
      console.info("[PURGE CLOUD] Tentative de suppression pour id_site :", siteId);
      
      let cloudTotal = localCount;
      try {
        const { count, error: countError } = await supabase
          .from('t_cartes')
          .select('*', { count: 'exact', head: true })
          .eq('id_site', siteId);
        if (!countError && count !== null) {
          cloudTotal = count;
        }
      } catch (e) {
        log.warn("[PURGE CLOUD] Erreur lors de l'estimation du total cloud, utilisation du compte local:", e);
      }

      let totalDeleted = 0;
      let keepDeleting = true;

      // Reprise automatique sur incident réseau transitoire (timeout, DNS, etc.) : une purge
      // de gros site représente des centaines d'appels réseau séquentiels sur plusieurs
      // minutes, et un seul incident ponctuel ne doit pas faire échouer toute l'opération
      // (l'admin devrait alors recliquer "purger" manuellement autant de fois que nécessaire).
      const PURGE_MAX_RETRIES = 3;
      const PURGE_RETRY_DELAY_MS = 1500;
      async function withNetworkRetry<T extends { error: any }>(op: () => PromiseLike<T>, label: string): Promise<T> {
        let lastResult: T;
        for (let attempt = 1; attempt <= PURGE_MAX_RETRIES; attempt++) {
          lastResult = await op();
          if (!lastResult.error) return lastResult;
          log.warn(`[PURGE CLOUD] ${label} — tentative ${attempt}/${PURGE_MAX_RETRIES} échouée : ${lastResult.error.message || lastResult.error}`);
          if (attempt < PURGE_MAX_RETRIES) {
            await new Promise(resolve => setTimeout(resolve, PURGE_RETRY_DELAY_MS));
          }
        }
        return lastResult!;
      }

      while (keepDeleting) {
        // Récupération par lots de 2000
        const { data, error: fetchError } = await withNetworkRetry(
          () => supabase.from('t_cartes').select('sync_id').eq('id_site', siteId).limit(2000),
          'FETCH des IDs'
        );

        if (fetchError) {
          log.error(`[PURGE CLOUD] ÉCHEC FETCH de la purge Supabase pour le site ${siteId} (détails complets):`, JSON.stringify(fetchError, null, 2));
          throw new Error(`Erreur lors de la récupération des IDs sur Supabase : [${fetchError.code || 'NO_CODE'}] ${fetchError.message}`);
        }

        if (!data || data.length === 0) {
          keepDeleting = false;
          if (!event.sender.isDestroyed()) {
             event.sender.send('db:purge-cloud-progress', 100);
          }
          break;
        }

        const ids = data.map(d => d.sync_id);

        // PostgREST limite la taille des URLs (~8KB). 2000 UUIDs = 74KB = Bad Request.
        // On découpe donc en sous-lots de 100 (3.7KB max) et on les lance en parallèle.
        const chunkSize = 100;
        const chunks = [];
        for (let i = 0; i < ids.length; i += chunkSize) {
          chunks.push(ids.slice(i, i + chunkSize));
        }

        // Exécution séquentielle des 20 requêtes de 100 pour ne pas saturer le thread principal et le réseau
        for (const chunk of chunks) {
          const { error: deleteError } = await withNetworkRetry(
            () => supabase.from('t_cartes').delete().in('sync_id', chunk),
            `DELETE lot de ${chunk.length}`
          );
          if (deleteError) {
            log.error(`[PURGE CLOUD] ÉCHEC DELETE par lot pour le site ${siteId} (détails complets):`, JSON.stringify(deleteError, null, 2));
            throw new Error(`Erreur lors de la suppression par lot sur Supabase : [${deleteError.code || 'NO_CODE'}] ${deleteError.message}`);
          }

          totalDeleted += chunk.length;
          const percent = cloudTotal > 0 ? Math.min(99, Math.round((totalDeleted / cloudTotal) * 100)) : 99;
          if (!event.sender.isDestroyed()) {
             event.sender.send('db:purge-cloud-progress', percent);
          }
          
          // Respiration CPU obligatoire (10ms) pour libérer l'Event Loop et éviter le "Freeze" de la UI
          await new Promise(resolve => setTimeout(resolve, 10));
        }

        log.info(`[PURGE CLOUD] Lot de ${ids.length} cartes supprimé. Total cumulé : ${totalDeleted}`);
        
        // Deuxième respiration après chaque lot de 2000
        await new Promise(resolve => setTimeout(resolve, 50));
      }

      log.info('[PURGE CLOUD] SUCCÈS');

      const runResult = db.prepare(`
        UPDATE t_cartes 
        SET is_dirty = 1, synced_at = NULL 
        WHERE site_id = ?
      `).run(siteId);
      log.info(`[PURGE CLOUD] Statut de synchronisation réinitialisé en local pour le site ${siteId}. Lignes impactées : ${runResult.changes}`);

      const cloudPurgeDuration = (performance.now() - cloudPurgeStart).toFixed(2);
      log.info(`[PURGE CLOUD] Purge Supabase réussie pour le site ID ${siteId} en ${cloudPurgeDuration} ms.`);
      
      logAudit(
        userLogin,
        'PURGE_CLOUD_SUPABASE_SUCCESS',
        JSON.stringify({ site_id: siteId, local_synced_reset: runResult.changes, duration_ms: parseFloat(cloudPurgeDuration) })
      );
      return { success: true, count: runResult.changes };
    } catch (e: any) {
      log.error(`[PURGE CLOUD] ÉCHEC CRITIQUE de la purge Supabase pour le site ID ${siteId} :`, e);
      logAudit(
        userLogin,
        'PURGE_CLOUD_SUPABASE_FAILURE',
        JSON.stringify({ site_id: siteId, error: e.message || String(e) })
      );
      throw e;
    } finally {
      // Libération garantie du verrou global — uniquement si réellement acquis plus haut
      // (jamais si acquireGlobalSyncLock a refusé). Même garantie que sync:startBulk
      // (commit 58055e8) et db:purge/db:emergency-purge ci-dessus. Ce handler n'avait
      // auparavant aucun bloc finally : ajouté ici spécifiquement pour cette libération.
      if (globalLockAcquired) {
        syncEngine.releaseGlobalSyncLock('PURGE_CLOUD');
      }
    }
  });

  // Sécurité : l'identité utilisée pour lire/écrire cette préférence DOIT provenir
  // de la session serveur réelle (getSecureCurrentUser), jamais d'un paramètre
  // client `login` — un appel IPC forgé aurait pu lire/modifier la préférence
  // d'auto-récupération d'un autre utilisateur. Même pattern que
  // auth:updateSelfProfile. Clé dérivée d'id_user (identifiant stable), pas du
  // login (modifiable depuis ProfilePage) — cf. migration V65 de schema.ts.
  ipcMain.handle('sync:getAutoDownstream', async () => {
    try {
      const secureUser = getSecureCurrentUser();
      if (!secureUser) return false;
      const db = getDatabase();
      if (!db) return false;
      // Même résolution que le login (auto-downstream-preference.ts) : défaut par rôle ACTIF
      // si la clé est absente, valeur explicite respectée sinon.
      return readAutoDownstreamPreference(db, secureUser.id_user, secureUser.role);
    } catch (e) {
      log.warn('Erreur getAutoDownstream:', e);
      return false;
    }
  });

  // P1-2 (2026-11-24) : alertes « double délivrance » non acquittées de ce poste (t_logs local
  // ALERTE_DOUBLE_DELIVRANCE, cf. src/main/sync/double-delivery-alert.ts). Portée dérivée de la
  // session serveur (rôle actif, site — CLAUDE.md §3), aucun paramètre d'identité client. Rôle
  // actif hors DOUBLE_DELIVERY_ROLES -> liste vide (P2-3, audit 2026-11-24).
  ipcMain.handle('sync:getDoubleDeliveryAlerts', async () => {
    try {
      const scope = resolveDoubleDeliveryScope(getSecureCurrentUser());
      const db = getDatabase();
      if (!scope || !db) return [];
      return listPendingDoubleDeliveryAlerts(db, scope);
    } catch (e) {
      log.warn('Erreur getDoubleDeliveryAlerts:', e);
      return [];
    }
  });

  // P2-3 (audit 2026-11-24) : acquittement = écriture -> double contrôle. (1) Rôle ACTIF de la
  // session parmi les rôles qui délivrent (resolveDoubleDeliveryScope -> null sinon). (2) Même
  // garde que cartes:delivrer : verifyUserRole (compte actif en base, rôle réellement accordé,
  // ROOT Failsafe couvert) — un compte désactivé depuis l'ouverture de session ne peut plus acquitter.
  ipcMain.handle('sync:acknowledgeDoubleDeliveryAlert', async (_, idLog: number) => {
    try {
      const secureUser = getSecureCurrentUser();
      const scope = resolveDoubleDeliveryScope(secureUser);
      const db = getDatabase();
      if (!secureUser || !scope || !db) return { success: false };
      if (!verifyUserRole(secureUser.id_user, [...DOUBLE_DELIVERY_ROLES])) {
        log.warn('[SECURITY] Acces refuse a sync:acknowledgeDoubleDeliveryAlert : role non autorise.');
        return { success: false };
      }
      // ROOT Failsafe (id 999999) absent de t_users : id_user neutralisé (FK t_logs.id_user).
      const actorId = secureUser.id_user === FAILSAFE_ROOT_ID ? null : (secureUser.id_user ?? null);
      const ok = acknowledgeDoubleDeliveryAlert(db, Number(idLog), scope, { id_user: actorId, login: secureUser.login });
      return { success: ok };
    } catch (e) {
      log.warn('Erreur acknowledgeDoubleDeliveryAlert:', e);
      return { success: false };
    }
  });

  ipcMain.handle('sync:setAutoDownstream', async (_, enabled: boolean) => {
    try {
      const secureUser = getSecureCurrentUser();
      if (!secureUser) return { success: false };
      const db = getDatabase();
      if (!db) return { success: false };
      db.prepare("INSERT OR REPLACE INTO t_config (key, value, updated_at) VALUES (?, ?, datetime('now'))").run(`auto_downstream_${secureUser.id_user}`, enabled ? 'true' : 'false');

      if (enabled) {
        if (secureUser.site_id) {
          syncEngine.startAutoDownstreamTimer(secureUser.site_id);
        }
      } else {
        syncEngine.stopAutoDownstreamTimer();
      }
      return { success: true };
    } catch (e) {
      log.warn('Erreur setAutoDownstream:', e);
      return { success: false };
    }
  });

  // Sécurité : même pattern que sync:getAutoDownstream/setAutoDownstream ci-dessus —
  // identité dérivée de getSecureCurrentUser(), jamais d'un paramètre client. Clé
  // dérivée d'id_user, cohérente avec `auto_downstream_<id_user>`.
  //
  // Contrôle l'envoi automatique des CARTES (t_cartes) uniquement vers Supabase — voir
  // SyncEngine.setCardsAutoUpstreamEnabled() / outbox.service.ts (gating dans
  // processOutboxPending). N'affecte JAMAIS t_sites/t_centres/t_postes/t_users/t_logs,
  // qui continuent de s'envoyer automatiquement sans condition.
  //
  // Défaut par rôle si aucune ligne n'existe encore en base : `false` (désactivé)
  // UNIQUEMENT pour ADMINISTRATEUR_SITE (réalise les imports massifs — l'écran
  // Importation affichera un rappel UI de désactiver ce toggle avant un import), `true`
  // (activé) pour tout autre rôle. Utilise le rôle ACTIF de la session
  // (getSecureCurrentUser().role), pas le rôle de connexion — reflète tout changement
  // de rôle actif via auth:setActiveRole.
  ipcMain.handle('sync:getAutoUpstream', async () => {
    try {
      const secureUser = getSecureCurrentUser();
      if (!secureUser) return false;
      const db = getDatabase();
      if (!db) return false;
      const row = db.prepare("SELECT value FROM t_config WHERE key = ?").get(`auto_upstream_${secureUser.id_user}`) as { value: string } | undefined;
      return row ? row.value === 'true' : (secureUser.role !== 'ADMINISTRATEUR_SITE');
    } catch (e) {
      log.warn('Erreur getAutoUpstream:', e);
      return false;
    }
  });

  ipcMain.handle('sync:setAutoUpstream', async (_, enabled: boolean) => {
    try {
      const secureUser = getSecureCurrentUser();
      if (!secureUser) return { success: false };
      const db = getDatabase();
      if (!db) return { success: false };
      db.prepare("INSERT OR REPLACE INTO t_config (key, value, updated_at) VALUES (?, ?, datetime('now'))").run(`auto_upstream_${secureUser.id_user}`, enabled ? 'true' : 'false');

      syncEngine.setCardsAutoUpstreamEnabled(enabled);
      return { success: true };
    } catch (e) {
      log.warn('Erreur setAutoUpstream:', e);
      return { success: false };
    }
  });

  // Décompte dédié aux cartes (t_cartes) PENDING dans t_outbox — alimente le badge du
  // bouton "Envoyer les corrections" (UI, hors périmètre ici). Distinct de
  // sync:getStatus().outboxCount, qui compte TOUTES les tables confondues (t_sites,
  // t_centres, t_users, t_logs inclus) et n'est donc pas adapté à ce badge spécifique.
  ipcMain.handle('sync:getCardsOutboxPendingCount', async () => {
    try {
      const secureUser = getSecureCurrentUser();
      if (!secureUser) return 0;
      return getOutboxPendingCount('t_cartes');
    } catch (e) {
      log.warn('Erreur getCardsOutboxPendingCount:', e);
      return 0;
    }
  });

  // Décompte "actionnable" (PENDING + ERROR) dédié aux cartes — alimente la visibilité du
  // bouton manuel de synchro upstream quand l'Envoi Automatique est actif : contrairement à
  // sync:getCardsOutboxPendingCount ci-dessus, ce compteur inclut aussi les entrées en ERROR
  // (échec réel d'auto-envoi après épuisement des tentatives), afin que le bouton réapparaisse
  // dans ce cas précis. Cf. getOutboxActionableCount (outbox.service.ts) et
  // usePushButtonVisibility.ts (UI, hors périmètre ici).
  ipcMain.handle('sync:getCardsOutboxActionableCount', async () => {
    try {
      const secureUser = getSecureCurrentUser();
      if (!secureUser) return 0;
      return getOutboxActionableCount('t_cartes');
    } catch (e) {
      log.warn('Erreur getCardsOutboxActionableCount:', e);
      return 0;
    }
  });

  ipcMain.handle('sync:getCloudCartesCount', async (_, siteId: number) => {
    try {
      const secureUser = getSecureCurrentUser();
      if (!secureUser) return -1;
      siteId = secureUser.role === 'SUPER ADMIN' ? Number(siteId) : secureUser.site_id;
      if (!siteId || isNaN(Number(siteId))) return -1;

      const db = getDatabase();
      let watermark = '1970-01-01T00:00:00Z';
      let lastSyncId = '00000000-0000-0000-0000-000000000000';

      if (db) {
        // ── Repère d'affichage "vrai point atteint" (last_downstream_sync_true[_id]) ──
        // Contrairement au curseur de sécurité 'last_downstream_sync'/'_id' (reculé de
        // 2 min après chaque pull réussi pour protéger le PROCHAIN vrai pull d'un
        // décalage d'horloge — voir downstream.ts), ce couple de clés reflète la
        // position EXACTE non tamponnée où le dernier pull s'est arrêté. L'utiliser ici
        // évite de recompter comme "à télécharger" des cartes déjà rapatriées à
        // l'instant (bug historique : le compteur ne redescendait jamais à 0).
        const trueRow = db.prepare("SELECT value FROM t_config WHERE key = 'last_downstream_sync_true'").get() as { value: string } | undefined;
        const trueIdRow = db.prepare("SELECT value FROM t_config WHERE key = 'last_downstream_sync_true_id'").get() as { value: string } | undefined;

        if (trueRow && trueRow.value) {
          watermark = trueRow.value;
        } else {
          // Compat rétroactive : aucun pull n'a encore écrit le repère "true" sur ce
          // poste (première exécution après mise à jour, ou site jamais synchronisé).
          // Retombe sur le curseur de sécurité existant — au pire un léger sur-comptage
          // transitoire, résolu dès le prochain pull réel qui alimentera les clés "true".
          const configRow = db.prepare("SELECT value FROM t_config WHERE key = 'last_downstream_sync'").get() as { value: string } | undefined;
          if (configRow && configRow.value) watermark = configRow.value;
        }

        if (trueIdRow && trueIdRow.value) {
          lastSyncId = trueIdRow.value;
        } else {
          const configRowId = db.prepare("SELECT value FROM t_config WHERE key = 'last_downstream_sync_id'").get() as { value: string } | undefined;
          if (configRowId && configRowId.value) lastSyncId = configRowId.value;
        }
      }

      const supabase = getSupabaseClient();
      if (!supabase) return -1;
      const { count, error } = await supabase
        .from('t_cartes')
        .select('*', { count: 'exact', head: true })
        .or(`updated_at.gt.${watermark},and(updated_at.eq.${watermark},sync_id.gt.${lastSyncId})`)
        .eq('id_site', siteId);

      if (error) {
        log.warn(`[SYNC] Erreur réseau ou Supabase pour le count du site ${siteId}:`, error.message);
        return -1;
      }
      return count !== null ? count : 0;
    } catch (err) {
      log.warn(`[SYNC] Exception réseau lors du count du site ${siteId}:`, err);
      return -1;
    }
  });

  ipcMain.handle('sync:getTotalCloudCartesCount', async (_, siteId: number) => {
    try {
      const supabase = getSupabaseClient();
      if (!supabase) return -1;
      const { count, error } = await supabase
        .from('t_cartes')
        .select('*', { count: 'exact', head: true })
        .eq('id_site', siteId);

      if (error) {
        log.warn(`[SYNC] Erreur réseau ou Supabase pour le total count du site ${siteId}:`, error.message);
        return -1;
      }
      return count !== null ? count : 0;
    } catch (err) {
      log.warn(`[SYNC] Exception réseau lors du total count du site ${siteId}:`, err);
      return -1;
    }
  });
  ipcMain.handle('maintenance:fullReset', async (event) => {
    // Sécurité : identité dérivée exclusivement de la session serveur (non falsifiable via IPC).
    const secureUser = getSecureCurrentUser();
    const userLogin = secureUser?.login || getCurrentUserLogin() || 'SYSTEM_SUPERADMIN';
    try {
      const userId = secureUser?.id_user;
      if (!userId || !verifyUserRole(userId, ['SUPER ADMIN'])) {
        log.warn('[SECURITY] Accès refusé à maintenance:fullReset : session invalide ou rôle non autorisé.');
        throw new Error("Accès refusé. Rôle SUPER ADMIN requis pour la réinitialisation totale.");
      }

      const db = getDatabase()!;
      const sqliteVersionRow = db.prepare("select sqlite_version() as version").get() as { version: string } | undefined;
      const sqliteVersion = sqliteVersionRow ? sqliteVersionRow.version : '3.x';

      log.info(`[MAINTENANCE] Initialisation de maintenance:fullReset (réinitialisation système totale) par l'utilisateur '${userLogin}'.`);
      const fullResetStart = performance.now();
      const res = queries.fullSystemReset();
      event.sender.send('maintenance-progress', 100);
      const fullResetDuration = (performance.now() - fullResetStart).toFixed(2);
      log.info(`[MAINTENANCE] maintenance:fullReset réussi en ${fullResetDuration} ms. Système complètement réinitialisé.`);
      
      setImmediate(() => {
        // Log de maintenance DB
        logAudit(userLogin, 'SUPERADMIN_DB_MAINTENANCE', {
          type_operation: 'full_system_reset',
          sqlite_version: sqliteVersion
        });
        
        // Log de purge critique
        logAudit(userLogin, 'SUPERADMIN_PURGE_CLOUD', {
          type_purge: 'full_system_reset',
          volume_donnees_supprimees: 999999 // Valeur conventionnelle symbolisant un reset total
        });
        
        logAudit(userLogin, 'SUPERADMIN_ACTION_CRITIQUE', {
          login: userLogin,
          action: 'full_system_reset',
          volume_total_purge: 999999
        });
      });

      return res;
    } catch (e) {
      log.error('[MAINTENANCE] ÉCHEC CRITIQUE de maintenance:fullReset :', e);
      throw e;
    }
  });

  ipcMain.handle('maintenance:getLogs', async (_, limit = 50, offset = 0, searchTerm = '', filterLevel = 'ALL') => {
    try {
      const db = getDatabase();
      if (!db) throw new Error("Base de données indisponible");

      let queryLogs = `
        SELECT id_log AS id, id_user, login_user, action, detail AS details, date_heure AS timestamp, site_id 
        FROM t_logs 
        WHERE 1=1
      `;
      let queryCount = `SELECT COUNT(*) AS total FROM t_logs WHERE 1=1`;
      const params: any[] = [];

      if (filterLevel === 'ERROR') {
        const errCond = ` AND (UPPER(action) LIKE '%ERROR%' OR UPPER(action) LIKE '%ECHEC%' OR UPPER(action) LIKE '%FAILURE%' OR UPPER(detail) LIKE '%ERROR%')`;
        queryLogs += errCond;
        queryCount += errCond;
      } else if (filterLevel === 'WARN') {
        const warnCond = ` AND (UPPER(action) LIKE '%WARN%' OR UPPER(action) LIKE '%ALERT%' OR UPPER(detail) LIKE '%WARN%')`;
        queryLogs += warnCond;
        queryCount += warnCond;
      }

      if (searchTerm.trim() !== '') {
        const term = `%${searchTerm.toLowerCase()}%`;
        const searchCond = ` AND (LOWER(action) LIKE ? OR LOWER(detail) LIKE ? OR LOWER(login_user) LIKE ?)`;
        queryLogs += searchCond;
        queryCount += searchCond;
        params.push(term, term, term);
      }

      queryLogs += ` ORDER BY date_heure DESC LIMIT ? OFFSET ?`;
      const rows = db.prepare(queryLogs).all(...params, limit, offset);
      const totalRow = db.prepare(queryCount).get(...params) as { total: number };
      return { logs: rows, total: totalRow.total };
    } catch (e: any) {
      log.error('IPC Error: maintenance:getLogs', e);
      throw e;
    }
  });

  ipcMain.handle('maintenance:clearLogs', async (_, password, currentUser) => {
    const userLogin = currentUser?.login || getCurrentUserLogin();
    try {
      // Sécurité (P1-3) : garde de rôle EN PLUS de la vérification par mot de passe
      // ci-dessous (ne remplace pas cette dernière). Avant ce correctif, connaître SON
      // PROPRE mot de passe suffisait à purger t_logs pour n'importe quel compte
      // authentifié — la page /maintenance est pourtant réservée au SUPER ADMIN côté UI.
      const secureUser = getSecureCurrentUser();
      if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN'])) {
        throw new Error("Accès refusé. Seul le SUPER ADMIN peut purger les logs système.");
      }
      if (!userLogin) {
        throw new Error("Utilisateur non connecté.");
      }
      const db = getDatabase();
      if (!db) throw new Error("Base de données indisponible");

      const isValid = queries.verifyUserPassword(userLogin, password);
      if (!isValid) {
        throw new Error("Mot de passe incorrect.");
      }

      db.prepare('DELETE FROM t_logs').run();

      logAudit(userLogin, 'MAINTENANCE_LOGS_PURGE', `Purge locale des logs système effectuée par ${userLogin}.`);
      return { success: true };
    } catch (e: any) {
      log.error('IPC Error: maintenance:clearLogs', e);
      throw e;
    }
  });

  ipcMain.handle('maintenance:exportLogs', async () => {
    const userLogin = getCurrentUserLogin() || 'SYSTEM';
    try {
      const db = getDatabase();
      if (!db) throw new Error("Base de données indisponible");

      const rows = db.prepare(`
        SELECT id_log AS id, id_user, login_user, action, detail AS details, date_heure AS timestamp, site_id 
        FROM t_logs 
        ORDER BY date_heure DESC
      `).all() as any[];

      const result = await dialog.showSaveDialog({
        title: 'Exporter les logs de diagnostic',
        defaultPath: join(app.getPath('desktop'), `diagnostic_logs_${Date.now()}.txt`),
        filters: [{ name: 'Fichiers Texte', extensions: ['txt'] }]
      });

      if (!result.canceled && result.filePath) {
        const content = rows.map(r => `[${r.timestamp}] [${r.action}] (${r.login_user || 'system'}): ${r.details || ''}`).join('\r\n');
        const { writeFileSync } = require('fs');
        writeFileSync(result.filePath, content, 'utf-8');
        logAudit(userLogin, 'MAINTENANCE_LOGS_EXPORT', `Logs de diagnostic exportés vers ${result.filePath}`);
        return { success: true, filePath: result.filePath };
      }
      return { success: false, canceled: true };
    } catch (e: any) {
      log.error('IPC Error: maintenance:exportLogs', e);
      return { success: false, error: e.message || String(e) };
    }
  });

  ipcMain.handle('sync:getStatus', () => {
    const db = getDatabase();
    let queueCount = 0;
    let outboxCount = 0;
    let outboxErrorCount = 0;
    let errors: any[] = [];

    if (db) {
      try {
        const row = db.prepare("SELECT COUNT(*) as count FROM t_sync_queue WHERE synced = 0").get() as { count: number } | undefined;
        queueCount = row ? row.count : 0;
      } catch (e) {
        log.error('sync:getStatus - queueCount error:', e);
      }

      try {
        const row = db.prepare("SELECT COUNT(*) as count FROM t_outbox WHERE status = 'PENDING'").get() as { count: number } | undefined;
        outboxCount = row ? row.count : 0;
      } catch (e) {
        log.error('sync:getStatus - outboxCount error:', e);
      }

      try {
        // t_outbox est une file locale au poste (jamais de mélange multi-site) : pas
        // de filtre site_id, cohérent avec outboxCount ci-dessus.
        const row = db.prepare("SELECT COUNT(*) as count FROM t_outbox WHERE status = 'ERROR'").get() as { count: number } | undefined;
        outboxErrorCount = row ? row.count : 0;
      } catch (e) {
        log.error('sync:getStatus - outboxErrorCount error:', e);
      }

      try {
        // Cloisonnement site (CLAUDE.md §3) : le tableau "Dernières anomalies détectées"
        // ne doit exposer que les logs du site de l'utilisateur connecté. Le site est
        // dérivé de la session serveur réelle (getSecureCurrentUser), jamais d'un
        // paramètre client falsifiable — même pattern que sync:pullSiteCards /
        // sync:pullAgents. SUPER ADMIN conserve la vue de supervision globale existante
        // (seul autre rôle autorisé sur cette route). Session invalide => tableau vide,
        // on reste défensif plutôt que de planter.
        const secureUser = getSecureCurrentUser();
        if (secureUser && secureUser.role !== 'SUPER ADMIN') {
          errors = db.prepare(`
            SELECT id_log AS id, action, detail AS details, date_heure AS timestamp
            FROM (
              SELECT * FROM t_logs WHERE site_id = ? ORDER BY id_log DESC LIMIT 500
            )
            WHERE action LIKE '%ERROR%' OR action LIKE '%ECHEC%' OR action LIKE '%FAILURE%'
               OR action LIKE '%WARN%' OR action LIKE '%LIMIT%'
            LIMIT 5
          `).all(secureUser.site_id);
        } else if (secureUser) {
          errors = db.prepare(`
            SELECT id_log AS id, action, detail AS details, date_heure AS timestamp
            FROM (
              SELECT * FROM t_logs ORDER BY id_log DESC LIMIT 500
            )
            WHERE action LIKE '%ERROR%' OR action LIKE '%ECHEC%' OR action LIKE '%FAILURE%'
               OR action LIKE '%WARN%' OR action LIKE '%LIMIT%'
            LIMIT 5
          `).all();
        }
        log.info('[SYNC] getStatus corrigé');
      } catch (e) {
        log.error('sync:getStatus - logs error:', e);
      }
    }
    
    let lastSync = 'Jamais';
    if (db) {
      const row = db.prepare("SELECT value FROM t_config WHERE key = 'last_downstream_sync'").get() as { value: string } | undefined;
      if (row && row.value) lastSync = row.value;
    }

    return {
      state: networkMonitor.getState(),
      lastSync,
      queueCount,
      outboxCount,
      outboxErrorCount,
      // Envois reportés faute d'alignement site/centre sur le cloud (sous-ensemble de outboxCount).
      outboxMisalignedCount: getOutboxMisalignedCount(),
      errors
    };
  });
  ipcMain.handle('sync:forcePing', async () => {
    try {
      const state = await networkMonitor.forcePing();
      return { success: true, state };
    } catch (e) {
      log.error('Erreur forcePing:', e);
      return { success: false, state: 'OFFLINE' };
    }
  });

  // Garde anti-rafale : un sync:force accepté bloque les suivants pendant 3 s.
  // Placée AVANT l'audit : un appel refusé ne lance aucun cycle et n'écrit aucune ligne d'audit.
  let lastForceSyncAcceptedAt = 0;
  const FORCE_SYNC_MIN_INTERVAL_MS = 3000;

  // `currentUser` reste dans la signature (le preload l'envoie encore) mais n'est plus utilisé
  // pour l'identité : seule la session serveur fait foi (CLAUDE.md §3).
  ipcMain.handle('sync:force', async (_, _currentUser) => {
    // Session obligatoire, vérifiée AVANT la garde anti-rafale : un appel sans session
    // ne consomme pas la fenêtre de 3 s, ne lance aucun cycle et n'écrit aucun audit.
    const secureUser = getSecureCurrentUser();
    if (!secureUser) {
      log.warn('[SECURITY] Accès refusé à sync:force : session invalide.');
      return { success: false, message: 'Session invalide. Veuillez vous reconnecter.' };
    }

    const now = Date.now();
    if (now - lastForceSyncAcceptedAt < FORCE_SYNC_MIN_INTERVAL_MS) {
      log.warn('[sync:force] Refusé : synchronisation manuelle déjà demandée il y a moins de 3 secondes.');
      return { success: false, message: 'Synchronisation déjà demandée il y a moins de 3 secondes. Veuillez patienter.' };
    }
    lastForceSyncAcceptedAt = now;

    const userLogin: string = secureUser.login || 'SYSTEM';

    setImmediate(() => {
      logAudit(
        userLogin,
        'SUPERADMIN_FORCE_SYNC',
        { direction_synchro: 'bidirectional', statut_resultat: 'running' }
      );
    });

    try {
      const res = await syncEngine.forceSync();
      setImmediate(() => {
        logAudit(
          userLogin,
          'SUPERADMIN_FORCE_SYNC',
          { direction_synchro: 'bidirectional', statut_resultat: 'success' }
        );
      });
      return res;
    } catch (e: any) {
      setImmediate(() => {
        logAudit(
          userLogin,
          'SUPERADMIN_FORCE_SYNC',
          { direction_synchro: 'bidirectional', statut_resultat: `failure: ${e.message || String(e)}` }
        );
      });
      throw e;
    }
  });

  ipcMain.handle('sync:startBulk', async (_, siteId: number, allowProbable: boolean = false, allowInvalid: boolean = false, allowMissing: boolean = false, onlyModified: boolean = false, currentUser?: any) => {
    const userLogin = currentUser?.login || getCurrentUserLogin() || 'ADMIN';

    // ── Contrôle d'accès serveur (correctif audit pré-release) ───────────────────────
    // Aucune garde de rôle n'existait dans ce handler : tout appelant IPC pouvait lancer
    // un transfert de masse vers Supabase pour un site. L'identité provient exclusivement de
    // getSecureCurrentUser() (session serveur), jamais du paramètre client `currentUser`.
    // Liste autorisée = rôles câblés côté renderer sur un bouton d'envoi : useForceSyncActions
    // (AgentVerification, AgentSaisie, Inventaire, Apurement, AgentQualite, dashboard/SiteAdminView),
    // AdminCentreLayout et VerificationSearchPage. verifyUserRole() contrôle aussi statut_actif
    // et les rôles secondaires (t_user_roles), comme les autres handlers du fichier.
    // Placé AVANT beginBulkUpload() : un refus n'acquiert aucun verrou, donc n'a rien à libérer
    // (le finally ci-dessous ne couvre que le chemin après acquisition). Aucun await ici.
    const accessUser = getSecureCurrentUser();
    if (!accessUser || !verifyUserRole(accessUser.id_user, [
      'SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE',
      'OPERATEUR_VERIFICATION', 'OPERATEUR_SAISIE', 'OPERATEUR_INVENTAIRE',
      'OPERATEUR_LOGISTIQUE', 'OPERATEUR_APUREMENT', 'OPERATEUR_QUALITE'
    ])) {
      log.warn(`[SECURITY] sync:startBulk refusé pour le site ${siteId} : session absente ou rôle non autorisé (login=${accessUser?.login ?? 'inconnu'}).`);
      return {
        success: false,
        uploadedCount: 0,
        message: 'Accès refusé. Votre rôle ne permet pas de lancer une synchronisation de masse.',
        strictCount: 0,
        probableCount: 0,
        invalidCount: 0
      };
    }

    // ── Verrou anti-concurrence ──────────────────────────────────────────────
    // Symétrique à sync:pullSiteCards : runBulkUpload ouvre lui aussi un Worker Thread
    // avec sa propre connexion SQLite indépendante (upload-worker.js). Si le SyncEngine
    // a déjà un cycle en cours (upstream 30s ou downstream automatique 2h), on refuse
    // l'envoi manuel pour éviter deux workers concurrents sur le même fichier → database is locked.
    if (syncEngine.isCurrentlySyncing()) {
      log.warn(`[sync:startBulk] Refusé : une synchronisation est déjà en cours pour le site ${siteId}.`);
      return {
        success: false,
        uploadedCount: 0,
        message: 'Une synchronisation est déjà en cours. Veuillez patienter.',
        strictCount: 0,
        probableCount: 0,
        invalidCount: 0
      };
    }

    // ── Verrou mutuel avec les opérations destructrices (purges) ─────────────
    // Complète le check isCurrentlySyncing() ci-dessus : celui-ci ne couvre que isSyncing/
    // isDownstreamRunning/isBulkUploading, jamais globalSyncLocked. Ce verrou global est posé
    // par db:purge/db:emergency-purge/maintenance:clearCloudCartes (handlers.ts) pendant
    // toute la durée d'une purge — sans ce contrôle ici, un transfert de masse manuel pouvait
    // démarrer alors qu'une purge locale/Cloud est en train d'effacer/reconstruire la même
    // base SQLite (P1 audit agent-9, suite du commit 58055e8). isGlobalSyncLocked() est
    // l'accesseur public déjà exposé par SyncEngine (sync-engine.ts) à cet effet — aucun
    // nouvel accesseur nécessaire.
    if (syncEngine.isGlobalSyncLocked()) {
      log.warn(`[sync:startBulk] Refusé : une opération de purge est en cours pour le site ${siteId}.`);
      return {
        success: false,
        uploadedCount: 0,
        message: 'Une purge de la base de données est en cours. Veuillez patienter avant de lancer cette opération.',
        strictCount: 0,
        probableCount: 0,
        invalidCount: 0
      };
    }

    // ── Verrou mutuel avec les cycles périodiques ─────────────────────────────
    // Pose isBulkUploading pour TOUTE la durée réelle du transfert (runBulkUpload ET le
    // vidage forcé de t_outbox qui suit, jusqu'au bloc finally ci-dessous) — pas seulement
    // au démarrage. Sans ce verrou, isCurrentlySyncing() ci-dessus ne capturait qu'un
    // instantané au tout début de ce handler : un cycle périodique (upstream 30s-5min,
    // downstream 2h, cycle court cartes ~75s, cycle comptes/rôles 3 min) pouvait démarrer
    // EN PARALLÈLE quelques instants plus tard et tourner concurremment avec ce transfert
    // manuel, l'affamant sur les verrous SQLite/_isProcessing (outbox.service.ts) sans
    // jamais lui laisser émettre sa propre progression 'sync:bulk-progress' — modale
    // "Transfert de masse... 0%" figée pendant que la synchro avançait réellement, juste
    // par le chemin du cycle périodique concurrent (bug confirmé par agent-14-debugger).
    // beginBulkUpload() ne peut échouer ici (aucun `await` entre le check ci-dessus et cet
    // appel, donc pas de fenêtre de course sur le thread JS unique du process main) — le
    // contrôle du retour reste défensif, même style que sync:forceFullPull/
    // beginManualDownstream juste au-dessus dans ce fichier.
    if (!syncEngine.beginBulkUpload()) {
      log.warn(`[sync:startBulk] Refusé : un transfert de masse est déjà en cours pour le site ${siteId} (course évitée).`);
      return {
        success: false,
        uploadedCount: 0,
        message: 'Une synchronisation est déjà en cours. Veuillez patienter.',
        strictCount: 0,
        probableCount: 0,
        invalidCount: 0
      };
    }

    try {
      const secureUser = getSecureCurrentUser();
      if (!secureUser) throw new Error("Session invalide.");
      siteId = secureUser.role === 'SUPER ADMIN' ? Number(siteId) : secureUser.site_id;

      logAudit(
        userLogin,
        'MASS_UPLOAD_INIT',
        JSON.stringify({ site_id: siteId, allowProbable, allowInvalid })
      );

      const db = getDatabase()!;

      let uploadResult: { success: boolean; uploadedCount: number; message: string; cancelled?: boolean; refused?: boolean };
      try {
        const centreId = secureUser?.role === 'ADMIN_CENTRE' && secureUser?.centre_id ? secureUser.centre_id : null;
        uploadResult = await runBulkUpload(Number(siteId), allowProbable, allowInvalid, allowMissing, onlyModified, centreId, (progress: number) => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            log.info(`[PROGRESSION BULK UPLOAD] Site ID ${siteId} : ${progress}% envoyes vers Supabase.`);
            mainWindow.webContents.send('sync:bulk-progress', progress);
          }
        }, secureUser?.login || 'system');
      } finally {
        // Nettoyage : aucun ecouteur focus attache a ce handler
      }

      // Envoi refusé par la garde d'alignement (avant tout envoi) : on rend la main aussitôt, sans le
      // ping réseau ni le vidage forcé de t_outbox ci-dessous (audit agent-13 2026-10-31, P2-1 : ~5 s de
      // blocage inutile). Le vidage de t_outbox repart de toute façon par les cycles périodiques, qui
      // portent eux-mêmes la garde d'alignement.
      // Idem après une annulation de l'agent (audit agent-13, 2e passe : ~5 s d'écran bloqué après le clic).
      if (uploadResult.refused || uploadResult.cancelled) {
        logAudit(userLogin, 'MASS_UPLOAD_FAILURE', JSON.stringify({ site_id: siteId, error: uploadResult.message }));
        return {
          success: false, uploadedCount: 0, message: uploadResult.message,
          ...(uploadResult.refused ? { refused: true } : { cancelled: true }),
          strictCount: 0, probableCount: 0, invalidCount: 0
        };
      }

      // ── Porte de sortie garantie pour t_outbox (piège de régression identifié) ──────
      // runBulkUpload (ci-dessus) scanne directement t_cartes par is_dirty/synced_at, avec
      // un filtre qui EXCLUT ACTIVEMENT les cartes déjà PENDING dans t_outbox (pour éviter
      // un double envoi normalement pris en charge par processOutboxPending). Si le toggle
      // "Envoi Automatique" (sync:setAutoUpstream) est désactivé, des cartes peuvent
      // s'accumuler PENDING dans t_outbox indéfiniment — ET rester exclues de ce scan direct
      // : sans l'appel forcé ci-dessous, elles ne partiraient plus JAMAIS, ni
      // automatiquement (toggle OFF), ni via ce bouton manuel (exclues par le filtre
      // NOT EXISTS de runBulkUpload). forceCards=true ignore le gating du toggle pour cet
      // appel précis, quel que soit son état — un déclenchement manuel explicite sur ce
      // bouton doit TOUJOURS purger tout t_outbox PENDING de t_cartes, contrairement aux
      // chemins automatiques (scheduleOutboxProcessing post-sauvegarde, cycle périodique)
      // qui respectent le toggle. Non-bloquant pour la réponse IPC (résultat déjà acquis
      // via runBulkUpload) mais attendu ici pour que le décompte outbox soit à jour avant
      // le retour de ce handler.
      //
      // Correctif P1 (audit agent-9) : processOutboxPending() ne traite qu'un lot de
      // OUTBOX_BATCH_SIZE=50 entrées PAR APPEL (LIMIT interne à outbox.service.ts). Un
      // import massif avec le toggle désactivé peut laisser largement plus de 50 cartes
      // PENDING — un unique appel n'en purgeait donc qu'une fraction, contredisant le
      // commentaire "purge TOUT". On boucle donc jusqu'à épuisement du backlog t_cartes,
      // avec un plafond de sécurité (politique low-memory §2 CLAUDE.md : jamais de boucle
      // serrée sans limite) — 100 itérations × 50 = jusqu'à 5000 cartes purgées en un clic,
      // largement au-delà de tout backlog réaliste sur un poste terrain.
      //
      // Sous-cas verrou anti-concurrence (P2 audit) : processOutboxPending() a un verrou
      // module-level (_isProcessing) qui renvoie silencieusement {processed:0, errors:0} si
      // un autre traitement outbox est déjà en cours (ex. cycle périodique qui démarre au
      // même instant). Sans précaution, la boucle interpréterait ce 0 comme "backlog vide"
      // et s'arrêterait prématurément. On distingue donc ce cas : tant qu'il reste des
      // cartes PENDING ET qu'aucune progression n'a été faite, on retente une poignée de
      // fois (courte attente non bloquante pour l'event loop) avant d'abandonner.
      // Compteurs du vidage forcé t_outbox — ce vidage est le SEUL chemin qui transmet
      // réellement à Supabase les cartes déjà enfilées en amont par import-worker.js (voir
      // commentaire "Porte de sortie garantie" ci-dessus) : upload-worker.js les exclut
      // systématiquement de son propre scan (filtre NOT EXISTS sur t_outbox PENDING), donc
      // uploadResult.uploadedCount (calculé plus haut par runBulkUpload) ne les compte JAMAIS.
      // Sans agrégation explicite ici, un import suivi d'un clic "Envoyer vers le cloud"
      // pouvait afficher "0 carte envoyée" à l'utilisateur alors que ces cartes étaient en
      // réalité transmises (ou bloquées) par ce vidage — bug de confiance/diagnostic corrigé
      // ci-dessous (agent-4-db-sync, investigation symptôme "import + envoi cloud silencieux").
      // ── Re-vérification réseau immédiate avant le vidage forcé ──────────────────────
      // processOutboxPending() (appelé juste en dessous) refuse tout appel Supabase tant que
      // networkMonitor.getState() !== 'ONLINE' (outbox.service.ts) — y compris pour cet appel
      // forcé (forceCards=true ne contourne que le toggle "Envoi Automatique", jamais cette
      // garde réseau, volontairement : processOutboxPending peut traiter jusqu'à 50 entrées
      // par appel, et getSupabaseClient() n'a aucun timeout configuré — un bypass aveugle en
      // offline réel bloquerait la boucle sur des appels sans expiration). Si l'état mis en
      // cache par le NetworkMonitor est obsolète (faux négatif après une coupure transitoire,
      // ou PERMANENT_OFFLINE atteint à tort au démarrage sur une connexion terrain lente), le
      // clic explicite "Envoyer vers le cloud" doit forcer une vérification réelle immédiate
      // avant de conclure à tort qu'il n'y a rien à transmettre. forcePing() ne fait RIEN si
      // l'état est déjà PERMANENT_OFFLINE (garde interne de checkConnection(), network-
      // monitor.ts) : il faut alors passer par retryConnection() (= networkMonitor.
      // resetAndRetry()), seul chemin qui réarme isPermanentOffline avant de re-pinguer.
      try {
        if (networkMonitor.getState() === 'PERMANENT_OFFLINE') {
          log.info('[sync:startBulk] Réseau en PERMANENT_OFFLINE — tentative de réarmement via retryConnection() avant le vidage forcé de t_outbox.');
          await syncEngine.retryConnection();
        } else {
          await networkMonitor.forcePing();
        }
      } catch (pingErr: any) {
        log.warn('[sync:startBulk] Échec de la re-vérification réseau pré-vidage (non-bloquant) :', pingErr?.message || pingErr);
      }

      let outboxFlushProcessed = 0;
      let outboxFlushErrors = 0;
      let outboxFlushRemaining = 0;
      try {
        const OUTBOX_FLUSH_MAX_ITERATIONS = 100;
        const OUTBOX_LOCK_MAX_RETRIES = 5;
        const OUTBOX_LOCK_RETRY_DELAY_MS = 300;
        let lockRetries = 0;

        // ── Comptage de référence "vérité base de données" (refonte — remplace 2 correctifs
        // empilés précédents, cf. commentaire détaillé au point de calcul final plus bas dans
        // ce bloc, autour de outboxFlushSyncedAfter/outboxFlushErrorAfter) ─────────────────
        // Capturés une seule fois, avant tout traitement : un COUNT(*) direct pour SYNCED
        // (bucket monotone — une ligne n'en sort jamais, cf. outbox.service.ts) et l'ENSEMBLE
        // des id ERROR pour t_cartes (bucket NON monotone — voir commentaire détaillé de
        // getOutboxErrorIds ci-dessus dans les imports / outbox.service.ts : une entrée peut
        // en sortir via _promoteEligibleErrorsToPending() indépendamment de ce vidage forcé,
        // ce qu'un simple COUNT(*) avant/après ne peut pas distinguer d'une absence réelle de
        // nouvelle erreur — audit non-régression agent-9-senior-auditor, commit eb375d8).
        // Immunise structurellement le résultat final contre tout traitement survenant EN
        // DEHORS de cette boucle (rerun automatique de cb2699d déclenché par une collision de
        // verrou _isProcessing, ou tout autre appel concurrent légitime à
        // processOutboxPending()).
        const outboxFlushSyncedBefore = getOutboxCountByStatus('t_cartes', 'SYNCED');
        const outboxFlushErrorIdsBefore = getOutboxErrorIds('t_cartes');

        // Total de référence pour la progression émise pendant ce vidage forcé (bug UI
        // confirmé : cette boucle est le SEUL chemin qui transmet réellement à Supabase les
        // cartes fraîchement importées — voir commentaire "Porte de sortie garantie" plus
        // haut — mais elle n'émettait jusqu'ici aucun événement 'sync:bulk-progress',
        // laissant la barre du renderer bloquée à 0% pendant tout son déroulement alors que
        // l'étape précédente (runBulkUpload, ci-dessus) avait déjà cessé d'émettre.
        //
        // Correctif (agent-14-debugger, investigation symptôme persistant "barre bloquée à
        // 0% malgré cartes transmises en continu dans les logs") : un dénominateur figé UNE
        // SEULE fois avant la boucle (`initialFlushTotal`) suppose à tort que le backlog
        // t_cartes de t_outbox est statique pendant tout le vidage. Ce n'est pas garanti :
        // aucun des appels `scheduleOutboxProcessing()` dispersés dans cartes.queries.ts /
        // users.queries.ts / hierarchy.queries.ts / absence.queries.ts (déclenchés par toute
        // sauvegarde de carte, y compris un import massif encore en cours d'écriture au
        // moment du clic manuel) ne vérifie `syncEngine.isBulkUploading` — seuls les cycles
        // périodiques internes du SyncEngine sont couverts par ce verrou (correctif du
        // 58055e8/3c7dd83/7948919). Si le backlog continue de croître pendant la boucle,
        // `remainingAfter` reste proche (voire dépasse) le total figé : la progression
        // calculée reste bloquée à 0% (ou devient négative, alors clampée à "0%" par
        // SiteAdminView.tsx) alors que processOutboxPending() transmet réellement des cartes
        // en continu. On suit donc un total "pic" (`flushTotalPeak`) qui s'ajuste à la hausse
        // dès que le backlog observé dépasse le total connu jusqu'ici, plutôt qu'un
        // instantané figé — la progression reste monotone et ne peut plus rester bloquée à
        // 0% tant que du travail réel est abattu, quelle que soit l'évolution du backlog.
        let flushTotalPeak = getOutboxPendingCount('t_cartes');

        // ── Granularité par carte pendant le vidage forcé ────────────────────────────
        // processOutboxPending() (appelée juste en dessous) traite jusqu'à OUTBOX_BATCH_SIZE=50
        // entrées séquentiellement en interne (appels réseau Supabase awaités un par un) sans
        // jamais rendre la main entre deux — jusqu'ici, la seule progression émise l'était donc
        // une fois par LOT de 50 (après l'await complet), laissant l'UI silencieuse plusieurs
        // dizaines de secondes sur un réseau terrain lent alors que la console affichait déjà
        // chaque carte synchronisée (log '[OutboxService] ✓ t_cartes ... synchronisé'). Le 3e
        // paramètre optionnel onEntryProcessed (outbox.service.ts) notifie désormais CETTE boucle
        // à chaque carte individuellement quittant PENDING (succès ou échec définitif), sans
        // requête SQL supplémentaire (politique Low-Memory §2 CLAUDE.md) : le compteur de cartes
        // restantes est tenu ici en mémoire (cardsRemainingLive), jamais par un nouveau
        // getOutboxPendingCount('t_cartes') par carte. Throttle temporel (même pattern que
        // PROGRESS_THROTTLE_MS d'upload-worker.js) pour éviter de saturer l'IPC sur un lot dense,
        // SAUF pour la toute première mise à jour du lot, envoyée sans délai.
        const CARD_FLUSH_PROGRESS_THROTTLE_MS = 400;
        let lastCardFlushProgressSentAt = 0;
        let cardFlushProgressEverSent = false;

        for (let i = 0; i < OUTBOX_FLUSH_MAX_ITERATIONS; i++) {
          const remainingBefore = getOutboxPendingCount('t_cartes');
          outboxFlushRemaining = remainingBefore;
          if (remainingBefore === 0) break;
          if (remainingBefore > flushTotalPeak) flushTotalPeak = remainingBefore;

          // Compteur en mémoire du nombre de cartes t_cartes encore PENDING, initialisé sur la
          // valeur exacte lue en base (remainingBefore) puis décrémenté localement à chaque callback
          // onEntryProcessed — jamais par une nouvelle requête SQL.
          let cardsRemainingLive = remainingBefore;

          const { processed, errors } = await processOutboxPending(false, true, (entryResult) => {
            // Ne concerne que les cartes : un lot de 50 peut contenir des entrées d'autres tables
            // (t_users, t_sites, ...) — la progression affichée reste exclusivement basée sur
            // t_cartes, cohérent avec flushTotalPeak/remainingBefore/remainingAfter ci-dessous.
            if (entryResult.tableName !== 't_cartes') return;
            cardsRemainingLive = Math.max(0, cardsRemainingLive - 1);
            if (flushTotalPeak <= 0 || !mainWindow || mainWindow.isDestroyed()) return;

            const now = Date.now();
            const isFirstUpdate = !cardFlushProgressEverSent;
            if (!isFirstUpdate && (now - lastCardFlushProgressSentAt) < CARD_FLUSH_PROGRESS_THROTTLE_MS) return;
            lastCardFlushProgressSentAt = now;
            cardFlushProgressEverSent = true;

            // Plafonné à 99% : cette estimation intra-lot ne doit jamais annoncer la complétion
            // avant le recalcul officiel post-lot (remainingAfter, ci-dessous) basé sur un vrai
            // COUNT(*) — seul ce dernier (ou le "dernier événement garanti" en fin de boucle) est
            // autorisé à émettre 100%.
            const liveProgress = Math.round(((flushTotalPeak - cardsRemainingLive) / flushTotalPeak) * 100);
            mainWindow.webContents.send('sync:bulk-progress', Math.min(99, Math.max(0, liveProgress)));
          });
          // Note (refonte comptage) : `processed`/`errors` ci-dessus ne sont plus accumulés
          // dans outboxFlushProcessed/outboxFlushErrors — ces deux variables sont désormais
          // exclusivement dérivées d'un diff SQL avant/après toute la boucle (voir plus bas,
          // outboxFlushSyncedAfter/outboxFlushErrorAfter). `processed`/`errors` locaux à cette
          // itération ne servent plus qu'à la décision de retry ci-dessous (progression vs
          // absence de progression sur ce lot précis).

          // Progression du vidage forcé vers le renderer, sur le même canal que
          // runBulkUpload (cf. callback ci-dessus, ligne ~5140) — le renderer écoute déjà
          // ce canal (useForceSyncActions.ts), aucune modification nécessaire de ce côté.
          // Ne s'exécute que si un backlog a été observé (sinon rien à signaler, le `break`
          // du haut de boucle suffit).
          if (flushTotalPeak > 0 && mainWindow && !mainWindow.isDestroyed()) {
            const remainingAfter = getOutboxPendingCount('t_cartes');
            if (remainingAfter > flushTotalPeak) flushTotalPeak = remainingAfter;
            const flushProgress = Math.round(((flushTotalPeak - remainingAfter) / flushTotalPeak) * 100);
            mainWindow.webContents.send('sync:bulk-progress', flushProgress);
          }

          if (processed === 0 && errors === 0) {
            // Rien traité : soit le verrou _isProcessing était déjà pris par un autre
            // appel concurrent (cycle périodique, etc.), soit le réseau n'est pas ONLINE
            // (processOutboxPending renvoie {0,0} sans tenter Supabase dans ce cas — voir
            // outbox.service.ts), soit le backlog est réellement épuisé entre-temps. On
            // retente un nombre borné de fois avant d'abandonner.
            lockRetries++;
            if (lockRetries > OUTBOX_LOCK_MAX_RETRIES) {
              log.warn(`[sync:startBulk] Vidage forcé de t_outbox interrompu après ${OUTBOX_LOCK_MAX_RETRIES} tentatives sans progression (verrou concurrent persistant, ou réseau non-ONLINE : état actuel = ${networkMonitor.getState()}). ${remainingBefore} carte(s) encore PENDING.`);
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, OUTBOX_LOCK_RETRY_DELAY_MS));
            continue;
          }

          lockRetries = 0;
        }
        outboxFlushRemaining = getOutboxPendingCount('t_cartes');
        if (outboxFlushRemaining > flushTotalPeak) flushTotalPeak = outboxFlushRemaining;

        // ── Refonte du comptage de résultat (remplace 2 correctifs empilés précédents) ────
        // Historique : un 1er correctif comptait `outboxFlushProcessed`/`outboxFlushErrors`
        // par accumulation locale via le callback `onEntryProcessed` de cette boucle — aveugle
        // au rerun automatique introduit par cb2699d dans processOutboxPending()
        // (outbox.service.ts, `_rerunRequested`/`_rerunForceCards`), qui traite des entrées
        // t_cartes EN DEHORS de cette boucle sans jamais invoquer ce callback (il rappelle
        // processOutboxPending avec seulement 2 arguments). Un 2e correctif a tenté de
        // compenser par une différence du seul COUNT PENDING t_cartes avant/après la boucle,
        // en retranchant `outboxFlushErrors` (toujours accumulé via callback) pour isoler la
        // part "succès" — mais `outboxFlushErrors` souffrait du MÊME angle mort : une entrée
        // traitée par le rerun et réellement passée en ERROR quitte PENDING exactement comme
        // un succès, et se retrouvait donc comptée à tort comme "transmise avec succès".
        //
        // Nouveau design, structurellement immunisé : au lieu d'accumuler quoi que ce soit
        // pendant la boucle, le résultat est mesuré par une VÉRITÉ DE BASE DE DONNÉES, pris
        // une fois avant le vidage (outboxFlushSyncedBefore/outboxFlushErrorIdsBefore,
        // capturés plus haut dans ce bloc) et une fois ici après que la boucle se soit
        // arrêtée. SYNCED reste un simple COUNT(*) direct sur t_outbox scopé à
        // table_name='t_cartes' (bucket monotone, une ligne n'en sort jamais). Ce diff reste
        // exact quelle que soit la SOURCE du traitement (cette boucle, le rerun automatique de
        // cb2699d, ou tout autre appel concurrent à processOutboxPending) car SYNCED n'est
        // écrit que par outbox.service.ts (bloc db.transaction de succès) — aucun callback
        // n'est impliqué, donc aucune fenêtre d'invisibilité possible par construction.
        // Confirmé : aucune suppression physique de lignes t_outbox SYNCED n'existe dans ce
        // code base (seule cancelPendingInsert() supprime des lignes t_outbox, et uniquement
        // des INSERT encore PENDING) — ce diff ne peut donc pas non plus être faussé par un
        // nettoyage concurrent qui ferait disparaître des lignes déjà comptées.
        //
        // ERROR, en revanche, n'est PAS un simple diff de COUNT(*) (défaut confirmé par
        // agent-9-senior-auditor sur eb375d8, cf. commentaire de getOutboxErrorIds dans
        // outbox.service.ts) : le bucket ERROR n'est pas monotone —
        // _promoteEligibleErrorsToPending() (cycle périodique, indépendant de ce vidage) peut
        // faire sortir une entrée d'ERROR pendant la même fenêtre qu'une autre y entre
        // réellement, ce qui neutralise un simple diff de taille (ex: -1 puis +1 = 0). On
        // calcule donc `outboxFlushErrors` comme la taille de la différence d'ENSEMBLES d'id
        // (id présents dans "après" mais absents de "avant") — seules les entrées réellement
        // NOUVELLES dans ERROR comptent, quel que soit un mouvement de sortie concurrent.
        //
        // Limite résiduelle assumée (déjà notée par l'audit précédent, pas un défaut de
        // conception comme les correctifs remplacés ici) : du VRAI trafic concurrent sans
        // rapport avec ce vidage (ex: une correction Qualité traitée par le cycle périodique en
        // parallèle) qui ferait passer une carte t_cartes en SYNCED/ERROR pendant cette même
        // fenêtre serait inclus dans ce diff — un très léger sur-comptage possible, inhérent à
        // toute mesure scopée dans le temps plutôt que par identifiant d'entrée précis, sans
        // commune mesure avec les bugs corrigés (ceux-ci pouvaient sous-compter ou classer un
        // échec réel comme un succès de façon systématique, pas seulement par coïncidence
        // temporelle avec du trafic tiers légitime).
        const outboxFlushSyncedAfter = getOutboxCountByStatus('t_cartes', 'SYNCED');
        const outboxFlushErrorIdsAfter = getOutboxErrorIds('t_cartes');
        outboxFlushProcessed = Math.max(0, outboxFlushSyncedAfter - outboxFlushSyncedBefore);
        let outboxFlushNewErrorCount = 0;
        for (const id of outboxFlushErrorIdsAfter) {
          if (!outboxFlushErrorIdsBefore.has(id)) outboxFlushNewErrorCount++;
        }
        outboxFlushErrors = outboxFlushNewErrorCount;
        log.info(`[sync:startBulk] Comptage vidage forcé (vérité BDD) : ${outboxFlushProcessed} transmise(s) avec succès, ${outboxFlushErrors} en échec (SYNCED ${outboxFlushSyncedBefore}→${outboxFlushSyncedAfter}, ERROR ids ${outboxFlushErrorIdsBefore.size}→${outboxFlushErrorIdsAfter.size}, nouvelles erreurs=${outboxFlushErrors}).`);

        // Dernier événement garanti : si la boucle s'arrête avant d'avoir épuisé le backlog
        // (plafond OUTBOX_FLUSH_MAX_ITERATIONS atteint, ou réseau redevenu indisponible en
        // cours de route — cf. lockRetries ci-dessus), la barre ne doit pas rester figée à
        // une valeur intermédiaire du dernier événement émis dans la boucle : on renvoie
        // explicitement la progression réellement atteinte (100% si le backlog est vide),
        // calculée sur le total "pic" le plus large observé (flushTotalPeak) plutôt qu'un
        // instantané initial potentiellement dépassé par un backlog encore croissant.
        if (flushTotalPeak > 0 && mainWindow && !mainWindow.isDestroyed()) {
          const finalFlushProgress = Math.round(((flushTotalPeak - outboxFlushRemaining) / flushTotalPeak) * 100);
          mainWindow.webContents.send('sync:bulk-progress', finalFlushProgress);
        }
      } catch (outboxFlushErr: any) {
        log.warn('[sync:startBulk] Échec du vidage forcé de t_outbox (non-bloquant) :', outboxFlushErr?.message || outboxFlushErr);
      }

      // Agrégation dans la réponse renvoyée au Renderer : sans cela, les cartes transmises
      // (ou bloquées) par le vidage forcé restaient invisibles de l'utilisateur.
      if (outboxFlushProcessed > 0) {
        uploadResult.uploadedCount += outboxFlushProcessed;
      }
      if (outboxFlushProcessed > 0 || outboxFlushErrors > 0 || outboxFlushRemaining > 0) {
        const parts: string[] = [uploadResult.message];
        if (outboxFlushProcessed > 0) parts.push(`${outboxFlushProcessed} carte(s) supplémentaire(s) transmise(s) via la file d'attente.`);
        if (outboxFlushErrors > 0) parts.push(`${outboxFlushErrors} carte(s) en échec d'envoi (file d'attente).`);
        if (outboxFlushRemaining > 0) {
          const netState = networkMonitor.getState();
          if (netState === 'PERMANENT_OFFLINE') {
            // Cause précise + action corrective explicite plutôt qu'un simple rappel de
            // l'état brut — cet état bloque tout envoi tant qu'il n'est pas réarmé (cf.
            // commentaire pré-vidage ci-dessus), l'utilisateur doit savoir quoi faire.
            parts.push(`${outboxFlushRemaining} carte(s) non transmise(s) : la connexion au serveur a été jugée définitivement indisponible. Cliquez sur "Réessayer" dans le widget de synchronisation, puis relancez l'envoi.`);
          } else {
            parts.push(`${outboxFlushRemaining} carte(s) encore en attente d'envoi (réseau : ${netState}).`);
          }
        }
        uploadResult.message = parts.join(' ');
      }

      // 1. Calcul des anomalies restantes en local (qui n'ont pas pu être envoyées car exclues du filtre) via le Worker pour ne pas geler le Main Thread
      let strictCount = 0;
      let probableCount = 0;
      let invalidCount = 0;
      try {
        const counts = await runStatsWorker('getBulkAnomalies', { siteId });
        strictCount = counts.strictCount;
        probableCount = counts.probableCount;
        invalidCount = counts.invalidCount;
      } catch (err: any) {
        log.error('Erreur lors du comptage des anomalies via Worker:', err.message);
      }

      logAudit(
        userLogin,
        'MASS_UPLOAD_SUCCESS',
        JSON.stringify({
          site_id: siteId,
          uploadedCount: uploadResult.uploadedCount,
          success: uploadResult.success,
          strictCount,
          probableCount,
          invalidCount
        })
      );

      return {
        success: uploadResult.success,
        uploadedCount: uploadResult.uploadedCount,
        message: uploadResult.message,
        // Annulation transmise au renderer (useForceSyncActions lit `cancelled` pour son toast dédié).
        ...(uploadResult.cancelled ? { cancelled: true } : {}),
        strictCount,
        probableCount,
        invalidCount
      };

    } catch (err: any) {
      log.error('IPC sync:startBulk error:', err);
      logAudit(
        userLogin,
        'MASS_UPLOAD_FAILURE',
        JSON.stringify({ site_id: siteId, error: err.message || String(err) })
      );
      return { success: false, uploadedCount: 0, message: err.message || String(err), strictCount: 0, probableCount: 0, invalidCount: 0 };
    } finally {
      // Libération garantie du verrou mutuel posé plus haut (beginBulkUpload) — succès,
      // erreur catchée ci-dessus, ou exception imprévue non catchée : dans tous les cas, ce
      // bloc s'exécute et évite de bloquer indéfiniment tous les cycles périodiques futurs
      // (cf. gardes isBulkUploading ajoutées dans sync-engine.ts).
      syncEngine.endBulkUpload();
    }
  });

  ipcMain.handle('sync:cancelBulk', async (_, currentUser?: any) => {
    const userLogin = currentUser?.login || getCurrentUserLogin() || 'SYSTEM';
    try {
      log.info(`[BulkUpload] Annulation demandée par ${userLogin}.`);
      cancelBulkUpload();
      return { success: true, message: 'Signal d\'annulation envoyé.' };
    } catch (e: any) {
      log.error('IPC Error: sync:cancelBulk', e);
      return { success: false, message: e.message || String(e) };
    }
  });

  ipcMain.handle('sync:getUnreadCount', (_, siteId?: number) => {
    try {
      return queries.getUnreadSyncNotifications(siteId);
    } catch (e) {
      log.error('IPC Error: sync:getUnreadCount', e);
      throw e;
    }
  });

  ipcMain.handle('sync:getUnreadList', (_, siteId?: number) => {
    try {
      return queries.getUnreadNotificationsList(siteId);
    } catch (e) {
      log.error('IPC Error: sync:getUnreadList', e);
      throw e;
    }
  });

  ipcMain.handle('sync:markAsRead', (_, siteId?: number) => {
    try {
      return queries.markUnreadSyncNotificationsAsRead(siteId);
    } catch (e) {
      log.error('IPC Error: sync:markAsRead', e);
      throw e;
    }
  });

  ipcMain.handle('sync:markNotificationAsRead', (_, idLog: number) => {
    try {
      return queries.markNotificationAsRead(idLog);
    } catch (e) {
      log.error('IPC Error: sync:markNotificationAsRead', e);
      throw e;
    }
  });

  // OPERATEUR STATS HANDLERS
  // Sécurité (durcissement P0, cf. correctif déjà appliqué à stats:getVerification/
  // stats:getApurementCardsTodayPaginated) : ces handlers faisaient précédemment confiance au
  // userId envoyé par le client sans aucune vérification — un agent authentifié pouvait
  // consulter les stats/saisies de n'importe quel AUTRE agent en falsifiant userId côté
  // renderer. L'userId effectif est désormais TOUJOURS dérivé de la session serveur réelle
  // (getSecureCurrentUser().id_user) pour tout rôle non-SUPER ADMIN, jamais du paramètre client.
  // Tous les appelants renderer connus (useDashboardStats.ts bloc OPERATEUR_SAISIE,
  // AgentSaisie/views/Overview.tsx, AgentSaisie/views/HistoriqueView.tsx) passent déjà
  // exclusivement l'id de l'utilisateur connecté lui-même : ce durcissement ne change donc
  // aucun comportement observable pour ces appelants légitimes.
  function scopeUserIdToSession(userId: number): number {
    const secureUser = getSecureCurrentUser();
    return (secureUser && secureUser.role !== 'SUPER ADMIN') ? secureUser.id_user : userId;
  }
  ipcMain.handle('stats:getAgentToday', (_, userId: number) => queries.getAgentStatsToday(scopeUserIdToSession(userId)));
  ipcMain.handle('stats:getAgentRecentSaisies', (_, userId: number, limit?: number, offset?: number) => queries.getAgentRecentSaisies(scopeUserIdToSession(userId), limit, offset));
  // Vue d'ensemble du Portail de Saisie — 4 KPI (Aujourd'hui/Semaine/Mois/Année), même politique
  // de cantonnement que ci-dessus.
  ipcMain.handle('stats:getAgentStats', (_, userId: number) => {
    try { return queries.getAgentStats(scopeUserIdToSession(userId)); }
    catch (e) { log.error('IPC Error: stats:getAgentStats', e); throw e; }
  });
  // Portail de Saisie — liste paginée du "travail du jour" (Vue d'ensemble), même politique de
  // cantonnement que ci-dessus.
  ipcMain.handle('stats:getAgentCardsTodayPaginated', (_, userId: number, page?: number, pageSize?: number) => {
    try { return queries.getAgentCardsTodayPaginated(scopeUserIdToSession(userId), page ?? 0, pageSize ?? 20); }
    catch (e) { log.error('IPC Error: stats:getAgentCardsTodayPaginated', e); throw e; }
  });
  // Sécurité : le périmètre site/centre de ces 3 handlers est imposé par la session serveur
  // pour tout rôle non-SUPER ADMIN, quels que soient les paramètres envoyés par le renderer.
  function scopeSiteCentreToSession(siteId: number, centreId?: number): { siteId: number; centreId?: number } {
    const secureUser = getSecureCurrentUser();
    if (!secureUser || secureUser.role === 'SUPER ADMIN') return { siteId, centreId };
    return {
      siteId: secureUser.site_id ?? siteId,
      centreId: secureUser.role === 'ADMIN_CENTRE' ? (secureUser.centre_id ?? centreId) : centreId
    };
  }
  ipcMain.handle('stats:getSiteSaisieToday', (_, siteId: number, centreId?: number, agentId?: number, dateStr?: string) => {
    const scoped = scopeSiteCentreToSession(siteId, centreId);
    return queries.getSiteSaisieStatsToday(scoped.siteId, scoped.centreId, agentId, dateStr);
  });
  ipcMain.handle('stats:getSiteQualiteToday', (_, siteId: number, centreId?: number, agentId?: number, dateStr?: string) => {
    const scoped = scopeSiteCentreToSession(siteId, centreId);
    return queries.getSiteQualiteStatsToday(scoped.siteId, scoped.centreId, agentId, dateStr);
  });
  ipcMain.handle('stats:getSiteLogistiqueToday', (_, siteId: number, centreId?: number, agentId?: number, dateStr?: string) => {
    const scoped = scopeSiteCentreToSession(siteId, centreId);
    return queries.getSiteLogistiqueStatsToday(scoped.siteId, scoped.centreId, agentId, dateStr);
  });

  // Portail d'Apurement — liste paginée du "travail du jour" (Vue d'ensemble). Même politique
  // de cantonnement que scopeSiteCentreToSession ci-dessus : le siteId effectif est toujours
  // dérivé de la session serveur réelle pour tout rôle non-SUPER ADMIN, jamais du paramètre
  // client (falsifiable). L'agent dont le travail est affiché est de même toujours celui de la
  // session réelle (getSecureCurrentUser().login) sauf pour SUPER ADMIN qui garde la liberté de
  // consultation déjà accordée ailleurs — sans cette substitution, un agent APUREMENT pourrait
  // consulter le travail d'un collègue en trafiquant `agentUsername` côté renderer.
  ipcMain.handle('stats:getApurementCardsTodayPaginated', (_, agentUsername: string, siteId: number, page?: number, pageSize?: number) => {
    try {
      const secureUser = getSecureCurrentUser();
      const scoped = scopeSiteCentreToSession(siteId);
      const effectiveAgentUsername = (secureUser && secureUser.role !== 'SUPER ADMIN') ? secureUser.login : agentUsername;
      return queries.getApurementCardsTodayPaginated(effectiveAgentUsername, scoped.siteId, page ?? 0, pageSize ?? 20);
    } catch (e) {
      log.error('IPC Error: stats:getApurementCardsTodayPaginated', e);
      throw e;
    }
  });

  // 4 KPI (Aujourd'hui/Semaine/Mois/Année) de la Vue d'ensemble du Portail d'Apurement —
  // voir getApurementStats (stats.queries.ts) pour le détail du filtrage sur `updated_at`.
  // Même politique de cantonnement site/agent que stats:getApurementCardsTodayPaginated
  // ci-dessus (session serveur réelle pour tout rôle non-SUPER ADMIN).
  ipcMain.handle('stats:getApurementStats', (_, agentUsername: string, siteId: number) => {
    try {
      const secureUser = getSecureCurrentUser();
      const scoped = scopeSiteCentreToSession(siteId);
      const effectiveAgentUsername = (secureUser && secureUser.role !== 'SUPER ADMIN') ? secureUser.login : agentUsername;
      return queries.getApurementStats(effectiveAgentUsername, scoped.siteId);
    } catch (e) {
      log.error('IPC Error: stats:getApurementStats', e);
      throw e;
    }
  });

  // Vue d'ensemble du portail "Inventaire & Logistique" (route `/inventaire`, index route pour
  // OPERATEUR_LOGISTIQUE — décision produit Option B/Overview-A, plan validé) — 4 KPI
  // (Aujourd'hui/Semaine/Mois/Année), site-wide, lecture seule. Voir
  // getInventaireLogistiqueOverviewStats (stats.queries.ts) pour le détail du filtrage et la
  // limite assumée (pas d'attribution par agent, contrairement à getApurementStats ci-dessus).
  // Gardé pour les 4 rôles qui accèdent réellement à `/inventaire` (mêmes rôles que la route
  // App.tsx). Cantonnement (§3 CLAUDE.md) : siteId toujours dérivé de resolveScopedSiteId
  // (session serveur réelle pour tout rôle non-SUPER ADMIN), jamais du paramètre client brut.
  ipcMain.handle('stats:getInventaireOverview', (_, siteId?: number) => {
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'OPERATEUR_INVENTAIRE', 'OPERATEUR_LOGISTIQUE'])) {
      log.warn('[SECURITY] Acces refuse a stats:getInventaireOverview : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour effectuer cette opération.");
    }
    try {
      const scopedSiteId = resolveScopedSiteId(siteId);
      return queries.getInventaireLogistiqueOverviewStats(scopedSiteId);
    } catch (e) {
      log.error('IPC Error: stats:getInventaireOverview', e);
      throw e;
    }
  });

  // Portail "Inventaire & Logistique" — liste paginée "Travail du jour" (Vue d'ensemble),
  // site-wide (voir getInventaireLogistiqueCardsTodayPaginated, stats.queries.ts, pour la limite
  // assumée : aucune attribution par agent). Même garde de rôle et même cantonnement
  // (resolveScopedSiteId) que stats:getInventaireOverview ci-dessus.
  ipcMain.handle('stats:getInventaireCardsTodayPaginated', (_, siteId?: number, page?: number, pageSize?: number) => {
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'OPERATEUR_INVENTAIRE', 'OPERATEUR_LOGISTIQUE'])) {
      log.warn('[SECURITY] Acces refuse a stats:getInventaireCardsTodayPaginated : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour effectuer cette opération.");
    }
    try {
      const scopedSiteId = resolveScopedSiteId(siteId);
      return queries.getInventaireLogistiqueCardsTodayPaginated(scopedSiteId, page ?? 0, pageSize ?? 20);
    } catch (e) {
      log.error('IPC Error: stats:getInventaireCardsTodayPaginated', e);
      throw e;
    }
  });

  // Portail Qualité — liste paginée "Travail du jour" (Vue d'ensemble), actions d'audit
  // QUALITE_CORRECTION/QUALITE_FUSION/QUALITE_NETTOYAGE (t_audit_log, écrites par logAudit()
  // dans qualite:corrigerFormat/fusionnerDoublons/supprimerIncoherences ci-dessus — voir
  // getQualiteActionsTodayPaginated, stats.queries.ts, pour le détail du filtrage et la
  // décision "pas d'index sur t_audit_log pour l'instant"). Cantonnement (§3 CLAUDE.md) :
  // agentLogin dérivé EXCLUSIVEMENT de la session serveur réelle (getSecureCurrentUser().login),
  // jamais d'un paramètre client — t_audit_log n'a pas de site_id/centre_id, le seul filtre de
  // sécurité pertinent et suffisant est donc "ses propres actions".
  ipcMain.handle('stats:getQualiteActionsTodayPaginated', async (_, page?: number, pageSize?: number) => {
    try {
      const secureUser = getSecureCurrentUser();
      if (!secureUser) throw new Error("Session invalide.");
      if (!verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'OPERATEUR_QUALITE'])) {
        log.warn(`[SECURITY] Accès refusé à stats:getQualiteActionsTodayPaginated pour l'utilisateur ID ${secureUser.id_user} (rôle non autorisé)`);
        throw new Error("Accès refusé pour cette opération.");
      }
      return queries.getQualiteActionsTodayPaginated(secureUser.login, page ?? 0, pageSize ?? 20);
    } catch (e) {
      log.error('IPC Error: stats:getQualiteActionsTodayPaginated', e);
      throw e;
    }
  });

  // Portail d'Apurement — onglet "Cartes déchargées" (plan validé — correction/annulation d'un
  // émargement Apurement erroné). Liste des cartes DELIVRE éligibles à corrigerApurement/
  // annulerApurement (mêmes rôles autorisés à *tenter* l'action que ces deux handlers — la
  // vérification fine, y compris la fenêtre de tolérance "jour même" pour OPERATEUR_APUREMENT,
  // reste appliquée serveur dans les fonctions de mutation, pas ici). Identité/scoping dérivés
  // exclusivement de getSecureCurrentUser() (§3 CLAUDE.md) — jamais d'un paramètre client.
  ipcMain.handle('stats:getApurementCorrectionsListPaginated', (_, page?: number, pageSize?: number, search?: string) => {
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE', 'OPERATEUR_APUREMENT'])) {
      log.warn('[SECURITY] Acces refuse a stats:getApurementCorrectionsListPaginated : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour consulter cette liste.");
    }
    try {
      return queries.getApurementCorrectionsListPaginated(secureUser, page ?? 0, pageSize ?? 20, search);
    } catch (e) {
      log.error('IPC Error: stats:getApurementCorrectionsListPaginated', e);
      throw e;
    }
  });

  // Portail Qualité — récapitulatif agrégé de synchro (Vue d'ensemble), site-wide (pas de liste
  // "travail du jour" possible ici, voir commentaire de getSiteSyncSummary dans
  // stats.queries.ts). Même liste de rôles autorisés que les autres handlers du portail Qualité
  // (QUALITE_ROLES défini plus haut) et même dérivation du site_id effectif depuis la session
  // serveur (resolveScopedSiteId) que le reste des endpoints stats:*/cartes:* de ce portail —
  // jamais le siteId brut envoyé par le renderer, pour respecter le cloisonnement §3 CLAUDE.md.
  ipcMain.handle('stats:getSiteSyncSummary', (_, siteId?: number) => {
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, QUALITE_ROLES)) {
      log.warn('[SECURITY] Acces refuse a stats:getSiteSyncSummary : session invalide ou role non autorise.');
      throw new Error("Accès refusé. Privilèges insuffisants pour effectuer cette opération.");
    }
    try { return queries.getSiteSyncSummary(resolveScopedSiteId(siteId)); }
    catch (e) { log.error('IPC Error: stats:getSiteSyncSummary', e); throw e; }
  });

  // RETRAITS ANALYTICS HANDLERS
  ipcMain.handle('stats:getRetraits', (_, siteId: number, centreId: number | null, period: string, customDate?: string | null) => {
    try {
      // Sécurité (cloisonnement §3, P0-4) : siteId/centreId dérivés de la session serveur pour
      // tout rôle non-SUPER ADMIN (scopeSiteCentreToSession, même helper que stats:getCentre) —
      // fuite confirmée cross-centre ET cross-site avant ce correctif.
      const scoped = scopeSiteCentreToSession(Number(siteId), centreId ? Number(centreId) : undefined);
      return queries.getRetraitsByCentre(scoped.siteId, scoped.centreId ?? null, period as any, customDate ?? null);
    } catch (e) {
      log.error('IPC Error: stats:getRetraits', e);
      throw e;
    }
  });
  ipcMain.handle('stats:getRetraitsTrend', (_, siteId: number, centreId: number | null, period: string, customDate?: string | null) => {
    try {
      // Sécurité (cloisonnement §3, P0-4) : même correctif que stats:getRetraits ci-dessus.
      const scoped = scopeSiteCentreToSession(Number(siteId), centreId ? Number(centreId) : undefined);
      return queries.getRetraitsTrend(scoped.siteId, scoped.centreId ?? null, period as any, customDate ?? null);
    } catch (e) {
      log.error('IPC Error: stats:getRetraitsTrend', e);
      throw e;
    }
  });

  // SUPER ADMIN — Synchronisation Forcée Globale
  ipcMain.handle('sync:forceGlobal', async (_, currentUser) => {
    try {
      // Sécurité (P1-1) : deux appelants légitimes à distinguer.
      // 1. Session active (dashboard SUPER ADMIN/ADMINISTRATEUR_SITE, GovernanceView.tsx) :
      //    seul SUPER ADMIN peut réellement déclencher cette synchro tous-sites — dérivé de
      //    getSecureCurrentUser(), jamais du paramètre client `currentUser` (falsifiable).
      // 2. Aucune session (bootstrap LoginPage.tsx, premier lancement, avant toute connexion) :
      //    autorisé UNIQUEMENT si c'est un vrai premier lancement — même critère que le handler
      //    existant `app:checkFirstLaunch` (t_users vide), pour rester cohérent avec la
      //    détection déjà en place ailleurs dans ce fichier plutôt que d'inventer un nouveau
      //    critère. Avant ce correctif, AUCUNE vérification n'existait : tout compte
      //    authentifié pouvait marquer is_dirty=1 sur tous les sites via ce canal.
      const secureUser = getSecureCurrentUser();
      if (secureUser) {
        if (!verifyUserRole(secureUser.id_user, ['SUPER ADMIN'])) {
          throw new Error("Accès refusé. Seul le SUPER ADMIN peut lancer une synchronisation globale.");
        }
      } else {
        const db = getDatabase();
        const row = db ? (db.prepare('SELECT COUNT(*) as count FROM t_users').get() as { count: number } | undefined) : undefined;
        const count = row ? row.count : 0;
        if (count > 0) {
          throw new Error("Accès refusé. Session invalide.");
        }
      }

      queries.insertAuditLog(
        secureUser?.login || 'SYSTEM',
        'VALIDATION',
        "Lancement d'une synchronisation globale forcée Supabase par le Super Admin."
      );
      return await queries.forceGlobalSuperAdminSync();
    } catch (error) {
      log.error('Erreur lors de la synchronisation forcée globale:', error);
      throw error;
    }
  });

  // SITE ADMIN — Synchronisation Forcée du Site
  ipcMain.handle('sync:forceSite', async (_, siteId: number, currentUser) => {
    try {
      const secureUser = getSecureCurrentUser();
      if (!secureUser) throw new Error("Session invalide.");
      siteId = secureUser.role === 'SUPER ADMIN' ? Number(siteId) : secureUser.site_id;

      queries.insertAuditLog(
        currentUser?.login || 'ADMIN',
        'VALIDATION',
        `Lancement de la synchronisation forcée Supabase pour le site ID ${siteId} par l'administrateur.`
      );
      return await queries.forceSiteAdminSync(Number(siteId));
    } catch (error) {
      log.error(`Erreur lors de la synchronisation forcée du site ${siteId}:`, error);
      throw error;
    }
  });

  // SITE ADMIN — Synchronisation Forcée des Agents du Site
  ipcMain.handle('sync:forceAgents', async (_, siteId: number, currentUser) => {
    try {
      const secureUser = getSecureCurrentUser();
      if (!secureUser) throw new Error("Session invalide.");
      siteId = secureUser.role === 'SUPER ADMIN' ? Number(siteId) : secureUser.site_id;

      queries.insertAuditLog(
        currentUser?.login || 'ADMIN',
        'VALIDATION',
        `Lancement de la synchronisation forcée des comptes agents pour le site ID ${siteId} par l'administrateur.`
      );
      return await queries.forceAgentsSync(Number(siteId));
    } catch (error) {
      log.error(`Erreur lors de la synchronisation forcée des agents du site ${siteId}:`, error);
      throw error;
    }
  });

  // SITE ADMIN — Récupération des cartes depuis Supabase (Downstream Pull)
  ipcMain.handle('sync:pullSiteCards', async (_, siteId: number, currentUser) => {
    const userLogin = currentUser?.login || getCurrentUserLogin() || 'ADMIN';

    // ── Verrou anti-concurrence ──────────────────────────────────────────────
    // Si le SyncEngine est déjà en train de faire un downstream automatique (cycle 2h)
    // ou un autre pull manuel, on refuse pour éviter deux DownloadWorkers simultanés →
    // database is locked.
    if (syncEngine.isCurrentlySyncing()) {
      log.warn(`[sync:pullSiteCards] Refusé : un downstream automatique est déjà en cours pour le site ${siteId}.`);
      return {
        success: false,
        count: 0,
        message: 'Une synchronisation automatique est déjà en cours. Veuillez patienter.'
      };
    }

    // Pose effective du verrou (atomique, aucun `await` entre la vérification ci-dessus et
    // ici) : rend ce pull manuel visible de TOUTE la durée de son exécution — potentiellement
    // plusieurs minutes pour un pull complet — aux autres gardes de concurrence du SyncEngine
    // (cycle upstream 30s, cycle comptes/rôles 3 min, cycle downstream automatique 2h).
    // Correctif (cf. diagnostic production site 4, 2026-08-16) : avant ce verrou, un pull
    // manuel ne posait AUCUN état partagé pendant son exécution, ce qui permettait au cycle
    // comptes/rôles de démarrer un write SQLite concurrent au DownloadWorker → SQLITE_BUSY
    // ("database is locked").
    if (!syncEngine.beginManualDownstream()) {
      log.warn(`[sync:pullSiteCards] Refusé : un downstream est déjà en cours pour le site ${siteId} (course évitée).`);
      return {
        success: false,
        count: 0,
        message: 'Une synchronisation automatique est déjà en cours. Veuillez patienter.'
      };
    }

    logAudit(
      userLogin,
      'SYNC_DOWN_INIT',
      JSON.stringify({ site_id: siteId })
    );
    try {
      const secureUser = getSecureCurrentUser();
      if (!secureUser) throw new Error("Session invalide.");
      siteId = secureUser.role === 'SUPER ADMIN' ? Number(siteId) : secureUser.site_id;

      if (!siteId || isNaN(Number(siteId))) {
        throw new Error("siteId obligatoire et valide requis pour la récupération.");
      }
      // notifyGranular = false : ce pull manuel affiche déjà son propre toast de confirmation
      // côté renderer (VerificationSearchPage/useForceSyncActions) — voir downstream.ts pour
      // le détail de la régression P1 corrigée (notifications empilées).
      const pulledCount = await runDownstream(Number(siteId), false, false);

      // Rapatriement des entrées t_logs CRUD cross-poste (liste blanche CRUD_SYNC_WHITELIST,
      // voir src/main/utils/audit.ts). Isolé dans son propre try/catch : un échec ici ne doit
      // jamais faire échouer le pull manuel des cartes ci-dessus (déjà réussi à ce stade).
      try {
        await runLogsDownstream(Number(siteId));
      } catch (logsSyncErr) {
        log.warn(`[sync:pullSiteCards] runLogsDownstream échoué (non-bloquant) pour le site ${siteId} :`, logsSyncErr);
      }

      logAudit(
        userLogin,
        'SYNC_DOWN_SUCCESS',
        JSON.stringify({ site_id: siteId, count: pulledCount })
      );
      return { success: true, count: pulledCount };
    } catch (error: any) {
      log.error(`Erreur lors de la récupération des cartes pour le site ${siteId}:`, error);
      // Distinction explicite "site introuvable côté cloud" (correctif bug production
      // 2026-08-30, cf. SiteNotFoundError dans downstream.ts) : jusqu'ici ce cas remontait
      // en { success: true, count: 0 }, strictement indiscernable pour le renderer du cas
      // légitime "déjà à jour" — d'où le toast trompeur affiché à l'utilisateur.
      const isSiteNotFound = error instanceof SiteNotFoundError;
      logAudit(
        userLogin,
        'SYNC_DOWN_FAILURE',
        JSON.stringify({ site_id: siteId, error: error.message || String(error), code: isSiteNotFound ? 'SITE_NOT_FOUND' : undefined })
      );
      return {
        success: false,
        code: isSiteNotFound ? 'SITE_NOT_FOUND' : undefined,
        message: isSiteNotFound
          ? (error.misaligned
            ? 'Ce poste n\'est pas aligné sur le cloud pour ce site — redémarrez l\'application et attendez la fin du chargement avant de vous connecter.'
            : 'Site introuvable côté cloud — contactez le SUPER ADMIN.')
          : (error.message || String(error))
      };
    } finally {
      syncEngine.endManualDownstream();
    }
  });


  // SITE ADMIN — Récupération des agents depuis Supabase (Downstream Pull)
  ipcMain.handle('sync:pullAgents', async (_, siteId: number, currentUser?: any) => {
    const userLogin = currentUser?.login || getCurrentUserLogin() || 'ADMIN';
    try {
      const secureUser = getSecureCurrentUser();
      if (!secureUser) throw new Error("Session invalide.");
      // Sécurité (P1) : verifyUserRole + isCentreAdmin/restrictCentreId dérivés de la session
      // serveur réelle (getSecureCurrentUser), jamais du paramètre `currentUser` fourni par le
      // client (falsifiable). Périmètre aligné sur l'usage légitime (AgentsPage.tsx, route
      // protégée SUPER ADMIN / ADMINISTRATEUR_SITE).
      if (!verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE'])) {
        throw new Error("Accès refusé : rôle insuffisant pour récupérer les agents.");
      }
      siteId = secureUser.role === 'SUPER ADMIN' ? Number(siteId) : secureUser.site_id;

      if (!siteId || isNaN(Number(siteId))) {
        throw new Error("siteId obligatoire et valide requis pour la récupération.");
      }

      const isCentreAdmin = secureUser.role === 'ADMIN_CENTRE';
      const restrictCentreId = isCentreAdmin ? secureUser.centre_id : undefined;

      logAudit(
        userLogin,
        'SYNC_AGENTS_INIT',
        JSON.stringify({ site_id: siteId, restrictCentreId })
      );
      const res = await queries.pullAgentsFromCloud(Number(siteId), restrictCentreId);
      logAudit(
        userLogin,
        'SYNC_AGENTS_SUCCESS',
        JSON.stringify({ site_id: siteId, restrictCentreId, result: res })
      );
      return res;
    } catch (error: any) {
      log.error(`Erreur lors de la récupération des agents pour le site ${siteId}:`, error);
      logAudit(
        userLogin,
        'SYNC_AGENTS_FAILURE',
        JSON.stringify({ site_id: siteId, error: error.message || String(error) })
      );
      return { success: false, message: error.message || String(error) };
    }
  });

  // RÉCUPÉRATION FORCÉE DES UTILISATEURS (ADMIN CENTRE & SUPER ADMIN)
  ipcMain.handle('admin:syncUsersFromSupabase', async (_, siteId: number, currentUser?: any) => {
    const userLogin = currentUser?.login || getCurrentUserLogin() || 'ADMIN';
    // Sécurité (P0) : rôle, site et centre dérivés de la session serveur réelle
    // (getSecureCurrentUser), jamais du paramètre `currentUser` fourni par le client
    // (falsifiable) — même pattern que sync:pullAgents. Périmètre de rôles aligné sur
    // l'usage légitime (AdminCentreLayout.tsx, route protégée ADMIN_CENTRE ; SUPER ADMIN
    // conservé car déjà autorisé avant ce correctif).
    const secureUser = getSecureCurrentUser();
    const userRole = secureUser?.role || 'OPERATEUR';
    try {
      if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMIN_CENTRE'])) {
        throw new Error("Accès refusé : rôle insuffisant pour forcer la synchronisation des utilisateurs.");
      }
      if (!siteId || isNaN(Number(siteId))) {
        throw new Error("siteId obligatoire et valide requis.");
      }

      const effectiveSiteId = userRole === 'SUPER ADMIN' ? Number(siteId) : secureUser.site_id;
      const restrictCentreId = userRole === 'ADMIN_CENTRE' ? secureUser.centre_id : undefined;

      logAudit(
        userLogin,
        'SYNC_USERS_FORCED_INIT',
        JSON.stringify({ site_id: effectiveSiteId, restrictCentreId })
      );

      const res = await queries.pullAgentsFromCloud(Number(effectiveSiteId), restrictCentreId);

      logAudit(
        userLogin,
        'SYNC_USERS_FORCED_SUCCESS',
        JSON.stringify({ site_id: effectiveSiteId, restrictCentreId, result: res })
      );
      return res;
    } catch (error: any) {
      log.error(`Erreur lors de la récupération forcée des utilisateurs pour le site ${siteId}:`, error);
      logAudit(
        userLogin,
        'SYNC_USERS_FORCED_FAILURE',
        JSON.stringify({ site_id: siteId, error: error.message || String(error) })
      );
      return { success: false, message: error.message || String(error) };
    }
  });
  // DB MAINTENANCE - Synchronisation forcée (Full Downstream Pull)
  ipcMain.handle('sync:forceFullPull', async (_, siteId: number, currentUser) => {
    // ── Verrou anti-concurrence ──────────────────────────────────────────────
    // Correctif : ce handler ne posait auparavant AUCUN verrou (ni vérification, ni
    // acquisition), alors qu'il déclenche le pull le plus coûteux de tous (watermark
    // remis à l'époque Unix par runDownstream(..., true) => potentiellement des dizaines
    // de minutes de chunks). Sans verrou, tout autre cycle d'écriture (upstream 30s, cycle
    // comptes/rôles 3 min, downstream automatique 2h, ou un autre pull manuel) pouvait
    // écrire en parallèle du DownloadWorker → SQLITE_BUSY ("database is locked"), exactement
    // le scénario observé en production (site 4, 2026-08-16).
    if (syncEngine.isCurrentlySyncing()) {
      log.warn(`[sync:forceFullPull] Refusé : une synchronisation est déjà en cours pour le site ${siteId}.`);
      return { success: false, message: 'Une synchronisation est déjà en cours. Veuillez patienter.' };
    }
    if (!syncEngine.beginManualDownstream()) {
      log.warn(`[sync:forceFullPull] Refusé : un downstream est déjà en cours pour le site ${siteId} (course évitée).`);
      return { success: false, message: 'Une synchronisation est déjà en cours. Veuillez patienter.' };
    }

    try {
      const secureUser = getSecureCurrentUser();
      if (!secureUser) throw new Error("Session invalide.");
      // Sécurité (P0) : ce handler exposait un pull complet (le plus coûteux du moteur de
      // synchro, watermark remis à zéro) à tout compte authentifié — la restriction
      // SUPER ADMIN/ADMINISTRATEUR_SITE n'existait que côté UI (SyncStatusDashboard.tsx),
      // contournable depuis la console DevTools. Vérification serveur alignée sur
      // sync:forceGlobal (verifyUserRole ci-dessus).
      if (!verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE'])) {
        throw new Error("Accès refusé. Seuls le SUPER ADMIN et l'ADMINISTRATEUR_SITE peuvent lancer une synchronisation forcée complète.");
      }
      siteId = secureUser.role === 'SUPER ADMIN' ? Number(siteId) : secureUser.site_id;

      if (!siteId || isNaN(Number(siteId))) {
        throw new Error("siteId obligatoire et valide requis pour la synchronisation forcée.");
      }

      // On tente de ré-initialiser la DB localement
      await initDatabase();

      logAudit(
        currentUser?.login || 'ADMIN',
        'SYNCHRO_FORCEE',
        `Lancement d'une synchronisation forcée (sans cache) pour le site ID ${siteId}.`
      );

      // notifyGranular = false : ce pull manuel forcé affiche déjà son propre toast de
      // confirmation côté renderer (SiteAdminView "Actualiser" / useForceSyncActions) — voir
      // downstream.ts pour le détail de la régression P1 corrigée (notifications empilées).
      const pulledCount = await runDownstream(Number(siteId), true, false);

      // Rapatriement des entrées t_logs CRUD cross-poste — mêmes garanties d'isolation que
      // pour sync:pullSiteCards ci-dessus (échec non-bloquant, cloisonnement site_id interne).
      try {
        await runLogsDownstream(Number(siteId));
      } catch (logsSyncErr) {
        log.warn(`[sync:forceFullPull] runLogsDownstream échoué (non-bloquant) pour le site ${siteId} :`, logsSyncErr);
      }

      logAudit(
        currentUser?.login || 'ADMIN',
        'SYNCHRO_FORCEE',
        `Synchronisation forcée terminée avec succès pour le site ID ${siteId}. ${pulledCount} cartes rapatriées.`
      );

      return { success: true, count: pulledCount };
    } catch (error: any) {
      log.error(`[MAINTENANCE] Erreur lors de la synchronisation forcée du site ${siteId}:`, error);
      return { success: false, message: error.message || String(error) };
    } finally {
      syncEngine.endManualDownstream();
    }
  });

  // DB STATS
  ipcMain.handle('database:getCardsCount', () => queries.getCardsCount());

  // DB EXPORT
  ipcMain.handle('database:export', async (_, currentUser?: any) => {
    // Sécurité (P0) : accès strictement réservé aux rôles autorisés côté serveur, dérivé de la
    // session réelle (getSecureCurrentUser()) — jamais du paramètre `currentUser` fourni par le
    // client (falsifiable), conservé ci-dessous UNIQUEMENT pour l'étiquette du log d'audit,
    // comme avant. Périmètre de rôles aligné sur l'exposition UI existante (ProfilePage.tsx,
    // bouton "Exporter la base locale" ~ligne 266 : isSuperAdmin || ADMINISTRATEUR_SITE) : avant
    // ce correctif, N'IMPORTE QUEL utilisateur authentifié (quel que soit son rôle) pouvait
    // télécharger l'intégralité de la base SQLite de production (toutes les cartes de tous les
    // sites, num_secu, contacts, ET les mots de passe hachés de tous les comptes utilisateurs) —
    // ce handler n'était protégé par AUCUN contrôle de rôle serveur.
    const secureUser = getSecureCurrentUser();
    if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE'])) {
      log.warn('[SECURITY] Accès refusé à database:export : session invalide ou rôle non autorisé.');
      return { success: false, reason: 'unauthorized' };
    }

    try {
      const result = await dialog.showSaveDialog(mainWindow, {
        title: 'Exporter la base de données SQLite',
        defaultPath: 'gest_in_situ.db',
        filters: [
          { name: 'Base de données SQLite', extensions: ['db', 'sqlite'] },
          { name: 'Tous les fichiers', extensions: ['*'] }
        ]
      });

      if (result.canceled || !result.filePath) {
        log.info('[DB EXPORT] Exportation annulée par l\'utilisateur.');
        return { success: false, reason: 'cancelled' };
      }

      // Snapshot SQLite cohérent de la base vivante (VACUUM INTO, WAL inclus) : une copie brute du
      // fichier .db omettrait les transactions encore présentes dans le WAL.
      const liveDb = getDatabase();
      if (!liveDb) {
        log.error('[DB EXPORT] Base non ouverte : exportation impossible.');
        return { success: false, reason: 'source_missing' };
      }
      snapshotDatabase(liveDb, result.filePath);
      log.info(`[DB EXPORT] Base de données exportée avec succès par ${currentUser?.login || 'SYSTEM'} vers : ${result.filePath}`);
      queries.insertAuditLog(
        currentUser?.login || 'SYSTEM',
        'EXPORT_DB',
        `Base de données exportée vers : ${result.filePath}`
      );
      return { success: true, filePath: result.filePath };
    } catch (err: any) {
      log.error('[DB EXPORT] Échec de l\'exportation de la base de données :', err);
      return { success: false, reason: err.message || String(err) };
    }
  });

  // DB IMPORT
  ipcMain.handle('database:import', async (_, currentUser?: any, password?: string) => {
    // Sécurité (P0 CRITIQUE) : ce handler REMPLACE PUREMENT ET SIMPLEMENT le fichier de base de
    // données de PRODUCTION (toutes les cartes de tous les sites + comptes utilisateurs) puis
    // relance l'application dessus (app.relaunch() plus bas) — l'action la plus destructive de
    // toute l'application. Avant ce correctif, AUCUN contrôle n'existait : le bouton
    // "Importation Technique" est exposé sur l'écran de connexion LUI-MÊME (LoginPage.tsx,
    // zone "Importation Technique (Base locale)"), donc AVANT toute authentification —
    // n'importe qui ayant accès au poste pouvait écraser la base de production par un fichier
    // arbitraire (sous réserve de l'extension .db/.sqlite et d'un en-tête SQLite valide), sans
    // même se connecter.
    // Comme aucune session serveur n'existe à cet écran (getSecureCurrentUser() y est
    // systématiquement null), le pattern verifyUserRole()/getSecureCurrentUser() utilisé
    // ailleurs dans ce fichier (ex. maintenance:clearAll) ne peut PAS s'appliquer ici : la seule
    // protection possible est une preuve de connaissance du mot de passe SUPER ADMIN réel,
    // vérifiée directement contre son hash en base — même fonction que le fallback de
    // hierarchy:verifyPassword quand aucun login n'est fourni. `currentUser` reste utilisé
    // UNIQUEMENT pour l'étiquette du log d'audit plus bas, jamais pour un contrôle d'accès.
    //
    // ⚠️ IMPACT UI CONNU (STOP & WARN — hors périmètre de cette intervention) : LoginPage.tsx
    // (handleImportDatabase, modale de confirmation ~ligne 340) appelle aujourd'hui
    // `window.api.database.import()` SANS mot de passe. Cet appel sera donc désormais
    // systématiquement rejeté ('unauthorized') tant que LoginPage.tsx n'aura pas été mis à jour
    // pour collecter le mot de passe SUPER ADMIN dans sa modale existante et le transmettre ici
    // — LoginPage.tsx n'étant pas dans le périmètre autorisé de cette tâche, ce correctif choisit
    // volontairement un état fail-closed (fonctionnalité de restauration d'urgence indisponible)
    // plutôt que de laisser un écrasement de la base de production accessible sans authentification.
    // Anti-bruteforce (2026-10-31) : mécanisme partagé avec hierarchy:verifyPassword, clé fixe
    // (écran sans session). Le verrou est vérifié AVANT toute comparaison bcrypt.
    const importLockRemainingMs = isVerifyPasswordLocked(DATABASE_IMPORT_ATTEMPT_KEY);
    if (importLockRemainingMs > 0) {
      log.warn(`[SECURITY] database:import bloqué (verrouillage anti-bruteforce actif, ${Math.ceil(importLockRemainingMs / 1000)}s restantes).`);
      return { success: false, reason: formatLockoutMessage(importLockRemainingMs, "d'importation") };
    }
    if (!password || !queries.verifySuperAdminPassword(password)) {
      if (password) registerVerifyPasswordAttempt(DATABASE_IMPORT_ATTEMPT_KEY, false);
      log.warn('[SECURITY] Accès refusé à database:import : mot de passe SUPER ADMIN manquant ou invalide.');
      return { success: false, reason: 'unauthorized' };
    }
    registerVerifyPasswordAttempt(DATABASE_IMPORT_ATTEMPT_KEY, true);

    try {
      const result = await dialog.showOpenDialog(mainWindow, {
        title: 'Sélectionner une base de données SQLite à importer',
        properties: ['openFile'],
        filters: [
          { name: 'Base de données SQLite', extensions: ['db', 'sqlite'] },
          { name: 'Tous les fichiers', extensions: ['*'] }
        ]
      });

      if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
        log.info('[DB IMPORT] Importation annulée par l\'utilisateur.');
        return { success: false, reason: 'cancelled' };
      }

      const importPath = result.filePaths[0];

      // Vérification de l'extension
      const ext = importPath.split('.').pop()?.toLowerCase();
      if (ext !== 'db' && ext !== 'sqlite') {
        log.warn(`[DB IMPORT] Fichier refusé (extension incorrecte) : ${importPath}`);
        return { success: false, reason: 'invalid_extension' };
      }

      // Vérification sommaire de l'en-tête SQLite
      const fd = openSync(importPath, 'r');
      const headerBuffer = Buffer.alloc(16);
      const bytesRead = readSync(fd, headerBuffer, 0, 16, 0);
      closeSync(fd);

      if (bytesRead < 16 || headerBuffer.toString('utf-8', 0, 15) !== 'SQLite format 3' || headerBuffer[15] !== 0) {
        log.warn(`[DB IMPORT] Fichier refusé (en-tête SQLite invalide) : ${importPath}`);
        return { success: false, reason: 'invalid_sqlite_header' };
      }

      const dbPath = getDbPath();
      const backupDir = getBackupDir();

      // Restauration contrôlée : copie isolée, validation, réparation FTS5 éventuelle dans la copie,
      // snapshot de sécurité de la base vivante, remplacement atomique, puis suppression du marqueur
      // RECOVERY_REQUIRED seulement après succès. Toute étape en échec laisse la base vivante intacte.
      let restore: RestoreOutcome;
      try {
        restore = performRestore({
          sourcePath: importPath,
          dbPath,
          backupDir,
          liveDb: getDatabase(),
          closeLive: () => closeDatabase(),
          targetVersion: SCHEMA_VERSION,
        });
      } catch (restoreErr: any) {
        log.warn(`[DB IMPORT] ${restoreErr.message}`);
        return { success: false, reason: 'invalid_database' };
      }
      const backupPath = restore.safetyPath ?? '(aucune)';
      log.info(`[DB IMPORT] Sauvegarde de sécurité : ${backupPath}`);
      if (restore.ftsRepaired.length > 0) log.warn(`[DB IMPORT] Index FTS5 reconstruit dans la copie : ${restore.ftsRepaired.join(', ')}`);
      log.info(`[DB IMPORT] Base de données remplacée avec succès depuis ${importPath} par ${currentUser?.login || 'SYSTEM'}`);

      // Essayer d'enregistrer l'audit dans la nouvelle base importée
      try {
        const tempDb = await initDatabase();
        
        // Créer la table si elle n'existe pas
        try {
          tempDb.exec(`
            CREATE TABLE IF NOT EXISTS t_audit_log (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              utilisateur TEXT,
              action TEXT,
              details TEXT,
              date_creation TEXT DEFAULT (datetime('now'))
            );
          `);
        } catch (tableErr) {
          log.warn("[DB IMPORT] Impossible de créer ou vérifier la table t_audit_log :", tableErr);
        }

        // Insérer le log d'audit
        try {
          tempDb.prepare(`
            INSERT INTO t_audit_log (utilisateur, action, details, date_creation)
            VALUES (?, ?, ?, datetime('now'))
          `).run(
            currentUser?.login || 'SYSTEM',
            'IMPORT_DB',
            `Base de données importée depuis : ${importPath}. Sauvegarde de sécurité créée à : ${backupPath}`
          );
          log.info('[DB IMPORT] Log d\'audit inséré dans la base importée.');
        } catch (insertErr) {
          log.warn("[DB IMPORT] Table d'audit manquante ou erreur d'insertion dans la base importée, log ignoré :", insertErr);
        }
      } catch (logErr) {
        log.warn("[DB IMPORT] Erreur générale lors de la journalisation de l'audit d'importation (log ignoré) :", logErr);
      } finally {
        closeDatabase();
      }

      // Relaunch de l'application
      log.info('[DB IMPORT] Déclenchement du redémarrage de l\'application...');
      app.relaunch();
      app.exit(0);

      return { success: true };
    } catch (err: any) {
      log.error('[DB IMPORT] Échec de l\'importation de la base de données :', err);
      return { success: false, reason: err.message || String(err) };
    }
  });

  // USER PROFILE
  ipcMain.handle('auth:updateSelfProfile', async (_, _userId: number, data: any) => {
    const userLogin = getCurrentUserLogin() || 'SYSTEM';

    // Sécurité (P1) : l'identité ciblée par la mise à jour DOIT provenir de la
    // session serveur réelle (getSecureCurrentUser), jamais du paramètre client
    // `userId` — celui-ci était auparavant transmis tel quel par le renderer et
    // aurait permis à un appel IPC forgé de modifier le profil (et désormais le
    // login) de n'importe quel autre utilisateur. Le paramètre client `_userId`
    // est conservé dans la signature pour compatibilité mais n'est plus utilisé.
    const secureUser = getSecureCurrentUser();
    if (!secureUser) {
      throw new Error("Session invalide.");
    }
    const userId = secureUser.id_user;

    // Déterminer s'il y a un changement de mot de passe
    const hasPasswordChange = !!data.password;
    
    // Déterminer s'il y a d'autres préférences modifiées
    const preferencesModifiees: Record<string, any> = {};
    if (data.nom_user !== undefined) preferencesModifiees.nom_user = data.nom_user;
    if (data.prenom_user !== undefined) preferencesModifiees.prenom_user = data.prenom_user;
    if (data.email !== undefined) preferencesModifiees.email = data.email;
    if (data.telephone !== undefined) preferencesModifiees.telephone = data.telephone;
    
    const hasPreferencesChange = Object.keys(preferencesModifiees).length > 0;

    try {
      const result = await queries.updateSelfProfile(userId, data);
      
      if (result && result.success) {
        // En cas de succès
        if (hasPreferencesChange) {
          logAudit(userLogin, 'PROFIL_MAJ_PREFERENCES', { changement_effectue: preferencesModifiees });
        }
        if (hasPasswordChange) {
          logAudit(userLogin, 'PROFIL_MAJ_PASSWORD', { succes: true });
        }
      }
      return result;
    } catch (err: any) {
      log.error('[auth:updateSelfProfile] Error updating profile:', err);
      // Toute modification de mot de passe qui échoue est une action de haute sécurité à journaliser immédiatement
      if (hasPasswordChange) {
        logAudit(userLogin, 'PROFIL_ERREUR_PASSWORD', { 
          login: userLogin, 
          erreur: err.message || String(err)
        });
      }
      throw err;
    }
  });


  // AUDIT LOGS
  ipcMain.handle('audit:getPage', async (_, offset: number, limit: number) => {
    try {
      // Sécurité : le cantonnement ADMIN_CENTRE était auparavant décidé à partir du paramètre
      // client `currentUser` (role/centre_id falsifiables) — un ADMIN_CENTRE pouvait forger un
      // rôle différent pour voir les audits de tout le site. Dérivé désormais de la session
      // serveur réelle.
      // Sécurité (P1) : verifyUserRole ajouté — ce handler n'avait auparavant aucun contrôle de
      // rôle serveur (seul le cantonnement centre existait). Périmètre aligné sur l'usage
      // légitime (LogsPage.tsx, route protégée SUPER ADMIN / ADMINISTRATEUR_SITE / ADMIN_CENTRE),
      // même liste que audit:delete ci-dessous.
      const secureUser = getSecureCurrentUser();
      if (!secureUser || !verifyUserRole(secureUser.id_user, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE'])) {
        log.warn('[SECURITY] Accès refusé à audit:getPage : session invalide ou rôle non autorisé.');
        throw new Error("Accès refusé. Session ou rôle non autorisé à consulter les journaux d'audit.");
      }
      const restrictCentreId = secureUser?.role === 'ADMIN_CENTRE' ? secureUser?.centre_id : undefined;
      return queries.getAuditLogsPage(offset, limit, restrictCentreId);
    } catch (e) {
      log.error('IPC Error: audit:getPage', e);
      throw e;
    }
  });

  ipcMain.handle('audit:delete', async (_, id: number) => {
    try {
      // Securite : identite derivee exclusivement de la session serveur (non falsifiable via IPC).
      const secureUser = getSecureCurrentUser();
      const userId = secureUser?.id_user;
      if (!userId || !verifyUserRole(userId, ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE'])) {
        log.warn('[SECURITY] Acces refuse a audit:delete : session invalide ou role non autorise.');
        throw new Error("Accès refusé. Session ou rôle non autorisé à supprimer les audits.");
      }
      queries.deleteAuditLog(id);
      queries.insertAuditLog(
        secureUser?.login || 'ADMIN',
        'VALIDATION',
        `Suppression de l'entrée d'audit ID ${id} par l'administrateur.`
      );
      return { success: true };
    } catch (e) {
      log.error('IPC Error: audit:delete', e);
      throw e;
    }
  });

  // RENDERER LOG RELAYS
  ipcMain.on('log:info', (_, message) => {
    log.info('[Renderer]', message);
  });
  ipcMain.on('log:error', (_, data) => {
    log.error('[Renderer]', data.message, data.error || '');
  });
  ipcMain.on('log:warn', (_, message) => {
    log.warn('[Renderer]', message);
  });

  // FIRST LAUNCH VERIFICATION
  ipcMain.handle('app:checkFirstLaunch', async () => {
    try {
      const db = getDatabase();
      if (!db) return { isFirstLaunch: false };
      
      const row = db.prepare('SELECT COUNT(*) as count FROM t_users').get() as { count: number } | undefined;
      const count = row ? row.count : 0;
      log.info(`[FIRST LAUNCH] Nombre d'utilisateurs en base : ${count}`);
      return { isFirstLaunch: count === 0 };
    } catch (e) {
      log.error('[FIRST LAUNCH] Erreur lors du check de premier démarrage :', e);
      return { isFirstLaunch: false };
    }
  });



  // OPEN EXTERNAL LINK
  ipcMain.handle('app:openExternal', async (_, url: string) => {
    try {
      if (url && (url.startsWith('http://') || url.startsWith('https://'))) {
        await shell.openExternal(url);
        return { success: true };
      }
      return { success: false, error: 'URL invalide ou non sécurisée' };
    } catch (err: any) {
      log.error("[SHELL] Échec d'ouverture de l'URL externe :", err);
      return { success: false, error: err.message };
    }
  });

  // LOGISTIQUE HANDLERS
  try {
    const db = getDatabase();
    if (db) {
      db.prepare(`
        CREATE TABLE IF NOT EXISTS t_logistique_lots (
          lot_id TEXT PRIMARY KEY,
          quantite INTEGER,
          centre_origine TEXT,
          statut TEXT DEFAULT 'RECU',
          nombre_cartes_triees INTEGER DEFAULT 0,
          centre_destination TEXT
        );
      `).run();

      db.prepare(`
        CREATE TABLE IF NOT EXISTS t_logistique_inventaire (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          centre_id TEXT,
          ecart_constate INTEGER,
          note_agent TEXT,
          date_creation TEXT DEFAULT (datetime('now'))
        );
      `).run();
    }
  } catch (err) {
    log.error("[LOGIQUE LOGISTIQUE] Erreur d'initialisation des tables logistiques :", err);
  }

  ipcMain.handle('logistique:recevoirLot', async (_, payload: { lot_id: string; quantite: number; centre_origine: string }) => {
    const agent = getCurrentUserLogin() || 'system';
    try {
      if (!payload.lot_id || payload.quantite === undefined || !payload.centre_origine) {
        throw new Error("Champs requis manquants: lot_id, quantite, centre_origine.");
      }
      
      const db = getDatabase();
      if (!db) throw new Error("Base de données indisponible");

      db.prepare(`
        INSERT OR REPLACE INTO t_logistique_lots (lot_id, quantite, centre_origine, statut)
        VALUES (?, ?, ?, 'RECU');
      `).run(payload.lot_id, payload.quantite, payload.centre_origine);

      logAudit(
        agent,
        'LOG_RECEPTION',
        JSON.stringify({
          lot_id: payload.lot_id,
          quantite: payload.quantite,
          centre_origine: payload.centre_origine
        })
      );
      return { success: true };
    } catch (err: any) {
      log.error("[LOGISTIQUE] Erreur recevoirLot :", err);
      logAudit(
        agent,
        'LOG_ERREUR_LOGISTIQUE',
        JSON.stringify({
          action: 'LOG_RECEPTION',
          error: err.message || String(err),
          payload
        })
      );
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('logistique:triCartes', async (_, payload: { lot_id: string; nombre_cartes_triées: number; statut_tri: string }) => {
    const agent = getCurrentUserLogin() || 'system';
    try {
      if (!payload.lot_id || payload.nombre_cartes_triées === undefined || !payload.statut_tri) {
        throw new Error("Champs requis manquants: lot_id, nombre_cartes_triées, statut_tri.");
      }

      const db = getDatabase();
      if (!db) throw new Error("Base de données indisponible");

      db.prepare(`
        UPDATE t_logistique_lots 
        SET nombre_cartes_triees = ?, statut = ?
        WHERE lot_id = ?;
      `).run(payload.nombre_cartes_triées, payload.statut_tri, payload.lot_id);

      logAudit(
        agent,
        'LOG_TRI',
        JSON.stringify({
          lot_id: payload.lot_id,
          nombre_cartes_triées: payload.nombre_cartes_triées,
          statut_tri: payload.statut_tri
        })
      );
      return { success: true };
    } catch (err: any) {
      log.error("[LOGISTIQUE] Erreur triCartes :", err);
      logAudit(
        agent,
        'LOG_ERREUR_LOGISTIQUE',
        JSON.stringify({
          action: 'LOG_TRI',
          error: err.message || String(err),
          payload
        })
      );
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('logistique:transfertCentre', async (_, payload: { lot_id: string; centre_destination: string; nombre_cartes: number }) => {
    const agent = getCurrentUserLogin() || 'system';
    try {
      if (!payload.lot_id || !payload.centre_destination || payload.nombre_cartes === undefined) {
        throw new Error("Champs requis manquants: lot_id, centre_destination, nombre_cartes.");
      }

      const db = getDatabase();
      if (!db) throw new Error("Base de données indisponible");

      const lot = db.prepare("SELECT * FROM t_logistique_lots WHERE lot_id = ?").get(payload.lot_id);
      if (!lot) {
        throw new Error(`Le lot avec l'identifiant ${payload.lot_id} n'existe pas.`);
      }

      db.prepare(`
        UPDATE t_logistique_lots
        SET centre_destination = ?, quantite = ?, statut = 'TRANSFERE'
        WHERE lot_id = ?;
      `).run(payload.centre_destination, payload.nombre_cartes, payload.lot_id);

      logAudit(
        agent,
        'LOG_TRANSFERT',
        JSON.stringify({
          lot_id: payload.lot_id,
          centre_destination: payload.centre_destination,
          nombre_cartes: payload.nombre_cartes
        })
      );
      return { success: true };
    } catch (err: any) {
      log.error("[LOGISTIQUE] Erreur transfertCentre :", err);
      logAudit(
        agent,
        'LOG_ERREUR_LOGISTIQUE',
        JSON.stringify({
          action: 'LOG_TRANSFERT',
          error: err.message || String(err),
          payload
        })
      );
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('logistique:inventairePhysique', async (_, payload: { centre_id: string | number; ecart_constaté: number; note_agent: string }) => {
    const agent = getCurrentUserLogin() || 'system';
    try {
      if (payload.centre_id === undefined || payload.ecart_constaté === undefined || payload.note_agent === undefined) {
        throw new Error("Champs requis manquants: centre_id, ecart_constaté, note_agent.");
      }

      const db = getDatabase();
      if (!db) throw new Error("Base de données indisponible");

      db.prepare(`
        INSERT INTO t_logistique_inventaire (centre_id, ecart_constate, note_agent)
        VALUES (?, ?, ?);
      `).run(String(payload.centre_id), payload.ecart_constaté, payload.note_agent);

      logAudit(
        agent,
        'LOG_INVENTAIRE',
        JSON.stringify({
          centre_id: payload.centre_id,
          ecart_constaté: payload.ecart_constaté,
          note_agent: payload.note_agent
        })
      );
      return { success: true };
    } catch (err: any) {
      log.error("[LOGISTIQUE] Erreur inventairePhysique :", err);
      logAudit(
        agent,
        'LOG_ERREUR_LOGISTIQUE',
        JSON.stringify({
          action: 'LOG_INVENTAIRE',
          error: err.message || String(err),
          payload
        })
      );
      return { success: false, error: err.message };
    }
  });

  // APUREMENT HANDLERS
  ipcMain.handle('apurement:validerEcart', async (_, payload: { lot_id: string; ecart_initial: number; motif_apurement: string; nouvel_etat_stock: number; confirme: boolean }) => {
    const agent = getCurrentUserLogin() || 'system';
    try {
      if (!payload || payload.confirme !== true) {
        throw new Error("Opération non autorisée : confirmation explicite requise.");
      }

      if (!payload.lot_id || payload.ecart_initial === undefined || !payload.motif_apurement || payload.nouvel_etat_stock === undefined) {
        throw new Error("Champs requis manquants: lot_id, ecart_initial, motif_apurement, nouvel_etat_stock.");
      }

      if (payload.nouvel_etat_stock < 0) {
        throw new Error("SQLITE_CONSTRAINT: Stock négatif impossible");
      }

      const db = getDatabase();
      if (!db) throw new Error("Base de données indisponible");

      db.prepare(`
        CREATE TABLE IF NOT EXISTS t_apurements (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          lot_id TEXT,
          ecart_initial INTEGER,
          motif_apurement TEXT,
          nouvel_etat_stock INTEGER,
          date_apurement TEXT DEFAULT (datetime('now')),
          agent_responsable TEXT
        );
      `).run();

      const stmt = db.prepare(`
        INSERT INTO t_apurements (lot_id, ecart_initial, motif_apurement, nouvel_etat_stock, agent_responsable)
        VALUES (?, ?, ?, ?, ?);
      `);
      const info = stmt.run(payload.lot_id, payload.ecart_initial, payload.motif_apurement, payload.nouvel_etat_stock, agent);
      const opId = info.lastInsertRowid;

      logAudit(
        agent,
        'APUREMENT_VALIDATION',
        JSON.stringify({
          id_operation: opId,
          lot_id: payload.lot_id,
          ecart_initial: payload.ecart_initial,
          motif_apurement: payload.motif_apurement,
          nouvel_etat_stock: payload.nouvel_etat_stock,
          agent_responsable: agent
        })
      );

      return { success: true, id: opId };
    } catch (err: any) {
      log.error("[APUREMENT] Erreur validerEcart :", err);
      logAudit(
        agent,
        'APUREMENT_ERREUR',
        JSON.stringify({
          action: 'APUREMENT_VALIDATION',
          error: err.message || String(err),
          lot_id: payload?.lot_id,
          ecart_initial: payload?.ecart_initial,
          nouvel_etat_stock: payload?.nouvel_etat_stock
        })
      );
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('apurement:annulerOperation', async (_, payload: { id_operation: number; motif_annulation: string }) => {
    const agent = getCurrentUserLogin() || 'system';
    try {
      if (!payload || !payload.id_operation || !payload.motif_annulation) {
        throw new Error("Champs requis manquants: id_operation, motif_annulation.");
      }

      logAudit(
        agent,
        'APUREMENT_ANNULATION',
        JSON.stringify({
          id_operation: payload.id_operation,
          motif_annulation: payload.motif_annulation,
          agent_responsable: agent
        })
      );
      return { success: true };
    } catch (err: any) {
      log.error("[APUREMENT] Erreur annulerOperation :", err);
      logAudit(
        agent,
        'APUREMENT_ERREUR',
        JSON.stringify({
          action: 'APUREMENT_ANNULATION',
          error: err.message || String(err),
          id_operation: payload?.id_operation
        })
      );
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('apurement:genererPv', async (_, payload: { date_pv: string; agent_responsable: string; references_lots: string[] }) => {
    const agent = getCurrentUserLogin() || 'system';
    try {
      if (!payload || !payload.date_pv || !payload.agent_responsable || !payload.references_lots) {
        throw new Error("Champs requis manquants: date_pv, agent_responsable, references_lots.");
      }

      logAudit(
        agent,
        'APUREMENT_GENERATION_PV',
        JSON.stringify({
          date_pv: payload.date_pv,
          agent_responsable: payload.agent_responsable,
          references_lots: payload.references_lots
        })
      );
      return { success: true };
    } catch (err: any) {
      log.error("[APUREMENT] Erreur genererPv :", err);
      logAudit(
        agent,
        'APUREMENT_ERREUR',
        JSON.stringify({
          action: 'APUREMENT_GENERATION_PV',
          error: err.message || String(err),
          date_pv: payload?.date_pv
        })
      );
      return { success: false, error: err.message };
    }
  });

  // --- QUEUE / FILE D'ATTENTE HANDLERS ---
  ipcMain.handle('queue:addBeneficiaire', async (_, payload: { id_beneficiaire: number; centre_id: number; heure_arrivee: string }) => {
    const userLogin = getCurrentUserLogin() || 'SYSTEM';
    try {
      logAudit(
        userLogin,
        'QUEUE_ENREGISTREMENT',
        JSON.stringify({
          id_beneficiaire: payload.id_beneficiaire,
          centre_id: payload.centre_id,
          heure_arrivee: payload.heure_arrivee
        })
      );
      return { success: true };
    } catch (e) {
      log.error('IPC Error: queue:addBeneficiaire', e);
      throw e;
    }
  });

  ipcMain.handle('queue:appelGuichet', async (_, payload: { id_beneficiaire: number; numero_guichet: string; agent_id: number; heure_arrivee?: string }) => {
    const userLogin = getCurrentUserLogin() || 'SYSTEM';
    try {
      logAudit(
        userLogin,
        'QUEUE_APPEL',
        JSON.stringify({
          id_beneficiaire: payload.id_beneficiaire,
          numero_guichet: payload.numero_guichet,
          agent_id: payload.agent_id
        })
      );

      // Calcul du temps d'attente et alerte critique (60 minutes) de manière asynchrone
      setImmediate(() => {
        try {
          let heureArrivee = payload.heure_arrivee;
          const db = getDatabase();
          if (!heureArrivee && db) {
            const row = db.prepare(`
              SELECT details FROM t_audit_log 
              WHERE action = 'QUEUE_ENREGISTREMENT' 
                AND details LIKE ? 
              ORDER BY id DESC LIMIT 1
            `).get(`%"id_beneficiaire":${payload.id_beneficiaire}%`) as { details: string } | undefined;
            
            if (row && row.details) {
              const parsed = JSON.parse(row.details);
              if (parsed && parsed.heure_arrivee) {
                heureArrivee = parsed.heure_arrivee;
              }
            }
          }

          if (heureArrivee) {
            const arrivee = new Date(heureArrivee).getTime();
            const appel = Date.now();
            const diffMinutes = (appel - arrivee) / (1000 * 60);

            if (diffMinutes > 60) {
              logAudit(
                userLogin,
                'FILE_ATTENTE_CRITIQUE',
                JSON.stringify({
                  id_beneficiaire: payload.id_beneficiaire,
                  heure_arrivee: heureArrivee,
                  heure_appel: new Date(appel).toISOString(),
                  temps_attente_minutes: Math.round(diffMinutes),
                  message: `Alerte : Le bénéficiaire ${payload.id_beneficiaire} a attendu ${Math.round(diffMinutes)} minutes avant d'être appelé.`
                })
              );
            }
          }
        } catch (err) {
          log.error('Error during queue waiting time check:', err);
        }
      });

      return { success: true };
    } catch (e) {
      log.error('IPC Error: queue:appelGuichet', e);
      throw e;
    }
  });

  ipcMain.handle('queue:cloturePassage', async (_, payload: { id_beneficiaire: number; temps_traitement_secondes: number; statut_final: string }) => {
    const userLogin = getCurrentUserLogin() || 'SYSTEM';
    try {
      logAudit(
        userLogin,
        'QUEUE_CLOTURE',
        JSON.stringify({
          id_beneficiaire: payload.id_beneficiaire,
          temps_traitement_secondes: payload.temps_traitement_secondes,
          statut_final: payload.statut_final
        })
      );
      return { success: true };
    } catch (e) {
      log.error('IPC Error: queue:cloturePassage', e);
      throw e;
    }
  });

  // --- RETRAIT HANDLERS ---
  ipcMain.handle('retrait:validerRetrait', async (_, payload: { id_carte: number; id_beneficiaire: number; guichet_id: string }) => {
    const agent = getCurrentUserLogin() || 'system';
    try {
      if (!payload.id_carte || !payload.id_beneficiaire || !payload.guichet_id) {
        throw new Error("Champs requis manquants: id_carte, id_beneficiaire, guichet_id.");
      }

      const db = getDatabase();
      if (!db) throw new Error("Base de données indisponible");

      // Vérifier le statut de la carte
      const carte = db.prepare("SELECT statut, noms, prenoms FROM t_cartes WHERE id_carte = ?").get(payload.id_carte) as { statut: string, noms: string, prenoms: string } | undefined;
      if (!carte) {
        throw new Error(`La carte avec l'identifiant ${payload.id_carte} n'existe pas.`);
      }

      if (carte.statut === 'DELIVRE' || carte.statut === 'RETIRE' || carte.statut === 'DISTRIBUEE') {
        // Tentative de retrait d'une carte déjà remise
        // Log alerte de sécurité majeure : RETRAIT_DOUBLE_TENTATIVE de manière strictement asynchrone (setImmediate)
        setImmediate(() => {
          logAudit(
            agent,
            'RETRAIT_DOUBLE_TENTATIVE',
            JSON.stringify({
              id_carte: payload.id_carte,
              id_beneficiaire: payload.id_beneficiaire,
              guichet_id: payload.guichet_id,
              agent,
              message: `Alerte de sécurité majeure : tentative de double retrait pour la carte ID ${payload.id_carte}`
            })
          );
        });
        return { success: false, error: "Carte déjà délivrée (double tentative détectée)" };
      }

      // Marquer la carte comme remise (DELIVRE)
      db.prepare(`
        UPDATE t_cartes
        SET statut = 'DELIVRE',
            date_delivrance = datetime('now'),
            agent_distributeur = ?,
            centre_retrait = (SELECT nom FROM t_centres WHERE id = ?),
            updated_at = datetime('now'),
            is_dirty = 1
        WHERE id_carte = ?;
      `).run(agent, payload.guichet_id, payload.id_carte);

      // Audit log asynchrone via setImmediate
      setImmediate(() => {
        logAudit(
          agent,
          'RETRAIT_VALIDATION',
          JSON.stringify({
            id_carte: payload.id_carte,
            id_beneficiaire: payload.id_beneficiaire,
            guichet_id: payload.guichet_id
          })
        );
      });

      return { success: true };
    } catch (err: any) {
      log.error("[RETRAIT] Erreur validerRetrait :", err);
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('retrait:annulerRetrait', async (_, payload: { id_carte: number; motif_annulation: string }) => {
    const agent = getCurrentUserLogin() || 'system';
    try {
      if (!payload.id_carte || !payload.motif_annulation) {
        throw new Error("Champs requis manquants: id_carte, motif_annulation.");
      }

      const db = getDatabase();
      if (!db) throw new Error("Base de données indisponible");

      db.prepare(`
        UPDATE t_cartes
        SET statut = 'EN STOCK',
            date_delivrance = NULL,
            agent_distributeur = NULL,
            nom_retirant = NULL,
            num_retirant = NULL,
            updated_at = datetime('now'),
            is_dirty = 1
        WHERE id_carte = ?;
      `).run(payload.id_carte);

      setImmediate(() => {
        logAudit(
          agent,
          'RETRAIT_ANNULATION',
          JSON.stringify({
            id_carte: payload.id_carte,
            motif_annulation: payload.motif_annulation
          })
        );
      });

      return { success: true };
    } catch (err: any) {
      log.error("[RETRAIT] Erreur annulerRetrait :", err);
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('retrait:genererRecu', async (_, payload: { id_carte: number; numero_recu: string }) => {
    const agent = getCurrentUserLogin() || 'system';
    try {
      if (!payload.id_carte || !payload.numero_recu) {
        throw new Error("Champs requis manquants: id_carte, numero_recu.");
      }

      setImmediate(() => {
        logAudit(
          agent,
          'RETRAIT_RECU_IMPRIME',
          JSON.stringify({
            id_carte: payload.id_carte,
            numero_recu: payload.numero_recu
          })
        );
      });

      return { success: true };
    } catch (err: any) {
      log.error("[RETRAIT] Erreur genererRecu :", err);
      return { success: false, error: err.message };
    }
  });

  // --- PILOTAGE DASHBOARD ADMIN CENTRE ---
  ipcMain.handle('admin:toggleGuichet', async (_, payload: { id_guichet: string | number; nouvel_etat: boolean; motif_changement: string }) => {
    const userLogin = getCurrentUserLogin() || 'SYSTEM';
    try {
      if (payload.id_guichet === undefined || payload.nouvel_etat === undefined) {
        throw new Error("Champs requis manquants: id_guichet, nouvel_etat.");
      }

      // Audit de l'action de pilotage du guichet
      setImmediate(() => {
        logAudit(
          userLogin,
          'ADMIN_GUICHET_TOGGLE',
          {
            id_guichet: payload.id_guichet,
            nouvel_etat: payload.nouvel_etat,
            motif_changement: payload.motif_changement || ''
          }
        );

        // Si le guichet est fermé (nouvel_etat === false) et que c'est une réduction critique
        // (Par exemple, fermeture entraînant une réduction critique du service)
        // La consigne demande : "Si une action réduit la capacité d'accueil de plus de 50%, logue une alerte 'ADMIN_CAPACITE_REDUITE_CRITIQUE' avec le login"
        // Nous allons tracer si le motif indique une coupure importante ou si nouvel_etat est false
        if (payload.nouvel_etat === false) {
          logAudit(
            userLogin,
            'ADMIN_CAPACITE_REDUITE_CRITIQUE',
            {
              login: userLogin,
              id_guichet: payload.id_guichet,
              raison: `Fermeture de guichet entraînant une réduction de capacité (Motif: ${payload.motif_changement || 'non spécifié'})`
            }
          );
        }
      });

      return { success: true };
    } catch (err: any) {
      log.error("[ADMIN PILOTAGE] Erreur toggleGuichet :", err);
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('admin:updateQuota', async (_, payload: { nuevo_quota: number; type_service: string; quota_ancien?: number }) => {
    const userLogin = getCurrentUserLogin() || 'SYSTEM';
    try {
      if (payload.nuevo_quota === undefined || !payload.type_service) {
        throw new Error("Champs requis manquants: nuevo_quota, type_service.");
      }

      setImmediate(() => {
        logAudit(
          userLogin,
          'ADMIN_QUOTA_UPDATE',
          {
            nouveau_quota: payload.nuevo_quota,
            type_service: payload.type_service
          }
        );

        // Si le quota est réduit de plus de 50% par rapport à l'ancien quota
        if (payload.quota_ancien && payload.quota_ancien > 0) {
          const ratio = payload.nuevo_quota / payload.quota_ancien;
          if (ratio <= 0.5) {
            logAudit(
              userLogin,
              'ADMIN_CAPACITE_REDUITE_CRITIQUE',
              {
                login: userLogin,
                type_service: payload.type_service,
                nouveau_quota: payload.nuevo_quota,
                quota_ancien: payload.quota_ancien,
                message: `Réduction de quota de plus de 50% (ancien: ${payload.quota_ancien}, nouveau: ${payload.nuevo_quota})`
              }
            );
          }
        }
      });

      return { success: true };
    } catch (err: any) {
      log.error("[ADMIN PILOTAGE] Erreur updateQuota :", err);
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('admin:resetAlertes', async (_, payload: { type_alerte_reset: string; zone_concernee: string }) => {
    const userLogin = getCurrentUserLogin() || 'SYSTEM';
    try {
      if (!payload.type_alerte_reset || !payload.zone_concernee) {
        throw new Error("Champs requis manquants: type_alerte_reset, zone_concernee.");
      }

      setImmediate(() => {
        logAudit(
          userLogin,
          'ADMIN_ALERTE_RESET',
          {
            type_alerte_reset: payload.type_alerte_reset,
            zone_concernee: payload.zone_concernee
          }
        );
      });

      return { success: true };
    } catch (err: any) {
      log.error("[ADMIN PILOTAGE] Erreur resetAlertes :", err);
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('sync:pullCentres', async (_, siteId: number, currentUser?: any) => {
    try {
      const secureUser = getSecureCurrentUser();
      if (!secureUser) throw new Error("Session invalide.");
      siteId = secureUser.role === 'SUPER ADMIN' ? Number(siteId) : secureUser.site_id;

      return await queries.pullCentresFromCloud(Number(siteId));
    } catch (error: any) {
      log.error('Erreur lors de la recup des centres :', error);
      return { success: false, message: error.message };
    }
  });

  ipcMain.handle('sync:forceCentres', async (_, siteId: number, currentUser?: any) => {
    try {
      const secureUser = getSecureCurrentUser();
      if (!secureUser) throw new Error("Session invalide.");
      siteId = secureUser.role === 'SUPER ADMIN' ? Number(siteId) : secureUser.site_id;

      return await queries.forceCentresSync(Number(siteId));
    } catch (error: any) {
      log.error("Erreur lors de l'envoi des centres :", error);
      return { success: false, message: error.message };
    }
  });


  log.info('All IPC handlers registered');
}

