import Database from 'better-sqlite3';
import { dirname, join } from 'path';
import log from 'electron-log';
import { randomBytes } from 'crypto';
import { hashPassword, verifyPassword } from '../auth/local-auth';
import { mapCardPayload } from '../sync/payload-mapper';
import { RecoveryRequiredError, RecoveryInfo, readRecoveryMarker, writeRecoveryMarker, snapshotDatabase, validateDatabase, countCriticalRows, planFtsRepair, repairFtsDrift } from './recovery';
import { InsufficientDiskSpaceError, assertMigrationBackupDiskSpace, scheduleMigrationBackupPurge } from './migration-disk-guard';

export const SCHEMA_VERSION = 74;

/** Migrations qui prennent une sauvegarde complète (VACUUM INTO) dans backups_migrations. */
const MIGRATIONS_WITH_FULL_BACKUP = [54, 60, 64, 74];

export function runMigrations(db: Database.Database): void {
  const dbPath = (db as any).name as string;

  // Marqueur RECOVERY_REQUIRED : aucun démarrage automatique (ni migration, ni rejeu, ni réinstallation).
  // Sortir de cet état passe uniquement par une restauration validée (performRestore).
  const marker = readRecoveryMarker(dbPath);
  if (marker) {
    log.error(`[MIGRATION] Base en RECOVERY_REQUIRED (${marker.reason}) : démarrage automatique refusé.`);
    throw new RecoveryRequiredError(marker);
  }

  const currentVersion = db.pragma('user_version', { simple: true }) as number;
  const hasUserTables = (db.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get() as { c: number }).c > 0;
  // Installation neuve = base absente (aucune table, user_version 0).
  const isFreshInstall = currentVersion === 0 && !hasUserTables;
  const pending = currentVersion < SCHEMA_VERSION;
  log.info(`[MIGRATION] Version du schéma actuelle : ${currentVersion}, cible : ${SCHEMA_VERSION}${isFreshInstall ? ' (installation neuve)' : ''}`);

  // Contrat : user_version 0 avec des tables = base existante de version inconnue. Rien n'est rejoué
  // (un rejeu depuis V1 sur un schéma moderne échoue) ni écrit : RECOVERY_REQUIRED directement.
  if (currentVersion === 0 && hasUserTables) {
    throw enterRecoveryRequired(db, dbPath, 0, new Error('user_version = 0 sur une base contenant déjà des tables : version indéterminée, aucune migration rejouée automatiquement'));
  }

  // Contrôle d'espace disque AVANT toute écriture, si la séquence en attente contient une migration
  // à sauvegarde complète : un manque de place lève InsufficientDiskSpaceError ici, hors du try
  // ci-dessous (donc sans RECOVERY_REQUIRED ni écriture). Lecture seule ; statfs indisponible → non bloquant.
  if (pending && !isFreshInstall && MIGRATIONS_WITH_FULL_BACKUP.some(v => currentVersion < v)) {
    assertMigrationBackupDiskSpace(dbPath, `V${currentVersion}→V${SCHEMA_VERSION}`);
  }

  const before = pending && !isFreshInstall ? countCriticalRows(db) : null;

  try {
    // 1. Migration
    if (isFreshInstall) {
      log.info('New database installation: schéma initial créé directement');
      migrateV1(db);
      migrateV71(db);
      migrateV72(db);
      migrateV73(db);
    } else {
      runMigrationSequence(db, currentVersion);
    }

    // Filets de sécurité (colonnes, puis intégrité structurelle — peut rejouer migrateV60).
    migrateV27_safetyNet(db);
    migrateV66_structuralIntegrityNet(db);
    // Filet V72 inconditionnel : si V72 a échoué lors d'un rejeu de V64 par le filet V66 (erreur
    // avalée par V66), la base peut être estampillée 72 avec la FK de t_logs encore cassée. Sur
    // base saine : lectures sqlite_master/PRAGMA uniquement, aucune écriture. Non bloquant, comme V66.
    try {
      migrateV72(db);
    } catch (e: any) {
      log.error('[MIGRATION V72] Échec du filet de réparation de t_logs (non bloquant, prochaine tentative au démarrage suivant) :', e.message);
    }
    // Passe de sécurité locale (non versionnée, idempotente, jamais bloquante — try/catch interne) :
    // désactive le compte 'superadmin' seed resté au mot de passe par défaut. Aucune écriture cloud.
    disableDefaultSuperadminAccounts(db);

    // 2. Réinstallation canonique des triggers FTS5 : migrateV60 (RENAME/DROP de t_cartes) et les
    // passes ci-dessus suppriment les triggers. Installation centralisée, avant toute validation.
    db.transaction(() => installCanonicalFtsTriggers(db))();

    if (pending) {
      // 3. Validation structurelle et FTS5 (user_version pas encore estampillé)
      let report = validateDatabase(db);
      const plan = planFtsRepair(report);
      if (plan === 'stop') {
        throw new Error(`Validation post-migration échouée : ${report.failures.join(' | ')}`);
      }
      if (plan === 'rebuild') {
        // 4-5. Dérive FTS5 seule : reconstruction contrôlée de l'index (aucune autre anomalie)
        log.warn(`[MIGRATION] Dérive FTS5 existante détectée (${report.ftsDrift.join(', ')}) : reconstruction contrôlée.`);
        repairFtsDrift(db, report);
        // 6. Validation FTS5 après reconstruction
        report = validateDatabase(db);
        if (!report.ok) {
          throw new Error(`Validation après reconstruction FTS5 échouée : ${report.failures.join(' | ')}`);
        }
      }

      // 7. Données critiques inchangées par la migration et la reconstruction
      if (before) {
        const after = countCriticalRows(db);
        for (const table of Object.keys(before)) {
          if (before[table] !== -1 && before[table] !== after[table]) {
            throw new Error(`Données critiques modifiées par la migration : ${table} ${before[table]} → ${after[table]}`);
          }
        }
      }
      log.info('[MIGRATION] Validation post-migration réussie (intégrité, schéma, triggers, FTS5 simple et strict, données critiques).');
    }

    // 8. user_version final : uniquement après migration complète et validation réussie
    db.pragma(`user_version = ${SCHEMA_VERSION}`);
    const stamped = db.pragma('user_version', { simple: true }) as number;
    if (stamped !== SCHEMA_VERSION) {
      throw new Error(`user_version non persisté : attendu ${SCHEMA_VERSION}, obtenu ${stamped}`);
    }
    // 9. Migration considérée réussie
    log.info('[MIGRATION] Toutes les migrations terminées avec succès.');
  } catch (err) {
    // Espace disque insuffisant (contrôle d'une migration à sauvegarde complète) : levé avant la
    // sauvegarde et avant la reconstruction de cette migration. Pas de RECOVERY_REQUIRED (son
    // snapshot écrirait une copie complète de plus sur un disque déjà plein) ; user_version non
    // estampillé, les migrations déjà validées de la séquence seront rejouées (idempotentes) au
    // prochain démarrage. L'appelant affiche le message et arrête l'application.
    if (err instanceof InsufficientDiskSpaceError) throw err;
    throw enterRecoveryRequired(db, dbPath, currentVersion, err);
  }

  // 10. Purge différée et non bloquante des anciennes sauvegardes de migration (garde les 2 plus
  // récentes). Uniquement ici, après succès — y compris base déjà à jour (postes déjà en V74).
  scheduleMigrationBackupPurge(dbPath);
}

/**
 * Passage en RECOVERY_REQUIRED : snapshot cohérent de l'état après rollback (VACUUM INTO), marqueur
 * fichier, puis erreur remontée à l'appelant. Aucune réinstallation, aucune remise à zéro de
 * user_version. Les transactions de migration ayant échoué sont déjà annulées par SQLite.
 */
function enterRecoveryRequired(db: Database.Database, dbPath: string, fromVersion: number, cause: unknown): RecoveryRequiredError {
  const reason = cause instanceof Error ? cause.message : String(cause);
  log.error('[MIGRATION] ÉCHEC : passage en RECOVERY_REQUIRED. Aucune réinstallation automatique, user_version inchangé.', cause);

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const snapshotPath = join(dirname(dbPath), 'backups_recovery', `recovery_v${fromVersion}_to_v${SCHEMA_VERSION}_${stamp}.db`);
  let savedSnapshot: string | null = null;
  try {
    snapshotDatabase(db, snapshotPath);
    savedSnapshot = snapshotPath;
    log.warn(`[MIGRATION] Snapshot de recovery (VACUUM INTO, WAL inclus) : ${snapshotPath}`);
  } catch (snapErr) {
    log.error('[MIGRATION] Snapshot de recovery impossible :', snapErr);
  }

  const info: RecoveryInfo = {
    dbPath,
    fromVersion,
    targetVersion: SCHEMA_VERSION,
    reason,
    snapshotPath: savedSnapshot,
    createdAt: new Date().toISOString(),
  };
  try {
    writeRecoveryMarker(info);
  } catch (markerErr) {
    log.error('[MIGRATION] Marqueur RECOVERY_REQUIRED non écrit : le prochain démarrage retentera la migration.', markerErr);
  }
  return new RecoveryRequiredError(info);
}

// =====================================================
// SÃ‰QUENCE NORMALE DE MIGRATIONS (V2 â†’ V{SCHEMA_VERSION})
// Extraite en fonction rÃ©utilisable (Volet 1bis) pour Ãªtre rejouÃ©e Ã
// l'identique par le chemin normal ET par le chemin de secours (reconstruction
// d'urgence) â€” au lieu de maintenir une liste figÃ©e sÃ©parÃ©e qui devait Ãªtre
// resynchronisÃ©e manuellement Ã  chaque nouvelle migration.
//
// @param currentVersion   Version de schéma de départ (valeur lue depuis user_version).
//                          Un échec remonte à runMigrations(), qui passe la base en
//                          RECOVERY_REQUIRED : aucun rejeu automatique n'est tenté ici.
// =====================================================
function runMigrationSequence(db: Database.Database, currentVersion: number): void {
  try {
    if (currentVersion < 2) {
      log.info('Running migration v2: Ensuring tables');
      migrateV2(db);
    }

    if (currentVersion < 3) {
      log.info('Running migration v3: Adding retirant columns to temp table');
      migrateV3(db);
    }

    if (currentVersion < 4) {
      log.info('Running migration v4: Adding quotas to sites');
      migrateV4(db);
    }

    if (currentVersion < 5) {
      log.info('Running migration v5: Adding active status to sites');
      migrateV5(db);
    }

    if (currentVersion < 6) {
      log.info('Running migration v6: Catch-up site_id columns');
      migrateV6(db);
    }

    if (currentVersion < 7) {
      log.info('Running migration v7: Final schema consistency check');
      migrateV7(db);
    }

    if (currentVersion < 8) {
      log.info('Running migration v8: Adding composite index (site_id, statut) to t_cartes');
      migrateV8(db);
    }

    if (currentVersion < 9) {
      log.info('Running migration v9: Migrating date formats from DD/MM/YYYY to YYYY-MM-DD');
      migrateV9(db);
    }

    if (currentVersion < 10) {
      log.info('Running migration v10: Updating t_cartes statut_physique check constraint to allow PERDUE');
      migrateV10(db);
    }

    if (currentVersion < 11) {
      log.info('Running migration v11: Adding prefixe_rangement to t_sites');
      migrateV11(db);
    }

    if (currentVersion < 12) {
      log.info('Running migration v12: Moving prefixe_rangement to t_centres');
      migrateV12(db);
    }

    if (currentVersion < 13) {
      log.info('Running migration v13: Adding is_exported column to t_cartes');
      migrateV13(db);
    }

    if (currentVersion < 14) {
      log.info('Running migration v14: Adding created_by column to t_cartes and refactoring AJOUTANT role to OPERATEUR_SAISIE');
      migrateV14(db);
    }

    if (currentVersion < 15) {
      log.info('Running migration v15: Refactoring CONSULTANT role to OPERATEUR_VERIFICATION');
      migrateV15(db);
    }

    if (currentVersion < 16) {
      log.info('Running migration v16: Adding OPERATEUR_INVENTAIRE check constraint and role');
      migrateV16(db);
    }

    if (currentVersion < 17) {
      log.info('Running migration v17: Renaming EDITEUR role to OPERATEUR_QUALITE');
      migrateV17(db);
    }

    if (currentVersion < 18) {
      log.info('Running migration v18: Renaming ADMINISTRATEUR role to ADMINISTRATEUR_SITE and adding ADMIN_CENTRE');
      migrateV18(db);
    }

    if (currentVersion < 19) {
      log.info('Running migration v19: Creating composite index idx_cartes_identite_civile');
      migrateV19(db);
    }

    if (currentVersion < 20) {
      log.info('Running migration v20: Optimizing indices and logs database performance');
      migrateV20(db);
    }

    if (currentVersion < 21) {
      log.info('Running migration v21: Creating audit_logs table');
      migrateV21(db);
    }

    if (currentVersion < 22) {
      log.info('Running migration v22: Creating t_user_roles table');
      migrateV22(db);
    }

    if (currentVersion < 23) {
      log.info('Running migration v23: Creating local indexes for mass upload optimization (cle_doublon, is_dirty, site_id)');
      migrateV23(db);
    }

    if (currentVersion < 24) {
      log.info('Running migration v24: Creating unique indexes for sync_id on t_cartes and t_users');
      migrateV24(db);
    }

    if (currentVersion < 25) {
      log.info('Running migration v25: Creating t_import_anomalies table');
      migrateV25(db);
    }

    if (currentVersion < 26) {
      log.info('Running migration v26: Indexing date_delivrance and created_at columns');
      migrateV26(db);
    }

    if (currentVersion < 27) {
      log.info('Running migration v27: Adding is_dirty NOT NULL and synced_at columns to t_users for existing field databases');
      migrateV27(db);
    }

    if (currentVersion < 28) {
      log.info('Running migration v28: Ensuring t_import_anomalies structure for stats dashboard');
      migrateV28(db);
    }

    if (currentVersion < 29) {
      log.info('Running migration v29: Ensuring t_import_anomalies and updating t_centres');
      migrateV29(db);
    }

    if (currentVersion < 30) {
      log.info('Running migration v30: Ensuring column numero with default 1 on t_centres');
      migrateV30(db);
    }

    if (currentVersion < 31) {
      log.info('Running migration v31: Ensuring column created_by with index on t_cartes');
      migrateV31(db);
    }

    if (currentVersion < 32) {
      log.info('Running migration v32: Creating t_outbox table for offline-first Outbox Pattern');
      migrateV32(db);
    }

    if (currentVersion < 33) {
      log.info('Running migration v33: Enriching t_import_anomalies with identity columns (noms, prenoms, ddn, num_secu, contact, site_id, erreur_message, lieu_de_naissance, rangement)');
      migrateV33(db);
    }

    if (currentVersion < 34) {
      log.info('Running migration v34: Creating indexes for stats:get performance optimization');
      migrateV34(db);
    }

    if (currentVersion < 35) {
      log.info('Running migration v35: Replace V34 index with Covering index for DP, add KPI index');
      migrateV35(db);
    }

    if (currentVersion < 36) {
      log.info('Running migration v36: Add index for distribParJour query optimization');
      migrateV36(db);
    }

    if (currentVersion < 37) {
      log.info('Running migration v37: Adding note_signalement_absence and escalade_niveau to t_cartes');
      migrateV37(db);
    }

    if (currentVersion < 38) {
      log.info('Running migration v38: Add index for strict duplicates query optimization');
      migrateV38(db);
    }

    if (currentVersion < 39) {
      log.info('Running migration v39: Add contact_retirant column to t_cartes');
      migrateV39(db);
    }

    if (currentVersion < 40) {
      log.info('Running migration v40: Add expiry_date and is_permanent columns to t_sites');
      migrateV40(db);
    }

    if (currentVersion < 41) {
      log.info('Running migration v41: Add has_invalid_date flag + index + triggers for O(log n) invalid date queries');
      migrateV41(db);
    }

    if (currentVersion < 42) {
      log.info('Running migration v42: Allow DELETE operation in t_outbox');
      migrateV42(db);
    }

    if (currentVersion < 43) {
      log.info('Running migration v43: Add BROUILLON to statut CHECK constraint on t_cartes');
      migrateV43(db);
    }

    if (currentVersion < 44) {
      log.info('Running migration v44: Add is_dirty and updated_at to t_import_anomalies');
      migrateV44(db);
    }

    if (currentVersion < 45) {
      log.info('Running migration v45: Add is_dirty and updated_at to t_sites and t_centres');
      migrateV45(db);
    }

    if (currentVersion < 46) {
      log.info('Running migration v46: Add composite indexes for stats-worker performance');
      migrateV46(db);
    }

    if (currentVersion < 47) {
      log.info('Running migration v47: Add lieu_enrolement, statut, date_delivrance to t_import_anomalies');
      migrateV47(db);
    }

    if (currentVersion < 48) {
      log.info('Running migration v48: Add updated_by column to t_cartes');
      migrateV48(db);
    }

    if (currentVersion < 49) {
      log.info('Running migration v49: Create t_agent_archives table');
      migrateV49(db);
    }
    
    if (currentVersion < 50) {
      log.info('Running migration v50: Add centre_id to t_import_anomalies');
      migrateV50(db);
    }

    if (currentVersion < 51) {
      log.info('Running migration v51: Create t_anomalies_fts');
      migrateV51(db);
    }

    if (currentVersion < 52) {
      log.info('Running migration v52: Add lieu_enrolement to t_import_anomalies');
      migrateV52(db);
    }

    if (currentVersion < 53) {
      log.info('Running migration v53: Full alignment of t_import_anomalies with t_cartes');
      migrateV53(db);
    }

    if (currentVersion < 54) {
      log.info('Running migration v54: Rebuilding t_cartes for missing columns and integrity checks');
      migrateV54(db);
    }

    if (currentVersion < 55) {
      log.info('Running migration v55: Adding depends_on to t_outbox and migrating is_dirty cards');
      migrateV55(db);
    }

    if (currentVersion < 56) {
      log.info('Running migration v56: Normalizing cle_doublon back to the canonical 5-segment format');
      migrateV56(db);
    }

    if (currentVersion < 57) {
      log.info('Running migration v57: Normalizing contact (and dependent cle_doublon) back to the canonical digits-only format');
      migrateV57(db);
    }

    if (currentVersion < 58) {
      log.info('Running migration v58: Removing redundant recursive FTS resync on t_cartes trigger');
      migrateV58(db);
    }

    if (currentVersion < 59) {
      log.info('Running migration v59: Update t_cartes CHECK constraint to allow DOUBLON');
      migrateV59(db);
    }

    if (currentVersion < 60) {
      log.info('Running migration v60: Rebuilding t_cartes to durably enforce DOUBLON in CHECK(statut) — supersedes the ineffective sqlite_schema patch of v59 (defensive mode blocks direct writable_schema edits)');
      migrateV60(db);
    }

    if (currentVersion < 61) {
      log.info('Running migration v61: Adding covering index idx_cartes_created_by_created_at (dashboard getSiteSaisieStatsToday perf)');
      migrateV61(db);
    }

    if (currentVersion < 62) {
      log.info('Running migration v62: Adding covering index idx_cartes_site_centre_statut (dashboard getStats "Extraction des KPI globaux" perf — sous-requête distribParCentre)');
      migrateV62(db);
    }

    if (currentVersion < 63) {
      log.info('Running migration v63: Adding relation_retirant column to t_cartes (Inventaire — Apurement des cahiers historiques)');
      migrateV63(db);
    }

    if (currentVersion < 64) {
      log.info('Running migration v64: Rebuilding t_users and t_user_roles to durably enforce OPERATEUR_APUREMENT in CHECK(role) — nouveau rôle dédié à l\'Apurement des cahiers historiques');
      migrateV64(db);
    }

    if (currentVersion < 65) {
      log.info('Running migration v65: Migrating auto_downstream_<login> preferences in t_config to auto_downstream_<id_user> (login is now editable by ADMINISTRATEUR_SITE via ProfilePage, orphaning the old key format)');
      migrateV65(db);
    }

    if (currentVersion < 66) {
      log.info('Running migration v66: Structural integrity safety net (self-healing, inspecte sqlite_master/PRAGMA table_info plutÃ´t que de faire confiance Ã  user_version â€” rÃ©pare les postes affectÃ©s par le bug du filet de secours V64/V65)');
      migrateV66_structuralIntegrityNet(db);
    }

    if (currentVersion < 67) {
      log.info('Running migration v67: Adding doublon declaration/cancellation tracking columns to t_cartes (declarerDoublon/annulerDeclarationDoublon)');
      migrateV67(db);
    }

    if (currentVersion < 68) {
      log.info('Running migration v68: Adding last_attempt_at column to t_outbox (retry backoff progressif des entrees en echec definitif)');
      migrateV68(db);
    }

    if (currentVersion < 69) {
      log.info('Running migration v69: Adding apurement correction/cancellation tracking columns to t_cartes (corrigerApurementRetirant/annulerApurementDechargement)');
      migrateV69(db);
    }

    if (currentVersion < 70) {
      log.info('Running migration v70: Adding action_at column to t_cartes (horodatage d\'action metier, distinct du watermark reseau updated_at)');
      migrateV70(db);
    }

    if (currentVersion < 71) {
      log.info('Running migration v71: FTS5 triggers canoniques (commande \'delete\' avec anciennes valeurs) sur t_cartes_fts et t_anomalies_fts');
      migrateV71(db);
    }

    if (currentVersion < 72) {
      log.info('Running migration v72: Repairing t_logs foreign key left pointing to a missing table (t_users_backup_v63, side effect of the V64 RENAME)');
      migrateV72(db);
    }

    if (currentVersion < 73) {
      log.info('Running migration v73: Adding index idx_cartes_stats_dp_centre (stats:get filtré par centre — doublons probables/stricts/dates vides)');
      migrateV73(db);
    }

    if (currentVersion < 74) {
      log.info('Running migration v74: Adding role AGENT_CONSULTATION_TERRAIN to CHECK(role) of t_users and t_user_roles (rebuild create/copy/drop/rename)');
      migrateV74(db);
    }
  } catch (seqError: any) {
    throw seqError;
  }
}

function migrateV9(db: Database.Database): void {
  db.transaction(() => {
    // 1. Migrer t_cartes
    const cartes = db.prepare('SELECT id_carte, date_de_naissance FROM t_cartes WHERE date_de_naissance IS NOT NULL').all() as any[];
    const updateCarte = db.prepare('UPDATE t_cartes SET date_de_naissance = ? WHERE id_carte = ?');
    
    for (const c of cartes) {
      const isoDate = convertToIsoDate(c.date_de_naissance);
      updateCarte.run(isoDate, c.id_carte);
    }

    // 2. Migrer t_import_temp
    const tempCartes = db.prepare('SELECT id_tmp, date_de_naissance FROM t_import_temp WHERE date_de_naissance IS NOT NULL').all() as any[];
    const updateTemp = db.prepare('UPDATE t_import_temp SET date_de_naissance = ? WHERE id_tmp = ?');
    
    for (const tc of tempCartes) {
      const isoDate = convertToIsoDate(tc.date_de_naissance);
      updateTemp.run(isoDate, tc.id_tmp);
    }
  })();
}

function convertToIsoDate(dateStr: string | null | undefined): string | null {
  if (!dateStr) return null;
  const s = dateStr.trim();
  
  // Format DD/MM/YYYY
  const ddmmyyyyMatch = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (ddmmyyyyMatch) {
    const day = ddmmyyyyMatch[1].padStart(2, '0');
    const month = ddmmyyyyMatch[2].padStart(2, '0');
    const year = ddmmyyyyMatch[3];
    return `${year}-${month}-${day}`;
  }

  // Format YYYY-MM-DD (dÃ©jÃ  correct)
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    return s;
  }

  // Invalide ou corrompu (N/A, 0, etc.)
  return null;
}

function migrateV8(db: Database.Database): void {
  try {
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_site_statut ON t_cartes (site_id, statut);');
    log.info('Migration V8: Created index idx_cartes_site_statut');
  } catch (e) {
    log.error('Migration V8 failed:', e);
    throw e;
  }
}

function migrateV7(db: Database.Database): void {
  // Final safety check for missing columns used in new Dashboard
  const checks = [
    { table: 't_sites', col: 'is_active', type: 'INTEGER DEFAULT 1' },
    { table: 't_sites', col: 'max_centres', type: 'INTEGER DEFAULT 4' },
    { table: 't_users', col: 'site_id', type: 'INTEGER DEFAULT 1' },
    { table: 't_cartes', col: 'site_id', type: 'INTEGER DEFAULT 1' },
    { table: 't_import_temp', col: 'site_id', type: 'INTEGER' },
    { table: 't_logs', col: 'site_id', type: 'INTEGER DEFAULT 1' },
    { table: 't_centres', col: 'lieu', type: 'TEXT' }
  ];

  for (const check of checks) {
    try {
      // Try to add the column, it will throw if it exists
      db.exec(`ALTER TABLE ${check.table} ADD COLUMN ${check.col} ${check.type};`);
      log.info(`Migration V7: Added missing column ${check.col} to ${check.table}`);
    } catch (e) {
      // Ignore if column already exists
    }
  }
}

function migrateV6(db: Database.Database): void {
  // Catch-up for tables that might be missing site_id due to legacy v1 installs
  const tables = ['t_cartes', 't_users', 't_import_temp', 't_logs'];
  for (const table of tables) {
    try {
      db.exec(`ALTER TABLE ${table} ADD COLUMN site_id INTEGER DEFAULT 1;`);
      log.info(`Migration V6: Added site_id to ${table}`);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      log.warn(`Migration V6: site_id already exists or error in ${table}: ${message}`);
    }
  }
}

function migrateV5(db: Database.Database): void {
  try {
    db.exec(`
      ALTER TABLE t_sites ADD COLUMN is_active INTEGER DEFAULT 1;
    `);
  } catch (e) {
    log.warn('Migration V5: Column might already exist');
  }
}

function migrateV4(db: Database.Database): void {
  try {
    db.exec(`
      ALTER TABLE t_sites ADD COLUMN max_centres INTEGER DEFAULT 4;
    `);
    db.exec(`
      ALTER TABLE t_import_temp ADD COLUMN site_id INTEGER;
    `);
  } catch (e) {
    log.warn('Migration V4: Columns might already exist');
  }
}

function migrateV3(db: Database.Database): void {
  try {
    db.exec(`
      ALTER TABLE t_import_temp ADD COLUMN nom_retirant TEXT;
    `);
    db.exec(`
      ALTER TABLE t_import_temp ADD COLUMN num_retirant TEXT;
    `);
  } catch (e) {
    log.warn('Migration V3: Columns might already exist');
  }
}

