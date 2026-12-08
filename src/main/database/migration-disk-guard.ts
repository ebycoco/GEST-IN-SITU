import { existsSync, statSync, statfsSync, promises as fsp } from 'fs';
import { dirname, join } from 'path';
import log from 'electron-log';

/**
 * Garde-fous disque des migrations lourdes (sauvegarde VACUUM INTO dans backups_migrations).
 *
 * 1. Contrôle d'espace libre AVANT la sauvegarde : exige
 *      espace libre ≥ 2 × (taille base + taille WAL) + 200 Mo
 *    sur le disque du dossier de sauvegarde (la sauvegarde ≈ base + WAL, plus la reconstruction de
 *    table dans le WAL, plus une marge système). S'il manque de la place : InsufficientDiskSpaceError,
 *    levée AVANT toute écriture. runMigrations() la relaie telle quelle, SANS passer en
 *    RECOVERY_REQUIRED (qui écrirait une deuxième copie complète sur un disque déjà plein) et sans
 *    toucher à user_version. API statfs indisponible ou en erreur → avertissement journalisé, la
 *    migration continue (comportement antérieur).
 *
 * 2. Purge des anciennes sauvegardes de migration : garde les MIGRATION_BACKUPS_KEPT plus récentes
 *    de backups_migrations (fichiers backup_pre_vNN_<horodatage ms>.sqlite uniquement), supprime les
 *    autres. Asynchrone (fs.promises), jamais bloquante, ne lève jamais : chaque échec est journalisé.
 *    Ne touche jamais backups_recovery ni les sauvegardes manuelles/journalières (autres dossiers).
 */

export const DISK_SPACE_ERROR_CODE = 'ESPACE_DISQUE_INSUFFISANT';
/** Marge fixe ajoutée au double de (base + WAL). */
export const DISK_SPACE_MARGIN_BYTES = 200 * 1024 * 1024;
export const MIGRATION_BACKUP_DIR_NAME = 'backups_migrations';
/** Nombre de sauvegardes de migration conservées après une migration réussie. */
export const MIGRATION_BACKUPS_KEPT = 2;
/** Délai de la purge après une migration réussie : hors du chemin critique du démarrage. */
export const MIGRATION_BACKUP_PURGE_DELAY_MS = 30_000;
/** Seuls fichiers créés par le mécanisme de sauvegarde des migrations (V54, V60, V64, V74). */
const MIGRATION_BACKUP_PATTERN = /^backup_pre_v(\d+)_(\d+)\.sqlite$/;

const GIB = 1024 * 1024 * 1024;

/** Lecture de l'espace disque libre ; remplaçable en test (setStatfsProviderForTests). */
type StatfsProvider = (path: string) => { bavail: number; bsize: number };
const defaultStatfsProvider: StatfsProvider = (path) => {
  if (typeof statfsSync !== 'function') throw new Error('fs.statfsSync indisponible');
  const s = statfsSync(path);
  return { bavail: Number(s.bavail), bsize: Number(s.bsize) };
};
let statfsProvider: StatfsProvider = defaultStatfsProvider;

/** Tests uniquement : remplace la lecture d'espace libre (null = lecture réelle). */
export function setStatfsProviderForTests(fn: StatfsProvider | null): void {
  statfsProvider = fn ?? defaultStatfsProvider;
}

/** Arrondi vers le haut au dixième de Go, au format français (ex. « 1,3 »). */
export function formatGo(bytes: number): string {
  const tenths = Math.max(1, Math.ceil(bytes / GIB * 10));
  return (tenths / 10).toFixed(1).replace('.', ',');
}

export class InsufficientDiskSpaceError extends Error {
  readonly code = DISK_SPACE_ERROR_CODE;
  readonly requiredBytes: number;
  readonly availableBytes: number;
  readonly missingBytes: number;
  /** Message affiché à l'utilisateur (français, sans jargon). */
  readonly userMessage: string;

  constructor(label: string, requiredBytes: number, availableBytes: number) {
    const missing = Math.max(0, requiredBytes - availableBytes);
    super(`${DISK_SPACE_ERROR_CODE} : migration ${label} — requis ${requiredBytes} octets, disponibles ${availableBytes} octets`);
    this.name = 'InsufficientDiskSpaceError';
    this.requiredBytes = requiredBytes;
    this.availableBytes = availableBytes;
    this.missingBytes = missing;
    this.userMessage = `Espace disque insuffisant pour mettre à jour la base : libérez au moins ${formatGo(missing)} Go puis relancez l'application.`;
  }
}

function fileSize(path: string): number {
  try {
    return existsSync(path) ? statSync(path).size : 0;
  } catch {
    return 0;
  }
}

