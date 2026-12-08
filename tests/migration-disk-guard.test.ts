import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import Database from 'better-sqlite3';

/**
 * Garde-fous disque des migrations lourdes :
 * - contrôle d'espace libre avant la sauvegarde VACUUM INTO (pas d'écriture, user_version inchangé,
 *   pas de RECOVERY_REQUIRED si l'espace manque ; statfs indisponible → migration poursuivie) ;
 * - purge des anciennes sauvegardes de backups_migrations (garde les 2 plus récentes).
 *
 * Bases jetables uniquement (répertoire temporaire), jamais la base réelle. statfs simulé.
 */

process.env.GEST_IN_SITU_E2E_DISABLE_SYNC = '1';
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gest-in-situ-test-disk-guard-'));

vi.mock('electron', () => ({
  app: { getPath: () => tmpRoot, isPackaged: false },
  net: { online: false, request: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] }
}));

const ROLE = 'AGENT_CONSULTATION_TERRAIN';
const GIB = 1024 * 1024 * 1024;

let schema: typeof import('../src/main/database/schema');
let guard: typeof import('../src/main/database/migration-disk-guard');

const opened: Database.Database[] = [];
const track = (db: Database.Database) => { opened.push(db); return db; };

function scenarioDb(name: string): string {
  const dir = path.join(tmpRoot, name, 'data');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'gest_in_situ.db');
}

function openLikeApp(dbPath: string): Database.Database {
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  return db;
}

const userVersion = (db: Database.Database) => db.pragma('user_version', { simple: true }) as number;
const tableSql = (db: Database.Database, name: string) =>
  (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(name) as { sql: string }).sql;
const listDir = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);
const migrationBackups = (dbPath: string) => listDir(path.join(path.dirname(dbPath), 'backups_migrations'));
const recoveryFiles = (dbPath: string) => listDir(path.join(path.dirname(dbPath), 'backups_recovery'));
const markerExists = (dbPath: string) => fs.existsSync(path.join(path.dirname(dbPath), 'RECOVERY_REQUIRED.json'));

/** Ramène t_users et t_user_roles à un CHECK(role) sans le rôle V74 (état V73). */
function downgradeRoleCheck(db: Database.Database, version: number): void {
  db.pragma('foreign_keys = OFF');
  db.transaction(() => {
    for (const t of ['t_users', 't_user_roles']) {
      const idx = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name=? AND sql IS NOT NULL").all(t) as { sql: string }[];
      const sql = tableSql(db, t)
        .replace(`,'${ROLE}'`, '')
        .replace(new RegExp(`CREATE\\s+TABLE\\s+(IF\\s+NOT\\s+EXISTS\\s+)?"?${t}"?`, 'i'), `CREATE TABLE ${t}_dg`);
      db.exec(sql);
      db.exec(`INSERT INTO ${t}_dg SELECT * FROM ${t}`);
      db.exec(`DROP TABLE ${t}`);
      db.exec(`ALTER TABLE ${t}_dg RENAME TO ${t}`);
      for (const i of idx) db.exec(i.sql);
    }
  })();
  db.pragma('foreign_keys = ON');
  db.pragma(`user_version = ${version}`);
}

/** Base à jour (V74), puis ramenée en V73 (CHECK sans le rôle). */
function makeV73(name: string): { db: Database.Database; dbPath: string } {
  const dbPath = scenarioDb(name);
  const db = track(openLikeApp(dbPath));
  schema.runMigrations(db);
  downgradeRoleCheck(db, 73);
  return { db, dbPath };
}

const tinyDisk = () => ({ bavail: 10, bsize: 4096 });
const hugeDisk = () => ({ bavail: 1000 * GIB / 4096, bsize: 4096 });

beforeAll(async () => {
  schema = await import('../src/main/database/schema');
  guard = await import('../src/main/database/migration-disk-guard');
});

afterEach(() => {
  guard.setStatfsProviderForTests(null);
});