function migrateV41(db: Database.Database): void {
  try {
    log.info('[MIGRATION V41] Ajout de has_invalid_date sur t_cartes...');

    // 1. Ajouter la colonne flag si elle n'existe pas
    const tableInfo = db.pragma('table_info(t_cartes)') as any[];
    const hasFlag = tableInfo.some((col: any) => col.name === 'has_invalid_date');
    if (!hasFlag) {
      db.exec('ALTER TABLE t_cartes ADD COLUMN has_invalid_date INTEGER DEFAULT 0;');
      log.info('[MIGRATION V41] Colonne has_invalid_date ajoutee.');
    } else {
      log.info('[MIGRATION V41] Colonne has_invalid_date deja presente.');
    }

    // 2. CrÃ©er l'index composite couvrant (site_id, has_invalid_date)
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_site_invalid_date ON t_cartes(site_id, has_invalid_date);');
    log.info('[MIGRATION V41] Index idx_cartes_site_invalid_date cree.');

    // 3. CrÃ©er l'index composite pour doublons probables (noms, prenoms, date_de_naissance, site_id)
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_dp_identite ON t_cartes(site_id, noms, prenoms, date_de_naissance);');
    log.info('[MIGRATION V41] Index idx_cartes_dp_identite cree.');

    // 4. CrÃ©er les triggers pour maintenir le flag automatiquement
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_cartes_invalid_date_ai
      AFTER INSERT ON t_cartes
      BEGIN
        UPDATE t_cartes SET has_invalid_date = CASE
          WHEN NEW.date_de_naissance IS NULL OR NEW.date_de_naissance = ''
               OR length(NEW.date_de_naissance) != 10
               OR substr(NEW.date_de_naissance, 5, 1) != '-'
               OR substr(NEW.date_de_naissance, 8, 1) != '-'
          THEN 1 ELSE 0 END
        WHERE id_carte = NEW.id_carte;
      END;
    `);
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_cartes_invalid_date_au
      AFTER UPDATE OF date_de_naissance ON t_cartes
      BEGIN
        UPDATE t_cartes SET has_invalid_date = CASE
          WHEN NEW.date_de_naissance IS NULL OR NEW.date_de_naissance = ''
               OR length(NEW.date_de_naissance) != 10
               OR substr(NEW.date_de_naissance, 5, 1) != '-'
               OR substr(NEW.date_de_naissance, 8, 1) != '-'
          THEN 1 ELSE 0 END
        WHERE id_carte = NEW.id_carte;
      END;
    `);
    log.info('[MIGRATION V41] Triggers de maintenance du flag has_invalid_date crees.');

    // 5. Backfill : calculer et peupler le flag pour toutes les cartes existantes (one-shot)
    //    StratÃ©gie sans REGEXP pour compatibilitÃ© universelle.
    const backfillResult = db.prepare(`
      UPDATE t_cartes SET has_invalid_date = CASE
        WHEN date_de_naissance IS NULL OR date_de_naissance = ''
             OR length(date_de_naissance) != 10
             OR substr(date_de_naissance, 5, 1) != '-'
             OR substr(date_de_naissance, 8, 1) != '-'
        THEN 1 ELSE 0
      END
    `).run();
    log.info(`[MIGRATION V41] Backfill termine : ${backfillResult.changes} lignes mises a jour.`);

  } catch (e: any) {
    log.error('[MIGRATION V41] Echec:', e.message);
    throw e;
  }
}

function migrateV1(db: Database.Database): void {
  db.exec('PRAGMA foreign_keys = OFF;');
  db.exec(`
    -- =====================================================
    -- SITES / CENTRES / POSTES (HiÃ©rarchie)
    -- =====================================================
    CREATE TABLE IF NOT EXISTS t_sites (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      nom TEXT NOT NULL,
      code TEXT UNIQUE NOT NULL,
      is_active INTEGER DEFAULT 1,
      max_centres INTEGER DEFAULT 4,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      sync_id TEXT,
      expiry_date TEXT,
      is_permanent INTEGER DEFAULT 0,
      prefixe_rangement TEXT,
      is_dirty INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS t_centres (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id INTEGER NOT NULL,
      nom TEXT NOT NULL,
      numero INTEGER DEFAULT 1 CHECK(numero BETWEEN 1 AND 4),
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      sync_id TEXT,
      code TEXT,
      prefixe_rangement TEXT,
      lieu TEXT,
      is_dirty INTEGER DEFAULT 0,
      FOREIGN KEY (site_id) REFERENCES t_sites(id)
    );

    CREATE TABLE IF NOT EXISTS t_postes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      centre_id INTEGER NOT NULL,
      nom TEXT NOT NULL,
      numero INTEGER NOT NULL CHECK(numero BETWEEN 1 AND 4),
      created_at TEXT DEFAULT (datetime('now')),
      sync_id TEXT,
      FOREIGN KEY (centre_id) REFERENCES t_centres(id)
    );

    -- =====================================================
    -- UTILISATEURS
    -- =====================================================
    CREATE TABLE IF NOT EXISTS t_users (
      id_user INTEGER PRIMARY KEY AUTOINCREMENT,
      login TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('SUPER ADMIN','ADMINISTRATEUR_SITE','ADMIN_CENTRE','OPERATEUR_VERIFICATION','OPERATEUR_QUALITE','OPERATEUR_SAISIE','OPERATEUR_LOGISTIQUE','OPERATEUR_INVENTAIRE','OPERATEUR_APUREMENT','AGENT_CONSULTATION_TERRAIN')),
      nom_user TEXT,
      prenom_user TEXT,
      email TEXT,
      telephone TEXT,
      statut_actif INTEGER DEFAULT 1,
      site_id INTEGER,
      centre_id INTEGER,
      poste_id INTEGER,
      avatar_url TEXT,
      last_login TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      sync_id TEXT,
      is_dirty INTEGER DEFAULT 0 NOT NULL,
      synced_at TEXT,
      FOREIGN KEY (site_id) REFERENCES t_sites(id),
      FOREIGN KEY (centre_id) REFERENCES t_centres(id),
      FOREIGN KEY (poste_id) REFERENCES t_postes(id)
    );

    -- =====================================================
    -- ROLES MULTIPLES DES UTILISATEURS
    -- =====================================================
    CREATE TABLE IF NOT EXISTS t_user_roles (
      id_user INTEGER NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('SUPER ADMIN','ADMINISTRATEUR_SITE','ADMIN_CENTRE','OPERATEUR_VERIFICATION','OPERATEUR_QUALITE','OPERATEUR_SAISIE','OPERATEUR_LOGISTIQUE','OPERATEUR_INVENTAIRE','OPERATEUR_APUREMENT','AGENT_CONSULTATION_TERRAIN')),
      PRIMARY KEY (id_user, role),
      FOREIGN KEY (id_user) REFERENCES t_users(id_user) ON DELETE CASCADE
    );

    -- =====================================================
    -- CARTES CMU (Table principale - 200k+ lignes)
    -- =====================================================
    CREATE TABLE IF NOT EXISTS t_cartes (
      id_carte INTEGER PRIMARY KEY AUTOINCREMENT,
      noms TEXT NOT NULL,
      prenoms TEXT NOT NULL,
      date_de_naissance TEXT,
      lieu_de_naissance TEXT,
      num_secu TEXT,
      lieu_enrolement TEXT,
      contact TEXT,
      rangement TEXT,
      statut TEXT DEFAULT 'EN STOCK' CHECK(statut IN ('EN STOCK','DELIVRE','DISTRIBUEE','RETIRE','ANNULE','BROUILLON','DOUBLON')),
      date_delivrance TEXT,
      agent_saisie TEXT,
      -- DÃ©livrance
      nom_retirant TEXT,
      num_retirant TEXT,
      agent_distributeur TEXT,
      centre_retrait TEXT,
      -- Doublons
      cle_doublon TEXT,
      cle_doublon_flex TEXT,
      -- Absence physique
      statut_physique TEXT DEFAULT 'OK' CHECK(statut_physique IN ('OK','ABSENT','RETROUVE','PERDUE','ABIMEE')),
      agent_signalement_absence TEXT,
      date_signalement_absence TEXT,
      note_signalement_absence TEXT,
      escalade_niveau TEXT DEFAULT 'CENTRE' CHECK(escalade_niveau IN ('CENTRE', 'SITE', 'RESOLU')),
      date_resolution_absence TEXT,
      agent_resolution_absence TEXT,
      note_resolution TEXT,
      notif_lue INTEGER DEFAULT 1,
      -- HiÃ©rarchie
      site_id INTEGER DEFAULT 1,
      centre_id INTEGER,
      poste_id INTEGER,
      -- QR Code
      qr_code_data TEXT,
      -- Sync
      sync_id TEXT UNIQUE,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      synced_at TEXT,
      is_dirty INTEGER DEFAULT 0,
      is_exported INTEGER DEFAULT 0,
      created_by INTEGER DEFAULT NULL,
      updated_by INTEGER DEFAULT NULL,
      contact_retirant TEXT,
      has_invalid_date INTEGER DEFAULT 0,
      -- Déclaration manuelle de doublon (V67) — Vérification + Apurement
      doublon_declare_par TEXT,
      doublon_declare_le TEXT,
      doublon_motif TEXT,
      statut_avant_doublon TEXT,
      doublon_annule_par TEXT,
      doublon_annule_le TEXT,
      doublon_motif_annulation TEXT,
      -- Correction/annulation d'un émargement Apurement (V69) — Opérateur Apurement
      apurement_correction_par TEXT,
      apurement_correction_le TEXT,
      apurement_correction_motif TEXT,
      apurement_annulation_par TEXT,
      apurement_annulation_le TEXT,
      apurement_annulation_motif TEXT,
      FOREIGN KEY (site_id) REFERENCES t_sites(id),
      FOREIGN KEY (centre_id) REFERENCES t_centres(id),
      FOREIGN KEY (poste_id) REFERENCES t_postes(id)
    );

    -- =====================================================
    -- INDEX PERFORMANCE (200k+ lignes)
    -- =====================================================
    CREATE INDEX IF NOT EXISTS idx_cartes_noms ON t_cartes(noms);
    CREATE INDEX IF NOT EXISTS idx_cartes_prenoms ON t_cartes(prenoms);
    CREATE INDEX IF NOT EXISTS idx_cartes_num_secu ON t_cartes(num_secu);
    CREATE INDEX IF NOT EXISTS idx_cartes_rangement ON t_cartes(rangement);
    CREATE INDEX IF NOT EXISTS idx_cartes_statut ON t_cartes(statut);
    CREATE INDEX IF NOT EXISTS idx_cartes_statut_physique ON t_cartes(statut_physique);
    CREATE INDEX IF NOT EXISTS idx_cartes_cle_doublon ON t_cartes(cle_doublon);
    CREATE INDEX IF NOT EXISTS idx_cartes_cle_flex ON t_cartes(cle_doublon_flex);
    CREATE INDEX IF NOT EXISTS idx_cartes_centre ON t_cartes(centre_id);
    CREATE INDEX IF NOT EXISTS idx_cartes_sync ON t_cartes(is_dirty, synced_at);
    CREATE INDEX IF NOT EXISTS idx_cartes_updated ON t_cartes(updated_at);
    CREATE INDEX IF NOT EXISTS idx_cartes_contact ON t_cartes(contact);
    CREATE INDEX IF NOT EXISTS idx_cartes_site_statut ON t_cartes(site_id, statut);
    CREATE INDEX IF NOT EXISTS idx_cartes_stats_dp_v2 ON t_cartes(site_id, noms, prenoms, date_de_naissance, cle_doublon);
    CREATE INDEX IF NOT EXISTS idx_cartes_stats_kpi ON t_cartes(site_id, statut, statut_physique, num_secu, rangement);
    CREATE INDEX IF NOT EXISTS idx_cartes_site_date_delivrance ON t_cartes(site_id, date_delivrance);
    CREATE INDEX IF NOT EXISTS idx_cartes_created_by_created_at ON t_cartes(created_by, created_at);
    CREATE INDEX IF NOT EXISTS idx_cartes_site_centre_statut ON t_cartes(site_id, centre_id, statut);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_t_cartes_sync_id ON t_cartes(sync_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_t_users_sync_id ON t_users(sync_id);



    -- =====================================================
    -- LOGS D'AUDIT
    -- =====================================================
    CREATE TABLE IF NOT EXISTS t_logs (
      id_log INTEGER PRIMARY KEY AUTOINCREMENT,
      id_user INTEGER,
      login_user TEXT,
      action TEXT NOT NULL,
      detail TEXT,
      valeur_avant TEXT,
      valeur_apres TEXT,
      date_heure TEXT DEFAULT (datetime('now')),
      ip_address TEXT,
      centre_id INTEGER,
      sync_id TEXT,
      is_dirty INTEGER DEFAULT 0,
      synced_at TEXT,
      is_read INTEGER DEFAULT 0,
      site_id INTEGER DEFAULT 1,
      FOREIGN KEY (id_user) REFERENCES t_users(id_user)
    );


    CREATE INDEX IF NOT EXISTS idx_logs_date ON t_logs(date_heure);
    CREATE INDEX IF NOT EXISTS idx_logs_action ON t_logs(action);
    CREATE INDEX IF NOT EXISTS idx_logs_user ON t_logs(id_user);

    CREATE TABLE IF NOT EXISTS t_audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      utilisateur TEXT,
      action TEXT,
      details TEXT,
      date_creation TEXT DEFAULT (datetime('now'))
    );

    -- =====================================================
    -- TABLE TEMPORAIRE IMPORT
    -- =====================================================
    CREATE TABLE IF NOT EXISTS t_import_temp (
      id_tmp INTEGER PRIMARY KEY AUTOINCREMENT,
      noms TEXT, prenoms TEXT, date_de_naissance TEXT,
      num_secu TEXT, lieu_de_naissance TEXT, contact TEXT,
      lieu_enrolement TEXT, rangement TEXT, statut TEXT,
      date_delivrance TEXT, agent_saisie TEXT,
      cle_doublon TEXT, cle_doublon_flex TEXT,
      site_id INTEGER, nom_retirant TEXT, num_retirant TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_import_temp_cle ON t_import_temp(cle_doublon);

    -- =====================================================
    -- SYNC QUEUE (File d'attente offline â€” cartes CMU)
    -- =====================================================
    CREATE TABLE IF NOT EXISTS t_sync_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      table_name TEXT NOT NULL,
      record_id INTEGER NOT NULL,
      operation TEXT NOT NULL CHECK(operation IN ('INSERT','UPDATE','DELETE')),
      payload TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      retries INTEGER DEFAULT 0,
      last_error TEXT,
      synced INTEGER DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_sync_queue_pending ON t_sync_queue(synced, created_at);

    -- =====================================================
    -- OUTBOX (EntitÃ©s structurelles : sites, centres, users)
    -- UUID PRIMARY KEY garantit l'idempotence lors des tentatives
    -- multiples de synchronisation (Offline-First Pattern).
    -- =====================================================
    CREATE TABLE IF NOT EXISTS t_outbox (
      id          TEXT    PRIMARY KEY,
      table_name  TEXT    NOT NULL,
      operation   TEXT    NOT NULL CHECK(operation IN ('INSERT','UPDATE','DELETE')),
      payload     TEXT    NOT NULL,
      created_at  TEXT    DEFAULT (datetime('now')),
      status      TEXT    NOT NULL DEFAULT 'PENDING'
                          CHECK(status IN ('PENDING','SYNCED','ERROR')),
      error_msg   TEXT,
      attempts    INTEGER DEFAULT 0,
      depends_on  TEXT    NULL,
      last_attempt_at TEXT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_outbox_status ON t_outbox(status, created_at);

    -- =====================================================
    -- TABLE DES ANOMALIES D'IMPORTATION (DLQ)
    -- =====================================================
    CREATE TABLE IF NOT EXISTS t_import_anomalies (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      carte_id        TEXT,
      type_anomalie   TEXT,
      description     TEXT,
      erreur_message  TEXT,
      noms            TEXT,
      prenoms         TEXT,
      date_de_naissance TEXT,
      lieu_de_naissance TEXT,
      num_secu        TEXT,
      lieu_enrolement TEXT,
      contact         TEXT,
      rangement       TEXT,
      statut          TEXT,
      date_delivrance TEXT,
      agent_saisie    TEXT,
      nom_retirant    TEXT,
      num_retirant    TEXT,
      agent_distributeur TEXT,
      centre_retrait  TEXT,
      cle_doublon     TEXT,
      cle_doublon_flex TEXT,
      statut_physique TEXT,
      agent_signalement_absence TEXT,
      date_signalement_absence TEXT,
      note_signalement_absence TEXT,
      escalade_niveau TEXT,
      date_resolution_absence TEXT,
      agent_resolution_absence TEXT,
      note_resolution TEXT,
      notif_lue       INTEGER,
      site_id         INTEGER,
      centre_id       INTEGER,
      poste_id        INTEGER,
      qr_code_data    TEXT,
      sync_id         TEXT,
      created_at      TEXT DEFAULT (datetime('now')),
      updated_at      TEXT DEFAULT (datetime('now')),
      synced_at       TEXT,
      is_dirty        INTEGER DEFAULT 0,
      created_by      INTEGER DEFAULT NULL,
      updated_by      INTEGER DEFAULT NULL,
      has_invalid_date INTEGER DEFAULT 0,
      is_exported     INTEGER DEFAULT 0,
      contact_retirant TEXT
    );

    -- =====================================================
    -- ARCHIVES DES AGENTS
    -- =====================================================
    CREATE TABLE IF NOT EXISTS t_agent_archives (
      id_carte INTEGER NOT NULL,
      login_user TEXT NOT NULL,
      archived_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id_carte, login_user)
    );

    -- =====================================================
    -- APP CONFIG
    -- =====================================================
    CREATE TABLE IF NOT EXISTS t_config (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TEXT DEFAULT (datetime('now'))
    );

    -- =====================================================
    -- FTS5 : Recherche instantanÃ©e full-text
    -- =====================================================
    CREATE VIRTUAL TABLE IF NOT EXISTS t_cartes_fts USING fts5(
      noms, prenoms, num_secu, contact, lieu_de_naissance, rangement,
      content='t_cartes', content_rowid='id_carte'
    );

    -- Triggers pour garder FTS synchronisÃ©
    CREATE TRIGGER IF NOT EXISTS trg_cartes_ai AFTER INSERT ON t_cartes BEGIN
      INSERT INTO t_cartes_fts(rowid, noms, prenoms, num_secu, contact, lieu_de_naissance, rangement)
      VALUES (new.id_carte, new.noms, new.prenoms, new.num_secu, new.contact, new.lieu_de_naissance, new.rangement);
    END;

    CREATE TRIGGER IF NOT EXISTS trg_cartes_ad AFTER DELETE ON t_cartes BEGIN
      DELETE FROM t_cartes_fts WHERE rowid = old.id_carte;
    END;

    -- Restreint aux colonnes réellement indexées par la FTS : sans ce filtre, le trigger se
    -- redéclenche récursivement pour CHAQUE ligne insérée via trg_cartes_invalid_date_ai/au
    -- (qui font un UPDATE ... SET has_invalid_date, non couvert par la FTS), triplant les
    -- écritures FTS par ligne lors des imports massifs sans aucun bénéfice fonctionnel.
    CREATE TRIGGER IF NOT EXISTS trg_cartes_au AFTER UPDATE OF noms, prenoms, num_secu, contact, lieu_de_naissance, rangement ON t_cartes BEGIN
      DELETE FROM t_cartes_fts WHERE rowid = old.id_carte;
      INSERT INTO t_cartes_fts(rowid, noms, prenoms, num_secu, contact, lieu_de_naissance, rangement)
      VALUES (new.id_carte, new.noms, new.prenoms, new.num_secu, new.contact, new.lieu_de_naissance, new.rangement);
    END;

    CREATE TRIGGER IF NOT EXISTS trg_cartes_invalid_date_ai
    AFTER INSERT ON t_cartes
    BEGIN
      UPDATE t_cartes SET has_invalid_date = CASE
        WHEN NEW.date_de_naissance IS NULL OR NEW.date_de_naissance = ''
             OR length(NEW.date_de_naissance) != 10
             OR substr(NEW.date_de_naissance, 5, 1) != '-'
             OR substr(NEW.date_de_naissance, 8, 1) != '-'
        THEN 1 ELSE 0 END
      WHERE id_carte = NEW.id_carte;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_cartes_invalid_date_au
    AFTER UPDATE OF date_de_naissance ON t_cartes
    BEGIN
      UPDATE t_cartes SET has_invalid_date = CASE
        WHEN NEW.date_de_naissance IS NULL OR NEW.date_de_naissance = ''
             OR length(NEW.date_de_naissance) != 10
             OR substr(NEW.date_de_naissance, 5, 1) != '-'
             OR substr(NEW.date_de_naissance, 8, 1) != '-'
        THEN 1 ELSE 0 END
      WHERE id_carte = NEW.id_carte;
    END;

    -- FTS5 pour t_import_anomalies
    CREATE VIRTUAL TABLE IF NOT EXISTS t_anomalies_fts USING fts5(
      noms, prenoms, num_secu, contact, lieu_de_naissance, rangement,
      content='t_import_anomalies', content_rowid='id'
    );

    CREATE TRIGGER IF NOT EXISTS trg_anomalies_ai AFTER INSERT ON t_import_anomalies BEGIN
      INSERT INTO t_anomalies_fts(rowid, noms, prenoms, num_secu, contact, lieu_de_naissance, rangement)
      VALUES (new.id, new.noms, new.prenoms, new.num_secu, new.contact, new.lieu_de_naissance, new.rangement);
    END;

    CREATE TRIGGER IF NOT EXISTS trg_anomalies_ad AFTER DELETE ON t_import_anomalies BEGIN
      DELETE FROM t_anomalies_fts WHERE rowid = old.id;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_anomalies_au AFTER UPDATE ON t_import_anomalies BEGIN
      DELETE FROM t_anomalies_fts WHERE rowid = old.id;
      INSERT INTO t_anomalies_fts(rowid, noms, prenoms, num_secu, contact, lieu_de_naissance, rangement)
      VALUES (new.id, new.noms, new.prenoms, new.num_secu, new.contact, new.lieu_de_naissance, new.rangement);
    END;

    -- =====================================================
    -- SEED DATA : Site + Centres + Postes par dÃ©faut
    -- =====================================================
    -- Seed data removed for clean multi-tenant deployment. 
    -- Super Admin must create sites and centers manually.

    -- Compte Super Admin par dÃ©faut (créé désactivé, voir plus bas)
    -- NOTE: Le hash est gÃ©nÃ©rÃ© dynamiquement par hashPassword() ci-dessous (voir code TypeScript).

    -- Config initiale
    INSERT OR IGNORE INTO t_config (key, value) VALUES
      ('app_version', '2.0.0'),
      ('theme', 'dark'),
      ('sync_enabled', 'false'),
      ('sync_interval_seconds', '30'),
      ('backup_enabled', 'true'),
      ('backup_interval_hours', '24'),
      ('backup_max_count', '7'),
      ('last_sync_at', ''),
      ('supabase_url', ''),
      ('supabase_anon_key', '');
  `);

  // â”€â”€ Seed Super Admin avec mot de passe hashÃ© (bcrypt) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  // Le hash est gÃ©nÃ©rÃ© Ã  l'exÃ©cution pour ne jamais stocker de mot de passe en clair.
  // Sécurité (2026-10-31) : la ligne seed est créée DÉSACTIVÉE (statut_actif = 0) avec le hash d'un
  // secret aléatoire jamais conservé — plus aucun compte actif au mot de passe connu ('admin') sur
  // une installation neuve. La ligne est conservée (et non supprimée) pour ne pas modifier le
  // parcours poste neuf : t_users reste non vide, donc app:checkFirstLaunch et le préchargement
  // des comptes cloud au démarrage (index.ts, preloadUsersFromCloud) se comportent comme avant.
  try {
    const unusableHash = hashPassword(randomBytes(32).toString('hex'));
    db.prepare(`
      INSERT OR IGNORE INTO t_users (id_user, login, password_hash, role, nom_user, statut_actif)
      VALUES (1, 'superadmin', ?, 'SUPER ADMIN', 'Super Administrateur', 0)
    `).run(unusableHash);
    log.info('[MIGRATION V1] Compte superadmin seed créé DÉSACTIVÉ (mot de passe aléatoire non conservé).');
  } catch (e: any) {
    log.warn('[MIGRATION V1] Impossible de crÃ©er le compte superadmin (dÃ©jÃ  existant ?) :', e.message);
  }
  // â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

  db.exec('PRAGMA foreign_keys = ON;');

  log.info('Migration v1 complete: All tables, indexes, FTS5, and seed data created');
}

function migrateV2(db: Database.Database): void {
  // Ensure all tables from v1 exist even if user was on an intermediate v1
  db.exec(`
    CREATE TABLE IF NOT EXISTS t_sync_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      table_name TEXT NOT NULL,
      record_id INTEGER NOT NULL,
      operation TEXT NOT NULL CHECK(operation IN ('INSERT','UPDATE','DELETE')),
      payload TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      retries INTEGER DEFAULT 0,
      last_error TEXT,
      synced INTEGER DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_sync_queue_pending ON t_sync_queue(synced, created_at);

    CREATE TABLE IF NOT EXISTS t_import_temp (
      id_tmp INTEGER PRIMARY KEY AUTOINCREMENT,
      noms TEXT, prenoms TEXT, date_de_naissance TEXT,
      num_secu TEXT, lieu_de_naissance TEXT, contact TEXT,
      lieu_enrolement TEXT, rangement TEXT, statut TEXT,
      date_delivrance TEXT, agent_saisie TEXT,
      cle_doublon TEXT, cle_doublon_flex TEXT,
      site_id INTEGER, nom_retirant TEXT, num_retirant TEXT
    );
  `);
}

function migrateV38(db: Database.Database): void {
  try {
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_site_cle_doublon ON t_cartes(site_id, cle_doublon);');
    log.info('Migration V38: Created index idx_cartes_site_cle_doublon');
  } catch (e) {
    log.error('Migration V38 failed:', e);
    throw e;
  }
}

function migrateV10(db: Database.Database): void {
  db.transaction(() => {
    // 1. Renommer la table existante
    db.exec('ALTER TABLE t_cartes RENAME TO t_cartes_old;');

    // 2. CrÃ©er la nouvelle table avec le CHECK mis Ã  jour (incluant 'PERDUE')
    db.exec(`
      CREATE TABLE t_cartes (
        id_carte INTEGER PRIMARY KEY AUTOINCREMENT,
        noms TEXT NOT NULL,
        prenoms TEXT NOT NULL,
        date_de_naissance TEXT,
        lieu_de_naissance TEXT,
        num_secu TEXT,
        lieu_enrolement TEXT,
        contact TEXT,
        rangement TEXT,
        statut TEXT DEFAULT 'EN STOCK' CHECK(statut IN ('EN STOCK','DELIVRE','DISTRIBUEE','RETIRE','ANNULE','BROUILLON')),
        date_delivrance TEXT,
        agent_saisie TEXT,
        nom_retirant TEXT,
        num_retirant TEXT,
        agent_distributeur TEXT,
        centre_retrait TEXT,
        cle_doublon TEXT,
        cle_doublon_flex TEXT,
        statut_physique TEXT DEFAULT 'OK' CHECK(statut_physique IN ('OK','ABSENT','RETROUVE','PERDUE')),
        agent_signalement_absence TEXT,
        date_signalement_absence TEXT,
        date_resolution_absence TEXT,
        agent_resolution_absence TEXT,
        note_resolution TEXT,
        notif_lue INTEGER DEFAULT 1,
        site_id INTEGER DEFAULT 1,
        centre_id INTEGER,
        poste_id INTEGER,
        qr_code_data TEXT,
        sync_id TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        synced_at TEXT,
        is_dirty INTEGER DEFAULT 0,
        FOREIGN KEY (site_id) REFERENCES t_sites(id),
        FOREIGN KEY (centre_id) REFERENCES t_centres(id),
        FOREIGN KEY (poste_id) REFERENCES t_postes(id)
      );
    `);

    // 3. Copier les donnÃ©es de l'ancienne table vers la nouvelle
    db.exec('INSERT INTO t_cartes SELECT * FROM t_cartes_old;');

    // 4. Supprimer l'ancienne table
    db.exec('DROP TABLE t_cartes_old;');

    // 5. RecrÃ©er les index sur la nouvelle table t_cartes
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_noms ON t_cartes(noms);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_prenoms ON t_cartes(prenoms);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_num_secu ON t_cartes(num_secu);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_rangement ON t_cartes(rangement);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_statut ON t_cartes(statut);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_statut_physique ON t_cartes(statut_physique);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_cle_doublon ON t_cartes(cle_doublon);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_cle_flex ON t_cartes(cle_doublon_flex);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_centre ON t_cartes(centre_id);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_sync ON t_cartes(is_dirty, synced_at);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_updated ON t_cartes(updated_at);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_contact ON t_cartes(contact);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_site_statut ON t_cartes(site_id, statut);');

    // 6. RecrÃ©er les triggers FTS
    db.exec('DROP TRIGGER IF EXISTS trg_cartes_ai;');
    db.exec('DROP TRIGGER IF EXISTS trg_cartes_ad;');
    db.exec('DROP TRIGGER IF EXISTS trg_cartes_au;');

    db.exec(`
      CREATE TRIGGER trg_cartes_ai AFTER INSERT ON t_cartes BEGIN
        INSERT INTO t_cartes_fts(rowid, noms, prenoms, num_secu, contact, lieu_de_naissance, rangement)
        VALUES (new.id_carte, new.noms, new.prenoms, new.num_secu, new.contact, new.lieu_de_naissance, new.rangement);
      END;
    `);

    db.exec(`
      CREATE TRIGGER trg_cartes_ad AFTER DELETE ON t_cartes BEGIN
        DELETE FROM t_cartes_fts WHERE rowid = old.id_carte;
      END;
    `);

    db.exec(`
      CREATE TRIGGER trg_cartes_au AFTER UPDATE OF noms, prenoms, num_secu, contact, lieu_de_naissance, rangement ON t_cartes BEGIN
        DELETE FROM t_cartes_fts WHERE rowid = old.id_carte;
        INSERT INTO t_cartes_fts(rowid, noms, prenoms, num_secu, contact, lieu_de_naissance, rangement)
        VALUES (new.id_carte, new.noms, new.prenoms, new.num_secu, new.contact, new.lieu_de_naissance, new.rangement);
      END;
    `);
  })();
}

