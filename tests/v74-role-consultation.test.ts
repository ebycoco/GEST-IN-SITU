import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import Database from 'better-sqlite3';

/**
 * Migration V74 — rôle AGENT_CONSULTATION_TERRAIN ajouté aux CHECK(role) de t_users et t_user_roles
 * (reconstruction create/copy/drop/rename, garde-fous de V64). Pendant cloud : 0024.
 * Bases jetables uniquement (répertoire temporaire), jamais la base réelle.
 */

process.env.GEST_IN_SITU_E2E_DISABLE_SYNC = '1';
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gest-in-situ-test-v74-'));

vi.mock('electron', () => ({
  app: { getPath: () => tmpRoot, isPackaged: false },
  net: { online: false, request: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] }
}));

const ROLE = 'AGENT_CONSULTATION_TERRAIN';
const SITE_ID = 974;
const CENTRE_ID = 9741;

let schema: typeof import('../src/main/database/schema');

const opened: Database.Database[] = [];
const track = (db: Database.Database) => { opened.push(db); return db; };

function scenarioDb(name: string): string {
  const dir = path.join(tmpRoot, name, 'data');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'gest_in_situ.db');
}

/** Mêmes pragmas que connection.ts. */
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
const fkTargets = (db: Database.Database, table: string) =>
  (db.pragma(`foreign_key_list(${table})`) as { table: string }[]).map(f => f.table);
const indexes = (db: Database.Database, table: string) =>
  db.prepare("SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name=? AND sql IS NOT NULL ORDER BY name").all(table);
const usersSeq = (db: Database.Database) =>
  (db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 't_users'").get() as { seq: number } | undefined)?.seq ?? null;
const snapshot = (db: Database.Database) => ({
  users: db.prepare('SELECT * FROM t_users ORDER BY id_user').all(),
  roles: db.prepare('SELECT * FROM t_user_roles ORDER BY id_user, role').all(),
  logs: db.prepare('SELECT * FROM t_logs ORDER BY id_log').all(),
  usersIdx: indexes(db, 't_users'),
  rolesIdx: indexes(db, 't_user_roles'),
  seq: usersSeq(db)
});
const backups = (dbPath: string) => {
  const dir = path.join(path.dirname(dbPath), 'backups_migrations');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.startsWith('backup_pre_v74_')) : [];
};

/** Base à jour + comptes, rôles, journaux ; trou dans la séquence AUTOINCREMENT de t_users. */
function makeSeeded(name: string): { db: Database.Database; dbPath: string } {
  const dbPath = scenarioDb(name);
  const db = track(openLikeApp(dbPath));
  schema.runMigrations(db);
  db.prepare(`INSERT OR IGNORE INTO t_sites (id, nom, code, is_active, sync_id) VALUES (?, 'SITE_V74', 'SITE_V74', 1, 'site-v74')`).run(SITE_ID);
  db.prepare(`INSERT OR IGNORE INTO t_centres (id, site_id, nom, sync_id) VALUES (?, ?, 'CENTRE_V74', 'centre-v74')`).run(CENTRE_ID, SITE_ID);
  const insUser = db.prepare(`INSERT INTO t_users (login, password_hash, role, site_id, centre_id, sync_id) VALUES (?, 'x', ?, ?, ?, ?)`);
  const insRole = db.prepare(`INSERT INTO t_user_roles (id_user, role) VALUES (?, ?)`);
  const insLog = db.prepare(`INSERT INTO t_logs (id_user, login_user, action, detail, site_id, sync_id, is_dirty) VALUES (?, ?, 'TEST', 'v74', ?, ?, 1)`);
  const roles = ['ADMINISTRATEUR_SITE', 'ADMIN_CENTRE', 'OPERATEUR_VERIFICATION', 'OPERATEUR_SAISIE', 'OPERATEUR_APUREMENT'];
  roles.forEach((r, i) => {
    const id = Number(insUser.run(`agent_v74_${i}`, r, SITE_ID, r === 'ADMINISTRATEUR_SITE' ? null : CENTRE_ID, `user-v74-${i}`).lastInsertRowid);
    insRole.run(id, r);
    if (r === 'ADMIN_CENTRE') insRole.run(id, 'OPERATEUR_VERIFICATION');
    insLog.run(id, `agent_v74_${i}`, SITE_ID, `log-v74-${i}`);
  });
  // Trou dans la séquence : le dernier compte est supprimé (son id ne doit jamais être réattribué).
  const lastId = Number(insUser.run('agent_v74_supprime', 'OPERATEUR_SAISIE', SITE_ID, CENTRE_ID, 'user-v74-del').lastInsertRowid);
  db.prepare('DELETE FROM t_users WHERE id_user = ?').run(lastId);
  return { db, dbPath };
}