afterAll(() => {
  for (const db of opened) { try { if (db.open) db.close(); } catch { /* déjà fermée */ } }
  if (fs.existsSync(tmpRoot)) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('Migrations — contrôle d\'espace disque avant sauvegarde', () => {

  it('espace insuffisant : ESPACE_DISQUE_INSUFFISANT, aucune sauvegarde, user_version inchangé, pas de RECOVERY_REQUIRED', () => {
    const { db, dbPath } = makeV73('insuffisant');
    const usersSqlAvant = tableSql(db, 't_users');
    guard.setStatfsProviderForTests(tinyDisk);

    let caught: unknown = null;
    try { schema.runMigrations(db); } catch (e) { caught = e; }

    expect(caught).toBeInstanceOf(guard.InsufficientDiskSpaceError);
    const err = caught as InstanceType<typeof guard.InsufficientDiskSpaceError>;
    expect(err.code).toBe('ESPACE_DISQUE_INSUFFISANT');
    expect(err.availableBytes).toBe(10 * 4096);
    expect(err.requiredBytes).toBeGreaterThanOrEqual(guard.DISK_SPACE_MARGIN_BYTES + 2 * fs.statSync(dbPath).size);
    expect(err.userMessage).toMatch(/^Espace disque insuffisant pour mettre à jour la base : libérez au moins \d+,\d Go puis relancez l'application\.$/);

    expect(userVersion(db)).toBe(73);
    expect(tableSql(db, 't_users')).toBe(usersSqlAvant);
    expect(migrationBackups(dbPath)).toEqual([]);
    expect(recoveryFiles(dbPath)).toEqual([]);
    expect(markerExists(dbPath)).toBe(false);

    // Espace libéré : le démarrage suivant migre normalement.
    guard.setStatfsProviderForTests(hugeDisk);
    expect(() => schema.runMigrations(db)).not.toThrow();
    expect(userVersion(db)).toBe(74);
    expect(tableSql(db, 't_users')).toContain(`'${ROLE}'`);
    expect(migrationBackups(dbPath).filter(f => f.startsWith('backup_pre_v74_'))).toHaveLength(1);
  });

  it('contrôle avant la sauvegarde de V74 (après un pré-contrôle passé) : même erreur, pas de RECOVERY_REQUIRED, pas de sauvegarde', () => {
    const { db, dbPath } = makeV73('controle-v74');
    let calls = 0;
    guard.setStatfsProviderForTests(() => (++calls === 1 ? hugeDisk() : tinyDisk()));

    expect(() => schema.runMigrations(db)).toThrow(guard.InsufficientDiskSpaceError);
    expect(calls).toBe(2);
    expect(userVersion(db)).toBe(73);
    expect(migrationBackups(dbPath)).toEqual([]);
    expect(recoveryFiles(dbPath)).toEqual([]);
    expect(markerExists(dbPath)).toBe(false);
  });

  it('statfs indisponible : avertissement, la migration continue (sauvegarde créée, V74 appliquée)', () => {
    const { db, dbPath } = makeV73('statfs-ko');
    guard.setStatfsProviderForTests(() => { throw new Error('ENOSYS simulé'); });

    expect(() => schema.runMigrations(db)).not.toThrow();
    expect(userVersion(db)).toBe(74);
    expect(tableSql(db, 't_users')).toContain(`'${ROLE}'`);
    expect(migrationBackups(dbPath).filter(f => f.startsWith('backup_pre_v74_'))).toHaveLength(1);
    expect(markerExists(dbPath)).toBe(false);
  });

  it('base déjà en V74 mais CHECK en retard (rejeu par le filet V66) : espace insuffisant → rejeu sauté, non bloquant, aucune écriture de sauvegarde', () => {
    const dbPath = scenarioDb('filet-v66');
    const db = track(openLikeApp(dbPath));
    schema.runMigrations(db);
    downgradeRoleCheck(db, 74);
    guard.setStatfsProviderForTests(tinyDisk);

    expect(() => schema.runMigrations(db)).not.toThrow();
    expect(userVersion(db)).toBe(74);
    expect(tableSql(db, 't_users')).not.toContain(`'${ROLE}'`);
    expect(migrationBackups(dbPath)).toEqual([]);
    expect(markerExists(dbPath)).toBe(false);
  });

  it('base à jour : aucun contrôle d\'espace (pas de migration en attente)', () => {
    const dbPath = scenarioDb('a-jour');
    const db = track(openLikeApp(dbPath));
    schema.runMigrations(db);
    const provider = vi.fn(tinyDisk);
    guard.setStatfsProviderForTests(provider);
    expect(() => schema.runMigrations(db)).not.toThrow();
    expect(provider).not.toHaveBeenCalled();
  });

  it('formatGo : arrondi au dixième supérieur, virgule française, minimum 0,1', () => {
    expect(guard.formatGo(1)).toBe('0,1');
    expect(guard.formatGo(1.25 * GIB)).toBe('1,3');
    expect(guard.formatGo(2 * GIB)).toBe('2,0');
  });
});

describe('Purge des anciennes sauvegardes de migration', () => {
  function makeBackupDir(name: string): { dbPath: string; dir: string } {
    const dbPath = scenarioDb(name);
    const dir = path.join(path.dirname(dbPath), 'backups_migrations');
    fs.mkdirSync(dir, { recursive: true });
    return { dbPath, dir };
  }

  it('garde les 2 plus récentes (horodatage du nom), ignore les autres fichiers et les autres dossiers', async () => {
    const { dbPath, dir } = makeBackupDir('purge');
    const ours = ['backup_pre_v54_1000.sqlite', 'backup_pre_v60_2000.sqlite', 'backup_pre_v64_3000.sqlite', 'backup_pre_v74_4000.sqlite', 'backup_pre_v74_5000.sqlite'];
    const foreign = ['manuel.sqlite', 'backup_pre_v74_5000.sqlite.bak', 'notes.txt', 'backup_pre_vXX_9999.sqlite'];
    for (const f of [...ours, ...foreign]) fs.writeFileSync(path.join(dir, f), 'x');
    const recoveryDir = path.join(path.dirname(dbPath), 'backups_recovery');
    fs.mkdirSync(recoveryDir, { recursive: true });
    fs.writeFileSync(path.join(recoveryDir, 'backup_pre_v54_1.sqlite'), 'x');

    const res = await guard.purgeOldMigrationBackups(dbPath);

    expect(res.kept).toEqual(['backup_pre_v74_5000.sqlite', 'backup_pre_v74_4000.sqlite']);
    expect(res.deleted.sort()).toEqual(['backup_pre_v54_1000.sqlite', 'backup_pre_v60_2000.sqlite', 'backup_pre_v64_3000.sqlite']);
    expect(res.failed).toEqual([]);
    expect(fs.readdirSync(dir).sort()).toEqual([...foreign, 'backup_pre_v74_4000.sqlite', 'backup_pre_v74_5000.sqlite'].sort());
    expect(fs.readdirSync(recoveryDir)).toEqual(['backup_pre_v54_1.sqlite']);
  });

  it('erreur de suppression tolérée : journalisée, ne lève pas, les autres suppressions continuent', async () => {
    const { dbPath, dir } = makeBackupDir('purge-erreur');
    for (const f of ['backup_pre_v60_1.sqlite', 'backup_pre_v64_2.sqlite', 'backup_pre_v74_3.sqlite', 'backup_pre_v74_4.sqlite']) {
      fs.writeFileSync(path.join(dir, f), 'x');
    }
    const realUnlink = fs.promises.unlink;
    const spy = vi.spyOn(fs.promises, 'unlink').mockImplementation(async (p) => {
      if (String(p).endsWith('backup_pre_v60_1.sqlite')) throw Object.assign(new Error('EBUSY simulé'), { code: 'EBUSY' });
      return realUnlink(p);
    });
    try {
      const res = await guard.purgeOldMigrationBackups(dbPath);
      expect(res.failed).toEqual(['backup_pre_v60_1.sqlite']);
      expect(res.deleted).toEqual(['backup_pre_v64_2.sqlite']);
      expect(fs.readdirSync(dir).sort()).toEqual(['backup_pre_v60_1.sqlite', 'backup_pre_v74_3.sqlite', 'backup_pre_v74_4.sqlite']);
    } finally {
      spy.mockRestore();
    }
  });

  it('dossier absent ou base en mémoire : rien à faire, aucune erreur', async () => {
    const dbPath = scenarioDb('purge-absent');
    await expect(guard.purgeOldMigrationBackups(dbPath)).resolves.toEqual({ kept: [], deleted: [], failed: [] });
    await expect(guard.purgeOldMigrationBackups(':memory:')).resolves.toEqual({ kept: [], deleted: [], failed: [] });
  });

  it('runMigrations réussie planifie la purge différée (postes déjà en V74 compris)', async () => {
    const dbPath = scenarioDb('purge-planifiee');
    const db = track(openLikeApp(dbPath));
    schema.runMigrations(db);
    const dir = path.join(path.dirname(dbPath), 'backups_migrations');
    fs.mkdirSync(dir, { recursive: true });
    for (const f of ['backup_pre_v64_1.sqlite', 'backup_pre_v74_2.sqlite', 'backup_pre_v74_3.sqlite']) fs.writeFileSync(path.join(dir, f), 'x');

    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      schema.runMigrations(db); // base déjà à jour : aucune migration, purge planifiée quand même
      expect(fs.readdirSync(dir)).toHaveLength(3);
      vi.advanceTimersByTime(guard.MIGRATION_BACKUP_PURGE_DELAY_MS);
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(() => expect(fs.readdirSync(dir).sort()).toEqual(['backup_pre_v74_2.sqlite', 'backup_pre_v74_3.sqlite']));
  });
});
