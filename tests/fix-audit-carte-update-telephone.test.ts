import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

/**
 * Handler réel cartes:update sur une base SQLite TEMPORAIRE : le journal CARTE_MODIFICATION ne
 * doit contenir aucun numéro de téléphone en clair. updateCarte() ajoute à `data` les clés
 * anti-doublon (qui contiennent le contact) avant que le handler ne copie `data` pour le journal.
 * Modules réseau/sync mockés : aucune écriture Supabase, aucun accès à la vraie base.
 */

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gest-in-situ-test-audit-carte-tel-'));

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn() },
  dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })), showSaveDialog: vi.fn() },
  app: { getPath: () => tmpDir, isPackaged: false, relaunch: vi.fn(), exit: vi.fn() },
  net: { online: false, request: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  shell: { openPath: vi.fn(), showItemInFolder: vi.fn() }
}));
vi.mock('../src/main/auth/session-heartbeat', () => ({
  startSessionHeartbeat: vi.fn(),
  stopSessionHeartbeat: vi.fn(),
  getCurrentUserLogin: vi.fn(() => null),
  getSecureCurrentUser: vi.fn(() => null),
  setActiveRole: vi.fn(),
  getCurrentGrantedRoles: vi.fn(() => []),
  refreshSecureCurrentUser: vi.fn(),
  resolveCurrentSessionLogin: vi.fn(() => null)
}));
vi.mock('../src/main/sync/presence.service', () => ({
  recordPresenceLogin: vi.fn(),
  recordPresenceLogout: vi.fn(),
  heartbeatPresence: vi.fn()
}));
vi.mock('../src/main/sync/supabase-client', () => ({ getSupabaseClient: vi.fn(() => null) }));
vi.mock('../src/main/sync/network-monitor', () => ({
  networkMonitor: { getState: () => 'OFFLINE', on: vi.fn(), start: vi.fn(), stop: vi.fn() }
}));
vi.mock('../src/main/sync/outbox.service', () => ({
  enqueueOutbox: vi.fn(),
  scheduleOutboxProcessing: vi.fn(),
  cancelPendingInsert: vi.fn(() => true)
}));
vi.mock('../src/main/utils/audit', () => ({ logAudit: vi.fn(), CRUD_SYNC_WHITELIST: new Set<string>() }));

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;

const SITE_ID = 961;
// Numéros fictifs.
const CONTACT = '0701020304';
const NUM_RETIRANT = '0505060708';

describe('cartes:update — aucun téléphone en clair dans le journal d\'audit', () => {
  let connection: typeof import('../src/main/database/connection');
  let detail: string;

  beforeAll(async () => {
    connection = await import('../src/main/database/connection');
    const handlersModule = await import('../src/main/ipc/handlers');
    const db = await connection.initDatabase();
    db.prepare(`INSERT INTO t_sites (id, nom, code, is_active, sync_id) VALUES (?, 'SITE_TEL', 'SITE_TEL', 1, 'site-tel')`).run(SITE_ID);
    const idUser = Number(db.prepare(`
      INSERT INTO t_users (login, password_hash, role, nom_user, prenom_user, statut_actif, site_id, sync_id, is_dirty)
      VALUES ('sa.tel', 'HASH', 'SUPER ADMIN', 'Nom', 'Prenom', 1, ?, 'sync-sa-tel', 0)
    `).run(SITE_ID).lastInsertRowid);
    db.prepare('INSERT INTO t_user_roles (id_user, role) VALUES (?, ?)').run(idUser, 'SUPER ADMIN');
    const idCarte = Number(db.prepare(`
      INSERT INTO t_cartes (site_id, noms, prenoms, date_de_naissance, lieu_de_naissance, statut, sync_id, is_dirty)
      VALUES (?, 'AVANT', 'PRENOM', '1990-01-01', 'ABIDJAN', 'EN STOCK', 'sync-carte-tel', 0)
    `).run(SITE_ID).lastInsertRowid);

    const { ipcMain } = await import('electron');
    const hb = await import('../src/main/auth/session-heartbeat');
    vi.mocked(hb.getSecureCurrentUser).mockReturnValue({ id_user: idUser, role: 'SUPER ADMIN', login: 'sa.tel' } as never);
    const audit = await import('../src/main/utils/audit');
    handlersModule.registerIpcHandlers({ webContents: { send: vi.fn() } } as never);
    const update = vi.mocked(ipcMain.handle).mock.calls.find(([c]) => c === 'cartes:update')![1] as Handler;

    await update({}, idCarte, { contact: CONTACT, num_retirant: NUM_RETIRANT });
    detail = vi.mocked(audit.logAudit).mock.calls.find(([, action]) => action === 'CARTE_MODIFICATION')![2] as string;
  }, 60000); // import de handlers.ts + migrations complètes : plus long que le délai par défaut

  afterAll(() => {
    connection?.closeDatabase();
    if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('ni le contact ni le numéro du retirant n\'apparaissent en clair', () => {
    expect(detail).not.toContain(CONTACT);
    expect(detail).not.toContain(NUM_RETIRANT);
  });

  it('le journal garde les 4 derniers chiffres et la liste des champs modifiés', () => {
    const entree = JSON.parse(detail);
    expect(entree.champs_data.contact).toBe('******0304');
    expect(entree.champs_data.num_retirant).toBe('******0708');
    expect(entree.champs_modifies).toEqual(expect.arrayContaining(['contact', 'num_retirant']));
  });
});