function migrateV11(db: Database.Database): void {
  db.transaction(() => {
    // 1. Ajouter la colonne prefixe_rangement
    try {
      db.exec('ALTER TABLE t_sites ADD COLUMN prefixe_rangement TEXT DEFAULT NULL;');
      log.info('Added column prefixe_rangement to t_sites');
    } catch (e: any) {
      log.warn('Could not add prefixe_rangement column (might already exist):', e.message);
    }

    // 2. PrÃ©-remplir les prÃ©fixes d'Abobo s'ils existent
    try {
      db.prepare("UPDATE t_sites SET prefixe_rangement = 'CH' WHERE code = 'ABOBO_FHB'").run();
      db.prepare("UPDATE t_sites SET prefixe_rangement = 'MAIRIE' WHERE code = 'ABOBO_MAIRIE'").run();
      db.prepare("UPDATE t_sites SET prefixe_rangement = 'PK18' WHERE code = 'ABOBO_PK18'").run();
      log.info('Pre-populated prefixe_rangement for Abobo sites');
    } catch (e: any) {
      log.error('Failed to pre-populate prefixe_rangement:', e.message);
    }
  })();
}

function migrateV12(db: Database.Database): void {
  db.transaction(() => {
    // 1. Ajouter la colonne prefixe_rangement Ã  t_centres
    try {
      db.exec('ALTER TABLE t_centres ADD COLUMN prefixe_rangement TEXT DEFAULT NULL;');
      log.info('Added column prefixe_rangement to t_centres');
    } catch (e: any) {
      log.warn('Could not add prefixe_rangement column to t_centres (might already exist):', e.message);
    }

    // 2. PrÃ©-remplir les prÃ©fixes d'Abobo s'ils existent
    try {
      db.prepare("UPDATE t_centres SET prefixe_rangement = 'CH' WHERE nom LIKE '%FHB%' OR nom LIKE '%HOUPHOUET%'").run();
      db.prepare("UPDATE t_centres SET prefixe_rangement = 'MAIRIE' WHERE nom LIKE '%MAIRIE%'").run();
      db.prepare("UPDATE t_centres SET prefixe_rangement = 'PK18' WHERE nom LIKE '%PK18%'").run();
      log.info('Pre-populated prefixe_rangement for Abobo centres');
    } catch (e: any) {
      log.error('Failed to pre-populate prefixe_rangement for centres:', e.message);
    }
  })();
}

function migrateV13(db: Database.Database): void {
  db.transaction(() => {
    try {
      db.exec('ALTER TABLE t_cartes ADD COLUMN is_exported INTEGER DEFAULT 0;');
      db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_is_exported ON t_cartes (is_exported);');
      log.info('Migration V13: Added is_exported to t_cartes and created index');
    } catch (e: any) {
      log.warn('Migration V13 warnings (column might already exist):', e.message);
    }
  })();
}

function migrateV14(db: Database.Database): void {
  db.transaction(() => {
    // 1. Ajouter created_by
    try {
      db.exec('ALTER TABLE t_cartes ADD COLUMN created_by INTEGER DEFAULT NULL;');
      db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_created_by ON t_cartes (created_by);');
      log.info('Migration V14: Added created_by to t_cartes and created index');
    } catch (e: any) {
      log.warn('Migration V14: created_by column might already exist:', e.message);
    }

    // 2. Mettre Ã  jour les rÃ´les dans t_users
    try {
      db.prepare("UPDATE t_users SET role = 'OPERATEUR_SAISIE' WHERE role = 'AJOUTANT'").run();
      log.info('Migration V14: Updated AJOUTANT user roles to OPERATEUR_SAISIE');
    } catch (e: any) {
      log.error('Migration V14: Failed to update AJOUTANT roles:', e.message);
    }
  })();
}

function migrateV15(db: Database.Database): void {
  // PRAGMA foreign_keys doit s'exÃ©cuter HORS transaction sous SQLite
  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    db.transaction(() => {
      try {
        log.info('Migration V15: Reconstructing t_users to update CHECK constraint...');

        // Sauvegarder les donnÃ©es
        db.exec('CREATE TABLE t_users_backup AS SELECT * FROM t_users;');

        // Supprimer l\'ancienne table
        db.exec('DROP TABLE t_users;');

        // RecrÃ©er la table avec la nouvelle contrainte CHECK + colonnes is_dirty et synced_at
        db.exec(`
          CREATE TABLE t_users (
            id_user INTEGER PRIMARY KEY AUTOINCREMENT,
            login TEXT UNIQUE NOT NULL,
            password_hash TEXT NOT NULL,
            role TEXT NOT NULL CHECK(role IN ('SUPER ADMIN','ADMINISTRATEUR','OPERATEUR_VERIFICATION','EDITEUR','OPERATEUR_SAISIE','OPERATEUR_LOGISTIQUE','OPERATEUR_INVENTAIRE')),
            nom_user TEXT,
            prenom_user TEXT,
            email TEXT,
            telephone TEXT,
            statut_actif INTEGER DEFAULT 1,
            site_id INTEGER DEFAULT 1,
            centre_id INTEGER,
            poste_id INTEGER,
            avatar_url TEXT,
            last_login TEXT,
            created_at TEXT DEFAULT (datetime('now')),
            updated_at TEXT DEFAULT (datetime('now')),
            sync_id TEXT,
            is_dirty INTEGER DEFAULT 0,
            synced_at TEXT
          );
        `);

        // Restaurer les donnÃ©es en remplaÃ§ant 'CONSULTANT' par 'OPERATEUR_VERIFICATION'
        db.exec(`
          INSERT INTO t_users (
            id_user, login, password_hash, role, nom_user, prenom_user, email, telephone,
            statut_actif, site_id, centre_id, poste_id, avatar_url, last_login, created_at, updated_at, sync_id,
            is_dirty, synced_at
          )
          SELECT
            id_user, login, password_hash,
            CASE WHEN role = 'CONSULTANT' THEN 'OPERATEUR_VERIFICATION' ELSE role END,
            nom_user, prenom_user, email, telephone,
            statut_actif, site_id, centre_id, poste_id, avatar_url, last_login, created_at, updated_at, sync_id,
            COALESCE(is_dirty, 0), synced_at
          FROM t_users_backup;
        `);

        // Supprimer la table de backup
        db.exec('DROP TABLE t_users_backup;');

        log.info('Migration V15: Reconstructed t_users successfully â€” is_dirty et synced_at inclus.');
      } catch (e: any) {
        log.error('Migration V15: Failed to reconstruct t_users:', e.message);
        throw e;
      }
    })();
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }
}

function migrateV16(db: Database.Database): void {
  // PRAGMA foreign_keys doit s'exÃ©cuter HORS transaction sous SQLite
  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    db.transaction(() => {
      try {
        log.info('Migration V16: Reconstructing t_users to update CHECK constraint with OPERATEUR_INVENTAIRE...');

        // Sauvegarder les donnÃ©es
        db.exec('CREATE TABLE t_users_backup AS SELECT * FROM t_users;');

        // Supprimer l\'ancienne table
        db.exec('DROP TABLE t_users;');

        // RecrÃ©er la table avec la nouvelle contrainte CHECK + colonnes is_dirty et synced_at
        db.exec(`
          CREATE TABLE t_users (
            id_user INTEGER PRIMARY KEY AUTOINCREMENT,
            login TEXT UNIQUE NOT NULL,
            password_hash TEXT NOT NULL,
            role TEXT NOT NULL CHECK(role IN ('SUPER ADMIN','ADMINISTRATEUR','OPERATEUR_VERIFICATION','EDITEUR','OPERATEUR_SAISIE','OPERATEUR_LOGISTIQUE','OPERATEUR_INVENTAIRE')),
            nom_user TEXT,
            prenom_user TEXT,
            email TEXT,
            telephone TEXT,
            statut_actif INTEGER DEFAULT 1,
            site_id INTEGER DEFAULT 1,
            centre_id INTEGER,
            poste_id INTEGER,
            avatar_url TEXT,
            last_login TEXT,
            created_at TEXT DEFAULT (datetime('now')),
            updated_at TEXT DEFAULT (datetime('now')),
            sync_id TEXT,
            is_dirty INTEGER DEFAULT 0,
            synced_at TEXT
          );
        `);

        // Restaurer les donnÃ©es
        db.exec(`
          INSERT INTO t_users (
            id_user, login, password_hash, role, nom_user, prenom_user, email, telephone,
            statut_actif, site_id, centre_id, poste_id, avatar_url, last_login, created_at, updated_at, sync_id,
            is_dirty, synced_at
          )
          SELECT
            id_user, login, password_hash, role, nom_user, prenom_user, email, telephone,
            statut_actif, site_id, centre_id, poste_id, avatar_url, last_login, created_at, updated_at, sync_id,
            COALESCE(is_dirty, 0), synced_at
          FROM t_users_backup;
        `);

        // Supprimer la table de backup
        db.exec('DROP TABLE t_users_backup;');

        log.info('Migration V16: Reconstructed t_users successfully â€” is_dirty et synced_at inclus.');
      } catch (e: any) {
        log.error('Migration V16: Failed to reconstruct t_users:', e.message);
        throw e;
      }
    })();
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }
}

function migrateV17(db: Database.Database): void {
  // PRAGMA foreign_keys doit s'exÃ©cuter HORS transaction sous SQLite
  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    db.transaction(() => {
      try {
        log.info('Migration V17: Reconstructing t_users to rename EDITEUR to OPERATEUR_QUALITE...');

        // Sauvegarder les donnÃ©es
        db.exec('CREATE TABLE t_users_backup AS SELECT * FROM t_users;');

        // Supprimer l\'ancienne table
        db.exec('DROP TABLE t_users;');

        // RecrÃ©er la table avec EDITEUR renommÃ© en OPERATEUR_QUALITE + colonnes is_dirty et synced_at
        db.exec(`
          CREATE TABLE t_users (
            id_user INTEGER PRIMARY KEY AUTOINCREMENT,
            login TEXT UNIQUE NOT NULL,
            password_hash TEXT NOT NULL,
            role TEXT NOT NULL CHECK(role IN ('SUPER ADMIN','ADMINISTRATEUR','OPERATEUR_VERIFICATION','OPERATEUR_QUALITE','OPERATEUR_SAISIE','OPERATEUR_LOGISTIQUE','OPERATEUR_INVENTAIRE')),
            nom_user TEXT,
            prenom_user TEXT,
            email TEXT,
            telephone TEXT,
            statut_actif INTEGER DEFAULT 1,
            site_id INTEGER DEFAULT 1,
            centre_id INTEGER,
            poste_id INTEGER,
            avatar_url TEXT,
            last_login TEXT,
            created_at TEXT DEFAULT (datetime('now')),
            updated_at TEXT DEFAULT (datetime('now')),
            sync_id TEXT,
            is_dirty INTEGER DEFAULT 0,
            synced_at TEXT
          );
        `);

        // Restaurer les donnÃ©es en convertissant 'EDITEUR' en 'OPERATEUR_QUALITE'
        db.exec(`
          INSERT INTO t_users (
            id_user, login, password_hash, role, nom_user, prenom_user, email, telephone,
            statut_actif, site_id, centre_id, poste_id, avatar_url, last_login, created_at, updated_at, sync_id,
            is_dirty, synced_at
          )
          SELECT
            id_user, login, password_hash,
            CASE WHEN role = 'EDITEUR' THEN 'OPERATEUR_QUALITE' ELSE role END,
            nom_user, prenom_user, email, telephone,
            statut_actif, site_id, centre_id, poste_id, avatar_url, last_login, created_at, updated_at, sync_id,
            COALESCE(is_dirty, 0), synced_at
          FROM t_users_backup;
        `);

        // Supprimer la table de backup
        db.exec('DROP TABLE t_users_backup;');

        log.info('Migration V17: Reconstructed t_users successfully â€” EDITEUR renamed to OPERATEUR_QUALITE, is_dirty et synced_at inclus.');
      } catch (e: any) {
        log.error('Migration V17: Failed to reconstruct t_users:', e.message);
        throw e;
      }
    })();
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }
}

function migrateV18(db: Database.Database): void {
  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    db.transaction(() => {
      try {
        log.info('Migration V18: Reconstructing t_users to update CHECK constraint and rename role...');

        // Sauvegarder les donnÃ©es
        db.exec('CREATE TABLE t_users_backup AS SELECT * FROM t_users;');

        // Supprimer l\'ancienne table
        db.exec('DROP TABLE t_users;');

        // RecrÃ©er la table avec la nouvelle contrainte CHECK
        db.exec(`
          CREATE TABLE t_users (
            id_user INTEGER PRIMARY KEY AUTOINCREMENT,
            login TEXT UNIQUE NOT NULL,
            password_hash TEXT NOT NULL,
            role TEXT NOT NULL CHECK(role IN ('SUPER ADMIN','ADMINISTRATEUR_SITE','ADMIN_CENTRE','OPERATEUR_VERIFICATION','OPERATEUR_QUALITE','OPERATEUR_SAISIE','OPERATEUR_LOGISTIQUE','OPERATEUR_INVENTAIRE')),
            nom_user TEXT,
            prenom_user TEXT,
            email TEXT,
            telephone TEXT,
            statut_actif INTEGER DEFAULT 1,
            site_id INTEGER DEFAULT 1,
            centre_id INTEGER,
            poste_id INTEGER,
            avatar_url TEXT,
            last_login TEXT,
            created_at TEXT DEFAULT (datetime('now')),
            updated_at TEXT DEFAULT (datetime('now')),
            sync_id TEXT,
            is_dirty INTEGER DEFAULT 0,
            synced_at TEXT
          );
        `);

        // Restaurer les donnÃ©es en convertissant 'ADMINISTRATEUR' en 'ADMINISTRATEUR_SITE'
        db.exec(`
          INSERT INTO t_users (
            id_user, login, password_hash, role, nom_user, prenom_user, email, telephone,
            statut_actif, site_id, centre_id, poste_id, avatar_url, last_login, created_at, updated_at, sync_id, is_dirty, synced_at
          )
          SELECT
            id_user, login, password_hash,
            CASE WHEN role = 'ADMINISTRATEUR' THEN 'ADMINISTRATEUR_SITE' ELSE role END,
            nom_user, prenom_user, email, telephone,
            statut_actif, site_id, centre_id, poste_id, avatar_url, last_login, created_at, updated_at, sync_id,
            COALESCE(is_dirty, 0), synced_at
          FROM t_users_backup;
        `);

        // Supprimer la table de backup
        db.exec('DROP TABLE t_users_backup;');

        log.info('Migration V18: Reconstructed t_users successfully â€” ADMINISTRATEUR renamed to ADMINISTRATEUR_SITE');
      } catch (e: any) {
        log.error('Migration V18: Failed to reconstruct t_users:', e.message);
        throw e;
      }
    })();
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }
}

function migrateV19(db: Database.Database): void {
  try {
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_identite_civile ON t_cartes (noms, prenoms, date_de_naissance, site_id);');
    log.info('Migration V19: Created composite index idx_cartes_identite_civile successfully');
  } catch (e: any) {
    log.error('Migration V19 failed:', e.message);
    throw e;
  }
}

function migrateV20(db: Database.Database): void {
  try {
    // 1. Indexation t_cartes
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_site_statut_physique ON t_cartes (site_id, statut);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_cle_doublon ON t_cartes (cle_doublon);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_noms_prenoms_ddn ON t_cartes (noms, prenoms, date_de_naissance);');
    
    // 2. Ajout de la colonne is_read sur t_logs
    try {
      db.exec('ALTER TABLE t_logs ADD COLUMN is_read INTEGER DEFAULT 0;');
      log.info('Migration V20: Column is_read added to t_logs');
    } catch (e) {
      log.warn('Migration V20: Column is_read might already exist in t_logs');
    }
    
    // 3. Indexation t_logs
    db.exec('CREATE INDEX IF NOT EXISTS idx_logs_is_read ON t_logs (is_read);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_logs_action ON t_logs (action);');
    
    // 4. Initialisation : Mettre is_read = 1 pour les anciennes notifications marquÃ©es lues dans valeur_apres
    db.exec(`
      UPDATE t_logs 
      SET is_read = 1 
      WHERE action IN ('SYNC_UPDATE', 'CARTE_ABSENTE_SIGNALEE', 'CARTE_ABSENTE_RETROUVEE', 'CARTE_PERDUE_CONFIRMEE', 'CARTE_PERDUE_RETROUVEE') 
        AND (valeur_apres NOT LIKE '%"read":false%' AND valeur_apres NOT LIKE '%"read": false%')
    `);
    
    log.info('Migration V20 complete successfully');
  } catch (err: any) {
    log.error('Migration V20 failed:', err);
    throw err;
  }
}

function migrateV21(db: Database.Database): void {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        operator_id TEXT,
        action_type TEXT,
        details TEXT,
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);
    log.info('Migration V21: Created table audit_logs successfully');
  } catch (e: any) {
    log.error('Migration V21 failed:', e.message);
    throw e;
  }
}

function migrateV22(db: Database.Database): void {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS t_user_roles (
        id_user INTEGER NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('SUPER ADMIN','ADMINISTRATEUR_SITE','ADMIN_CENTRE','OPERATEUR_VERIFICATION','OPERATEUR_QUALITE','OPERATEUR_SAISIE','OPERATEUR_LOGISTIQUE','OPERATEUR_INVENTAIRE')),
        PRIMARY KEY (id_user, role),
        FOREIGN KEY (id_user) REFERENCES t_users(id_user) ON DELETE CASCADE
      );
    `);
    log.info('Migration V22: Created table t_user_roles successfully');
  } catch (e: any) {
    log.error('Migration V22 failed:', e.message);
    throw e;
  }
}

function migrateV23(db: Database.Database): void {
  try {
    db.exec('CREATE INDEX IF NOT EXISTS idx_t_cartes_cle_doublon ON t_cartes(cle_doublon);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_t_cartes_is_dirty ON t_cartes(is_dirty);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_t_cartes_site_id ON t_cartes(site_id);');
    log.info('Migration V23: Created indexes idx_t_cartes_cle_doublon, idx_t_cartes_is_dirty, and idx_t_cartes_site_id successfully');
  } catch (e: any) {
    log.error('Migration V23 failed:', e.message);
    throw e;
  }
}

function migrateV24(db: Database.Database): void {
  try {
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_t_cartes_sync_id ON t_cartes(sync_id);');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_t_users_sync_id ON t_users(sync_id);');
    log.info('Migration V24: Created unique indexes on sync_id successfully');
  } catch (e: any) {
    log.error('Migration V24 failed:', e.message);
    throw e;
  }
}

function migrateV25(db: Database.Database): void {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS t_import_anomalies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        noms TEXT,
        prenoms TEXT,
        date_de_naissance TEXT,
        date_delivrance TEXT,
        num_secu TEXT,
        lieu_de_naissance TEXT,
        contact TEXT,
        lieu_enrolement TEXT,
        rangement TEXT,
        statut TEXT,
        erreur_message TEXT,
        date_import TEXT DEFAULT CURRENT_TIMESTAMP,
        site_id INTEGER
      );
    `);
    log.info('Migration V25: Created table t_import_anomalies successfully');
  } catch (e: any) {
    log.error('Migration V25 failed:', e.message);
    throw e;
  }
}

function migrateV26(db: Database.Database): void {
  try {
    db.exec('CREATE INDEX IF NOT EXISTS idx_t_cartes_date_delivrance ON t_cartes(date_delivrance);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_t_cartes_created_at ON t_cartes(created_at);');
    log.info('Migration V26: Created indexes on date_delivrance and created_at successfully');
  } catch (e: any) {
    log.error('Migration V26 failed:', e.message);
    throw e;
  }
}

// =====================================================
// MIGRATION V27 : Ajout de is_dirty (NOT NULL) et synced_at sur t_users
// Cible les bases de terrain crÃ©Ã©es avant l'introduction de ces colonnes
// (antÃ©rieures Ã  la V15 ou ayant subi une reconstruction partielle).
// =====================================================
function migrateV27(db: Database.Database): void {
  /**
   * StratÃ©gie ALTER TABLE idempotente :
   * SQLite ne supporte pas `ADD COLUMN IF NOT EXISTS`, donc on attrape
   * silencieusement l'erreur "duplicate column name" pour garantir
   * l'idempotence de cette migration sur toutes les bases terrain.
   */
  const safeAlter = (table: string, col: string, definition: string): void => {
    try {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${definition};`);
      log.info(`[MIGRATION V27] Colonne '${col}' ajoutÃ©e Ã  '${table}'.`);
    } catch (e: any) {
      if (e?.message?.includes('duplicate column name')) {
        log.info(`[MIGRATION V27] Colonne '${col}' dÃ©jÃ  prÃ©sente sur '${table}' â€” ignorÃ©.`);
      } else {
        // Toute autre erreur est remontÃ©e pour ne pas masquer un problÃ¨me rÃ©el
        throw e;
      }
    }
  };

  try {
    // Ajout de is_dirty : marqueur de synchronisation (0 = synchronisÃ©, 1 = modifiÃ© localement)
    safeAlter('t_users', 'is_dirty', 'INTEGER DEFAULT 0 NOT NULL');
    // Ajout de synced_at : horodatage ISO de la derniÃ¨re synchronisation Supabase rÃ©ussie
    safeAlter('t_users', 'synced_at', 'TEXT');

    // Initialiser is_dirty = 0 pour tous les enregistrements existants afin
    // d'Ã©viter des valeurs NULL rÃ©siduelles sur des bases trÃ¨s anciennes.
    db.exec(`UPDATE t_users SET is_dirty = 0 WHERE is_dirty IS NULL;`);

    log.info('[MIGRATION V27] Colonnes is_dirty et synced_at garanties sur t_users â€” migration terminÃ©e.');
  } catch (e: any) {
    log.error('[MIGRATION V27] Ã‰chec :', e.message);
    throw e;
  }
}

// =====================================================
// MIGRATION V28 : CrÃ©ation ou rÃ©paration de t_import_anomalies
// Indispensable pour Ã©viter que stats:get Ã©choue en production.
// =====================================================
function migrateV28(db: Database.Database): void {
  try {
    // Supprimer l'ancienne table si elle a Ã©tÃ© crÃ©Ã©e avec l'ancien schÃ©ma temporaire
    // pour Ã©viter des conflits de colonnes
    db.exec('DROP TABLE IF EXISTS t_import_anomalies;');
    
    db.exec(`
      CREATE TABLE IF NOT EXISTS t_import_anomalies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        carte_id TEXT,
        type_anomalie TEXT,
        description TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      );
    `);
    log.info('Migration V28: Table t_import_anomalies ensured successfully.');
  } catch (e: any) {
    log.error('Migration V28 failed:', e.message);
    throw e;
  }
}

// =====================================================
// MIGRATION V29 : CrÃ©ation t_import_anomalies et ajout de colonnes dans t_centres
// =====================================================
function migrateV29(db: Database.Database): void {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS t_import_anomalies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        carte_id TEXT,
        type_anomalie TEXT,
        description TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      );
    `);
    log.info('Migration V29: Table t_import_anomalies ensured.');

    const tableInfo = db.prepare("PRAGMA table_info(t_centres)").all() as { name: string }[];
    const hasColumn = (colName: string) => tableInfo.some(col => col.name === colName);

    if (!hasColumn('code')) {
      db.exec("ALTER TABLE t_centres ADD COLUMN code TEXT;");
      log.info("Migration V29: Column 'code' added to t_centres.");
    }
    if (!hasColumn('prefixe_rangement')) {
      db.exec("ALTER TABLE t_centres ADD COLUMN prefixe_rangement TEXT;");
      log.info("Migration V29: Column 'prefixe_rangement' added to t_centres.");
    }
  } catch (e: any) {
    log.error('Migration V29 failed:', e.message);
    throw e;
  }
}

// =====================================================
// MIGRATION V30 : SÃ©curisation de la colonne numero de t_centres
// =====================================================
function migrateV30(db: Database.Database): void {
  try {
    const tableInfo = db.prepare("PRAGMA table_info(t_centres)").all() as { name: string }[];
    const hasColumn = tableInfo.some(col => col.name === 'numero');

    if (!hasColumn) {
      db.exec("ALTER TABLE t_centres ADD COLUMN numero INTEGER DEFAULT 1 CHECK(numero BETWEEN 1 AND 4);");
      log.info("Migration V30: Column 'numero' added to t_centres.");
    } else {
      log.info("Migration V30: Column 'numero' already exists on t_centres.");
    }
  } catch (e: any) {
    log.error('Migration V30 failed:', e.message);
    throw e;
  }
}

// =====================================================
// MIGRATION V31 : Ajout de la colonne created_by et de son index sur t_cartes
// =====================================================
function migrateV31(db: Database.Database): void {
  try {
    const tableInfo = db.prepare("PRAGMA table_info(t_cartes)").all() as { name: string }[];
    const hasColumn = tableInfo.some(col => col.name === 'created_by');

    if (!hasColumn) {
      db.exec("ALTER TABLE t_cartes ADD COLUMN created_by INTEGER DEFAULT NULL;");
      log.info("Migration V31: Column 'created_by' added to t_cartes.");
    } else {
      log.info("Migration V31: Column 'created_by' already exists on t_cartes.");
    }
    
    // Indexation
    db.exec("CREATE INDEX IF NOT EXISTS idx_cartes_created_by ON t_cartes (created_by);");
    log.info("Migration V31: Index 'idx_cartes_created_by' guaranteed.");
  } catch (e: any) {
    log.error('Migration V31 failed:', e.message);
    throw e;
  }
}