/**
 * Ramène t_users et/ou t_user_roles à un CHECK(role) à 9 rôles (état V73) par create/copy/drop/rename
 * (sans réécrire les FK des autres tables), index et séquence conservés.
 */
function downgradeToV73(db: Database.Database, tables: string[] = ['t_users', 't_user_roles']): void {
  db.pragma('foreign_keys = OFF');
  db.transaction(() => {
    for (const t of tables) {
      const seq = (db.prepare('SELECT seq FROM sqlite_sequence WHERE name = ?').get(t) as { seq: number } | undefined)?.seq ?? null;
      const idx = indexes(db, t) as { sql: string }[];
      const sql = tableSql(db, t)
        .replace(`,'${ROLE}'`, '')
        .replace(new RegExp(`CREATE\\s+TABLE\\s+(IF\\s+NOT\\s+EXISTS\\s+)?"?${t}"?`, 'i'), `CREATE TABLE ${t}_dg`);
      expect(sql).not.toContain(ROLE);
      db.exec(sql);
      db.exec(`INSERT INTO ${t}_dg SELECT * FROM ${t}`);
      db.exec(`DROP TABLE ${t}`);
      db.exec(`ALTER TABLE ${t}_dg RENAME TO ${t}`);
      for (const i of idx) db.exec(i.sql);
      if (seq !== null) db.prepare('UPDATE sqlite_sequence SET seq = ? WHERE name = ?').run(seq, t);
    }
  })();
  db.pragma('foreign_keys = ON');
  db.pragma('user_version = 73');
}