/**
 * Vérifie l'espace libre avant une sauvegarde VACUUM INTO de migration. Lecture seule (aucune
 * écriture, pas même la création du dossier). Lève InsufficientDiskSpaceError si l'espace manque ;
 * ne lève jamais pour une API statfs indisponible ou en erreur (avertissement, la migration continue).
 * Base en mémoire : aucun contrôle.
 */
export function assertMigrationBackupDiskSpace(dbPath: string, label: string): void {
  if (!dbPath || dbPath === ':memory:') return;
  const required = 2 * (fileSize(dbPath) + fileSize(dbPath + '-wal')) + DISK_SPACE_MARGIN_BYTES;
  // Le dossier de sauvegarde peut ne pas exister encore : son parent (dossier de la base) est sur le même disque.
  const backupDir = join(dirname(dbPath), MIGRATION_BACKUP_DIR_NAME);
  const probe = existsSync(backupDir) ? backupDir : dirname(dbPath);

  let available: number;
  try {
    const s = statfsProvider(probe);
    available = s.bavail * s.bsize;
    if (!Number.isFinite(available) || available < 0) throw new Error(`valeur statfs invalide (${available})`);
  } catch (err) {
    log.warn(`[MIGRATION ${label}] Contrôle d'espace disque impossible (statfs) : migration poursuivie sans contrôle.`, err);
    return;
  }

  if (available < required) {
    const error = new InsufficientDiskSpaceError(label, required, available);
    log.error(`[MIGRATION ${label}] ${error.message}. Migration abandonnée avant toute écriture (pas de RECOVERY_REQUIRED, user_version inchangé).`);
    throw error;
  }
  log.info(`[MIGRATION ${label}] Espace disque suffisant pour la sauvegarde : ${(available / GIB).toFixed(2)} Go libres, ${(required / GIB).toFixed(2)} Go requis.`);
}

export interface MigrationBackupPurgeResult {
  kept: string[];
  deleted: string[];
  failed: string[];
}

/**
 * Supprime les sauvegardes de migration au-delà des `keep` plus récentes (ordre : horodatage du nom
 * de fichier, puis nom). Ne lève jamais. Dossier absent → rien à faire.
 */
export async function purgeOldMigrationBackups(dbPath: string, keep: number = MIGRATION_BACKUPS_KEPT): Promise<MigrationBackupPurgeResult> {
  const result: MigrationBackupPurgeResult = { kept: [], deleted: [], failed: [] };
  if (!dbPath || dbPath === ':memory:') return result;
  const backupDir = join(dirname(dbPath), MIGRATION_BACKUP_DIR_NAME);

  let names: string[];
  try {
    names = await fsp.readdir(backupDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      log.warn('[MIGRATION] Purge des anciennes sauvegardes de migration : lecture du dossier impossible (ignoré).', err);
    }
    return result;
  }

  const backups = names
    .map(name => ({ name, m: MIGRATION_BACKUP_PATTERN.exec(name) }))
    .filter((b): b is { name: string; m: RegExpExecArray } => b.m !== null)
    .map(b => ({ name: b.name, ts: Number(b.m[2]) }))
    .sort((a, b) => (b.ts - a.ts) || b.name.localeCompare(a.name));

  result.kept = backups.slice(0, Math.max(0, keep)).map(b => b.name);
  for (const b of backups.slice(Math.max(0, keep))) {
    try {
      await fsp.unlink(join(backupDir, b.name));
      result.deleted.push(b.name);
    } catch (err) {
      result.failed.push(b.name);
      log.warn(`[MIGRATION] Ancienne sauvegarde de migration non supprimée (ignoré) : ${b.name}`, err);
    }
  }
  if (result.deleted.length > 0 || result.failed.length > 0) {
    log.info(`[MIGRATION] Purge des sauvegardes de migration : ${result.deleted.length} supprimée(s), ${result.failed.length} en échec, ${result.kept.length} conservée(s).`);
  }
  return result;
}

/**
 * Planifie la purge (timer unref : ne retient pas la fermeture de l'application). Appelée par
 * runMigrations() uniquement après une migration réussie (ou une base déjà à jour). Ne lève jamais.
 */
export function scheduleMigrationBackupPurge(dbPath: string, delayMs: number = MIGRATION_BACKUP_PURGE_DELAY_MS): void {
  if (!dbPath || dbPath === ':memory:') return;
  try {
    const timer = setTimeout(() => {
      purgeOldMigrationBackups(dbPath).catch(err => log.warn('[MIGRATION] Purge des sauvegardes de migration en échec (ignoré).', err));
    }, delayMs);
    timer.unref?.();
  } catch (err) {
    log.warn('[MIGRATION] Planification de la purge des sauvegardes de migration impossible (ignoré).', err);
  }
}