// =====================================================
// MIGRATION V32 : CrÃ©ation de la table t_outbox (Outbox Pattern offline-first)
// UUID TEXT PRIMARY KEY garantit l'idempotence : un mÃªme record ne peut
// Ãªtre enfilÃ© qu'une seule fois, mÃªme en cas de double appel.
// =====================================================
function migrateV32(db: Database.Database): void {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS t_outbox (
        id          TEXT    PRIMARY KEY,
        table_name  TEXT    NOT NULL,
        operation   TEXT    NOT NULL CHECK(operation IN ('INSERT','UPDATE')),
        payload     TEXT    NOT NULL,
        created_at  TEXT    DEFAULT (datetime('now')),
        status      TEXT    NOT NULL DEFAULT 'PENDING'
                            CHECK(status IN ('PENDING','SYNCED','ERROR')),
        error_msg   TEXT,
        attempts    INTEGER DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_outbox_status ON t_outbox(status, created_at);
    `);
    log.info("Migration V32: Table 't_outbox' et index 'idx_outbox_status' garantis.");
  } catch (e: any) {
    log.error('Migration V32 failed:', e.message);
    throw e;
  }
}

// =====================================================
// MIGRATION V33 : Enrichissement de t_import_anomalies avec les donnÃ©es d'identitÃ©
// Permet Ã  l'onglet "Dates Invalides" d'afficher Nom, PrÃ©nom, Contact de l'assurÃ©.
// Utilise safe ALTER TABLE (idempotent) car DROP TABLE V28 a effacÃ© les colonnes V25.
// =====================================================
function migrateV33(db: Database.Database): void {
  log.info('[MIGRATION V33] Enrichissement de t_import_anomalies...');

  const safeAlter = (col: string, definition: string): void => {
    try {
      const tableInfo = db.prepare('PRAGMA table_info(t_import_anomalies)').all() as { name: string }[];
      const hasColumn = tableInfo.some(c => c.name === col);
      if (!hasColumn) {
        db.exec(`ALTER TABLE t_import_anomalies ADD COLUMN ${col} ${definition};`);
        log.info(`[MIGRATION V33] Colonne '${col}' ajoutÃ©e Ã  t_import_anomalies.`);
      } else {
        log.info(`[MIGRATION V33] Colonne '${col}' dÃ©jÃ  prÃ©sente â€” ignorÃ©.`);
      }
    } catch (e: any) {
      log.warn(`[MIGRATION V33] Impossible d'ajouter la colonne '${col}' :`, e.message);
    }
  };

  safeAlter('noms', 'TEXT');
  safeAlter('prenoms', 'TEXT');
  safeAlter('date_de_naissance', 'TEXT');
  safeAlter('num_secu', 'TEXT');
  safeAlter('contact', 'TEXT');
  safeAlter('site_id', 'INTEGER');
  safeAlter('erreur_message', 'TEXT');
  safeAlter('lieu_de_naissance', 'TEXT');
  safeAlter('rangement', 'TEXT');

  log.info('[MIGRATION V33] Table t_import_anomalies enrichie avec succÃ¨s.');
}

// =====================================================
// FILET DE SÃ‰CURITÃ‰ UNIVERSEL (exÃ©cutÃ© aprÃ¨s chaque cycle de migration)
// Garantit la prÃ©sence des colonnes critiques sur toutes les bases de terrain,
// mÃªme celles corrompues entre deux versions de migration.
// =====================================================
function migrateV27_safetyNet(db: Database.Database): void {
  // R6: Optimisation conditionnelle pour Ã©viter de multiplier les appels PRAGMA au dÃ©marrage
  const tableInfos: Record<string, string[]> = {};

  const safeAlter = (table: string, col: string, definition: string) => {
    try {
      if (!tableInfos[table]) {
        const tableInfo = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
        tableInfos[table] = tableInfo.map(c => c.name);
      }
      
      const hasColumn = tableInfos[table].includes(col);
      if (!hasColumn) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${definition};`);
        tableInfos[table].push(col); // Met Ã  jour le cache
        log.info(`[SAFETY NET] Colonne '${col}' ajoutÃ©e Ã  '${table}'.`);
      }
    } catch (e: any) {
      log.warn(`[SAFETY NET] Impossible de vÃ©rifier/ajouter la colonne '${col}' sur '${table}' :`, e.message);
    }
  };

  // t_users : colonnes de synchronisation et mise Ã  jour
  safeAlter('t_users', 'is_dirty', 'INTEGER DEFAULT 0');
  safeAlter('t_users', 'synced_at', 'TEXT');
  safeAlter('t_users', 'updated_at', 'TEXT');

  // t_logs : colonnes de notification et de site
  safeAlter('t_logs', 'is_read', 'INTEGER DEFAULT 0');
  safeAlter('t_logs', 'site_id', 'INTEGER DEFAULT 1');

  // t_cartes : colonne d'export, created_by, et synchronisation
  safeAlter('t_cartes', 'is_exported', 'INTEGER DEFAULT 0');
  safeAlter('t_cartes', 'created_by', 'INTEGER DEFAULT NULL');
  safeAlter('t_cartes', 'is_dirty', 'INTEGER DEFAULT 0');
  safeAlter('t_cartes', 'updated_at', 'TEXT');
  safeAlter('t_cartes', 'updated_by', 'INTEGER DEFAULT NULL');
  // Colonnes de délivrance (V39) — garanties même si la DB a été créée directement à une version > 39
  safeAlter('t_cartes', 'contact_retirant', 'TEXT');
  safeAlter('t_cartes', 'nom_retirant', 'TEXT');
  safeAlter('t_cartes', 'num_retirant', 'TEXT');
  // Relation du retirant avec le titulaire (V63) — Inventaire, Apurement des cahiers historiques
  safeAlter('t_cartes', 'relation_retirant', 'TEXT');
  safeAlter('t_cartes', 'agent_distributeur', 'TEXT');
  safeAlter('t_cartes', 'centre_retrait', 'TEXT');
  safeAlter('t_cartes', 'date_delivrance', 'TEXT');
  // Déclaration manuelle de doublon (V67) — Vérification + Apurement des cahiers historiques.
  // Garanti ici en plus de migrateV67 (ALTER TABLE guardé, séquence normale) car ce filet de
  // sécurité universel s'exécute aussi sur le chemin d'installation fraîche (migrateV1 seul,
  // sans runMigrationSequence) et sur la reconstruction d'urgence : sans ces safeAlter, une
  // base neuve resterait dépourvue de ces colonnes si jamais migrateV1 divergeait un jour.
  safeAlter('t_cartes', 'doublon_declare_par', 'TEXT');
  safeAlter('t_cartes', 'doublon_declare_le', 'TEXT');
  safeAlter('t_cartes', 'doublon_motif', 'TEXT');
  safeAlter('t_cartes', 'statut_avant_doublon', 'TEXT');
  safeAlter('t_cartes', 'doublon_annule_par', 'TEXT');
  safeAlter('t_cartes', 'doublon_annule_le', 'TEXT');
  safeAlter('t_cartes', 'doublon_motif_annulation', 'TEXT');
  // Correction/annulation d'un émargement Apurement (V69) — Opérateur Apurement.
  // Même justification que le bloc doublon ci-dessus : garanti sur le chemin
  // d'installation fraîche et la reconstruction d'urgence, en plus de migrateV69.
  // action_at (V70) — horodatage d'action métier, distinct du watermark réseau updated_at.
  // Même justification que les blocs doublon/apurement ci-dessus : garanti sur le chemin
  // d'installation fraîche et la reconstruction d'urgence, en plus de migrateV70. Ne fait
  // ici que garantir la colonne (safeAlter n'écrit pas de valeur) ; le backfill
  // action_at = updated_at reste porté par migrateV70 uniquement.
  safeAlter('t_cartes', 'action_at', 'TEXT');
  safeAlter('t_cartes', 'apurement_correction_par', 'TEXT');
  safeAlter('t_cartes', 'apurement_correction_le', 'TEXT');
  safeAlter('t_cartes', 'apurement_correction_motif', 'TEXT');
  safeAlter('t_cartes', 'apurement_annulation_par', 'TEXT');
  safeAlter('t_cartes', 'apurement_annulation_le', 'TEXT');
  safeAlter('t_cartes', 'apurement_annulation_motif', 'TEXT');
  try {
    db.exec("CREATE INDEX IF NOT EXISTS idx_cartes_created_by ON t_cartes (created_by);");
  } catch (indexErr: any) {
    log.warn("[SAFETY NET] Impossible de créer l'index idx_cartes_created_by :", indexErr.message);
  }

  try {
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_t_cartes_sync_id ON t_cartes(sync_id);");
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_t_users_sync_id ON t_users(sync_id);");
  } catch (indexErr: any) {
    log.warn("[SAFETY NET] Impossible de crÃ©er les index de synchronisation :", indexErr.message);
  }

  // t_centres et t_sites : colonnes code, prefixe_rangement, is_dirty, et updated_at (V45 + sÃ©curitÃ© permanente)
  safeAlter('t_centres', 'code', 'TEXT');
  safeAlter('t_centres', 'prefixe_rangement', 'TEXT');
  safeAlter('t_centres', 'is_dirty', 'INTEGER DEFAULT 0');
  safeAlter('t_centres', 'updated_at', 'TEXT');
  safeAlter('t_sites', 'is_dirty', 'INTEGER DEFAULT 0');
  safeAlter('t_sites', 'updated_at', 'TEXT');

  // t_import_anomalies : colonnes d'identite et de structure
  safeAlter('t_import_anomalies', 'noms', 'TEXT');
  safeAlter('t_import_anomalies', 'prenoms', 'TEXT');
  safeAlter('t_import_anomalies', 'date_de_naissance', 'TEXT');
  safeAlter('t_import_anomalies', 'num_secu', 'TEXT');
  safeAlter('t_import_anomalies', 'contact', 'TEXT');
  safeAlter('t_import_anomalies', 'site_id', 'INTEGER');
  safeAlter('t_import_anomalies', 'erreur_message', 'TEXT');
  safeAlter('t_import_anomalies', 'lieu_de_naissance', 'TEXT');
  safeAlter('t_import_anomalies', 'rangement', 'TEXT');
  safeAlter('t_import_anomalies', 'statut', 'TEXT');
  safeAlter('t_import_anomalies', 'date_delivrance', 'TEXT');
  safeAlter('t_import_anomalies', 'lieu_enrolement', 'TEXT');
  safeAlter('t_import_anomalies', 'centre_id', 'INTEGER');

  // Alignement integral t_cartes -> t_import_anomalies (V53)
  safeAlter('t_import_anomalies', 'agent_saisie', 'TEXT');
  safeAlter('t_import_anomalies', 'nom_retirant', 'TEXT');
  safeAlter('t_import_anomalies', 'num_retirant', 'TEXT');
  safeAlter('t_import_anomalies', 'agent_distributeur', 'TEXT');
  safeAlter('t_import_anomalies', 'centre_retrait', 'TEXT');
  safeAlter('t_import_anomalies', 'cle_doublon', 'TEXT');
  safeAlter('t_import_anomalies', 'cle_doublon_flex', 'TEXT');
  safeAlter('t_import_anomalies', 'statut_physique', 'TEXT');
  safeAlter('t_import_anomalies', 'agent_signalement_absence', 'TEXT');
  safeAlter('t_import_anomalies', 'date_signalement_absence', 'TEXT');
  safeAlter('t_import_anomalies', 'note_signalement_absence', 'TEXT');
  safeAlter('t_import_anomalies', 'escalade_niveau', 'TEXT');
  safeAlter('t_import_anomalies', 'date_resolution_absence', 'TEXT');
  safeAlter('t_import_anomalies', 'agent_resolution_absence', 'TEXT');
  safeAlter('t_import_anomalies', 'note_resolution', 'TEXT');
  safeAlter('t_import_anomalies', 'notif_lue', 'INTEGER');
  safeAlter('t_import_anomalies', 'poste_id', 'INTEGER');
  safeAlter('t_import_anomalies', 'qr_code_data', 'TEXT');
  safeAlter('t_import_anomalies', 'sync_id', 'TEXT');
  safeAlter('t_import_anomalies', 'updated_at', "TEXT DEFAULT (datetime('now'))");
  safeAlter('t_import_anomalies', 'synced_at', 'TEXT');
  safeAlter('t_import_anomalies', 'is_dirty', 'INTEGER DEFAULT 0');
  safeAlter('t_import_anomalies', 'created_by', 'INTEGER DEFAULT NULL');
  safeAlter('t_import_anomalies', 'updated_by', 'INTEGER DEFAULT NULL');
  safeAlter('t_import_anomalies', 'has_invalid_date', 'INTEGER DEFAULT 0');
  safeAlter('t_import_anomalies', 'is_exported', 'INTEGER DEFAULT 0');
  safeAlter('t_import_anomalies', 'contact_retirant', 'TEXT');

  // â”€â”€ audit_logs : table de logs d'audit (V21) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  // Garantie universelle : crÃ©e la table si elle n'existe pas (bases prÃ©-V21
  // ou reconstructions d'urgence qui auraient omis migrateV21).
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        operator_id TEXT,
        action_type TEXT,
        details TEXT,
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);
    log.info('[SAFETY NET] Table audit_logs garantie.');
  } catch (e: any) {
    log.warn('[SAFETY NET] Impossible de garantir audit_logs :', e.message);
  }

  // VÃ©rification et suppression automatique de l'ancienne contrainte CHECK sur action_type (pour bases existantes)
  try {
    const tableSqlRow = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='audit_logs'").get() as { sql?: string } | undefined;
    if (tableSqlRow?.sql && tableSqlRow.sql.includes('CHECK(action_type IN')) {
      log.info('[SAFETY NET] Table audit_logs possÃ¨de une ancienne contrainte CHECK restrictive sur action_type. Reconstruction sans CHECK...');
      db.exec('PRAGMA foreign_keys = OFF;');
      db.transaction(() => {
        db.exec(`
          CREATE TABLE IF NOT EXISTS audit_logs_new (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            operator_id TEXT,
            action_type TEXT,
            details TEXT,
            timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
          );
        `);
        db.exec(`INSERT INTO audit_logs_new (id, operator_id, action_type, details, timestamp) SELECT id, operator_id, action_type, details, timestamp FROM audit_logs;`);
        db.exec(`DROP TABLE audit_logs;`);
        db.exec(`ALTER TABLE audit_logs_new RENAME TO audit_logs;`);
      })();
      db.exec('PRAGMA foreign_keys = ON;');
      log.info('[SAFETY NET] Table audit_logs reconfigurÃ©e avec succÃ¨s sans contrainte CHECK.');
    }
  } catch (fixErr: any) {
    log.warn('[SAFETY NET] Erreur lors de la reconfiguration de audit_logs :', fixErr.message || fixErr);
  }

  // â”€â”€ t_user_roles : table des rÃ´les multiples (V22) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS t_user_roles (
        id_user INTEGER NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('SUPER ADMIN','ADMINISTRATEUR_SITE','ADMIN_CENTRE','OPERATEUR_VERIFICATION','OPERATEUR_QUALITE','OPERATEUR_SAISIE','OPERATEUR_LOGISTIQUE','OPERATEUR_INVENTAIRE','OPERATEUR_APUREMENT','AGENT_CONSULTATION_TERRAIN')),
        PRIMARY KEY (id_user, role),
        FOREIGN KEY (id_user) REFERENCES t_users(id_user) ON DELETE CASCADE
      );
    `);
    log.info('[SAFETY NET] Table t_user_roles garantie.');
  } catch (e: any) {
    log.warn('[SAFETY NET] Impossible de garantir t_user_roles :', e.message);
  }

  log.info('[SAFETY NET] VÃ©rification des colonnes critiques terminÃ©e.');
}

// =====================================================
// MIGRATION V34 : Optimisation de la requÃªte stats:get
// CrÃ©ation d'index composÃ©s pour soulager les GROUP BY
// sur les doublons stricts et probables.
// =====================================================
function migrateV34(db: Database.Database): void {
  try {
    // Optimise "doublons_probables" : WHERE site_id = ? GROUP BY noms, prenoms, date_de_naissance
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_stats_doublons_probables ON t_cartes(site_id, noms, prenoms, date_de_naissance);');
    // Optimise "doublons_stricts" : WHERE site_id = ? GROUP BY cle_doublon
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_stats_cle_doublon ON t_cartes(site_id, cle_doublon);');
    
    log.info('[MIGRATION V34] Index d\'optimisation pour stats:get crÃ©Ã©s avec succÃ¨s.');
  } catch (e: any) {
    log.error('[MIGRATION V34] Ã‰chec lors de la crÃ©ation des index d\'optimisation :', e.message);
    throw e;
  }
}

// =====================================================
// MIGRATION V35 : Remplacement de l'index V34 par un Covering Index 
// complet pour Ã©viter le gel du thread principal. 
// L'index V34 exigeait encore un "table lookup" pour extraire "cle_doublon"
// =====================================================
function migrateV35(db: Database.Database): void {
  try {
    log.info('[MIGRATION V35] DÃ©marrage de la migration V35...');
    
    // Covering index parfait pour la requÃªte des doublons probables
    // SQLite n'a plus besoin d'accÃ©der Ã  la table principale.
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_stats_dp_v2 ON t_cartes(site_id, noms, prenoms, date_de_naissance, cle_doublon);');
    
    // Covering index parfait pour la requÃªte des KPI globaux
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_stats_kpi ON t_cartes(site_id, statut, statut_physique, num_secu, rangement);');
    
    log.info('[MIGRATION V35] Nouveaux index couvrants (Covering Index) crÃ©Ã©s avec succÃ¨s.');
  } catch (e: any) {
    log.error('[MIGRATION V35] Ã‰chec lors de la crÃ©ation des index couvrants :', e.message);
    throw e;
  }
}

function migrateV36(db: Database.Database): void {
  try {
    log.info('[MIGRATION V36] DÃ©marrage de la migration V36...');
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_site_date_delivrance ON t_cartes(site_id, date_delivrance);');
    log.info('[MIGRATION V36] Index idx_cartes_site_date_delivrance created.');
  } catch (e: any) {
    log.error('[MIGRATION V36] Failed to create index:', e.message);
    throw e;
  }
}

function migrateV37(db: Database.Database): void {

  try {

    log.info('[MIGRATION V37] Demarrage de la migration V37...');

    const tableInfo = db.pragma('table_info(t_cartes)') as any[];

    const hasNoteSignalement = tableInfo.some((col: any) => col.name === 'note_signalement_absence');

    if (!hasNoteSignalement) {

      db.exec('ALTER TABLE t_cartes ADD COLUMN note_signalement_absence TEXT;');

      log.info('[MIGRATION V37] Colonne note_signalement_absence ajoutee.');

    }

    const hasEscaladeNiveau = tableInfo.some((col: any) => col.name === 'escalade_niveau');

    if (!hasEscaladeNiveau) {

      db.exec("ALTER TABLE t_cartes ADD COLUMN escalade_niveau TEXT DEFAULT 'CENTRE' CHECK(escalade_niveau IN ('CENTRE', 'SITE', 'RESOLU'));");

      log.info('[MIGRATION V37] Colonne escalade_niveau ajoutee.');

    }

  } catch (e: any) {

    log.error('[MIGRATION V37] Failed to alter table:', e.message);

    throw e;

  }

}



function migrateV39(db: Database.Database): void {

  try {

    log.info('[MIGRATION V39] Ajout de la colonne contact_retirant a t_cartes...');

    const tableInfo = db.pragma('table_info(t_cartes)') as any[];

    const hasContactRetirant = tableInfo.some((col: any) => col.name === 'contact_retirant');

    if (!hasContactRetirant) {

      db.exec('ALTER TABLE t_cartes ADD COLUMN contact_retirant TEXT;');

      log.info('[MIGRATION V39] Colonne contact_retirant ajoutee.');

    } else {

      log.info('[MIGRATION V39] Colonne contact_retirant deja presente, migration ignoree.');

    }

  } catch (e: any) {

    log.error('[MIGRATION V39] Failed to alter table:', e.message);

    throw e;

  }

}

function migrateV40(db: Database.Database): void {
  try {
    log.info('[MIGRATION V40] Ajout de expiry_date et is_permanent a t_sites...');
    const tableInfo = db.pragma('table_info(t_sites)') as any[];
    
    const hasExpiryDate = tableInfo.some((col: any) => col.name === 'expiry_date');
    if (!hasExpiryDate) {
      db.exec('ALTER TABLE t_sites ADD COLUMN expiry_date TEXT;');
      log.info('[MIGRATION V40] Colonne expiry_date ajoutee.');
    } else {
      log.info('[MIGRATION V40] Colonne expiry_date deja presente, migration ignoree.');
    }

    const hasIsPermanent = tableInfo.some((col: any) => col.name === 'is_permanent');
    if (!hasIsPermanent) {
      db.exec('ALTER TABLE t_sites ADD COLUMN is_permanent INTEGER DEFAULT 0;');
      log.info('[MIGRATION V40] Colonne is_permanent ajoutee.');
    } else {
      log.info('[MIGRATION V40] Colonne is_permanent deja presente, migration ignoree.');
    }
  } catch (e: any) {
    log.error('[MIGRATION V40] Failed to alter table t_sites:', e.message);
    throw e;
  }
}

function migrateV42(db: Database.Database): void {
  try {
    log.info('[MIGRATION V42] Modification de t_outbox pour autoriser DELETE...');
    // Renommer la table existante
    db.exec('ALTER TABLE t_outbox RENAME TO t_outbox_old;');
    
    // RecrÃ©er la table avec la contrainte mise Ã  jour
    db.exec(`
      CREATE TABLE t_outbox (
        id          TEXT    PRIMARY KEY,
        table_name  TEXT    NOT NULL,
        operation   TEXT    NOT NULL CHECK(operation IN ('INSERT','UPDATE','DELETE')),
        payload     TEXT    NOT NULL,
        created_at  TEXT    DEFAULT (datetime('now')),
        status      TEXT    NOT NULL DEFAULT 'PENDING'
                            CHECK(status IN ('PENDING','SYNCED','ERROR')),
        error_msg   TEXT,
        attempts    INTEGER DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_outbox_status ON t_outbox(status, created_at);
    `);

    // Migrer les donnÃ©es
    db.exec('INSERT INTO t_outbox SELECT * FROM t_outbox_old;');

    // Supprimer l'ancienne table
    db.exec('DROP TABLE t_outbox_old;');
    
    log.info('[MIGRATION V42] t_outbox modifiÃ©e avec succÃ¨s.');
  } catch (e: any) {
    log.error('[MIGRATION V42] Erreur :', e.message);
    throw e;
  }
}

function migrateV43(db: Database.Database): void {
  try {
    log.info('[MIGRATION V43] Reconstruction de t_cartes pour ajouter BROUILLON au CHECK statut...');

    // Ã‰tape 1 : Renommer la table existante
    db.exec('ALTER TABLE t_cartes RENAME TO t_cartes_v42_backup;');

    // Ã‰tape 2 : RecrÃ©er la table avec la contrainte Ã©tendue
    db.exec(`
      CREATE TABLE t_cartes (
        id_carte INTEGER PRIMARY KEY AUTOINCREMENT,
        noms TEXT NOT NULL,
        prenoms TEXT NOT NULL,
        date_de_naissance TEXT,
        lieu_de_naissance TEXT,
        num_secu TEXT,
        lieu_enrolement TEXT,
        contact TEXT,
        rangement TEXT,
        statut TEXT DEFAULT 'EN STOCK' CHECK(statut IN ('EN STOCK','DELIVRE','DISTRIBUEE','RETIRE','ANNULE','BROUILLON')),
        date_delivrance TEXT,
        agent_saisie TEXT,
        nom_retirant TEXT,
        num_retirant TEXT,
        agent_distributeur TEXT,
        centre_retrait TEXT,
        cle_doublon TEXT,
        cle_doublon_flex TEXT,
        statut_physique TEXT DEFAULT 'OK' CHECK(statut_physique IN ('OK','ABIMEE','PERDUE')),
        site_id INTEGER,
        centre_id INTEGER,
        poste_id INTEGER,
        sync_id TEXT UNIQUE,
        is_dirty INTEGER DEFAULT 1,
        is_exported INTEGER DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        synced_at TEXT,
        qr_code_data TEXT,
        created_by INTEGER,
        note_signalement_absence TEXT,
        escalade_niveau TEXT,
        contact_retirant TEXT,
        has_invalid_date INTEGER DEFAULT 0,
        FOREIGN KEY (site_id) REFERENCES t_sites(id),
        FOREIGN KEY (centre_id) REFERENCES t_centres(id)
      );
    `);

    // Ã‰tape 3 : Copier toutes les donnÃ©es
    db.exec(`
      INSERT INTO t_cartes
      SELECT
        id_carte, noms, prenoms, date_de_naissance, lieu_de_naissance, num_secu,
        lieu_enrolement, contact, rangement, statut, date_delivrance, agent_saisie,
        nom_retirant, num_retirant, agent_distributeur, centre_retrait,
        cle_doublon, cle_doublon_flex, statut_physique, site_id, centre_id, poste_id,
        sync_id, is_dirty, is_exported, created_at, updated_at, synced_at, qr_code_data,
        created_by, note_signalement_absence, escalade_niveau,
        CASE WHEN typeof(contact_retirant) = 'text' THEN contact_retirant ELSE NULL END,
        CASE WHEN typeof(has_invalid_date) = 'integer' THEN has_invalid_date ELSE 0 END
      FROM t_cartes_v42_backup;
    `);

    // Étape 4 : Recréer les indexes
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_cartes_site_statut ON t_cartes(site_id, statut);
      CREATE INDEX IF NOT EXISTS idx_cartes_sync_id ON t_cartes(sync_id);
      CREATE INDEX IF NOT EXISTS idx_cartes_is_dirty ON t_cartes(is_dirty);
      CREATE INDEX IF NOT EXISTS idx_cartes_cle_doublon ON t_cartes(cle_doublon);
      CREATE INDEX IF NOT EXISTS idx_cartes_created_by ON t_cartes(created_by);
      CREATE INDEX IF NOT EXISTS idx_cartes_date_delivrance ON t_cartes(date_delivrance);
      CREATE INDEX IF NOT EXISTS idx_cartes_created_at ON t_cartes(created_at);
      CREATE INDEX IF NOT EXISTS idx_cartes_identite_civile ON t_cartes(noms, prenoms, date_de_naissance);
      CREATE INDEX IF NOT EXISTS idx_cartes_cle_doublon_strict ON t_cartes(cle_doublon, site_id, is_dirty);
      CREATE INDEX IF NOT EXISTS idx_cartes_has_invalid_date ON t_cartes(has_invalid_date) WHERE has_invalid_date = 1;
    `);

    // Étape 5 : Supprimer la table de sauvegarde
    db.exec('DROP TABLE t_cartes_v42_backup;');

    log.info('[MIGRATION V43] Contrainte statut Ã©tendue avec BROUILLON avec succÃ¨s.');
  } catch (e: any) {
    log.error('[MIGRATION V43] Erreur :', e.message);
    // Rollback de la table de sauvegarde si elle existe
    try {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='t_cartes_v42_backup'").get();
      if (tables) {
        const mainExists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='t_cartes'").get();
        if (!mainExists) {
          db.exec('ALTER TABLE t_cartes_v42_backup RENAME TO t_cartes;');
          log.warn('[MIGRATION V43] Rollback effectuÃ© : t_cartes restaurÃ©e depuis la sauvegarde.');
        }
      }
    } catch (rollbackErr) {
      log.error('[MIGRATION V43] Erreur pendant le rollback :', rollbackErr);
    }
    throw e;
  }
}

// =====================================================
// MIGRATION V44 : Ajout de is_dirty et updated_at sur t_import_anomalies
// =====================================================
function migrateV44(db: Database.Database): void {
  try {
    log.info('[MIGRATION V44] Ajout de is_dirty et updated_at sur t_import_anomalies...');
    
    const tableInfo = db.prepare("PRAGMA table_info(t_import_anomalies)").all() as { name: string }[];
    const hasColumn = (colName: string) => tableInfo.some(col => col.name === colName);

    if (!hasColumn('is_dirty')) {
      db.exec("ALTER TABLE t_import_anomalies ADD COLUMN is_dirty INTEGER DEFAULT 0;");
      log.info("[MIGRATION V44] Column 'is_dirty' added to t_import_anomalies.");
    }
    if (!hasColumn('updated_at')) {
      db.exec("ALTER TABLE t_import_anomalies ADD COLUMN updated_at TEXT;");
      log.info("[MIGRATION V44] Column 'updated_at' added to t_import_anomalies.");
    }
    
    // Index pour la recherche des anomalies  synchroniser manuellement
    db.exec("CREATE INDEX IF NOT EXISTS idx_import_anomalies_is_dirty ON t_import_anomalies(is_dirty);");
    
    log.info('[MIGRATION V44] Migration V44 termine avec succs.');
  } catch (e: any) {
    log.error('[MIGRATION V44] Erreur :', e.message);
    throw e;
  }
}

// =====================================================
// MIGRATION V45 : Ajout de is_dirty et updated_at sur t_sites et t_centres
// =====================================================
function migrateV45(db: Database.Database): void {
  try {
    log.info('[MIGRATION V45] Ajout de is_dirty et updated_at sur t_sites et t_centres...');
    
    for (const table of ['t_sites', 't_centres']) {
      const tableInfo = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
      const hasColumn = (colName: string) => tableInfo.some(col => col.name === colName);

      if (!hasColumn('is_dirty')) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN is_dirty INTEGER DEFAULT 0;`);
        log.info(`[MIGRATION V45] Column 'is_dirty' added to ${table}.`);
      }
      if (!hasColumn('updated_at')) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN updated_at TEXT;`);
        log.info(`[MIGRATION V45] Column 'updated_at' added to ${table}.`);
      }
    }
    
    log.info('[MIGRATION V45] Migration V45 terminÃ©e avec succÃ¨s.');
  } catch (e: any) {
    log.error('[MIGRATION V45] Erreur :', e.message);
    throw e;
  }
}

// =====================================================
// MIGRATION V46 : Index composites pour stats-worker (performance critique)
// Cible : remplacer les full-scan de 200k lignes par des lookups indexÃ©s < 10ms
// =====================================================
function migrateV46(db: Database.Database): void {
  try {
    log.info('[MIGRATION V46] CrÃ©ation des index composites pour le stats-worker...');

    // Index principal pour la CTE dirty_base : (site_id, is_dirty, statut)
    // AccÃ©lÃ¨re le filtre de base de toutes les requÃªtes getDetailedSyncStats
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_site_dirty_statut ON t_cartes(site_id, is_dirty, statut);');

    // Index pour la sÃ©paration clean/modified (filtre sur synced_at)
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_site_dirty_synced ON t_cartes(site_id, is_dirty, synced_at, statut);');

    // Index pour la dÃ©tection des doublons stricts (filtre sur cle_doublon par site)
    // DÃ©jÃ  couvert par idx_cartes_site_cle_doublon - vÃ©rification defensive
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_site_cle_doublon ON t_cartes(site_id, cle_doublon);');

    // Index pour la dÃ©tection des doublons probables (filtre identitÃ© par site)
    // DÃ©jÃ  couvert par idx_cartes_stats_dp_v2 - vÃ©rification defensive
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_site_identite ON t_cartes(site_id, noms, prenoms, date_de_naissance);');

    // Index pour t_import_anomalies (filtre site_id + type_anomalie)
    db.exec('CREATE INDEX IF NOT EXISTS idx_import_anomalies_site_type ON t_import_anomalies(site_id, type_anomalie);');

    log.info('[MIGRATION V46] Index composites crÃ©Ã©s avec succÃ¨s. Performance stats-worker optimisÃ©e.');
  } catch (e: any) {
    log.error('[MIGRATION V46] Erreur :', e.message);
    throw e;
  }
}

// =====================================================
// MIGRATION V47 : Ajout de lieu_enrolement, statut, date_delivrance sur t_import_anomalies
// =====================================================
function migrateV47(db: Database.Database): void {
  try {
    log.info('[MIGRATION V47] Ajout de lieu_enrolement, statut, date_delivrance sur t_import_anomalies...');
    
    const tableInfo = db.prepare("PRAGMA table_info(t_import_anomalies)").all() as { name: string }[];
    const hasColumn = (colName: string) => tableInfo.some(col => col.name === colName);

    if (!hasColumn('lieu_enrolement')) {
      db.exec("ALTER TABLE t_import_anomalies ADD COLUMN lieu_enrolement TEXT;");
      log.info("[MIGRATION V47] Column 'lieu_enrolement' added to t_import_anomalies.");
    }
    if (!hasColumn('statut')) {
      db.exec("ALTER TABLE t_import_anomalies ADD COLUMN statut TEXT;");
      log.info("[MIGRATION V47] Column 'statut' added to t_import_anomalies.");
    }
    if (!hasColumn('date_delivrance')) {
      db.exec("ALTER TABLE t_import_anomalies ADD COLUMN date_delivrance TEXT;");
      log.info("[MIGRATION V47] Column 'date_delivrance' added to t_import_anomalies.");
    }
    
    log.info('[MIGRATION V47] Migration V47 terminee avec succes.');
  } catch (e: any) {
    log.error('[MIGRATION V47] Erreur :', e.message);
    throw e;
  }
}

function migrateV48(db: Database.Database): void {
  try {
    db.exec('ALTER TABLE t_cartes ADD COLUMN updated_by INTEGER DEFAULT NULL;');
    log.info('Migration V48: Added updated_by to t_cartes');
  } catch (e) {
    log.warn('Migration V48: Column might already exist');
  }
}

function migrateV49(db: Database.Database): void {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS t_agent_archives (
        id_carte INTEGER NOT NULL,
        login_user TEXT NOT NULL,
        archived_at TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id_carte, login_user)
      );
    `);
    log.info('Migration V49: Created t_agent_archives table');
  } catch (e) {
    log.error('Migration V49 Error:', e);
  }
}