describe('Migration V74 — rôle AGENT_CONSULTATION_TERRAIN dans CHECK(role)', () => {
  beforeAll(async () => {
    schema = await import('../src/main/database/schema');
  });

  afterAll(() => {
    for (const db of opened) { try { if (db.open) db.close(); } catch { /* déjà fermée */ } }
    if (fs.existsSync(tmpRoot)) fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('SCHEMA_VERSION = 74 ; installation neuve : les deux tables acceptent le rôle, refusent un rôle inconnu', () => {
    const { db } = makeSeeded('neuve');
    expect(schema.SCHEMA_VERSION).toBe(74);
    expect(userVersion(db)).toBe(74);
    expect(tableSql(db, 't_users')).toContain(`'${ROLE}'`);
    expect(tableSql(db, 't_user_roles')).toContain(`'${ROLE}'`);
    const id = Number(db.prepare(`INSERT INTO t_users (login, password_hash, role, site_id, sync_id) VALUES ('ct_v74', 'x', ?, ?, 'user-ct-v74')`).run(ROLE, SITE_ID).lastInsertRowid);
    expect(() => db.prepare('INSERT INTO t_user_roles (id_user, role) VALUES (?, ?)').run(id, ROLE)).not.toThrow();
    expect(() => db.prepare(`INSERT INTO t_users (login, password_hash, role, site_id, sync_id) VALUES ('x_v74', 'x', 'ROLE_INCONNU', ?, 'user-x-v74')`).run(SITE_ID))
      .toThrow(/CHECK constraint failed/);
  });

  it('base V73 → runMigrations : CHECK élargis, données / index / séquence / FK identiques, intégrité OK, sauvegarde créée', () => {
    const { db, dbPath } = makeSeeded('v73');
    downgradeToV73(db);
    expect(() => db.prepare(`INSERT INTO t_users (login, password_hash, role, site_id, sync_id) VALUES ('avant', 'x', ?, ?, 'u-avant')`).run(ROLE, SITE_ID))
      .toThrow(/CHECK constraint failed/);
    const avant = snapshot(db);
    expect(avant.seq).not.toBeNull();

    expect(() => schema.runMigrations(db)).not.toThrow();

    expect(userVersion(db)).toBe(74);
    expect(tableSql(db, 't_users')).toContain(`'${ROLE}'`);
    expect(tableSql(db, 't_user_roles')).toContain(`'${ROLE}'`);
    expect(snapshot(db)).toEqual(avant);
    expect(fkTargets(db, 't_logs')).toEqual(['t_users']);
    expect(fkTargets(db, 't_user_roles')).toEqual(['t_users']);
    expect(db.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE name LIKE '%_v74_new'").get()).toEqual({ c: 0 });
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(db.pragma('foreign_key_check') as unknown[]).toEqual([]);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(backups(dbPath)).toHaveLength(1);

    // Le rôle est maintenant accepté ; un nouvel id ne réutilise pas celui du compte supprimé.
    const id = Number(db.prepare(`INSERT INTO t_users (login, password_hash, role, site_id, sync_id) VALUES ('ct', 'x', ?, ?, 'u-ct')`).run(ROLE, SITE_ID).lastInsertRowid);
    expect(id).toBe((avant.seq as number) + 1);
    expect(() => db.prepare('INSERT INTO t_user_roles (id_user, role) VALUES (?, ?)').run(id, ROLE)).not.toThrow();
    expect(() => db.prepare(`INSERT INTO t_logs (id_user, login_user, action, sync_id) VALUES (?, 'ct', 'TEST', 'log-ct')`).run(id)).not.toThrow();
  });

  it('rejouable : migrateV74 sur une base déjà migrée ne reconstruit rien et ne crée aucune sauvegarde', () => {
    const { db, dbPath } = makeSeeded('rejeu');
    downgradeToV73(db);
    schema.runMigrations(db);
    const avant = snapshot(db);
    const sqlAvant = [tableSql(db, 't_users'), tableSql(db, 't_user_roles')];

    expect(() => schema.migrateV74(db)).not.toThrow();
    expect(() => schema.migrateV74(db)).not.toThrow();
    expect(() => schema.runMigrations(db)).not.toThrow();

    expect(snapshot(db)).toEqual(avant);
    expect([tableSql(db, 't_users'), tableSql(db, 't_user_roles')]).toEqual(sqlAvant);
    expect(backups(dbPath)).toHaveLength(1);
    expect(userVersion(db)).toBe(74);
  });

  it('filet V66 : base estampillée 74 mais t_user_roles encore à 9 rôles → réparée au démarrage', () => {
    const { db } = makeSeeded('filet');
    downgradeToV73(db, ['t_user_roles']);
    db.pragma('user_version = 74');
    expect(tableSql(db, 't_user_roles')).not.toContain(ROLE);
    const avant = snapshot(db);

    expect(() => schema.runMigrations(db)).not.toThrow();

    expect(tableSql(db, 't_user_roles')).toContain(`'${ROLE}'`);
    expect(snapshot(db)).toEqual(avant);
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
  });

  it('écart de clé étrangère PRÉEXISTANT (rôle orphelin) : conservé, la migration réussit', () => {
    const { db } = makeSeeded('orphelin');
    downgradeToV73(db);
    db.pragma('foreign_keys = OFF');
    db.prepare('INSERT INTO t_user_roles (id_user, role) VALUES (999999, ?)').run('OPERATEUR_SAISIE');
    db.pragma('foreign_keys = ON');
    const avant = snapshot(db);

    expect(() => schema.runMigrations(db)).not.toThrow();

    expect(userVersion(db)).toBe(74);
    expect(snapshot(db)).toEqual(avant);
    expect(db.prepare('SELECT COUNT(*) AS c FROM t_user_roles WHERE id_user = 999999').get()).toEqual({ c: 1 });
  });
});
