import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

/**
 * Compte partagé AGENT_CONSULTATION_TERRAIN (téléphone, lecture seule) : règles côté poste.
 * Base SQLite TEMPORAIRE migrée par initDatabase() ; réseau/sync mockés (aucune écriture Supabase).
 * Le `caller` imite getSecureCurrentUser().
 */

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gest-in-situ-test-consultation-'));

vi.mock('electron', () => ({
  app: { getPath: () => tmpDir, isPackaged: false },
  net: { online: true, request: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] }
}));
vi.mock('../src/main/sync/outbox.service', () => ({
  enqueueOutbox: vi.fn(),
  scheduleOutboxProcessing: vi.fn(),
  cancelPendingInsert: vi.fn(() => true)
}));
vi.mock('../src/main/sync/network-monitor', () => ({
  networkMonitor: { getState: () => 'OFFLINE' }
}));
vi.mock('../src/main/sync/supabase-client', () => ({ getSupabaseClient: vi.fn() }));
vi.mock('../src/main/sync/presence.service', () => ({ recordPresenceLogin: vi.fn() }));
vi.mock('../src/main/utils/audit', () => ({ logAudit: vi.fn() }));

const ROLE = 'AGENT_CONSULTATION_TERRAIN';
const EXISTS = 'Un compte consultation terrain existe déjà pour ce site';