// =====================================================
// MIGRATION V50 : Ajout de centre_id sur t_import_anomalies + Backfill des données existantes
// =====================================================
function migrateV50(db: Database.Database): void {
  try {
    log.info('[MIGRATION V50] Ajout de centre_id sur t_import_anomalies...');
    const tableInfoAnomaly = db.prepare("PRAGMA table_info(t_import_anomalies)").all() as { name: string }[];
    const hasAnomalyCol = (colName: string) => tableInfoAnomaly.some(col => col.name === colName);

    if (!hasAnomalyCol('centre_id')) {
      db.exec("ALTER TABLE t_import_anomalies ADD COLUMN centre_id INTEGER;");
      log.info("[MIGRATION V50] Column 'centre_id' added to t_import_anomalies.");
    }

    log.info('[MIGRATION V50] Backfill centre_id et lieu_enrolement (t_cartes & t_import_anomalies)...');
    const sites = db.prepare('SELECT id FROM t_sites').all() as { id: number }[];

    const updateCarte = db.prepare('UPDATE t_cartes SET centre_id = ?, lieu_enrolement = ? WHERE id = ?');
    const updateAnomalie = db.prepare('UPDATE t_import_anomalies SET centre_id = ?, lieu_enrolement = ? WHERE id = ?');

    for (const s of sites) {
      const siteId = s.id;
      const centres = db.prepare('SELECT id, nom, prefixe_rangement FROM t_centres WHERE site_id = ? ORDER BY numero ASC, id ASC').all(siteId) as any[];
      if (centres.length === 0) continue;

      const mainCentre = centres[0];

      const routingIndex: { centre_id: number; nom_centre: string; prefix: string }[] = [];
      centres.forEach((c: any) => {
        if (c.prefixe_rangement && c.prefixe_rangement.trim()) {
          c.prefixe_rangement.split(',').forEach((p: string) => {
            const cleanP = p.toUpperCase().trim();
            if (cleanP) routingIndex.push({ centre_id: c.id, nom_centre: c.nom, prefix: cleanP });
          });
        }
      });
      routingIndex.sort((a, b) => b.prefix.length - a.prefix.length);

      const resolveRouting = (rawRangement: string): { centre_id: number; nom_centre: string } => {
        if (!rawRangement) return { centre_id: mainCentre.id, nom_centre: mainCentre.nom };
        const upper = rawRangement.toUpperCase().trim();
        for (const r of routingIndex) {
          if (upper.startsWith(r.prefix)) return { centre_id: r.centre_id, nom_centre: r.nom_centre };
        }
        return { centre_id: mainCentre.id, nom_centre: mainCentre.nom };
      };

      const cartes = db.prepare('SELECT id, rangement, lieu_enrolement FROM t_cartes WHERE site_id = ? AND centre_id IS NULL').all(siteId) as any[];
      if (cartes.length > 0) {
        db.transaction(() => {
          for (const c of cartes) {
            const res = resolveRouting(c.rangement);
            const lieuE = (c.lieu_enrolement && c.lieu_enrolement.trim()) ? c.lieu_enrolement : res.nom_centre;
            updateCarte.run(res.centre_id, lieuE, c.id);
          }
        })();
        log.info(`[MIGRATION V50] Site ${siteId} : ${cartes.length} cartes mises à jour.`);
      }

      const anomalies = db.prepare('SELECT id, rangement, lieu_enrolement FROM t_import_anomalies WHERE site_id = ? AND (centre_id IS NULL OR centre_id = 0)').all(siteId) as any[];
      if (anomalies.length > 0) {
        db.transaction(() => {
          for (const a of anomalies) {
            const res = resolveRouting(a.rangement);
            const lieuE = (a.lieu_enrolement && a.lieu_enrolement.trim()) ? a.lieu_enrolement : res.nom_centre;
            updateAnomalie.run(res.centre_id, lieuE, a.id);
          }
        })();
        log.info(`[MIGRATION V50] Site ${siteId} : ${anomalies.length} anomalies mises à jour.`);
      }
    }
    log.info('[MIGRATION V50] Backfill terminé avec succès.');
  } catch (e: any) {
    log.error('Migration V50 Error:', e);
  }
}

// =====================================================
// MIGRATION V51 : Ajout de la table virtuelle FTS5 pour t_import_anomalies
// =====================================================
function migrateV51(db: Database.Database): void {
  try {
    log.info('[MIGRATION V51] Création de t_anomalies_fts et des triggers associés...');
    
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS t_anomalies_fts USING fts5(
        noms, prenoms, num_secu, contact, lieu_de_naissance, rangement,
        content='t_import_anomalies', content_rowid='id'
      );
    `);

    // Repeupler la table FTS
    db.exec(`INSERT INTO t_anomalies_fts(t_anomalies_fts) VALUES('rebuild');`);

    // Créer les triggers
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_anomalies_ai AFTER INSERT ON t_import_anomalies BEGIN
        INSERT INTO t_anomalies_fts(rowid, noms, prenoms, num_secu, contact, lieu_de_naissance, rangement)
        VALUES (new.id, new.noms, new.prenoms, new.num_secu, new.contact, new.lieu_de_naissance, new.rangement);
      END;
    `);

    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_anomalies_ad AFTER DELETE ON t_import_anomalies BEGIN
        DELETE FROM t_anomalies_fts WHERE rowid = old.id;
      END;
    `);

    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_anomalies_au AFTER UPDATE ON t_import_anomalies BEGIN
        DELETE FROM t_anomalies_fts WHERE rowid = old.id;
        INSERT INTO t_anomalies_fts(rowid, noms, prenoms, num_secu, contact, lieu_de_naissance, rangement)
        VALUES (new.id, new.noms, new.prenoms, new.num_secu, new.contact, new.lieu_de_naissance, new.rangement);
      END;
    `);

    log.info('[MIGRATION V51] Migration V51 terminée avec succès.');
  } catch (e: any) {
    log.error('[MIGRATION V51] Erreur :', e);
    throw e;
  }
}

// =====================================================
// MIGRATION V52 : Ajout de lieu_enrolement à t_import_anomalies
// =====================================================
function migrateV52(db: Database.Database): void {
  try {
    log.info('[MIGRATION V52] Ajout de lieu_enrolement à t_import_anomalies...');
    
    const tableInfoAnomaly = db.prepare("PRAGMA table_info(t_import_anomalies)").all() as { name: string }[];
    const hasAnomalyCol = (colName: string) => tableInfoAnomaly.some(col => col.name === colName);

    if (!hasAnomalyCol('lieu_enrolement')) {
      db.exec("ALTER TABLE t_import_anomalies ADD COLUMN lieu_enrolement TEXT;");
      log.info("[MIGRATION V52] Column 'lieu_enrolement' added to t_import_anomalies.");
    }
    
    log.info('[MIGRATION V52] Migration V52 terminée avec succès.');
  } catch (e: any) {
    log.error('[MIGRATION V52] Erreur :', e);
    throw e;
  }
}

// =====================================================
// MIGRATION V53 : Alignement intégral de t_import_anomalies sur t_cartes
// =====================================================
function migrateV53(db: Database.Database): void {
  try {
    log.info('[MIGRATION V53] Alignement structurel de t_import_anomalies...');
    const tableInfo = db.prepare("PRAGMA table_info(t_import_anomalies)").all() as { name: string }[];
    const existingCols = new Set(tableInfo.map(c => c.name));

    const columnsToAdd = [
      { name: 'agent_saisie', type: 'TEXT' },
      { name: 'nom_retirant', type: 'TEXT' },
      { name: 'num_retirant', type: 'TEXT' },
      { name: 'agent_distributeur', type: 'TEXT' },
      { name: 'centre_retrait', type: 'TEXT' },
      { name: 'cle_doublon', type: 'TEXT' },
      { name: 'cle_doublon_flex', type: 'TEXT' },
      { name: 'statut_physique', type: 'TEXT' },
      { name: 'agent_signalement_absence', type: 'TEXT' },
      { name: 'date_signalement_absence', type: 'TEXT' },
      { name: 'note_signalement_absence', type: 'TEXT' },
      { name: 'escalade_niveau', type: 'TEXT' },
      { name: 'date_resolution_absence', type: 'TEXT' },
      { name: 'agent_resolution_absence', type: 'TEXT' },
      { name: 'note_resolution', type: 'TEXT' },
      { name: 'notif_lue', type: 'INTEGER' },
      { name: 'poste_id', type: 'INTEGER' },
      { name: 'qr_code_data', type: 'TEXT' },
      { name: 'sync_id', type: 'TEXT' },
      { name: 'updated_at', type: "TEXT DEFAULT (datetime('now'))" },
      { name: 'synced_at', type: 'TEXT' },
      { name: 'is_dirty', type: 'INTEGER DEFAULT 0' },
      { name: 'created_by', type: 'INTEGER DEFAULT NULL' },
      { name: 'updated_by', type: 'INTEGER DEFAULT NULL' },
      { name: 'has_invalid_date', type: 'INTEGER DEFAULT 0' },
      { name: 'is_exported', type: 'INTEGER DEFAULT 0' },
      { name: 'contact_retirant', type: 'TEXT' }
    ];

    for (const col of columnsToAdd) {
      if (!existingCols.has(col.name)) {
        db.exec(`ALTER TABLE t_import_anomalies ADD COLUMN ${col.name} ${col.type};`);
        log.info(`[MIGRATION V53] Column '${col.name}' added to t_import_anomalies.`);
      }
    }
    
    log.info('[MIGRATION V53] Migration V53 terminée avec succès.');
  } catch (e: any) {
    log.error('[MIGRATION V53] Erreur :', e);
    throw e;
  }
}

// =====================================================
// MIGRATION V54 : Reconstruction t_cartes pour securite et optimisation
// =====================================================
function migrateV54(db: Database.Database): void {
  try {
    log.info('[MIGRATION V54] Demarrage V54 - Reconstruction securisee de t_cartes...');

    // ETAPE 1 : BACKUP
    const { join, dirname } = require('path');
    const { mkdirSync, statSync } = require('fs');
    const dbPath = (db as any).name as string;
    
    if (dbPath !== ':memory:') {
      const backupDir = join(dirname(dbPath), 'backups_migrations');
      try {
        mkdirSync(backupDir, { recursive: true });
      } catch(e) {}
      const timestamp = new Date().getTime();
      const backupPath = join(backupDir, `backup_pre_v54_${timestamp}.sqlite`);
      assertMigrationBackupDiskSpace(dbPath, 'V54');
      snapshotDatabase(db, backupPath);
      const backupSize = statSync(backupPath).size;
      log.info(`[MIGRATION V54] Backup physique pre-reconstruction cree avec succes : ${backupPath} (${(backupSize / 1024 / 1024).toFixed(2)} MB)`);
    }

    const countBefore = db.prepare('SELECT COUNT(*) FROM t_cartes').get() as any;
    log.info(`[MIGRATION V54] t_cartes contient ${countBefore['COUNT(*)']} lignes.`);

    const currentColumnsRaw = db.pragma('table_info(t_cartes)') as { name: string }[];
    const currentColumnNames = currentColumnsRaw.map(c => c.name);

    // Desactiver FK pour la reconstruction
    const fkState = db.pragma('foreign_keys', { simple: true });
    log.info(`[MIGRATION V54] Initial PRAGMA foreign_keys: ${fkState}`);
    db.pragma('foreign_keys = OFF');

    db.exec('BEGIN EXCLUSIVE TRANSACTION');
    try {
      const oldIndexes = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='t_cartes' AND sql IS NOT NULL").all() as { name: string, sql: string }[];
      const oldTriggers = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name='t_cartes' AND sql IS NOT NULL").all() as { name: string, sql: string }[];
      
      db.exec('ALTER TABLE t_cartes RENAME TO t_cartes_backup_v53');
      
      const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='t_cartes_backup_v53'").get() as { sql: string };
      if (!row || !row.sql) {
        throw new Error("Impossible de lire la definition de t_cartes_backup_v53");
      }
      
      let newCreateSql = row.sql.replace(/\"?t_cartes_backup_v53\"?/g, 't_cartes');
      // Unifier la contrainte CHECK (on remplace toutes les variantes existantes)
      newCreateSql = newCreateSql.replace(/CHECK\s*\(\s*statut_physique\s+IN\s*\([^)]+\)\s*\)/gi, "CHECK(statut_physique IN ('OK','ABSENT','RETROUVE','PERDUE','ABIMEE'))");
      
      db.exec(newCreateSql);
      
      const missingColumns = [
        { name: 'has_invalid_date', def: 'INTEGER DEFAULT 0' },
        { name: 'agent_signalement_absence', def: 'TEXT' },
        { name: 'date_signalement_absence', def: 'TEXT' },
        { name: 'date_resolution_absence', def: 'TEXT' },
        { name: 'agent_resolution_absence', def: 'TEXT' },
        { name: 'note_resolution', def: 'TEXT' },
        { name: 'notif_lue', def: 'INTEGER DEFAULT 1' },
        { name: 'updated_by', def: 'INTEGER DEFAULT NULL' }
      ];
      
      for (const col of missingColumns) {
        if (!currentColumnNames.includes(col.name)) {
          db.exec(`ALTER TABLE t_cartes ADD COLUMN ${col.name} ${col.def}`);
          currentColumnNames.push(col.name);
        }
      }
      
      const colsToCopy = currentColumnsRaw.map(c => c.name).join(', ');
      db.exec(`INSERT INTO t_cartes (${colsToCopy}) SELECT ${colsToCopy} FROM t_cartes_backup_v53`);
      
      const countAfter = db.prepare('SELECT COUNT(*) FROM t_cartes').get() as any;
      if (countBefore['COUNT(*)'] !== countAfter['COUNT(*)']) {
        throw new Error(`Perte de donnees detectee ! Avant=${countBefore['COUNT(*)']}, Apres=${countAfter['COUNT(*)']}`);
      }
      log.info(`[MIGRATION V54] Copie verifiee. ${countAfter['COUNT(*)']} lignes.`);
      
      // DROP ancienne table POUR LIBERER LES NOMS d'INDEX et TRIGGERS !
      db.exec('DROP TABLE t_cartes_backup_v53');
      
      // Restauration dynamique des INDEXES
      const indexesToDrop = ['idx_cartes_identite_civile', 'idx_cartes_site_identite', 'idx_cartes_dp_identite', 'idx_cartes_noms_prenoms_ddn'];
      for (const idx of oldIndexes) {
        if (!indexesToDrop.includes(idx.name)) {
          db.exec(idx.sql);
        }
      }
      
      // Restauration dynamique des TRIGGERS
      for (const trg of oldTriggers) {
        db.exec(trg.sql);
      }
      
      const integrity = db.pragma('integrity_check', { simple: true });
      if (typeof integrity === 'string' && integrity.toLowerCase() !== 'ok') {
        throw new Error(`Integrity check failed: ${integrity}`);
      }
      log.info('[MIGRATION V54] PRAGMA integrity_check (avant commit) = ok');
      
      const fkErrors = db.pragma('foreign_key_check(t_cartes)') as any[];
      if (fkErrors.length > 0) {
        throw new Error(`Foreign key check failed: ${JSON.stringify(fkErrors)}`);
      }
      log.info('[MIGRATION V54] PRAGMA foreign_key_check(t_cartes) = pass');
      
      db.exec('COMMIT');
      log.info('[MIGRATION V54] Transaction COMMIT successfully.');
    } catch (e: any) {
      db.exec('ROLLBACK');
      log.error(`[MIGRATION V54] ROLLBACK declenche suite a erreur : ${e.message}`);
      throw e;
    }

    if (fkState) {
      db.pragma('foreign_keys = ON');
    }
      
    try {
      db.exec("INSERT INTO t_cartes_fts(t_cartes_fts) VALUES('rebuild')");
      log.info('[MIGRATION V54] FTS rebuild triggered.');
    } catch (e: any) {
      log.warn(`[MIGRATION V54] FTS rebuild skipped or failed: ${e.message}`);
    }

    // SUITE DE MIGRATE V54
    // Ajout triggers has_invalid_date
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_cartes_invalid_date_ai
      AFTER INSERT ON t_cartes
      BEGIN
        UPDATE t_cartes SET has_invalid_date = CASE
          WHEN NEW.date_de_naissance IS NULL OR NEW.date_de_naissance = ''
               OR length(NEW.date_de_naissance) != 10
               OR substr(NEW.date_de_naissance, 5, 1) != '-'
               OR substr(NEW.date_de_naissance, 8, 1) != '-'
          THEN 1 ELSE 0 END
        WHERE id_carte = NEW.id_carte;
      END;
    `);
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_cartes_invalid_date_au
      AFTER UPDATE OF date_de_naissance ON t_cartes
      BEGIN
        UPDATE t_cartes SET has_invalid_date = CASE
          WHEN NEW.date_de_naissance IS NULL OR NEW.date_de_naissance = ''
               OR length(NEW.date_de_naissance) != 10
               OR substr(NEW.date_de_naissance, 5, 1) != '-'
               OR substr(NEW.date_de_naissance, 8, 1) != '-'
          THEN 1 ELSE 0 END
        WHERE id_carte = NEW.id_carte;
      END;
    `);
    log.info('[MIGRATION V54] Triggers trg_cartes_invalid_date_ai/au crees/verifies avec succes.');

    // Ajout prefixe_rangement t_sites
    try {
      db.exec("ALTER TABLE t_sites ADD COLUMN prefixe_rangement TEXT;");
      log.info("[MIGRATION V54] Colonne prefixe_rangement ajoutee a t_sites.");
    } catch (e: any) {
      if (e.message.includes("duplicate column name")) {
        log.info("[MIGRATION V54] Colonne prefixe_rangement existe deja sur t_sites.");
      }
    }

    // GLOBAL INTEGRITY CHECK
    const globalIntegrity = db.pragma('integrity_check', { simple: true });
    log.info(`[MIGRATION V54] GLOBAL PRAGMA integrity_check de fin = ${globalIntegrity}`);

  } catch (e: any) {
    log.error('[MIGRATION V54] Echec:', e.message);
    throw e;
  }
}

export function migrateV55(db: Database.Database): void {
  try {
    const tableInfo = db.pragma('table_info(t_outbox)') as { name: string }[];
    if (!tableInfo.some(c => c.name === 'depends_on')) {
      db.exec("ALTER TABLE t_outbox ADD COLUMN depends_on TEXT NULL;");
      log.info("[MIGRATION V55] Colonne depends_on ajoutée a t_outbox.");
    }

    // Rattrapage exclusif (cartes orphelines hors outbox)
    const dirtyCards = db.prepare("SELECT * FROM t_cartes WHERE is_dirty = 1 AND sync_id NOT IN (SELECT id FROM t_outbox)").all() as any[];
    if (dirtyCards.length > 0) {
      log.info(`[MIGRATION V55] Rattrapage : ${dirtyCards.length} cartes is_dirty=1 orphelines trouvées.`);
      const enqueue = db.prepare(`
        INSERT INTO t_outbox (id, table_name, operation, payload, status, attempts, created_at, error_msg, depends_on)
        VALUES (?, 't_cartes', 'UPDATE', ?, 'PENDING', 0, datetime('now'), NULL, NULL)
      `);
      db.transaction(() => {
        for (const c of dirtyCards) {
          if (!c.sync_id) continue;
          try {
            const payload = JSON.stringify(mapCardPayload(c));
            enqueue.run(c.sync_id, payload);
          } catch (err) {
            log.error(`[MIGRATION V55] Carte ${c.sync_id} ignorée pour payload invalide :`, err);
          }
        }
      })();
    }
  } catch (e: any) {
    throw e;
  }
}

export function migrateV56(db: Database.Database): void {
  try {
    // Réaligne cle_doublon sur le format canonique à 5 segments
    // (noms|prenoms|date_de_naissance|lieu_de_naissance|contact), utilisé par la saisie manuelle
    // (createCarte/updateCarte), le dashboard qualité (stats-worker.js, sentinelle '||||') et le
    // moteur de sync (downstream.ts). Répare les cartes déviées par une ancienne version de
    // import-worker.js qui embarquait num_secu+statut dans la clé (7 segments), invisibles à ces
    // modules. Ciblé sur les seules clés à réparer (>=6 '|') pour rester rapide sur les gros sites.
    const result = db.prepare(`
      UPDATE t_cartes
      SET cle_doublon = COALESCE(noms, '') || '|' || COALESCE(prenoms, '') || '|' || COALESCE(date_de_naissance, '') || '|' || COALESCE(lieu_de_naissance, '') || '|' || COALESCE(contact, '')
      WHERE cle_doublon LIKE '%|%|%|%|%|%'
    `).run();
    log.info(`[MIGRATION V56] cle_doublon normalisée (5 segments) sur ${result.changes} carte(s) déviées par l'ancien format d'import.`);
  } catch (e: any) {
    log.error('[MIGRATION V56] Échec de la normalisation de cle_doublon :', e);
    throw e;
  }
}

export function migrateV57(db: Database.Database): void {
  try {
    // Réaligne `contact` sur le format canonique (chiffres bruts, sans indicatif) — celui
    // utilisé par la saisie manuelle (createCarte/updateCarte) et le pull Cloud
    // (download-worker.js). Répare les cartes stockées par une ancienne version de
    // import-worker.js au format "+225 XX XX XX XX XX", et recalcule dans la foulée
    // cle_doublon (qui inclut contact) pour ces mêmes lignes. `contact` fait référence à
    // la valeur AVANT mise à jour dans les deux expressions du SET ci-dessous.
    const result = db.prepare(`
      UPDATE t_cartes
      SET contact = SUBSTR(REPLACE(REPLACE(contact, ' ', ''), '+', ''), -10),
          cle_doublon = COALESCE(noms, '') || '|' || COALESCE(prenoms, '') || '|' || COALESCE(date_de_naissance, '') || '|' || COALESCE(lieu_de_naissance, '') || '|' || SUBSTR(REPLACE(REPLACE(contact, ' ', ''), '+', ''), -10)
      WHERE contact LIKE '+225%'
    `).run();
    log.info(`[MIGRATION V57] contact normalisé (format canonique) sur ${result.changes} carte(s) déviées par l'ancien format d'import.`);
  } catch (e: any) {
    log.error('[MIGRATION V57] Échec de la normalisation de contact :', e);
    throw e;
  }
}

