import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

/**
 * La branche standard de `updateCarte` (cartes:update / cmu:updateCarte) écrivait noms/prenoms
 * bruts : `removeAccents` ne servait qu'au calcul de cle_doublon. Une correction « KONÉ » gardait
 * l'accent en base puis au cloud, et la recherche téléphone (migration serveur 0027, qui
 * désaccentue la saisie) ne retrouvait plus la carte.
 *
 * Attendu : mêmes valeurs qu'à la création (sans accent, majuscules, bords rognés), apostrophes
 * typographiques ramenées à l'apostrophe droite, cle_doublon calculée sur ces valeurs.
 * Base SQLite jetable (migrations réelles), synchro réseau coupée, données fictives.
 */

process.env.GEST_IN_SITU_E2E_DISABLE_SYNC = '1';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gest-in-situ-test-update-noms-'));

vi.mock('electron', () => ({
  app: { getPath: () => tmpDir, isPackaged: false },
  net: { online: false, request: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] }
}));

interface CarteIdentite {
  noms: string;
  prenoms: string;
  rangement: string;
  cle_doublon: string;
  cle_doublon_flex: string;
}

describe('updateCarte — branche standard : noms/prenoms normalisés à l\'écriture', () => {
  let connection: typeof import('../src/main/database/connection');
  let queries: typeof import('../src/main/database/queries/cartes.queries');
  let db: import('better-sqlite3').Database;
  const SITE_ID = 951;
  const qualite = { role: 'OPERATEUR_QUALITE', site_id: SITE_ID, id_user: 7, login: 'qualite.test' };
  let seq = 0;

  const insertCarte = (noms = 'AVANT', prenoms = 'PRENOM', contact = '0700000000'): number => {
    seq += 1;
    return Number(db.prepare(`
      INSERT INTO t_cartes (site_id, noms, prenoms, date_de_naissance, lieu_de_naissance, contact, rangement, statut, sync_id, is_dirty, cle_doublon, cle_doublon_flex)
      VALUES (?, ?, ?, '1990-01-01', 'ABIDJAN', ?, 'R-1', 'EN STOCK', ?, 0, 'X', 'X')
    `).run(SITE_ID, noms, prenoms, contact, `sync-un-${seq}`).lastInsertRowid);
  };
  const carte = (id: number): CarteIdentite =>
    db.prepare('SELECT noms, prenoms, rangement, cle_doublon, cle_doublon_flex FROM t_cartes WHERE id_carte = ?').get(id) as CarteIdentite;

  beforeAll(async () => {
    connection = await import('../src/main/database/connection');
    queries = await import('../src/main/database/queries/cartes.queries');
    db = await connection.initDatabase();
    db.prepare(`INSERT INTO t_sites (id, nom, code, is_active, sync_id) VALUES (?, 'SITE_UN', 'SITE_UN', 1, 'site-un')`).run(SITE_ID);
  });

  afterAll(() => {
    connection?.closeDatabase();
    if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('accents, minuscules et espaces de bord : valeurs stockées et clés identiques à la création', () => {
    const id = insertCarte();

    queries.updateCarte(id, { noms: '  Koné ', prenoms: ' Éloïse françois ' }, qualite);

    const apres = carte(id);
    expect(apres.noms).toBe('KONE');
    expect(apres.prenoms).toBe('ELOISE FRANCOIS');
    expect(apres.cle_doublon).toBe('KONE|ELOISE FRANCOIS|1990-01-01|ABIDJAN|0700000000');
    expect(apres.cle_doublon_flex).toBe('KONE|ELOISE FRANCOIS|1990-01-01|0700000000');
  });

  it.each(['’', '‘', '´', '`', 'ʼ', '′'])(
    'apostrophe typographique %s ramenée à l\'apostrophe droite (base et clés)',
    (apostrophe) => {
      const contact = `05000000${String(seq).padStart(2, '0')}`;
      const id = insertCarte('AVANT', 'PRENOM', contact);

      queries.updateCarte(id, { noms: `N${apostrophe}Guessan`, prenoms: `M${apostrophe}Bé` }, qualite);

      const apres = carte(id);
      expect(apres.noms).toBe("N'GUESSAN");
      expect(apres.prenoms).toBe("M'BE");
      expect(apres.cle_doublon).toBe(`N'GUESSAN|M'BE|1990-01-01|ABIDJAN|${contact}`);
      expect(apres.cle_doublon_flex).toBe(`N'GUESSAN|M'BE|1990-01-01|${contact}`);
    }
  );

  it('le contrôle de doublon strict porte sur la valeur normalisée', () => {
    const existante = insertCarte('AVANT', 'DOUBLE', '0100000001');
    queries.updateCarte(existante, { noms: "N'DRI" }, qualite);
    const id = insertCarte('AUTRE', 'DOUBLE', '0100000001');

    expect(() => queries.updateCarte(id, { noms: 'N’Dri' }, qualite)).toThrow(/DOUBLON_STRICT/);
    expect(carte(id).noms).toBe('AUTRE');
  });

  it('modification d\'un autre champ seul : noms et prenoms stockés restent inchangés', () => {
    const id = insertCarte('Koné', 'N’Zi', '0100000002');

    queries.updateCarte(id, { rangement: 'R-9' }, qualite);

    const apres = carte(id);
    expect(apres.rangement).toBe('R-9');
    expect(apres.noms).toBe('Koné');
    expect(apres.prenoms).toBe('N’Zi');
    expect(apres.cle_doublon).toBe('X');
  });

  it('modification de prenoms seul : noms stocké reste inchangé', () => {
    const id = insertCarte('Koné', 'ANCIEN', '0100000003');

    queries.updateCarte(id, { prenoms: 'Aïcha' }, qualite);

    const apres = carte(id);
    expect(apres.prenoms).toBe('AICHA');
    expect(apres.noms).toBe('Koné');
  });
});