describe('Compte consultation terrain', () => {
  let connection: typeof import('../src/main/database/connection');
  let uq: typeof import('../src/main/database/queries/users.queries');
  let helper: typeof import('../src/main/sync/users-sync.helper');
  let auth: typeof import('../src/main/auth/local-auth');
  let outbox: typeof import('../src/main/sync/outbox.service');
  let presence: typeof import('../src/main/sync/presence.service');
  let db: import('better-sqlite3').Database;

  const SITE_A = 821;
  const SITE_B = 822;
  let centreA: number;

  type Row = { id_user: number; login: string; password_hash: string; role: string; site_id: number; centre_id: number | null; statut_actif: number; last_login: string | null };
  const row = (login: string) => db.prepare('SELECT * FROM t_users WHERE login = ?').get(login) as Row;
  const count = () => (db.prepare('SELECT COUNT(*) AS n FROM t_users').get() as { n: number }).n;
  const rolesOf = (id: number) => (db.prepare('SELECT role FROM t_user_roles WHERE id_user = ?').all(id) as { role: string }[]).map(r => r.role);

  function mk(login: string, role: string, site: number, opts: { active?: number; centre?: number | null } = {}): Row {
    db.prepare(`INSERT INTO t_users (login, password_hash, role, nom_user, prenom_user, statut_actif, site_id, centre_id, sync_id, is_dirty)
                VALUES (?, ?, ?, 'Nom', 'Prenom', ?, ?, ?, ?, 0)`)
      .run(login, auth.hashPassword('secret123'), role, opts.active ?? 1, site, opts.centre ?? null, `sync-${login}`);
    const r = row(login);
    db.prepare('INSERT INTO t_user_roles (id_user, role) VALUES (?, ?)').run(r.id_user, role);
    return r;
  }
  const caller = (u: Row) => ({ id_user: u.id_user, role: u.role, site_id: u.site_id, centre_id: u.centre_id ?? undefined, login: u.login });
  const create = (login: string, by: Row, extra: Record<string, unknown> = {}) =>
    uq.createUser({ login, password: 'secret123', role: ROLE, roles: [ROLE], ...extra }, caller(by));
  const lastUserPayload = () => {
    const calls = vi.mocked(outbox.enqueueOutbox).mock.calls.filter(c => c[1] === 't_users');
    return calls[calls.length - 1][3];
  };

  beforeAll(async () => {
    connection = await import('../src/main/database/connection');
    uq = await import('../src/main/database/queries/users.queries');
    helper = await import('../src/main/sync/users-sync.helper');
    auth = await import('../src/main/auth/local-auth');
    outbox = await import('../src/main/sync/outbox.service');
    presence = await import('../src/main/sync/presence.service');
    db = await connection.initDatabase();
    db.prepare(`INSERT INTO t_sites (id, nom, code, is_active, is_permanent, sync_id) VALUES (?, 'SITE_A', 'CONS_A', 1, 1, 'site-sync-821')`).run(SITE_A);
    db.prepare(`INSERT INTO t_sites (id, nom, code, is_active, is_permanent, sync_id) VALUES (?, 'SITE_B', 'CONS_B', 1, 1, 'site-sync-822')`).run(SITE_B);
    centreA = Number(db.prepare(`INSERT INTO t_centres (site_id, nom, numero, sync_id) VALUES (?, 'CA', 1, 'centre-sync-821')`).run(SITE_A).lastInsertRowid);
  });

  afterAll(() => {
    connection.closeDatabase();
    if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    db.prepare('DELETE FROM t_logs').run();
    db.prepare('DELETE FROM t_user_roles').run();
    db.prepare('DELETE FROM t_users').run();
    vi.clearAllMocks();
  });

  describe('createUser', () => {
    it('ADMINISTRATEUR_SITE : crée sur son site, sans centre, même si un centre et un autre site sont envoyés', () => {
      const adm = mk('adm', 'ADMINISTRATEUR_SITE', SITE_A);
      create('tel', adm, { site_id: SITE_B, centre_id: centreA });
      expect(row('tel')).toMatchObject({ role: ROLE, site_id: SITE_A, centre_id: null, statut_actif: 1 });
      expect(rolesOf(row('tel').id_user)).toEqual([ROLE]);
      expect(lastUserPayload()).toMatchObject({ role: ROLE, site_id: SITE_A, centre_id: null });
    });

    it('SUPER ADMIN : crée sur le site choisi ; un site est obligatoire', () => {
      const sa = mk('sa', 'SUPER ADMIN', SITE_A);
      expect(() => create('tel0', sa, { centre_id: centreA })).toThrow('Un site existant est obligatoire');
      create('tel', sa, { site_id: SITE_B });
      expect(row('tel')).toMatchObject({ role: ROLE, site_id: SITE_B, centre_id: null });
    });

    it('ADMIN_CENTRE : refusé', () => {
      const ac = mk('ac', 'ADMIN_CENTRE', SITE_A, { centre: centreA });
      const n = count();
      expect(() => create('tel', ac)).toThrow('Accès non autorisé');
      expect(count()).toBe(n);
    });

    it.each([
      [{ role: ROLE, roles: [ROLE, 'OPERATEUR_SAISIE'] }],
      [{ role: 'OPERATEUR_SAISIE', roles: ['OPERATEUR_SAISIE', ROLE] }]
    ])('rôle exclusif : %j refusé', (roles) => {
      const adm = mk('adm', 'ADMINISTRATEUR_SITE', SITE_A);
      const n = count();
      expect(() => create('tel', adm, roles)).toThrow('exclusif');
      expect(count()).toBe(n);
    });

    it('un seul compte actif par site ; autre site ou ancien compte désactivé acceptés', () => {
      const adm = mk('adm', 'ADMINISTRATEUR_SITE', SITE_A);
      const sa = mk('sa', 'SUPER ADMIN', SITE_A);
      create('tel1', adm);
      expect(() => create('tel2', adm)).toThrow(EXISTS);
      create('telB', sa, { site_id: SITE_B });
      uq.deleteUser(row('tel1').id_user, caller(adm));
      create('tel2', adm);
      expect(row('tel2').statut_actif).toBe(1);
    });
  });

  describe('updateUser', () => {
    it('conversion vers ou depuis le rôle, ajout de rôle ou de centre : refusés', () => {
      const sa = mk('sa', 'SUPER ADMIN', SITE_A);
      const op = mk('op', 'OPERATEUR_SAISIE', SITE_A, { centre: centreA });
      const tel = mk('tel', ROLE, SITE_A);
      expect(() => uq.updateUser(op.id_user, { role: ROLE, roles: [ROLE] }, caller(sa))).toThrow('converti');
      expect(() => uq.updateUser(op.id_user, { role: ROLE }, caller(sa))).toThrow('converti');
      expect(() => uq.updateUser(tel.id_user, { role: 'OPERATEUR_SAISIE', roles: ['OPERATEUR_SAISIE'] }, caller(sa))).toThrow('converti');
      expect(() => uq.updateUser(tel.id_user, { roles: [ROLE, 'OPERATEUR_SAISIE'] }, caller(sa))).toThrow('exclusif');
      expect(() => uq.updateUser(tel.id_user, { centre_id: centreA }, caller(sa))).toThrow('aucun centre');
      expect(row('tel')).toMatchObject({ role: ROLE, centre_id: null });
      expect(row('op').role).toBe('OPERATEUR_SAISIE');
    });

    it('formulaire d\'édition inchangé (rôle seul, centre null) accepté', () => {
      const adm = mk('adm', 'ADMINISTRATEUR_SITE', SITE_A);
      const tel = mk('tel', ROLE, SITE_A);
      uq.updateUser(tel.id_user, { login: 'tel', role: ROLE, roles: [ROLE], nom_user: 'TERRAIN', centre_id: null }, caller(adm));
      expect(row('tel')).toMatchObject({ role: ROLE, centre_id: null, site_id: SITE_A });
    });

    it('réactivation refusée tant qu\'un autre compte est actif sur le site', () => {
      const adm = mk('adm', 'ADMINISTRATEUR_SITE', SITE_A);
      const old = mk('old', ROLE, SITE_A, { active: 0 });
      mk('tel', ROLE, SITE_A);
      expect(() => uq.updateUser(old.id_user, { statut_actif: 1 }, caller(adm))).toThrow(EXISTS);
      expect(row('old').statut_actif).toBe(0);
      uq.updateUser(row('tel').id_user, { statut_actif: 0 }, caller(adm));
      uq.updateUser(old.id_user, { statut_actif: 1 }, caller(adm));
      expect(row('old').statut_actif).toBe(1);
    });

    it('changement de site (SUPER ADMIN) refusé vers un site déjà pourvu', () => {
      const sa = mk('sa', 'SUPER ADMIN', SITE_A);
      const a = mk('telA', ROLE, SITE_A);
      mk('telB', ROLE, SITE_B);
      expect(() => uq.updateUser(a.id_user, { site_id: SITE_B }, caller(sa))).toThrow(EXISTS);
      expect(row('telA').site_id).toBe(SITE_A);
    });
  });

  describe('mot de passe', () => {
    it('modification autonome refusée', () => {
      const tel = mk('tel', ROLE, SITE_A);
      expect(() => uq.updateSelfProfile(tel.id_user, { password: 'nouveau123' })).toThrow('désactivée');
      expect(row('tel').password_hash).toBe(tel.password_hash);
    });

    it('ADMIN_CENTRE, autre rôle actif et ADMINISTRATEUR_SITE d\'un autre site : refusés', () => {
      const ac = mk('ac', 'ADMIN_CENTRE', SITE_A, { centre: centreA });
      const admB = mk('admB', 'ADMINISTRATEUR_SITE', SITE_B);
      const op = mk('op', 'OPERATEUR_SAISIE', SITE_A);
      const tel = mk('tel', ROLE, SITE_A);
      for (const who of [ac, admB, op]) {
        expect(() => uq.resetAgentPassword(tel.id_user, caller(who))).toThrow('Accès non autorisé');
        expect(() => uq.updateUser(tel.id_user, { password: 'nouveau123' }, caller(who))).toThrow('Accès non autorisé');
      }
      expect(row('tel').password_hash).toBe(tel.password_hash);
    });

    it.each([['ADMINISTRATEUR_SITE'], ['SUPER ADMIN']])('%s : réinitialisation acceptée, site_id présent dans le payload cloud', (role) => {
      const who = mk('who', role, SITE_A);
      const tel = mk('tel', ROLE, SITE_A);
      expect(uq.resetAgentPassword(tel.id_user, caller(who)).success).toBe(true);
      expect(row('tel').password_hash).not.toBe(tel.password_hash);
      expect(lastUserPayload()).toMatchObject({ role: ROLE, site_id: SITE_A, centre_id: null });
    });

    it('désactivation : site_id dans le payload du compte consultation, payload des autres rôles inchangé', () => {
      const adm = mk('adm', 'ADMINISTRATEUR_SITE', SITE_A);
      const tel = mk('tel', ROLE, SITE_A);
      const op = mk('op', 'OPERATEUR_SAISIE', SITE_A);
      uq.deleteUser(tel.id_user, caller(adm));
      expect(lastUserPayload()).toMatchObject({ statut_actif: 0, site_id: SITE_A, centre_id: null });
      uq.deleteUser(op.id_user, caller(adm));
      expect(lastUserPayload()).not.toHaveProperty('site_id');
    });
  });

  describe('authenticateUser', () => {
    it('refuse le compte consultation sans écrire last_login, présence ni journal', async () => {
      mk('tel', ROLE, SITE_A);
      await expect(uq.authenticateUser('tel', 'secret123')).rejects.toThrow('COMPTE_TELEPHONE_UNIQUEMENT');
      expect(row('tel').last_login).toBeNull();
      expect(presence.recordPresenceLogin).not.toHaveBeenCalled();
      expect((db.prepare('SELECT COUNT(*) AS n FROM t_logs').get() as { n: number }).n).toBe(0);
    });

    it('mauvais mot de passe : refus ordinaire (null), le type de compte n\'est pas révélé', async () => {
      mk('tel', ROLE, SITE_A);
      await expect(uq.authenticateUser('tel', 'faux')).resolves.toBeNull();
    });

    it.each([
      'SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE', 'OPERATEUR_VERIFICATION', 'OPERATEUR_SAISIE',
      'OPERATEUR_LOGISTIQUE', 'OPERATEUR_QUALITE', 'OPERATEUR_INVENTAIRE', 'OPERATEUR_APUREMENT'
    ])('%s se connecte comme avant', async (role) => {
      mk('u', role, SITE_A);
      const user = await uq.authenticateUser('u', 'secret123');
      expect(user).toMatchObject({ login: 'u', role });
      expect(user.sessionToken).toBeTruthy();
      expect(row('u').last_login).not.toBeNull();
    });
  });

  it('upsertCloudUser accepte le rôle et ses lignes t_user_roles', () => {
    const res = helper.upsertCloudUser(db, {
      login: 'cloudtel', password_hash: 'HASH', role: ROLE, site_id: SITE_A, centre_id: null,
      statut_actif: 1, sync_id: 'sync-cloudtel', roles: [ROLE]
    });
    expect(res.action).toBe('inserted');
    expect(row('cloudtel')).toMatchObject({ role: ROLE, site_id: SITE_A, centre_id: null });
    expect(rolesOf(row('cloudtel').id_user)).toEqual([ROLE]);
  });
});