export function migrateV58(db: Database.Database): void {
  try {
    // trg_cartes_au se déclenchait sur TOUT UPDATE de t_cartes, y compris l'auto-update
    // has_invalid_date effectué par trg_cartes_invalid_date_ai/au. Résultat : chaque ligne
    // insérée déclenchait un cycle DELETE+INSERT FTS redondant en plus de celui déjà fait par
    // trg_cartes_ai, triplant les écritures FTS par ligne lors des imports massifs. Le
    // filtre "OF <colonnes FTS>" ne change aucun résultat fonctionnel (le contenu FTS reste
    // synchronisé dans tous les cas), il supprime uniquement la récursion inutile.
    db.exec('DROP TRIGGER IF EXISTS trg_cartes_au;');
    db.exec(`
      CREATE TRIGGER trg_cartes_au AFTER UPDATE OF noms, prenoms, num_secu, contact, lieu_de_naissance, rangement ON t_cartes BEGIN
        DELETE FROM t_cartes_fts WHERE rowid = old.id_carte;
        INSERT INTO t_cartes_fts(rowid, noms, prenoms, num_secu, contact, lieu_de_naissance, rangement)
        VALUES (new.id_carte, new.noms, new.prenoms, new.num_secu, new.contact, new.lieu_de_naissance, new.rangement);
      END;
    `);
    log.info('[MIGRATION V58] trg_cartes_au recréé avec filtre de colonnes (suppression de la récursion FTS redondante).');
  } catch (e: any) {
    log.error('[MIGRATION V58] Échec de la recréation de trg_cartes_au :', e);
    throw e;
  }
}

// NOTE: cette migration est inopérante en production (writable_schema bloqué par le mode
// defensive de better-sqlite3 — erreur "table sqlite_master may not be modified" avalée par le
// catch ci-dessous). L'échec est silencieux : user_version passe quand même à 59, laissant la
// contrainte CHECK réelle de t_cartes inchangée (sans 'DOUBLON'). Corrigée par migrateV60
// (reconstruction complète de table, façon migrateV54). Conservée intacte à titre d'archive
// historique — ne plus modifier ni réutiliser cette technique writable_schema.
export function migrateV59(db: Database.Database): void {
  try {
    log.info('[MIGRATION V59] Updating CHECK constraint for t_cartes to allow DOUBLON...');
    // Modification directe du sqlite_schema (PRAGMA writable_schema) pour mettre à jour la contrainte CHECK sans DROP
    db.pragma('writable_schema = ON');
    db.exec(`
      UPDATE sqlite_schema 
      SET sql = replace(sql, 'CHECK(statut IN (''EN STOCK'',''DELIVRE'',''DISTRIBUEE'',''RETIRE'',''ANNULE'',''BROUILLON''))', 'CHECK(statut IN (''EN STOCK'',''DELIVRE'',''DISTRIBUEE'',''RETIRE'',''ANNULE'',''BROUILLON'',''DOUBLON''))') 
      WHERE name = 't_cartes' AND type = 'table';
    `);
    db.pragma('writable_schema = OFF');
    log.info('[MIGRATION V59] CHECK constraint updated successfully.');
  } catch (e: any) {
    log.error('[MIGRATION V59] Failed to update CHECK constraint:', e);
    // On ignore l'erreur si sqlite_schema n'est pas modifiable, car safety net ne check pas ca
  }
}

// =====================================================
// MIGRATION V60 : Reconstruction sécurisée de t_cartes pour imposer durablement 'DOUBLON'
// dans la contrainte CHECK(statut). Corrige l'échec silencieux de migrateV59 (le mode
// defensive de better-sqlite3 bloque l'écriture directe dans sqlite_master même avec
// writable_schema=ON). Technique identique à migrateV54 : backup physique, transaction
// EXCLUSIVE, capture/restauration dynamique de tous les index et triggers, vérification
// d'intégrité avant COMMIT.
// =====================================================
export function migrateV60(db: Database.Database): void {
  try {
    log.info('[MIGRATION V60] Démarrage V60 - Vérification/reconstruction de la contrainte CHECK(statut) de t_cartes...');

    // GARDE D'IDEMPOTENCE : si la contrainte contient déjà 'DOUBLON' (poste où V59 aurait
    // exceptionnellement fonctionné, ou double exécution), on sort immédiatement sans
    // backup ni reconstruction.
    const tableRow = db.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='t_cartes'"
    ).get() as { sql: string } | undefined;

    if (!tableRow || !tableRow.sql) {
      throw new Error('[MIGRATION V60] Table t_cartes introuvable dans sqlite_master.');
    }

    const currentCheckMatch = tableRow.sql.match(/CHECK\s*\(\s*statut\s+IN\s*\([^)]+\)\s*\)/i);
    if (currentCheckMatch && currentCheckMatch[0].includes("'DOUBLON'")) {
      log.info('[MIGRATION V60] CHECK(statut) contient déjà DOUBLON — reconstruction inutile, sortie anticipée.');
      return;
    }

    // ÉTAPE 1 : BACKUP PHYSIQUE
    const { join, dirname } = require('path');
    const { mkdirSync, statSync } = require('fs');
    const dbPath = (db as any).name as string;

    if (dbPath !== ':memory:') {
      const backupDir = join(dirname(dbPath), 'backups_migrations');
      try {
        mkdirSync(backupDir, { recursive: true });
      } catch (e) {}
      const timestamp = new Date().getTime();
      const backupPath = join(backupDir, `backup_pre_v60_${timestamp}.sqlite`);
      assertMigrationBackupDiskSpace(dbPath, 'V60');
      snapshotDatabase(db, backupPath);
      const backupSize = statSync(backupPath).size;
      log.info(`[MIGRATION V60] Backup physique pré-reconstruction créé avec succès : ${backupPath} (${(backupSize / 1024 / 1024).toFixed(2)} MB)`);
    }

    const countBefore = db.prepare('SELECT COUNT(*) FROM t_cartes').get() as any;
    log.info(`[MIGRATION V60] t_cartes contient ${countBefore['COUNT(*)']} lignes.`);

    const currentColumnsRaw = db.pragma('table_info(t_cartes)') as { name: string }[];
    const colsToCopy = currentColumnsRaw.map(c => c.name).join(', ');

    // Désactiver FK pour la reconstruction
    const fkState = db.pragma('foreign_keys', { simple: true });
    log.info(`[MIGRATION V60] Initial PRAGMA foreign_keys: ${fkState}`);
    db.pragma('foreign_keys = OFF');

    db.exec('BEGIN EXCLUSIVE TRANSACTION');
    try {
      // Capture dynamique de TOUS les index et triggers existants (pas de liste d'exclusion :
      // cette migration ne déprécie rien, tout doit être restauré à l'identique).
      const oldIndexes = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='t_cartes' AND sql IS NOT NULL").all() as { name: string, sql: string }[];
      const oldTriggers = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name='t_cartes' AND sql IS NOT NULL").all() as { name: string, sql: string }[];

      db.exec('ALTER TABLE t_cartes RENAME TO t_cartes_backup_v59');

      const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='t_cartes_backup_v59'").get() as { sql: string };
      if (!row || !row.sql) {
        throw new Error("Impossible de lire la définition de t_cartes_backup_v59");
      }

      let newCreateSql = row.sql.replace(/\"?t_cartes_backup_v59\"?/g, 't_cartes');
      // Remplacement ciblé de la clause CHECK sur 'statut' (le \s+ après 'statut' exclut
      // naturellement 'statut_physique' grâce à l'underscore qui suit).
      newCreateSql = newCreateSql.replace(
        /CHECK\s*\(\s*statut\s+IN\s*\([^)]+\)\s*\)/i,
        "CHECK(statut IN ('EN STOCK','DELIVRE','DISTRIBUEE','RETIRE','ANNULE','BROUILLON','DOUBLON'))"
      );

      // Vérification anti-régression : si le replace n'a rien matché (schéma inattendu sur un
      // poste divergent), on échoue bruyamment plutôt que de créer une table avec une
      // contrainte inchangée (c'est exactement l'anti-pattern qui a causé le bug de V59).
      if (!newCreateSql.includes("'DOUBLON'")) {
        throw new Error("Le remplacement de la contrainte CHECK(statut) a échoué : 'DOUBLON' absent du SQL généré.");
      }

      db.exec(newCreateSql);

      db.exec(`INSERT INTO t_cartes (${colsToCopy}) SELECT ${colsToCopy} FROM t_cartes_backup_v59`);

      const countAfter = db.prepare('SELECT COUNT(*) FROM t_cartes').get() as any;
      if (countBefore['COUNT(*)'] !== countAfter['COUNT(*)']) {
        throw new Error(`Perte de données détectée ! Avant=${countBefore['COUNT(*)']}, Après=${countAfter['COUNT(*)']}`);
      }
      log.info(`[MIGRATION V60] Copie vérifiée. ${countAfter['COUNT(*)']} lignes.`);

      // DROP ancienne table POUR LIBÉRER LES NOMS d'INDEX et TRIGGERS !
      db.exec('DROP TABLE t_cartes_backup_v59');

      // Restauration dynamique de TOUS les index capturés
      for (const idx of oldIndexes) {
        db.exec(idx.sql);
      }

      // Restauration dynamique de TOUS les triggers capturés
      for (const trg of oldTriggers) {
        db.exec(trg.sql);
      }

      const integrity = db.pragma('integrity_check', { simple: true });
      if (typeof integrity === 'string' && integrity.toLowerCase() !== 'ok') {
        throw new Error(`Integrity check failed: ${integrity}`);
      }
      log.info('[MIGRATION V60] PRAGMA integrity_check (avant commit) = ok');

      const fkErrors = db.pragma('foreign_key_check(t_cartes)') as any[];
      if (fkErrors.length > 0) {
        throw new Error(`Foreign key check failed: ${JSON.stringify(fkErrors)}`);
      }
      log.info('[MIGRATION V60] PRAGMA foreign_key_check(t_cartes) = pass');

      db.exec('COMMIT');
      log.info('[MIGRATION V60] Transaction COMMIT successfully.');
    } catch (e: any) {
      db.exec('ROLLBACK');
      log.error(`[MIGRATION V60] ROLLBACK déclenché suite à erreur : ${e.message}`);
      throw e;
    }

    if (fkState) {
      db.pragma('foreign_keys = ON');
    }

    try {
      db.exec("INSERT INTO t_cartes_fts(t_cartes_fts) VALUES('rebuild')");
      log.info('[MIGRATION V60] FTS rebuild triggered.');
    } catch (e: any) {
      log.warn(`[MIGRATION V60] FTS rebuild skipped or failed: ${e.message}`);
    }

    const globalIntegrity = db.pragma('integrity_check', { simple: true });
    log.info(`[MIGRATION V60] GLOBAL PRAGMA integrity_check de fin = ${globalIntegrity}`);
    log.info("[MIGRATION V60] CHECK constraint de t_cartes.statut mise à jour avec succès pour inclure 'DOUBLON'.");
  } catch (e: any) {
    log.error('[MIGRATION V60] Échec :', e.message);
    // Contrairement à V59 : on NE catch PAS silencieusement l'échec — on le remonte pour
    // déclencher le catch global de runMigrations (reconstruction d'urgence).
    throw e;
  }
}

// =====================================================
// MIGRATION V61 : Index couvrant (created_by, created_at) sur t_cartes —
// accélère getSiteSaisieStatsToday (dashboard "Chargement sécurisé en cours...").
//
// Preuve mesurée (profiling sur 400 562 cartes, EXPLAIN QUERY PLAN + chrono réel) :
// AVANT : SEARCH c USING INDEX idx_cartes_created_by (created_by=?) LEFT-JOIN
//         → non couvrant : un lookup table par ligne candidate pour lire created_at
//         → ~1.6 à 6.9 secondes selon le volume de cartes du site.
// APRÈS : SEARCH c USING COVERING INDEX idx_cartes_created_by_created_at
//         (created_by=? AND created_at>? AND created_at<?) LEFT-JOIN
//         → aucun accès à la table principale (id_carte = rowid, déjà dans l'index)
//         → ~1 à 2 millisecondes, même résultat (vérifié par somme des totaux).
// Purement additif (CREATE INDEX IF NOT EXISTS) : aucune donnée modifiée, aucun
// changement de comportement métier.
// =====================================================
function migrateV61(db: Database.Database): void {
  try {
    log.info('[MIGRATION V61] Démarrage de la migration V61...');
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_created_by_created_at ON t_cartes(created_by, created_at);');
    log.info('[MIGRATION V61] Index idx_cartes_created_by_created_at créé.');
  } catch (e: any) {
    log.error('[MIGRATION V61] Échec lors de la création de l\'index :', e.message);
    throw e;
  }
}

// =====================================================
// MIGRATION V62 : Index couvrant (site_id, centre_id, statut) sur t_cartes —
// accélère la sous-requête "distribParCentre" de getStats() (dashboard bloqué à
// "40% : Extraction des KPI globaux" sur les sites à fort volume, ~400 000+ cartes).
//
// Preuve mesurée (profiling sur 420 000 cartes synthétiques, EXPLAIN QUERY PLAN +
// chrono réel via l'instrumentation [WORKER PERF] déjà présente dans stats-worker.js,
// moyenne de plusieurs exécutions à cache chaud pour neutraliser le bruit disque) :
// AVANT : SEARCH t USING INDEX idx_cartes_stats_kpi (site_id=? AND statut=?)
//         SEARCH c USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN
//         USE TEMP B-TREE FOR GROUP BY
//         → non couvrant (centre_id absent de l'index) : un lookup table par ligne
//           candidate (~190 000 lignes DELIVRE/DISTRIBUEE/RETIRE) + un tri
//           supplémentaire en mémoire/disque pour le GROUP BY t.centre_id
//         → ~5.4 à 5.6 secondes (à elle seule ~45 % du temps total de getStats()).
// APRÈS : SEARCH t USING COVERING INDEX idx_cartes_site_centre_statut (site_id=?)
//         SEARCH c USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN
//         → aucun accès à la table principale pour t (id_carte/rowid déjà dans
//           l'index), et l'ordre (site_id, centre_id, statut) correspond exactement
//           au GROUP BY : plus de tri temporaire.
//         → ~0.5 à 0.9 seconde, mêmes résultats (vérifié par diff exact du JSON
//           retourné par getStats() avant/après, sur le même jeu de données).
// Total getStats() mesuré : ~11.7-11.8s (avant, cache chaud) → ~6.7-7.3s (après,
// cache chaud), soit ~40 % de réduction du temps total, sans aucun changement des
// 5 autres sous-requêtes (KPI, DLQ, Jour, Strict, Prob — inchangées à la mesure,
// cf. rapport agent-10).
// Purement additif (CREATE INDEX IF NOT EXISTS) : aucune donnée modifiée, aucun
// changement de comportement métier.
// =====================================================
function migrateV62(db: Database.Database): void {
  try {
    log.info('[MIGRATION V62] Démarrage de la migration V62...');
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_site_centre_statut ON t_cartes(site_id, centre_id, statut);');
    log.info('[MIGRATION V62] Index idx_cartes_site_centre_statut créé.');
  } catch (e: any) {
    log.error('[MIGRATION V62] Échec lors de la création de l\'index :', e.message);
    throw e;
  }
}

// =====================================================
// MIGRATION V63 — Ajout de la colonne relation_retirant à t_cartes
// Bug P0 : updateApurementHistorique() (cartes.queries.ts) écrit dans
// relation_retirant depuis l'origine de la fonctionnalité "Apurement des
// cahiers historiques" (Inventaire) sans que la colonne n'ait jamais existé
// sur t_cartes, provoquant un échec systématique
// (SqliteError: no such column: relation_retirant). Purement additif
// (ALTER TABLE ADD COLUMN nullable) : aucune donnée existante modifiée.
// =====================================================
function migrateV63(db: Database.Database): void {
  try {
    log.info('[MIGRATION V63] Ajout de la colonne relation_retirant a t_cartes...');
    const tableInfo = db.pragma('table_info(t_cartes)') as any[];
    const hasRelationRetirant = tableInfo.some((col: any) => col.name === 'relation_retirant');
    if (!hasRelationRetirant) {
      db.exec('ALTER TABLE t_cartes ADD COLUMN relation_retirant TEXT;');
      log.info('[MIGRATION V63] Colonne relation_retirant ajoutee.');
    } else {
      log.info('[MIGRATION V63] Colonne relation_retirant deja presente, migration ignoree.');
    }
  } catch (e: any) {
    log.error('[MIGRATION V63] Failed to alter table:', e.message);
    throw e;
  }
}

// =====================================================
// MIGRATION V64 — Ajout du rôle OPERATEUR_APUREMENT aux contraintes
// CHECK(role) de t_users et t_user_roles (nouveau rôle dédié à la
// fonctionnalité "Apurement des cahiers historiques" — Inventaire,
// émargement rétroactif de délivrances physiques déjà effectuées mais
// jamais enregistrées numériquement).
//
// SQLite ne permet pas d'ALTER une contrainte CHECK existante : les deux
// tables sont reconstruites selon EXACTEMENT le même pattern déjà validé
// sur cycle complet par migrateV60 (CHECK(statut) de t_cartes) : backup
// physique avant modification, transaction EXCLUSIVE, capture puis
// restauration de tous les index/triggers existants sur chaque table,
// vérification du nombre de lignes avant/après, PRAGMA integrity_check
// et foreign_key_check avant tout COMMIT, gestion d'erreur qui préserve
// les données existantes (ROLLBACK + backup physique intact) en cas
// d'échec. t_users est reconstruite avant t_user_roles pour que la
// contrainte FOREIGN KEY (id_user) REFERENCES t_users(id_user) de
// t_user_roles retrouve bien la table t_users déjà recréée — sans
// conséquence pratique puisque foreign_keys=OFF pendant toute la
// transaction.
// =====================================================
export function migrateV64(db: Database.Database): void {
  try {
    log.info('[MIGRATION V64] Démarrage V64 - Élargissement CHECK(role) de t_users et t_user_roles pour OPERATEUR_APUREMENT...');

    // GARDE D'IDEMPOTENCE : si la contrainte de t_users contient déjà
    // 'OPERATEUR_APUREMENT' (double exécution, ou poste où la migration a
    // déjà tourné), on sort immédiatement sans backup ni reconstruction.
    const usersTableRow = db.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='t_users'"
    ).get() as { sql: string } | undefined;

    if (!usersTableRow || !usersTableRow.sql) {
      throw new Error('[MIGRATION V64] Table t_users introuvable dans sqlite_master.');
    }

    if (usersTableRow.sql.includes("'OPERATEUR_APUREMENT'")) {
      log.info('[MIGRATION V64] CHECK(role) de t_users contient déjà OPERATEUR_APUREMENT — reconstruction inutile, sortie anticipée.');
      return;
    }

    // ÉTAPE 1 : BACKUP PHYSIQUE
    const { join, dirname } = require('path');
    const { mkdirSync, statSync } = require('fs');
    const dbPath = (db as any).name as string;

    if (dbPath !== ':memory:') {
      const backupDir = join(dirname(dbPath), 'backups_migrations');
      try {
        mkdirSync(backupDir, { recursive: true });
      } catch (e) {}
      const timestamp = new Date().getTime();
      const backupPath = join(backupDir, `backup_pre_v64_${timestamp}.sqlite`);
      assertMigrationBackupDiskSpace(dbPath, 'V64');
      snapshotDatabase(db, backupPath);
      const backupSize = statSync(backupPath).size;
      log.info(`[MIGRATION V64] Backup physique pré-reconstruction créé avec succès : ${backupPath} (${(backupSize / 1024 / 1024).toFixed(2)} MB)`);
    }

    const NEW_ROLE_LIST = "'SUPER ADMIN','ADMINISTRATEUR_SITE','ADMIN_CENTRE','OPERATEUR_VERIFICATION','OPERATEUR_QUALITE','OPERATEUR_SAISIE','OPERATEUR_LOGISTIQUE','OPERATEUR_INVENTAIRE','OPERATEUR_APUREMENT'";

    const countUsersBefore = db.prepare('SELECT COUNT(*) AS c FROM t_users').get() as any;
    const countUserRolesBefore = db.prepare('SELECT COUNT(*) AS c FROM t_user_roles').get() as any;
    log.info(`[MIGRATION V64] t_users contient ${countUsersBefore.c} lignes, t_user_roles contient ${countUserRolesBefore.c} lignes.`);

    // Désactiver FK pour la reconstruction
    const fkState = db.pragma('foreign_keys', { simple: true });
    log.info(`[MIGRATION V64] Initial PRAGMA foreign_keys: ${fkState}`);
    db.pragma('foreign_keys = OFF');

    db.exec('BEGIN EXCLUSIVE TRANSACTION');
    try {
      // ── NEUTRALISATION DES ORPHELINS (Volet 1 — auto-réparation) ────
      // Cause racine applicative (corrigée par ailleurs dans hierarchy.queries.ts
      // deleteSite/deleteCentre) : un site/centre/poste supprimé pouvait laisser des
      // comptes t_users (typiquement SUPER ADMIN, jusqu'ici exclu du DELETE de
      // deleteSite) avec un site_id/centre_id/poste_id pointant vers une ligne
      // t_sites/t_centres/t_postes qui n'existe plus. Sans ce nettoyage, le
      // foreign_key_check(t_users) plus bas échoue systématiquement et déclenche
      // la reconstruction d'urgence — confirmé sur deux postes de production
      // distincts, avec des rowid différents à chaque fois. On ne supprime jamais
      // de compte ici : on neutralise à NULL (SUPER ADMIN n'est pas cloisonné par
      // site/centre dans la logique métier — cf. secureUser.role === 'SUPER ADMIN'
      // dans ipc/handlers.ts, qui ignore systématiquement site_id/centre_id pour ce
      // rôle), et on trace précisément les lignes touchées pour audit (pas de
      // mutation silencieuse). Effectué AVANT le RENAME pour que la copie vers la
      // nouvelle t_users soit déjà propre.
      const orphanSiteRows = db.prepare(
        "SELECT id_user, login, site_id FROM t_users WHERE site_id IS NOT NULL AND site_id NOT IN (SELECT id FROM t_sites)"
      ).all() as { id_user: number; login: string; site_id: number }[];
      if (orphanSiteRows.length > 0) {
        db.exec("UPDATE t_users SET site_id = NULL WHERE site_id IS NOT NULL AND site_id NOT IN (SELECT id FROM t_sites)");
        log.warn(`[MIGRATION V64] ${orphanSiteRows.length} ligne(s) t_users avec site_id orphelin neutralisée(s) (→ NULL) : ${orphanSiteRows.map(r => `id_user=${r.id_user} login=${r.login} site_id=${r.site_id}`).join(', ')}`);
      }

      const orphanCentreRows = db.prepare(
        "SELECT id_user, login, centre_id FROM t_users WHERE centre_id IS NOT NULL AND centre_id NOT IN (SELECT id FROM t_centres)"
      ).all() as { id_user: number; login: string; centre_id: number }[];
      if (orphanCentreRows.length > 0) {
        db.exec("UPDATE t_users SET centre_id = NULL WHERE centre_id IS NOT NULL AND centre_id NOT IN (SELECT id FROM t_centres)");
        log.warn(`[MIGRATION V64] ${orphanCentreRows.length} ligne(s) t_users avec centre_id orphelin neutralisée(s) (→ NULL) : ${orphanCentreRows.map(r => `id_user=${r.id_user} login=${r.login} centre_id=${r.centre_id}`).join(', ')}`);
      }

      const orphanPosteRows = db.prepare(
        "SELECT id_user, login, poste_id FROM t_users WHERE poste_id IS NOT NULL AND poste_id NOT IN (SELECT id FROM t_postes)"
      ).all() as { id_user: number; login: string; poste_id: number }[];
      if (orphanPosteRows.length > 0) {
        db.exec("UPDATE t_users SET poste_id = NULL WHERE poste_id IS NOT NULL AND poste_id NOT IN (SELECT id FROM t_postes)");
        log.warn(`[MIGRATION V64] ${orphanPosteRows.length} ligne(s) t_users avec poste_id orphelin neutralisée(s) (→ NULL) : ${orphanPosteRows.map(r => `id_user=${r.id_user} login=${r.login} poste_id=${r.poste_id}`).join(', ')}`);
      }
      // ──────────────────────────────────────────────────────────────

      // ── Reconstruction de t_users ──────────────────────────────────
      const usersColumnsRaw = db.pragma('table_info(t_users)') as { name: string }[];
      const usersColsToCopy = usersColumnsRaw.map(c => c.name).join(', ');

      // Capture dynamique de TOUS les index et triggers existants (pas de liste
      // d'exclusion : cette migration ne déprécie rien, tout doit être restauré
      // à l'identique).
      const usersOldIndexes = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='t_users' AND sql IS NOT NULL").all() as { name: string, sql: string }[];
      const usersOldTriggers = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name='t_users' AND sql IS NOT NULL").all() as { name: string, sql: string }[];

      db.exec('ALTER TABLE t_users RENAME TO t_users_backup_v63');

      const usersRow = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='t_users_backup_v63'").get() as { sql: string };
      if (!usersRow || !usersRow.sql) {
        throw new Error("Impossible de lire la définition de t_users_backup_v63");
      }

      let newUsersCreateSql = usersRow.sql.replace(/\"?t_users_backup_v63\"?/g, 't_users');
      newUsersCreateSql = newUsersCreateSql.replace(
        /CHECK\s*\(\s*role\s+IN\s*\([^)]+\)\s*\)/i,
        `CHECK(role IN (${NEW_ROLE_LIST}))`
      );

      // Vérification anti-régression : si le replace n'a rien matché (schéma
      // inattendu sur un poste divergent), on échoue bruyamment plutôt que de
      // créer une table avec une contrainte inchangée.
      if (!newUsersCreateSql.includes("'OPERATEUR_APUREMENT'")) {
        throw new Error("Le remplacement de la contrainte CHECK(role) de t_users a échoué : 'OPERATEUR_APUREMENT' absent du SQL généré.");
      }

      db.exec(newUsersCreateSql);
      db.exec(`INSERT INTO t_users (${usersColsToCopy}) SELECT ${usersColsToCopy} FROM t_users_backup_v63`);

      const countUsersAfter = db.prepare('SELECT COUNT(*) AS c FROM t_users').get() as any;
      if (countUsersBefore.c !== countUsersAfter.c) {
        throw new Error(`Perte de données détectée sur t_users ! Avant=${countUsersBefore.c}, Après=${countUsersAfter.c}`);
      }
      log.info(`[MIGRATION V64] t_users copié et vérifié. ${countUsersAfter.c} lignes.`);

      // DROP ancienne table POUR LIBÉRER LES NOMS d'INDEX et TRIGGERS !
      db.exec('DROP TABLE t_users_backup_v63');

      for (const idx of usersOldIndexes) {
        db.exec(idx.sql);
      }
      for (const trg of usersOldTriggers) {
        db.exec(trg.sql);
      }

      // ── Reconstruction de t_user_roles ─────────────────────────────
      const rolesColumnsRaw = db.pragma('table_info(t_user_roles)') as { name: string }[];
      const rolesColsToCopy = rolesColumnsRaw.map(c => c.name).join(', ');

      const rolesOldIndexes = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='t_user_roles' AND sql IS NOT NULL").all() as { name: string, sql: string }[];
      const rolesOldTriggers = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name='t_user_roles' AND sql IS NOT NULL").all() as { name: string, sql: string }[];

      db.exec('ALTER TABLE t_user_roles RENAME TO t_user_roles_backup_v63');

      const rolesRow = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='t_user_roles_backup_v63'").get() as { sql: string };
      if (!rolesRow || !rolesRow.sql) {
        throw new Error("Impossible de lire la définition de t_user_roles_backup_v63");
      }

      let newRolesCreateSql = rolesRow.sql.replace(/\"?t_user_roles_backup_v63\"?/g, 't_user_roles');
      // SQLite propage automatiquement le RENAME d'une table cible de FOREIGN KEY vers
      // les tables qui la référencent : au moment où t_users a été renommée en
      // t_users_backup_v63 (bloc ci-dessus), la clause FOREIGN KEY (id_user) REFERENCES
      // t_users(...) de t_user_roles a été silencieusement réécrite par SQLite pour
      // pointer vers "t_users_backup_v63" — table déjà supprimée à ce stade. Sans ce
      // second remplacement, la nouvelle t_user_roles référencerait une table
      // inexistante et échouerait au foreign_key_check (confirmé par test).
      newRolesCreateSql = newRolesCreateSql.replace(/\"?t_users_backup_v63\"?/g, 't_users');
      newRolesCreateSql = newRolesCreateSql.replace(
        /CHECK\s*\(\s*role\s+IN\s*\([^)]+\)\s*\)/i,
        `CHECK(role IN (${NEW_ROLE_LIST}))`
      );

      if (!newRolesCreateSql.includes("'OPERATEUR_APUREMENT'")) {
        throw new Error("Le remplacement de la contrainte CHECK(role) de t_user_roles a échoué : 'OPERATEUR_APUREMENT' absent du SQL généré.");
      }

      db.exec(newRolesCreateSql);
      db.exec(`INSERT INTO t_user_roles (${rolesColsToCopy}) SELECT ${rolesColsToCopy} FROM t_user_roles_backup_v63`);

      const countUserRolesAfter = db.prepare('SELECT COUNT(*) AS c FROM t_user_roles').get() as any;
      if (countUserRolesBefore.c !== countUserRolesAfter.c) {
        throw new Error(`Perte de données détectée sur t_user_roles ! Avant=${countUserRolesBefore.c}, Après=${countUserRolesAfter.c}`);
      }
      log.info(`[MIGRATION V64] t_user_roles copié et vérifié. ${countUserRolesAfter.c} lignes.`);

      db.exec('DROP TABLE t_user_roles_backup_v63');

      for (const idx of rolesOldIndexes) {
        db.exec(idx.sql);
      }
      for (const trg of rolesOldTriggers) {
        db.exec(trg.sql);
      }

      const integrity = db.pragma('integrity_check', { simple: true });
      if (typeof integrity === 'string' && integrity.toLowerCase() !== 'ok') {
        throw new Error(`Integrity check failed: ${integrity}`);
      }
      log.info('[MIGRATION V64] PRAGMA integrity_check (avant commit) = ok');

      const fkErrorsUsers = db.pragma('foreign_key_check(t_users)') as any[];
      if (fkErrorsUsers.length > 0) {
        throw new Error(`Foreign key check failed (t_users): ${JSON.stringify(fkErrorsUsers)}`);
      }
      const fkErrorsRoles = db.pragma('foreign_key_check(t_user_roles)') as any[];
      if (fkErrorsRoles.length > 0) {
        throw new Error(`Foreign key check failed (t_user_roles): ${JSON.stringify(fkErrorsRoles)}`);
      }
      log.info('[MIGRATION V64] PRAGMA foreign_key_check(t_users, t_user_roles) = pass');

      db.exec('COMMIT');
      log.info('[MIGRATION V64] Transaction COMMIT successfully.');
    } catch (e: any) {
      db.exec('ROLLBACK');
      log.error(`[MIGRATION V64] ROLLBACK déclenché suite à erreur : ${e.message}`);
      throw e;
    }

    if (fkState) {
      db.pragma('foreign_keys = ON');
    }

    // Le RENAME de t_users ci-dessus a aussi réécrit la FK de t_logs vers t_users_backup_v63
    // (supprimée) : seule t_user_roles est corrigée dans la transaction. V64 pouvant être rejouée
    // par migrateV66_structuralIntegrityNet APRÈS V72, on répare t_logs ici aussi (no-op si saine).
    try {
      migrateV72(db);
    } catch (e: any) {
      log.error(`[MIGRATION V64] V64 appliquée, mais réparation t_logs (V72) en échec : ${e.message}`);
      throw e;
    }

    const globalIntegrity = db.pragma('integrity_check', { simple: true });
    log.info(`[MIGRATION V64] GLOBAL PRAGMA integrity_check de fin = ${globalIntegrity}`);
    log.info("[MIGRATION V64] CHECK constraint de t_users.role et t_user_roles.role mise à jour avec succès pour inclure 'OPERATEUR_APUREMENT'.");
  } catch (e: any) {
    log.error('[MIGRATION V64] Échec :', e.message);
    // Contrairement à un swallow silencieux : on NE catch PAS l'échec — on le
    // remonte pour déclencher le catch global de runMigrations (reconstruction
    // d'urgence), exactement comme migrateV60.
    throw e;
  }
}

// =====================================================
// MIGRATION V65 — Migration des préférences "Récupération Automatique"
// (auto_downstream_<login>) de t_config vers la clé stable auto_downstream_<id_user>.
//
// Contexte : cette préférence était jusqu'ici stockée sous la clé
// `auto_downstream_${login}` (chaîne). Depuis qu'un ADMINISTRATEUR_SITE peut
// désormais modifier son propre login (ProfilePage.tsx), tout changement de
// login orphelinait silencieusement cette préférence : l'ancienne clé restait
// en base, pointant sur un login qui n'existe plus, et la nouvelle lecture
// (sous le nouveau login) ne trouvait jamais rien. On migre donc vers
// l'identifiant stable id_user, qui ne change jamais.
//
// Purement une réécriture de données dans t_config (aucun changement de
// schéma/colonne) : pas de reconstruction de table nécessaire, contrairement
// à migrateV64. Idempotence : une clé déjà au format auto_downstream_<id_user>
// a un suffixe purement numérique, qui ne correspondra à aucun `login` (les
// logins ne sont jamais de purs nombres en pratique, mais même dans ce cas
// extrême on ne migre volontairement qu'une seule fois — la garde ci-dessous
// exclut tout suffixe numérique de la recherche par login pour éviter une
// double migration en boucle). Toute clé t_config sans rapport (ne
// commençant pas par le préfixe) ou dont le suffixe ne correspond à aucun
// login connu (donnée orpheline) n'est jamais touchée.
// =====================================================
function migrateV65(db: Database.Database): void {
  try {
    log.info('[MIGRATION V65] Démarrage V65 - Migration des préférences auto_downstream_<login> vers auto_downstream_<id_user>...');

    const PREFIX = 'auto_downstream_';
    const rows = db.prepare(
      "SELECT key, value, updated_at FROM t_config WHERE key LIKE ? ESCAPE '\\'"
    ).all(`${PREFIX.replace(/([%_])/g, '\\$1')}%`) as { key: string; value: string; updated_at: string }[];

    if (rows.length === 0) {
      log.info('[MIGRATION V65] Aucune préférence auto_downstream_* trouvée en base, rien à migrer.');
      return;
    }

    const findUserByLogin = db.prepare('SELECT id_user FROM t_users WHERE login = ?');
    const upsertConfig = db.prepare('INSERT OR REPLACE INTO t_config (key, value, updated_at) VALUES (?, ?, ?)');
    const deleteConfig = db.prepare('DELETE FROM t_config WHERE key = ?');

    let migratedCount = 0;
    let skippedAlreadyMigrated = 0;
    let skippedOrphan = 0;

    const runMigration = db.transaction(() => {
      for (const row of rows) {
        const suffix = row.key.slice(PREFIX.length);
        if (!suffix) continue;

        // Suffixe déjà purement numérique = déjà au format id_user (idempotence :
        // ne cherche jamais un login qui ressemblerait à un id_user).
        if (/^\d+$/.test(suffix)) {
          skippedAlreadyMigrated++;
          continue;
        }

        const userRow = findUserByLogin.get(suffix) as { id_user: number } | undefined;
        if (!userRow) {
          // Aucun login correspondant : clé orpheline (ancien utilisateur supprimé,
          // ou clé t_config sans rapport partageant le préfixe par coïncidence) —
          // ne jamais y toucher.
          skippedOrphan++;
          continue;
        }

        const newKey = `${PREFIX}${userRow.id_user}`;
        if (newKey === row.key) continue; // garde défensive, ne devrait jamais se produire ici

        // INSERT OR REPLACE (et non UPDATE) : au cas extrêmement improbable où un
        // id_user numérique coïnciderait avec une clé auto_downstream_<id_user>
        // déjà existante (ex. rejeu partiel), on écrase proprement plutôt que
        // d'échouer sur la contrainte PRIMARY KEY de t_config.key.
        upsertConfig.run(newKey, row.value, row.updated_at);
        deleteConfig.run(row.key);
        migratedCount++;
      }
    });

    runMigration();

    log.info(`[MIGRATION V65] Terminée. ${migratedCount} préférence(s) migrée(s) vers id_user, ${skippedAlreadyMigrated} déjà au format id_user (idempotence), ${skippedOrphan} orpheline(s)/sans login correspondant (ignorée(s) volontairement).`);
  } catch (e: any) {
    log.error('[MIGRATION V65] Échec :', e.message);
    throw e;
  }
}

// =====================================================
// MIGRATION V66 — Filet de sécurité d'INTÉGRITÉ STRUCTURELLE (permanent).
//
// Contexte (bug de fiabilité confirmé en production, sur deux postes de
// terrain distincts) : une version antérieure du catch global de
// reconstruction d'urgence de runMigrations() (voir plus haut) tamponnait
// user_version = SCHEMA_VERSION après avoir rejoué uniquement une liste
// figée s'arrêtant à migrateV48 — un poste ayant traversé ce filet
// défaillant se déclarait alors faussement « à jour » en V65 alors que sa
// structure réelle était restée bloquée bien avant (index de performance
// V60/V61/V62 absents, CHECK(role)/CHECK(statut) non élargis). Le Volet 1bis
// corrige la cause (le filet de secours rejoue désormais la séquence
// complète via runMigrationSequence()), mais un poste ayant DÉJÀ traversé
// l'ancien filet défaillant reste, lui, dans cet état incohérent : son
// user_version ment toujours et ne repassera plus jamais sous 66.
// migrateV66_structuralIntegrityNet() ne fait donc JAMAIS confiance à
// user_version — elle inspecte l'état structurel RÉEL (sqlite_master /
// PRAGMA table_info) à chaque démarrage et rejoue individuellement chaque
// migration manquante. Exécutée inconditionnellement après
// migrateV27_safetyNet (ordre impératif, voir runMigrations()), coût
// négligeable : uniquement des lookups sqlite_master / PRAGMA table_info,
// JAMAIS de scan de lignes de t_cartes/t_users (conforme à la politique
// Low-Memory, CLAUDE.md §2). À la différence des migrations normales
// (V60/V64...), qui remontent leurs erreurs pour déclencher la
// reconstruction d'urgence, ce filet suit la philosophie de
// migrateV27_safetyNet : chaque vérification est isolée dans son propre
// try/catch et ne bloque jamais le démarrage de l'application — un échec
// ponctuel est journalisé en erreur mais n'empêche pas les autres
// vérifications de s'exécuter, et ne déclenche jamais, à lui seul, une
// reconstruction d'urgence à chaque démarrage.
// =====================================================
export function migrateV66_structuralIntegrityNet(db: Database.Database): void {
  // 1) CHECK(role) de t_users doit contenir OPERATEUR_APUREMENT (V64).
  try {
    const usersRow = db.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='t_users'"
    ).get() as { sql: string } | undefined;
    if (usersRow?.sql && !usersRow.sql.includes("'OPERATEUR_APUREMENT'")) {
      log.warn('[MIGRATION V66] t_users.CHECK(role) ne contient pas encore OPERATEUR_APUREMENT — rejeu de migrateV64 (désormais sûre à rejouer, cf. Volet 1 / neutralisation des orphelins).');
      migrateV64(db);
    }
  } catch (e: any) {
    log.error('[MIGRATION V66] Échec de la vérification/réparation CHECK(role) de t_users (non bloquant, prochaine tentative au démarrage suivant) :', e.message);
  }

  // 1 bis) CHECK(role) de t_users ET t_user_roles doivent contenir AGENT_CONSULTATION_TERRAIN (V74).
  // Après le point 1 : un rejeu de V64 (liste à 9 rôles) est suivi ici de V74 au même démarrage.
  try {
    const sqlOf = (name: string) => (db.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name=?"
    ).get(name) as { sql: string } | undefined)?.sql;
    const usersSql = sqlOf('t_users');
    const rolesSql = sqlOf('t_user_roles');
    if ((usersSql && !usersSql.includes("'AGENT_CONSULTATION_TERRAIN'"))
        || (rolesSql && !rolesSql.includes("'AGENT_CONSULTATION_TERRAIN'"))) {
      log.warn('[MIGRATION V66] CHECK(role) de t_users / t_user_roles sans AGENT_CONSULTATION_TERRAIN — rejeu de migrateV74.');
      migrateV74(db);
    }
  } catch (e: any) {
    log.error('[MIGRATION V66] Échec de la vérification/réparation CHECK(role) V74 (non bloquant, prochaine tentative au démarrage suivant) :', e.message);
  }

  // 2) CHECK(statut) de t_cartes doit contenir DOUBLON (V60).
  try {
    const cartesRow = db.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='t_cartes'"
    ).get() as { sql: string } | undefined;
    if (cartesRow?.sql && !cartesRow.sql.includes("'DOUBLON'")) {
      log.warn('[MIGRATION V66] t_cartes.CHECK(statut) ne contient pas encore DOUBLON — rejeu de migrateV60.');
      migrateV60(db);
    }
  } catch (e: any) {
    log.error('[MIGRATION V66] Échec de la vérification/réparation CHECK(statut) de t_cartes (non bloquant, prochaine tentative au démarrage suivant) :', e.message);
  }

  // 3) Index de performance V61/V62 (dashboard stats) — simple lookup sur
  // sqlite_master, jamais de scan de t_cartes. CREATE INDEX IF NOT EXISTS étant
  // déjà idempotent côté migrateV61/migrateV62, ce lookup préalable n'est
  // qu'une optimisation pour éviter un log.warn systique inutile à chaque
  // démarrage sur les postes déjà sains.
  try {
    const existingIndexNames = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='t_cartes'").all() as { name: string }[])
        .map(r => r.name)
    );
    if (!existingIndexNames.has('idx_cartes_created_by_created_at')) {
      log.warn('[MIGRATION V66] Index idx_cartes_created_by_created_at manquant — rejeu de migrateV61.');
      migrateV61(db);
    }
    if (!existingIndexNames.has('idx_cartes_site_centre_statut')) {
      log.warn('[MIGRATION V66] Index idx_cartes_site_centre_statut manquant — rejeu de migrateV62.');
      migrateV62(db);
    }
    if (!existingIndexNames.has('idx_cartes_stats_dp_centre')) {
      log.warn('[MIGRATION V66] Index idx_cartes_stats_dp_centre manquant — rejeu de migrateV73.');
      migrateV73(db);
    }
  } catch (e: any) {
    log.error('[MIGRATION V66] Échec de la vérification/création des index de performance V61/V62/V73 (non bloquant, prochaine tentative au démarrage suivant) :', e.message);
  }

  // 4) V65 (migration des préférences t_config auto_downstream_*) est déjà
  // idempotente et de coût négligeable (au plus quelques lignes t_config) —
  // rejouée sans condition pour garantir la convergence même sur un poste dont
  // user_version aurait menti.
  try {
    migrateV65(db);
  } catch (e: any) {
    log.error('[MIGRATION V66] Échec du rejeu de migrateV65 (non bloquant, prochaine tentative au démarrage suivant) :', e.message);
  }

  // 5) relation_retirant (V63) est déjà couverte par migrateV27_safetyNet
  // (ALTER TABLE ADD COLUMN via safeAlter, idempotent) — rien à ajouter ici.

  log.info('[MIGRATION V66] Filet d\'intégrité structurelle vérifié (état réel inspecté indépendamment de user_version).');
}

// =====================================================
// MIGRATION V67 — Déclaration manuelle de doublon sur t_cartes
//
// Rend opérant le statut DOUBLON (déjà autorisé dans le CHECK(statut) depuis V59/V60, mais
// jusqu'ici uniquement posé passivement par l'import CSV littéral, sans blocage ni
// traçabilité). Ajoute 7 colonnes TEXT nullables pour tracer la déclaration/l'annulation
// manuelle du statut DOUBLON par l'Opérateur Vérification (délivrance) et l'Opérateur
// Apurement (émargement rétroactif du cahier historique) : auteur, date, motif — jamais
// écrasés silencieusement même après annulation — et statut_avant_doublon, copie exacte du
// statut antérieur pour restauration fidèle à l'annulation.
//
// Pattern ALTER TABLE ADD COLUMN gardé par PRAGMA table_info, identique à migrateV39
// (contact_retirant) / migrateV63 (relation_retirant) / migrateV53 (liste de colonnes) :
// purement additif, aucune donnée existante modifiée, aucune contrainte CHECK supplémentaire
// (idempotent, sûr à rejouer).
// =====================================================
function migrateV67(db: Database.Database): void {
  try {
    log.info('[MIGRATION V67] Ajout des colonnes de traçabilité de la déclaration manuelle de doublon à t_cartes...');
    const tableInfo = db.pragma('table_info(t_cartes)') as { name: string }[];
    const existingCols = new Set(tableInfo.map(c => c.name));

    const columnsToAdd = [
      { name: 'doublon_declare_par', type: 'TEXT' },
      { name: 'doublon_declare_le', type: 'TEXT' },
      { name: 'doublon_motif', type: 'TEXT' },
      { name: 'statut_avant_doublon', type: 'TEXT' },
      { name: 'doublon_annule_par', type: 'TEXT' },
      { name: 'doublon_annule_le', type: 'TEXT' },
      { name: 'doublon_motif_annulation', type: 'TEXT' }
    ];

    for (const col of columnsToAdd) {
      if (!existingCols.has(col.name)) {
        db.exec(`ALTER TABLE t_cartes ADD COLUMN ${col.name} ${col.type};`);
        log.info(`[MIGRATION V67] Colonne '${col.name}' ajoutee a t_cartes.`);
      } else {
        log.info(`[MIGRATION V67] Colonne '${col.name}' deja presente, migration ignoree.`);
      }
    }

    log.info('[MIGRATION V67] Migration V67 terminée avec succès.');
  } catch (e: any) {
    log.error('[MIGRATION V67] Erreur :', e.message);
    throw e;
  }
}

function migrateV68(db: Database.Database): void {
  try {
    log.info('[MIGRATION V68] Ajout de la colonne last_attempt_at à t_outbox (backoff progressif des entrées ERROR)...');
    const tableInfo = db.pragma('table_info(t_outbox)') as { name: string }[];
    if (!tableInfo.some(c => c.name === 'last_attempt_at')) {
      db.exec("ALTER TABLE t_outbox ADD COLUMN last_attempt_at TEXT NULL;");
      log.info("[MIGRATION V68] Colonne last_attempt_at ajoutée a t_outbox.");
    } else {
      log.info('[MIGRATION V68] Colonne last_attempt_at déjà présente, migration ignorée.');
    }
    log.info('[MIGRATION V68] Migration V68 terminée avec succès.');
  } catch (e: any) {
    log.error('[MIGRATION V68] Erreur :', e.message);
    throw e;
  }
}

function migrateV69(db: Database.Database): void {
  try {
    log.info('[MIGRATION V69] Ajout des colonnes de traçabilité de correction/annulation d\'un émargement Apurement à t_cartes...');
    const tableInfo = db.pragma('table_info(t_cartes)') as { name: string }[];
    const existingCols = new Set(tableInfo.map(c => c.name));

    const columnsToAdd = [
      { name: 'apurement_correction_par', type: 'TEXT' },
      { name: 'apurement_correction_le', type: 'TEXT' },
      { name: 'apurement_correction_motif', type: 'TEXT' },
      { name: 'apurement_annulation_par', type: 'TEXT' },
      { name: 'apurement_annulation_le', type: 'TEXT' },
      { name: 'apurement_annulation_motif', type: 'TEXT' }
    ];

    for (const col of columnsToAdd) {
      if (!existingCols.has(col.name)) {
        db.exec(`ALTER TABLE t_cartes ADD COLUMN ${col.name} ${col.type};`);
        log.info(`[MIGRATION V69] Colonne '${col.name}' ajoutee a t_cartes.`);
      } else {
        log.info(`[MIGRATION V69] Colonne '${col.name}' deja presente, migration ignoree.`);
      }
    }

    log.info('[MIGRATION V69] Migration V69 terminée avec succès.');
  } catch (e: any) {
    log.error('[MIGRATION V69] Erreur :', e.message);
    throw e;
  }
}

// =====================================================
// MIGRATION V70 — Ajout de la colonne action_at à t_cartes (horodatage d'action métier,
// distinct du watermark réseau updated_at)
//
// Contexte (fix e3a7005) : updated_at sert désormais de pur horodatage d'envoi réseau sur
// tous les chemins d'envoi (watermark de pull incrémental + arbitrage LWW, comparaison
// (updated_at, sync_id) > (watermark, last_sync_id) dans download-worker.js et la RPC
// Supabase fn_downstream_cartes_chunk), alors que plusieurs lectures métier (fenêtre de
// tolérance "jour même" des émargements Apurement, statistiques quotidiennes, affichages
// "Heure d'apurement"/"Résolue le") supposaient à tort qu'il reflétait la date réelle de
// l'action utilisateur. action_at reçoit exactement la même valeur qu'updated_at à chaque
// écriture métier locale (même transaction), mais n'est JAMAIS recalculée par les mappings
// d'envoi réseau ni par la fusion downstream — voir payload-mapper.ts / upstream.ts /
// upload-worker.js / download-worker.js. updated_at continue de jouer exclusivement son rôle
// actuel de watermark/LWW, inchangé.
//
// Pattern ALTER TABLE ADD COLUMN gardé par PRAGMA table_info, identique à migrateV67/V69 :
// purement additif, aucune donnée existante modifiée, aucune contrainte CHECK supplémentaire
// (idempotent, sûr à rejouer).
//
// Backfill non destructif : action_at = updated_at pour les lignes existantes. Valeur de
// départ approximative et limite connue/acceptée (pas un bug à corriger ici) : les cartes déjà
// envoyées via le bouton d'envoi massif depuis fin juillet 2026, ou via le correctif outbox
// récent, ont potentiellement déjà un updated_at pollué par l'heure d'envoi réseau plutôt que
// l'heure d'action réelle — ce backfill hérite donc de cette pollution pour ces lignes-là.
// =====================================================
function migrateV70(db: Database.Database): void {
  try {
    log.info('[MIGRATION V70] Ajout de la colonne action_at à t_cartes (horodatage d\'action métier, distinct du watermark réseau updated_at)...');
    const tableInfo = db.pragma('table_info(t_cartes)') as { name: string }[];
    const hasColumn = tableInfo.some(c => c.name === 'action_at');

    if (!hasColumn) {
      db.exec("ALTER TABLE t_cartes ADD COLUMN action_at TEXT;");
      log.info('[MIGRATION V70] Colonne action_at ajoutee a t_cartes.');
    } else {
      log.info('[MIGRATION V70] Colonne action_at deja presente, migration ignoree.');
    }

    const backfill = db.prepare("UPDATE t_cartes SET action_at = updated_at WHERE action_at IS NULL").run();
    log.info(`[MIGRATION V70] Backfill action_at = updated_at applique sur ${backfill.changes} ligne(s). ATTENTION : valeur de depart approximative, limite connue et acceptee (pas un bug a corriger ici) — les cartes deja envoyees via le bouton d'envoi massif depuis fin juillet 2026, ou via le correctif outbox recent (commit e3a7005), peuvent avoir un updated_at deja pollue par l'heure d'envoi reseau plutot que l'heure d'action reelle.`);

    log.info('[MIGRATION V70] Migration V70 terminée avec succès.');
  } catch (e: any) {
    log.error('[MIGRATION V70] Erreur :', e.message);
    throw e;
  }
}

// =====================================================
// MIGRATION V71 — Triggers FTS5 canoniques (P0-D, audit du 27/09/2026)
// =====================================================
// t_cartes_fts et t_anomalies_fts sont des tables FTS5 à contenu EXTERNE (content='t_cartes',
// content='t_import_anomalies'). Pour ce type de table, la documentation SQLite impose de retirer
// une ligne de l'index par la commande spéciale INSERT INTO fts(fts, rowid, ...) VALUES('delete',
// old.rowid, old.col...). Les triggers historiques faisaient un `DELETE FROM fts WHERE rowid = ...` :
// FTS5 relit alors les colonnes dans la table de contenu, qui porte DÉJÀ les nouvelles valeurs dans
// un trigger AFTER UPDATE — les jetons des anciennes valeurs ne sont jamais retirés. Effets constatés :
// résultats de recherche fantômes, puis `integrity-check` strict (rank=1) en échec
// « database disk image is malformed » (reproduit en mémoire et mesuré sur une copie de la base dev).
//
// Portée volontairement limitée aux TRIGGERS (DDL, aucune réécriture de données) : la reconstruction
// de l'index existant (qui garde les jetons fantômes déjà accumulés) est une opération distincte,
// explicite et soumise à validation (voir fts-maintenance.ts), jamais déclenchée par cette migration.
// Idempotente : DROP IF EXISTS puis CREATE, dans une transaction. Le filtre `AFTER UPDATE OF <colonnes
// FTS>` de V58 (anti-récursion avec trg_cartes_invalid_date_*) est conservé.
// Rollback : rejouer migrateV58 + les définitions historiques (non recommandé : réintroduit la dérive).
// =====================================================
export function installCanonicalFtsTriggers(db: Database.Database): void {
  db.exec(`
    DROP TRIGGER IF EXISTS trg_cartes_ai;
    DROP TRIGGER IF EXISTS trg_cartes_ad;
    DROP TRIGGER IF EXISTS trg_cartes_au;

    CREATE TRIGGER trg_cartes_ai AFTER INSERT ON t_cartes BEGIN
      INSERT INTO t_cartes_fts(rowid, noms, prenoms, num_secu, contact, lieu_de_naissance, rangement)
      VALUES (new.id_carte, new.noms, new.prenoms, new.num_secu, new.contact, new.lieu_de_naissance, new.rangement);
    END;

    CREATE TRIGGER trg_cartes_ad AFTER DELETE ON t_cartes BEGIN
      INSERT INTO t_cartes_fts(t_cartes_fts, rowid, noms, prenoms, num_secu, contact, lieu_de_naissance, rangement)
      VALUES ('delete', old.id_carte, old.noms, old.prenoms, old.num_secu, old.contact, old.lieu_de_naissance, old.rangement);
    END;

    CREATE TRIGGER trg_cartes_au AFTER UPDATE OF noms, prenoms, num_secu, contact, lieu_de_naissance, rangement ON t_cartes BEGIN
      INSERT INTO t_cartes_fts(t_cartes_fts, rowid, noms, prenoms, num_secu, contact, lieu_de_naissance, rangement)
      VALUES ('delete', old.id_carte, old.noms, old.prenoms, old.num_secu, old.contact, old.lieu_de_naissance, old.rangement);
      INSERT INTO t_cartes_fts(rowid, noms, prenoms, num_secu, contact, lieu_de_naissance, rangement)
      VALUES (new.id_carte, new.noms, new.prenoms, new.num_secu, new.contact, new.lieu_de_naissance, new.rangement);
    END;

    DROP TRIGGER IF EXISTS trg_anomalies_ad;
    DROP TRIGGER IF EXISTS trg_anomalies_au;

    CREATE TRIGGER trg_anomalies_ad AFTER DELETE ON t_import_anomalies BEGIN
      INSERT INTO t_anomalies_fts(t_anomalies_fts, rowid, noms, prenoms, num_secu, contact, lieu_de_naissance, rangement)
      VALUES ('delete', old.id, old.noms, old.prenoms, old.num_secu, old.contact, old.lieu_de_naissance, old.rangement);
    END;

    CREATE TRIGGER trg_anomalies_au AFTER UPDATE ON t_import_anomalies BEGIN
      INSERT INTO t_anomalies_fts(t_anomalies_fts, rowid, noms, prenoms, num_secu, contact, lieu_de_naissance, rangement)
      VALUES ('delete', old.id, old.noms, old.prenoms, old.num_secu, old.contact, old.lieu_de_naissance, old.rangement);
      INSERT INTO t_anomalies_fts(rowid, noms, prenoms, num_secu, contact, lieu_de_naissance, rangement)
      VALUES (new.id, new.noms, new.prenoms, new.num_secu, new.contact, new.lieu_de_naissance, new.rangement);
    END;
  `);
}

function migrateV71(db: Database.Database): void {
  try {
    db.transaction(() => installCanonicalFtsTriggers(db))();
    log.info('[MIGRATION V71] Triggers FTS5 canoniques installés (t_cartes_fts, t_anomalies_fts). Index existant NON reconstruit (opération distincte, soumise à validation).');
  } catch (e: any) {
    log.error('[MIGRATION V71] Erreur :', e.message);
    throw e;
  }
}

// =====================================================
// MIGRATION V73 — Index (site_id, centre_id, noms, prenoms, date_de_naissance, cle_doublon)
// =====================================================
// stats:get filtré par centre : la requête « doublons probables » (stats-worker.js) utilisait
// idx_cartes_stats_dp_v2 (site_id, noms, ...) qui ne contient pas centre_id : le filtre centre
// obligeait à lire la table. Mesuré (agent-10, copie de base réelle, 222 472 cartes) : 3,4 s pour
// le plus gros centre, 2 s pour un centre de 4 000 cartes ; avec cet index : 0,27 s et 11 ms.
// Index PUREMENT LOCAL (additif, CREATE INDEX IF NOT EXISTS) : aucun changement de colonne, de
// synchronisation ni de Supabase. idx_cartes_stats_dp_v2 est conservé (vue site sans centre).
// Coût mesuré : ~16 s de création sur 222 k lignes, +19,5 Mo.
// Non bloquant : un échec (disque plein...) n'envoie PAS la base en RECOVERY_REQUIRED, car il ne
// s'agit que d'une optimisation ; le filet V66 (exécuté à chaque démarrage) retente l'index tant
// qu'il est absent.
export function migrateV73(db: Database.Database): void {
  try {
    log.info('[MIGRATION V73] Création de l\'index idx_cartes_stats_dp_centre...');
    db.exec('CREATE INDEX IF NOT EXISTS idx_cartes_stats_dp_centre ON t_cartes(site_id, centre_id, noms, prenoms, date_de_naissance, cle_doublon);');
    log.info('[MIGRATION V73] Index idx_cartes_stats_dp_centre prêt.');
  } catch (e: any) {
    log.error('[MIGRATION V73] Échec de création de l\'index (non bloquant, retenté au prochain démarrage par le filet V66) :', e.message);
  }
}

// =====================================================
// MIGRATION V74 — Ajout du rôle AGENT_CONSULTATION_TERRAIN aux contraintes CHECK(role) de
// t_users et t_user_roles (compte de consultation terrain, un par site, utilisé sur le téléphone ;
// pendant cloud : supabase/migrations/0024_consultation_terrain.sql). Sans cet élargissement, un
// poste ne peut ni créer ce compte ni le recevoir du cloud (CHECK constraint failed).
//
// Même garde-fous que migrateV64 : sauvegarde physique avant modification, transaction EXCLUSIVE,
// neutralisation des orphelins (site/centre/poste disparus → NULL, tracée), capture puis
// restauration de tous les index et triggers, comptages avant/après, PRAGMA integrity_check et
// foreign_key_check avant COMMIT, ROLLBACK et erreur remontée en cas d'échec (RECOVERY_REQUIRED).
//
// UNE différence volontaire avec V64 : procédure create/copy/drop/rename (nouvelle table
// t_users_v74_new, copie, DROP de l'ancienne, RENAME de la nouvelle) au lieu de
// « RENAME de l'ancienne puis CREATE ». Le RENAME de t_users en t_users_backup_v63 (V64) avait fait
// réécrire par SQLite ≥ 3.26 les clauses REFERENCES de t_logs et t_user_roles vers la table de
// sauvegarde supprimée ensuite (panne réparée par V72). Ici seul le nom temporaire est renommé :
// aucune autre table ne le référence, les FK de t_logs / t_user_roles restent textuellement
// « t_users » (procédure déjà utilisée par tests/v72-tlogs-fk-repair.test.ts).
// La séquence AUTOINCREMENT de t_users est conservée (aucune réattribution d'id_user déjà utilisé,
// t_logs.id_user les référence).
// Idempotente : sortie immédiate si les deux tables portent déjà le rôle.
// =====================================================
const V74_ROLE = 'AGENT_CONSULTATION_TERRAIN';
const V74_ROLE_LIST = "'SUPER ADMIN','ADMINISTRATEUR_SITE','ADMIN_CENTRE','OPERATEUR_VERIFICATION','OPERATEUR_QUALITE','OPERATEUR_SAISIE','OPERATEUR_LOGISTIQUE','OPERATEUR_INVENTAIRE','OPERATEUR_APUREMENT','AGENT_CONSULTATION_TERRAIN'";

export function migrateV74(db: Database.Database): void {
  try {
    log.info('[MIGRATION V74] Démarrage V74 - Élargissement CHECK(role) de t_users et t_user_roles pour AGENT_CONSULTATION_TERRAIN...');

    const tableSql = (name: string): string | undefined =>
      (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(name) as { sql: string } | undefined)?.sql;

    const usersSqlInitial = tableSql('t_users');
    if (!usersSqlInitial) {
      throw new Error('[MIGRATION V74] Table t_users introuvable dans sqlite_master.');
    }
    const rolesSqlInitial = tableSql('t_user_roles');
    const targets = [
      { name: 't_users', sql: usersSqlInitial },
      ...(rolesSqlInitial ? [{ name: 't_user_roles', sql: rolesSqlInitial }] : [])
    ].filter(t => !t.sql.includes(`'${V74_ROLE}'`));

    // GARDE D'IDEMPOTENCE
    if (targets.length === 0) {
      log.info('[MIGRATION V74] CHECK(role) de t_users et t_user_roles contient déjà AGENT_CONSULTATION_TERRAIN — sortie anticipée.');
      return;
    }

    // ÉTAPE 1 : BACKUP PHYSIQUE
    const { join, dirname } = require('path');
    const { mkdirSync, statSync } = require('fs');
    const dbPath = (db as any).name as string;
    if (dbPath !== ':memory:') {
      const backupDir = join(dirname(dbPath), 'backups_migrations');
      try {
        mkdirSync(backupDir, { recursive: true });
      } catch (e) {}
      const backupPath = join(backupDir, `backup_pre_v74_${new Date().getTime()}.sqlite`);
      // Contrôle d'espace (lecture seule) juste avant la sauvegarde ; couvre aussi les rejeux par le filet V66.
      assertMigrationBackupDiskSpace(dbPath, 'V74');
      snapshotDatabase(db, backupPath);
      log.info(`[MIGRATION V74] Backup physique pré-reconstruction créé : ${backupPath} (${(statSync(backupPath).size / 1024 / 1024).toFixed(2)} MB)`);
    }

    const countOf = (name: string) => (db.prepare(`SELECT COUNT(*) AS c FROM ${quoteIdent(name)}`).get() as { c: number }).c;

    const fkState = db.pragma('foreign_keys', { simple: true }) as number;
    db.pragma('foreign_keys = OFF');
    try {
      db.exec('BEGIN EXCLUSIVE TRANSACTION');
      try {
        // ── Neutralisation des orphelins de t_users (identique à V64) ────
        if (targets.some(t => t.name === 't_users')) {
          for (const [col, parent] of [['site_id', 't_sites'], ['centre_id', 't_centres'], ['poste_id', 't_postes']] as const) {
            const hasParent = !!tableSql(parent);
            const hasCol = (db.pragma('table_info(t_users)') as { name: string }[]).some(c => c.name === col);
            if (!hasParent || !hasCol) continue;
            const orphans = db.prepare(
              `SELECT id_user, login, ${col} AS v FROM t_users WHERE ${col} IS NOT NULL AND ${col} NOT IN (SELECT id FROM ${parent})`
            ).all() as { id_user: number; login: string; v: number }[];
            if (orphans.length > 0) {
              db.exec(`UPDATE t_users SET ${col} = NULL WHERE ${col} IS NOT NULL AND ${col} NOT IN (SELECT id FROM ${parent})`);
              log.warn(`[MIGRATION V74] ${orphans.length} ligne(s) t_users avec ${col} orphelin neutralisée(s) (→ NULL) : ${orphans.map(r => `id_user=${r.id_user} login=${r.login} ${col}=${r.v}`).join(', ')}`);
            }
          }
        }

        // Écarts de clés étrangères PRÉEXISTANTS (ex. rôle orphelin rapatrié avec foreign_keys OFF par
        // downstream.ts) : mesurés avant, la migration ne doit pas en AJOUTER ; ceux d'avant sont
        // conservés à l'identique et signalés (pas de suppression de données, pas de RECOVERY_REQUIRED
        // pour un défaut que la migration n'a pas créé).
        const fkCount = (t: string) => (tableSql(t) ? (db.pragma(`foreign_key_check(${t})`) as any[]).length : 0);
        const fkBefore: Record<string, number> = { t_users: fkCount('t_users'), t_user_roles: fkCount('t_user_roles') };
        for (const [t, n] of Object.entries(fkBefore)) {
          if (n > 0) log.warn(`[MIGRATION V74] ${n} écart(s) de clé étrangère PRÉEXISTANT(S) dans ${t} : lignes conservées telles quelles.`);
        }

        // ── Reconstruction create/copy/drop/rename (t_users avant t_user_roles) ────
        for (const target of targets) {
          const tmp = `${target.name}_v74_new`;
          const countBefore = countOf(target.name);
          const seqBefore = (db.prepare('SELECT seq FROM sqlite_sequence WHERE name = ?').get(target.name) as { seq: number } | undefined)?.seq ?? null;
          const oldIndexes = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name=? AND sql IS NOT NULL").all(target.name) as { name: string; sql: string }[];
          const oldTriggers = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name=? AND sql IS NOT NULL").all(target.name) as { name: string; sql: string }[];
          const cols = (db.pragma(`table_info(${target.name})`) as { name: string }[]).map(c => quoteIdent(c.name)).join(', ');

          const headerRe = new RegExp(`^(\\s*CREATE\\s+TABLE\\s+)(?:IF\\s+NOT\\s+EXISTS\\s+)?(["\`\\[]?)${target.name}(["\`\\]]?)(\\s*\\()`, 'i');
          if (!headerRe.test(target.sql)) {
            throw new Error(`En-tête CREATE TABLE de ${target.name} inattendu : ${target.sql.slice(0, 80)}`);
          }
          let newSql = target.sql.replace(headerRe, `$1${tmp}$4`);
          newSql = newSql.replace(/CHECK\s*\(\s*role\s+IN\s*\([^)]+\)\s*\)/i, `CHECK(role IN (${V74_ROLE_LIST}))`);
          // Anti-régression : si le remplacement n'a rien trouvé, échec bruyant plutôt qu'une table inchangée.
          if (!newSql.includes(`'${V74_ROLE}'`)) {
            throw new Error(`Le remplacement de la contrainte CHECK(role) de ${target.name} a échoué : '${V74_ROLE}' absent du SQL généré.`);
          }

          db.exec(`DROP TABLE IF EXISTS ${quoteIdent(tmp)}`);
          db.exec(newSql);
          db.exec(`INSERT INTO ${quoteIdent(tmp)} (${cols}) SELECT ${cols} FROM ${quoteIdent(target.name)}`);
          const countCopied = countOf(tmp);
          if (countCopied !== countBefore) {
            throw new Error(`Perte de données détectée sur ${target.name} ! Avant=${countBefore}, Copié=${countCopied}`);
          }

          // DROP de l'ancienne table (libère les noms d'index et de triggers), puis RENAME de la nouvelle.
          db.exec(`DROP TABLE ${quoteIdent(target.name)}`);
          db.exec(`ALTER TABLE ${quoteIdent(tmp)} RENAME TO ${quoteIdent(target.name)}`);
          for (const idx of oldIndexes) db.exec(idx.sql);
          for (const trg of oldTriggers) db.exec(trg.sql);

          if (seqBefore !== null) {
            const upd = db.prepare('UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = ?').run(seqBefore, target.name);
            if (upd.changes === 0) {
              db.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)').run(target.name, seqBefore);
            }
          }

          const countAfter = countOf(target.name);
          if (countAfter !== countBefore) {
            throw new Error(`Perte de données détectée sur ${target.name} ! Avant=${countBefore}, Après=${countAfter}`);
          }
          log.info(`[MIGRATION V74] ${target.name} reconstruite et vérifiée : ${countAfter} ligne(s), ${oldIndexes.length} index et ${oldTriggers.length} trigger(s) recréé(s).`);
        }

        const integrity = db.pragma('integrity_check', { simple: true });
        if (typeof integrity === 'string' && integrity.toLowerCase() !== 'ok') {
          throw new Error(`Integrity check failed: ${integrity}`);
        }
        log.info('[MIGRATION V74] PRAGMA integrity_check (avant commit) = ok');

        for (const t of ['t_users', 't_user_roles']) {
          const after = fkCount(t);
          if (after > fkBefore[t]) {
            throw new Error(`Foreign key check failed (${t}) : ${after} écart(s) après reconstruction contre ${fkBefore[t]} avant.`);
          }
        }
        // t_logs : seules les FK vers une table ABSENTE bloquent (lignes orphelines conservées, cf. V72).
        const broken = findBrokenForeignKeys(db).filter(b => ['t_users', 't_user_roles', 't_logs'].includes(b.table));
        if (broken.length > 0) {
          throw new Error(`Clé(s) étrangère(s) vers une table absente après reconstruction : ${broken.map(b => `${b.table}(${b.from}) → ${b.target}`).join(', ')}`);
        }
        log.info('[MIGRATION V74] PRAGMA foreign_key_check(t_users, t_user_roles) = pass ; FK de t_logs intactes');

        db.exec('COMMIT');
        log.info('[MIGRATION V74] Transaction COMMIT successfully.');
      } catch (e: any) {
        db.exec('ROLLBACK');
        log.error(`[MIGRATION V74] ROLLBACK déclenché suite à erreur : ${e.message}`);
        throw e;
      }
    } finally {
      if (fkState) {
        db.pragma('foreign_keys = ON');
      }
    }

    log.info(`[MIGRATION V74] GLOBAL PRAGMA integrity_check de fin = ${db.pragma('integrity_check', { simple: true })}`);
    log.info("[MIGRATION V74] CHECK(role) de t_users et t_user_roles mis à jour avec succès pour inclure 'AGENT_CONSULTATION_TERRAIN'.");
  } catch (e: any) {
    log.error('[MIGRATION V74] Échec :', e.message);
    // Comme V64 : l'échec remonte à runMigrations (RECOVERY_REQUIRED, user_version inchangé).
    throw e;
  }
}

// =====================================================
// MIGRATION V72 — Réparation de la clé étrangère de t_logs pointant vers une table absente
// =====================================================
// Panne terrain : toute écriture dans t_logs échoue avec « no such table: main.t_users_backup_v63 ».
// Cause : migrateV64 exécute `ALTER TABLE t_users RENAME TO t_users_backup_v63` ; depuis SQLite 3.26
// (legacy_alter_table OFF), le RENAME réécrit les clauses REFERENCES des autres tables. migrateV64
// corrige t_user_roles (remplacement explicite) mais pas t_logs, dont la FK reste pointée sur
// t_users_backup_v63, supprimée ensuite. Avec foreign_keys = ON, chaque INSERT dans t_logs échoue.
//
// Réparation conditionnelle : t_logs n'est reconstruite QUE si une de ses FK vise une table absente.
// Cible canonique : t_users(id_user) (migrateV1, `FOREIGN KEY (id_user) REFERENCES t_users(id_user)`),
// seule FK jamais déclarée sur t_logs. La définition existante est reprise TEXTUELLEMENT (colonnes,
// défauts, AUTOINCREMENT, colonnes ajoutées par ALTER, clauses ON DELETE éventuelles) : seul le nom de la
// table référencée absente est remplacé. Copie INSERT…SELECT en une instruction, index et triggers
// recréés, séquence AUTOINCREMENT préservée (pas de réattribution d'id_log déjà utilisés).
// Les lignes orphelines (id_user absent de t_users) sont CONSERVÉES et signalées : la FK canonique
// (sans action) ne contrôle pas les lignes existantes, seulement les nouvelles écritures de id_user.
// Les autres tables ayant une FK vers une table absente sont uniquement signalées, jamais modifiées.
// Idempotente : sans FK cassée, aucune écriture.
// =====================================================
const T_LOGS_FK_CANONICAL_TARGET = 't_users';
const T_LOGS_REBUILD_TMP = 't_logs_v72_rebuild';

interface BrokenForeignKey { table: string; from: string; to: string | null; target: string }

const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** FK de toutes les tables utilisateur dont la table référencée n'existe pas (lookups sqlite_master/PRAGMA uniquement). */
export function findBrokenForeignKeys(db: Database.Database): BrokenForeignKey[] {
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[])
    .map(r => r.name);
  const existing = new Set(tables.map(t => t.toLowerCase()));
  const broken: BrokenForeignKey[] = [];
  for (const table of tables) {
    const fks = db.pragma(`foreign_key_list(${quoteIdent(table)})`) as { table: string; from: string; to: string | null }[];
    for (const fk of fks) {
      if (!existing.has(fk.table.toLowerCase())) {
        broken.push({ table, from: fk.from, to: fk.to, target: fk.table });
      }
    }
  }
  return broken;
}

export function migrateV72(db: Database.Database): void {
  try {
    const broken = findBrokenForeignKeys(db);

    const others = broken.filter(b => b.table !== 't_logs');
    if (others.length > 0) {
      log.warn(`[MIGRATION V72] ${others.length} autre(s) clé(s) étrangère(s) vers une table absente détectée(s) — NON réparée(s) par cette migration (signalement uniquement) : ${others.map(b => `${b.table}(${b.from}) → ${b.target}(${b.to ?? '?'})`).join(', ')}`);
    }

    const logsBroken = broken.filter(b => b.table === 't_logs');
    if (logsBroken.length === 0) {
      log.info('[MIGRATION V72] Clés étrangères de t_logs saines : aucune modification.');
      return;
    }

    // Seule la FK id_user → t_users(id_user) a une cible canonique connue : aucune supposition au-delà.
    const unsupported = logsBroken.filter(b => b.from !== 'id_user' || (b.to !== null && b.to !== 'id_user'));
    if (unsupported.length > 0) {
      log.error(`[MIGRATION V72] FK cassée(s) de t_logs sans cible canonique connue — t_logs NON modifiée : ${unsupported.map(b => `${b.from} → ${b.target}(${b.to ?? '?'})`).join(', ')}`);
      return;
    }

    const tableRow = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='t_logs'").get() as { sql: string } | undefined;
    if (!tableRow?.sql) {
      throw new Error('[MIGRATION V72] Définition de t_logs introuvable dans sqlite_master.');
    }

    let newSql = tableRow.sql;
    for (const b of logsBroken) {
      const escaped = b.target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      newSql = newSql.replace(new RegExp(`(REFERENCES\\s+)(["\`\\[]?)${escaped}(["\`\\]]?)`, 'gi'), `$1${T_LOGS_FK_CANONICAL_TARGET}`);
    }
    const createRe = /^(\s*CREATE\s+TABLE\s+)(?:IF\s+NOT\s+EXISTS\s+)?(["`[]?)t_logs(["`\]]?)(\s*\()/i;
    if (!createRe.test(newSql)) {
      throw new Error(`[MIGRATION V72] En-tête CREATE TABLE de t_logs inattendu, reconstruction annulée : ${tableRow.sql.slice(0, 80)}`);
    }
    newSql = newSql.replace(createRe, `$1${T_LOGS_REBUILD_TMP}$4`);

    log.warn(`[MIGRATION V72] FK de t_logs vers table absente (${logsBroken.map(b => b.target).join(', ')}) : reconstruction de t_logs avec REFERENCES ${T_LOGS_FK_CANONICAL_TARGET}(id_user).`);

    // PRAGMA foreign_keys est sans effet dans une transaction : désactivé avant, restauré après.
    const fkState = db.pragma('foreign_keys', { simple: true }) as number;
    db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        const countBefore = (db.prepare('SELECT COUNT(*) AS c FROM t_logs').get() as { c: number }).c;
        const seqBefore = (db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 't_logs'").get() as { seq: number } | undefined)?.seq ?? null;
        const oldIndexes = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='t_logs' AND sql IS NOT NULL").all() as { name: string; sql: string }[];
        const oldTriggers = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name='t_logs' AND sql IS NOT NULL").all() as { name: string; sql: string }[];
        const cols = (db.pragma('table_info(t_logs)') as { name: string }[]).map(c => quoteIdent(c.name)).join(', ');

        db.exec(`DROP TABLE IF EXISTS ${T_LOGS_REBUILD_TMP}`);
        db.exec(newSql);
        db.exec(`INSERT INTO ${T_LOGS_REBUILD_TMP} (${cols}) SELECT ${cols} FROM t_logs`);

        const countCopied = (db.prepare(`SELECT COUNT(*) AS c FROM ${T_LOGS_REBUILD_TMP}`).get() as { c: number }).c;
        if (countCopied !== countBefore) {
          throw new Error(`[MIGRATION V72] Perte de données détectée sur t_logs : avant=${countBefore}, copié=${countCopied}`);
        }

        db.exec('DROP TABLE t_logs');
        db.exec(`ALTER TABLE ${T_LOGS_REBUILD_TMP} RENAME TO t_logs`);
        for (const idx of oldIndexes) db.exec(idx.sql);
        for (const trg of oldTriggers) db.exec(trg.sql);

        if (seqBefore !== null) {
          const upd = db.prepare("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 't_logs'").run(seqBefore);
          if (upd.changes === 0) {
            db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('t_logs', ?)").run(seqBefore);
          }
        }

        const stillBroken = findBrokenForeignKeys(db).filter(b => b.table === 't_logs');
        if (stillBroken.length > 0) {
          throw new Error(`[MIGRATION V72] FK de t_logs toujours cassée après reconstruction : ${stillBroken.map(b => b.target).join(', ')}`);
        }
        const countAfter = (db.prepare('SELECT COUNT(*) AS c FROM t_logs').get() as { c: number }).c;
        if (countAfter !== countBefore) {
          throw new Error(`[MIGRATION V72] Perte de données détectée sur t_logs : avant=${countBefore}, après=${countAfter}`);
        }

        // Lignes orphelines : conservées (aucune suppression), signalées pour audit.
        // COUNT + LIMIT 20 plutôt que foreign_key_check (qui matérialise toute la liste) : Low-Memory.
        const orphanFrom = 'FROM t_logs l LEFT JOIN t_users u ON u.id_user = l.id_user WHERE l.id_user IS NOT NULL AND u.id_user IS NULL';
        const orphanCount = (db.prepare(`SELECT COUNT(*) AS c ${orphanFrom}`).get() as { c: number }).c;
        if (orphanCount > 0) {
          const sample = (db.prepare(`SELECT l.rowid AS rowid ${orphanFrom} ORDER BY l.rowid LIMIT 20`).all() as { rowid: number }[]).map(o => o.rowid);
          log.warn(`[MIGRATION V72] ${orphanCount} ligne(s) t_logs orpheline(s) (id_user absent de t_users) CONSERVÉE(S) sans modification. rowid (20 premiers) : ${sample.join(', ')}`);
        }

        log.info(`[MIGRATION V72] t_logs reconstruite : ${countAfter} ligne(s) conservée(s), ${oldIndexes.length} index et ${oldTriggers.length} trigger(s) recréé(s).`);
      }).exclusive();
    } finally {
      if (fkState) db.pragma('foreign_keys = ON');
    }
  } catch (e: any) {
    log.error('[MIGRATION V72] Erreur :', e.message);
    throw e;
  }
}

// =====================================================
// PASSE DE SÉCURITÉ — Compte 'superadmin' seed au mot de passe par défaut (2026-10-31)
// =====================================================
// migrateV1 créait systématiquement `id_user 1, login 'superadmin'` ACTIF avec le mot de passe
// connu 'admin'. Sur les postes déjà installés, ce compte local (jamais synchronisé : sync_id vide)
// reste utilisable à l'écran de connexion et pour franchir verifySuperAdminPassword().
//
// Règle appliquée, ligne par ligne (login = 'superadmin', sync_id vide, statut_actif = 1) :
//   - hash bcrypt correspondant encore au mot de passe par défaut -> statut_actif = 0 + trace
//     locale dans t_audit_log (table 100 % locale, jamais synchronisée) + log electron-log ;
//   - mot de passe changé (ou hash non-bcrypt, invérifiable) -> laissé actif, avertissement seul.
// Aucune écriture cloud : ni t_outbox, ni t_sync_queue, ni is_dirty (désactivation propre à ce poste).
// Passe NON versionnée (SCHEMA_VERSION inchangé, aucune modification de schéma) : exécutée à chaque
// démarrage, après les filets de sécurité. Idempotente : un compte déjà désactivé n'est plus lu
// (statut_actif = 1 dans le filtre), donc aucune comparaison bcrypt après la première exécution.
// Jamais bloquante : toute erreur est journalisée et avalée. Aucun mot de passe ni hash journalisé.
// =====================================================
const DEFAULT_SUPERADMIN_LOGIN = 'superadmin';
const DEFAULT_SUPERADMIN_PASSWORD = 'admin';

export interface DefaultSuperadminPassResult { disabled: number; keptActive: number }

export function disableDefaultSuperadminAccounts(db: Database.Database): DefaultSuperadminPassResult {
  const result: DefaultSuperadminPassResult = { disabled: 0, keptActive: 0 };
  try {
    const cols = new Set((db.pragma('table_info(t_users)') as { name: string }[]).map(c => c.name));
    if (!cols.has('login') || !cols.has('password_hash') || !cols.has('statut_actif') || !cols.has('sync_id')) {
      log.warn('[SECURITE] Passe compte superadmin par défaut ignorée : colonnes attendues absentes de t_users.');
      return result;
    }

    const candidates = db.prepare(`
      SELECT id_user, password_hash FROM t_users
      WHERE login = ? AND statut_actif = 1 AND (sync_id IS NULL OR TRIM(sync_id) = '')
    `).all(DEFAULT_SUPERADMIN_LOGIN) as { id_user: number; password_hash: string | null }[];
    if (candidates.length === 0) return result;

    const hasAuditTable = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='t_audit_log'").get();

    for (const row of candidates) {
      const hash = row.password_hash || '';
      let isDefault = false;
      if (hash.startsWith('$2')) {
        try {
          isDefault = verifyPassword(DEFAULT_SUPERADMIN_PASSWORD, hash);
        } catch {
          isDefault = false;
        }
      }

      if (!isDefault) {
        result.keptActive++;
        log.warn(`[SECURITE] Compte local '${DEFAULT_SUPERADMIN_LOGIN}' (id_user ${row.id_user}, non synchronisé) actif avec un mot de passe différent du défaut : laissé actif. Vérifier qu'il est encore nécessaire.`);
        continue;
      }

      db.transaction(() => {
        // Garde de concurrence : ne désactive que si la ligne est toujours dans l'état lu.
        const upd = db.prepare(`
          UPDATE t_users SET statut_actif = 0
          WHERE id_user = ? AND login = ? AND statut_actif = 1 AND (sync_id IS NULL OR TRIM(sync_id) = '')
        `).run(row.id_user, DEFAULT_SUPERADMIN_LOGIN);
        if (upd.changes === 0) return;
        result.disabled++;
        if (hasAuditTable) {
          db.prepare('INSERT INTO t_audit_log (utilisateur, action, details) VALUES (?, ?, ?)').run(
            'SYSTEM',
            'SECURITE_COMPTE_DEFAUT_DESACTIVE',
            `Compte local '${DEFAULT_SUPERADMIN_LOGIN}' (id_user ${row.id_user}) désactivé au démarrage : mot de passe par défaut encore en place. Désactivation locale uniquement (aucun envoi cloud).`
          );
        }
      })();
      log.warn(`[SECURITE] Compte local '${DEFAULT_SUPERADMIN_LOGIN}' (id_user ${row.id_user}) DÉSACTIVÉ : mot de passe par défaut encore en place. Aucun envoi cloud.`);
    }
  } catch (e: any) {
    log.error('[SECURITE] Passe compte superadmin par défaut en échec (non bloquant) :', e?.message);
  }
  return result;
}
