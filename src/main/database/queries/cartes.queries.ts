import { getDatabase } from '../connection';
import { v4 as uuidv4 } from 'uuid';
import { enqueueOutbox, scheduleOutboxProcessing, cancelPendingInsert } from '../../sync/outbox.service';
import { networkMonitor } from '../../sync/network-monitor';
import { mapCardPayload } from '../../sync/payload-mapper';
import { insertAuditLog } from './audit.queries';
import { getCentresWithPrefixes } from './hierarchy.queries';
import { QualityFilters } from '../../../shared/types/quality.types';
import log from 'electron-log';
import { isValidDateStrict } from '../../../shared/utils/validators';
import { normalizeDate } from '../../../shared/utils/date';
import { installCanonicalFtsTriggers } from '../schema';

/**
 * Enfile automatiquement une carte tout juste corrigée (Qualité) vers t_outbox pour une
 * synchronisation cloud immédiate, à condition qu'elle n'ait plus de doublon (strict ou
 * probable) non résolu. Les données manquantes ne bloquent PAS l'enfilage (règle métier
 * déjà validée pour le bouton "Envoyer les corrections") ; une date encore invalide ou une
 * identité totalement vide fait échouer mapCardPayload, ce qui est volontaire : la carte
 * reste is_dirty=1 et sera reprise plus tard par l'envoi manuel groupé.
 */
function autoEnqueueCorrection(id_carte: number): void {
  try {
    const db = getDatabase()!;
    const card = db.prepare('SELECT * FROM t_cartes WHERE id_carte = ?').get(id_carte) as any;
    if (!card || !card.sync_id || !card.site_id) return;

    if (card.cle_doublon && card.cle_doublon !== '' && card.cle_doublon !== '||||') {
      const strictDup = db.prepare(`
        SELECT COUNT(*) as c FROM t_cartes WHERE site_id = ? AND cle_doublon = ?
      `).get(card.site_id, card.cle_doublon) as { c: number };
      if (strictDup.c > 1) return;
    }

    const probableDup = db.prepare(`
      SELECT COUNT(DISTINCT cle_doublon) as c FROM t_cartes
      WHERE site_id = ? AND noms = ? AND prenoms = ? AND date_de_naissance = ?
    `).get(card.site_id, card.noms, card.prenoms, card.date_de_naissance) as { c: number };
    if (probableDup.c > 1) return;

    // Validation uniquement (voir commentaire ci-dessus) : le résultat mappé
    // n'est PAS ce qui est enfilé — outbox.service.ts applique déjà
    // mapCardPayload() lui-même au moment de l'envoi. L'enfiler une seconde
    // fois ici casserait la validation ("site_id manquant") car le payload
    // mappé porte id_site/id_centre, pas site_id/centre_id (double-mapping,
    // bug confirmé).
    mapCardPayload(card);
    enqueueOutbox(card.sync_id, 't_cartes', 'UPDATE', card);
    if (networkMonitor.getState() === 'ONLINE') {
      // forceCards=true : ce helper ne traite QUE des corrections unitaires (jamais un
      // import massif — le worker d'import a son propre chemin d'écriture direct, distinct
      // de autoEnqueueCorrection), donc l'envoi immédiat doit être forcé indépendamment du
      // toggle "Envoi Automatique" du compte, qui ne doit protéger que les imports massifs.
      scheduleOutboxProcessing(true);
    }
  } catch (e: any) {
    log.warn(`[AutoSync] Carte ${id_carte} non enfilée automatiquement après correction : ${e.message || e}`);
  }
}

/**
 * Résout le centre_id attendu à partir d'un texte de rangement, par préfixe le plus long
 * (`t_centres.prefixe_rangement`, longest-prefix-first — même règle que corrigerCentreCarte()
 * ci-dessous). Retourne null si le rangement est vide/NON CLASSE ou si aucun préfixe ne matche
 * (repli à la charge de l'appelant, jamais deviné ici).
 *
 * Portée strictement limitée aux points d'écriture normale du rangement (updateRangementEtFiche,
 * updateCarteRangementAndStatusRapid, updateQuickFields) + delivrerCarte(). Ne remplace PAS et ne
 * fusionne PAS avec getCartesMalCentrees()/corrigerCentreCarte() ni resolveRouting()
 * (workers/import-worker.js) ni la version schema.ts V50, qui restent des implémentations isolées
 * par décision produit antérieure (cf. commentaire cartes.queries.ts:981-985 ci-dessous).
 */
function resolveCentreIdFromPrefix(rangement: string, siteId: number): number | null {
  const raw = (rangement || '').trim().toUpperCase();
  if (!raw || raw === 'NON CLASSE') return null;

  const centres = getCentresWithPrefixes(siteId) as any[];
  const routingIndex: { centre_id: number; prefix: string }[] = [];
  centres.forEach((c: any) => {
    if (c.prefixe_rangement && String(c.prefixe_rangement).trim()) {
      String(c.prefixe_rangement).split(',').forEach((p: string) => {
        const cleanP = p.toUpperCase().trim();
        if (cleanP) routingIndex.push({ centre_id: c.id, prefix: cleanP });
      });
    }
  });
  routingIndex.sort((a, b) => b.prefix.length - a.prefix.length); // longest-prefix-first, même règle que corrigerCentreCarte()

  for (const r of routingIndex) {
    if (raw.startsWith(r.prefix)) return r.centre_id;
  }
  return null;
}

/** Reset nucléaire de l'index FTS5 : DROP + CREATE + REBUILD pour réparer une corruption profonde */
export function nuclearResetFts5(): void {
  setImmediate(() => {
    const db = getDatabase();
    if (!db) return;
    try {
      log.warn('[FTS5] Début du reset nucléaire (DROP + CREATE + REBUILD)...');
      // 1. Supprimer les 3 triggers FTS5 liés à t_cartes
      db.exec('DROP TRIGGER IF EXISTS trg_cartes_au;');
      db.exec('DROP TRIGGER IF EXISTS trg_cartes_ai;');
      db.exec('DROP TRIGGER IF EXISTS trg_cartes_ad;');
      // 2. Supprimer la table virtuelle FTS5 (et toutes ses shadow tables)
      db.exec('DROP TABLE IF EXISTS t_cartes_fts;');
      // 3. Recréer la table FTS5 proprement
      db.exec(`CREATE VIRTUAL TABLE t_cartes_fts USING fts5(
        noms, prenoms, num_secu, contact, lieu_de_naissance, rangement,
        content='t_cartes', content_rowid='id_carte'
      );`);
      // 4. Repeupler depuis t_cartes (content table)
      db.exec("INSERT INTO t_cartes_fts(t_cartes_fts) VALUES('rebuild');");
      // 5. Recréer les triggers — définitions canoniques V71 (commande 'delete' avec les anciennes
      // valeurs). Les anciennes définitions locales (DELETE direct) réintroduisaient la dérive
      // de l'index FTS5 à contenu externe à chaque reset (P0-D, audit du 27/09/2026).
      installCanonicalFtsTriggers(db);
      log.info('[FTS5] Reset nucléaire terminé avec succès. Recherche plein texte restaurée.');
    } catch (resetErr) {
      log.error('[FTS5] Échec du reset nucléaire FTS5 :', resetErr);
    }
  });
}

function removeAccents(str: string): string {
  if (!str) return '';
  return str
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .trim();
}

function normalizeContact(contactStr: string): string {
  if (!contactStr) return '';
  let cleaned = contactStr.replace(/\D/g, '');
  if (cleaned.startsWith('225') && cleaned.length > 10) {
    cleaned = cleaned.substring(3);
  }
  if (cleaned.length > 10) {
    cleaned = cleaned.substring(cleaned.length - 10);
  }
  return cleaned;
}

// Cache pour optimiser la pagination (les requêtes COUNT(*) peuvent être lourdes sur de grandes tables)
const paginationCountCache = new Map<string, { count: number; timestamp: number }>();
const COUNT_CACHE_TTL = 10000; // 10 secondes

function getCachedCount(db: any, query: string, params: any): number {
  const cacheKey = query + JSON.stringify(params);
  const now = Date.now();
  const cached = paginationCountCache.get(cacheKey);
  
  if (cached && (now - cached.timestamp < COUNT_CACHE_TTL)) {
    return cached.count;
  }
  
  const result = (Array.isArray(params) 
    ? db.prepare(query).get(...params) 
    : db.prepare(query).get(params)) as { count: number };
  
  // Nettoyage basique pour éviter une fuite de mémoire (limite empirique à 500 requêtes en cache)
  if (paginationCountCache.size > 500) {
    paginationCountCache.clear();
  }
  
  paginationCountCache.set(cacheKey, { count: result.count, timestamp: now });
  return result.count;
}

export function getCartesPage(offset: number, limit: number, filters?: Record<string, string>) {
  const db = getDatabase()!;
  let where = 'WHERE is_dirty != -1';
  const params: any = {};

  if (filters?.statut) { where += ' AND statut = @statut'; params.statut = filters.statut; }
  if (filters?.site_id) { where += ' AND site_id = @site_id'; params.site_id = Number(filters.site_id); }
  if (filters?.centre_id) { where += ' AND centre_id = @centre_id'; params.centre_id = Number(filters.centre_id); }
  if (filters?.rangement) { where += " AND rangement LIKE @rangement"; params.rangement = `%${filters.rangement}%`; }
  if (filters?.statut_physique) { where += ' AND statut_physique = @statut_physique'; params.statut_physique = filters.statut_physique; }
  if (filters?.created_by) { where += ' AND created_by = @created_by'; params.created_by = Number(filters.created_by); }
  if (filters?.agent_saisie) { where += ' AND agent_saisie = @agent_saisie'; params.agent_saisie = filters.agent_saisie; }
  
  if (filters?.q || filters?.search) {
    const q = filters.q || filters.search;
    where += " AND (noms LIKE @q OR prenoms LIKE @q OR (noms || ' ' || prenoms) LIKE @q OR (prenoms || ' ' || noms) LIKE @q OR num_secu LIKE @q OR contact LIKE @q OR lieu_de_naissance LIKE @q OR rangement LIKE @q)";
    params.q = `%${q}%`;
  }

  const countQuery = `SELECT COUNT(*) as count FROM t_cartes ${where}`;
  const totalCount = getCachedCount(db, countQuery, params);
  const rows = db.prepare(`SELECT * FROM t_cartes ${where} ORDER BY id_carte DESC LIMIT @limit OFFSET @offset`)
    .all({ ...params, limit, offset });

  return { rows, total: totalCount, offset, limit };
}

export function searchCartesFTS(query: string, limit = 100, filters?: Record<string, string>) {
  const db = getDatabase()!;
  
  const params: Record<string, any> = { limit };
  let hasFilters = false;
  let filtersSql = ' AND t_cartes.is_dirty != -1';

  if (filters?.date_de_naissance) {
    filtersSql += ' AND t_cartes.date_de_naissance = @date_de_naissance';
    params.date_de_naissance = normalizeDate(filters.date_de_naissance);
    hasFilters = true;
  }
  if (filters?.lieu_de_naissance) {
    filtersSql += ' AND t_cartes.lieu_de_naissance LIKE @lieu_de_naissance';
    params.lieu_de_naissance = `%${filters.lieu_de_naissance}%`;
    hasFilters = true;
  }
  if (filters?.contact) {
    filtersSql += ' AND t_cartes.contact LIKE @contact';
    let finalContactParam = filters.contact;
    if (finalContactParam) {
      if (!finalContactParam.startsWith('%')) {
        finalContactParam = `%${finalContactParam}%`;
      }
    }
    params.contact = finalContactParam;
    hasFilters = true;
  }
  if (filters?.site_id) {
    filtersSql += ' AND t_cartes.site_id = @site_id';
    params.site_id = Number(filters.site_id);
    hasFilters = true;
  }

  // Sécurité (cloisonnement §3, P0-5) : filtre centre_id — additif, ignoré par tous les appels
  // existants qui ne le fournissent pas (cmu:searchCarte notamment), n'altère donc aucun
  // comportement en place. Ajouté pour permettre à cartes:search de restreindre les résultats
  // au centre réel de la session ADMIN_CENTRE (fuite PII confirmée : téléphone/num CMU d'un
  // bénéficiaire d'un autre centre remontés en recherche normale sans ce filtre).
  if (filters?.centre_id) {
    filtersSql += ' AND t_cartes.centre_id = @centre_id';
    params.centre_id = Number(filters.centre_id);
    hasFilters = true;
  }

  if (filters?.exclude_delivered === 'true') {
    filtersSql += " AND t_cartes.statut = 'EN STOCK'";
    hasFilters = true;
  }

  if (!query.trim()) {
    let nonFtsQuery = `SELECT t_cartes.*, t_sites.nom as site_nom, t_centres.nom as centre_nom FROM t_cartes LEFT JOIN t_sites ON t_cartes.site_id = t_sites.id LEFT JOIN t_centres ON t_cartes.centre_id = t_centres.id WHERE t_cartes.is_dirty != -1`;
    if (filters?.date_de_naissance) nonFtsQuery += ' AND t_cartes.date_de_naissance = @date_de_naissance';
    if (filters?.lieu_de_naissance) nonFtsQuery += ' AND t_cartes.lieu_de_naissance LIKE @lieu_de_naissance';
    if (filters?.contact) nonFtsQuery += ' AND t_cartes.contact LIKE @contact';
    if (filters?.site_id) nonFtsQuery += ' AND t_cartes.site_id = @site_id';
    if (filters?.centre_id) nonFtsQuery += ' AND t_cartes.centre_id = @centre_id';
    if (filters?.exclude_delivered === 'true') nonFtsQuery += " AND t_cartes.statut = 'EN STOCK'";
    nonFtsQuery += ' ORDER BY t_cartes.id_carte DESC LIMIT @limit';
    
    return db.prepare(nonFtsQuery).all(params);
  }

  const ftsQuery = query.split(/\s+/).map(w => `"${w}"*`).join(' ');
  params.query = ftsQuery;
  
  return db.prepare(`
    SELECT t_cartes.*, t_sites.nom as site_nom, t_centres.nom as centre_nom FROM t_cartes_fts
    JOIN t_cartes ON t_cartes_fts.rowid = t_cartes.id_carte
    LEFT JOIN t_sites ON t_cartes.site_id = t_sites.id
    LEFT JOIN t_centres ON t_cartes.centre_id = t_centres.id
    WHERE t_cartes_fts MATCH @query
    ${filtersSql}
    ORDER BY rank
    LIMIT @limit
  `).all(params);
}

export function getCarteById(id: number, currentUser?: { role: string; site_id?: number }) {
  const db = getDatabase()!;
  if (currentUser && currentUser.role !== 'SUPER ADMIN') {
    const row = db.prepare('SELECT * FROM t_cartes WHERE id_carte = ? AND site_id = ? AND is_dirty != -1').get(id, currentUser.site_id);
    if (!row) throw new Error("Accès non autorisé aux données de ce site");
    return row;
  }
  return db.prepare('SELECT * FROM t_cartes WHERE id_carte = ? AND is_dirty != -1').get(id);
}



export function createCarte(data: Record<string, unknown>, siteIdToUse: number) {
  const db = getDatabase()!;
  const now = new Date().toISOString();
  const syncId = uuidv4();
  
  const noms = removeAccents(data.noms as string || '');
  const prenoms = removeAccents(data.prenoms as string || '');
  const ddn = data.date_de_naissance as string || '';
  const lieuN = removeAccents(data.lieu_de_naissance as string || '');
  const contact = normalizeContact(data.contact as string || '');

  // Règle métier brouillon (cf. SaisiePage.tsx handleSave) : en mode BROUILLON, aucun champ
  // n'est obligatoire (seul un nom/prénom/CMU minimal est requis côté renderer). La validation
  // stricte de la date ne doit donc s'appliquer qu'en mode final (statut !== 'BROUILLON') ;
  // elle sera de toute façon réappliquée à la publication du brouillon.
  if (data.statut !== 'BROUILLON' && !isValidDateStrict(ddn)) {
    throw new Error("Date de naissance invalide. Format attendu : AAAA-MM-JJ (ex : 1990-12-31).");
  }

  const dateDelivrance = data.date_delivrance as string || '';
  if (dateDelivrance && !isValidDateStrict(dateDelivrance)) {
    throw new Error("Date de délivrance invalide. Format attendu : AAAA-MM-JJ.");
  }

  const cleDbl = `${noms}|${prenoms}|${ddn}|${lieuN}|${contact}`;
  const cleFlex = `${noms}|${prenoms}|${ddn}|${contact}`;

  // Vérification stricte de doublon avant insertion
  const existingStrict = db.prepare(`
    SELECT id_carte, noms, prenoms FROM t_cartes 
    WHERE cle_doublon = ? AND is_dirty != -1
  `).get(cleDbl) as { id_carte: number; noms: string; prenoms: string } | undefined;

  if (existingStrict) {
    throw new Error(
      `DOUBLON_STRICT: La carte de ${existingStrict.noms} ${existingStrict.prenoms} ` +
      `(ID: ${existingStrict.id_carte}) existe déjà dans la base locale.`
    );
  }

  const stmt = db.prepare(`
    INSERT INTO t_cartes (noms, prenoms, date_de_naissance, lieu_de_naissance, num_secu,
      lieu_enrolement, contact, rangement, statut, agent_saisie, centre_id, poste_id,
      cle_doublon, cle_doublon_flex, sync_id, site_id, created_at, updated_at, action_at, is_dirty, created_by)
    VALUES (@noms, @prenoms, @date_de_naissance, @lieu_de_naissance, @num_secu,
      @lieu_enrolement, @contact, @rangement, @statut, @agent_saisie, @centre_id, @poste_id,
      @cle_doublon, @cle_doublon_flex, @sync_id, @site_id, @created_at, @updated_at, @action_at, 1, @created_by)
  `);

  const result = stmt.run({
    noms,
    prenoms,
    date_de_naissance: ddn || null,
    lieu_de_naissance: lieuN,
    num_secu: data.num_secu || null,
    lieu_enrolement: removeAccents(data.lieu_enrolement as string || ''),
    contact,
    rangement: removeAccents(data.rangement as string || ''),
    statut: data.statut || 'EN STOCK',
    agent_saisie: data.agent_saisie || 'SYSTEM',
    centre_id: data.centre_id || null,
    poste_id: data.poste_id || null,
    cle_doublon: cleDbl,
    cle_doublon_flex: cleFlex,
    sync_id: syncId,
    site_id: siteIdToUse,
    created_at: now,
    updated_at: now,
    action_at: now,
    created_by: data.created_by || null
  });

  // Envoi automatique des saisies finales (décision utilisateur, audit 2026-10-26 point 11 :
  // « envoyée automatiquement, comme les corrections »). L'INSERT ci-dessus a posé is_dirty = 1 ;
  // autoEnqueueCorrection() (déclaré en tête de fichier, hoisté, non transactionnel, ne lève
  // jamais : toute erreur est journalisée en warn) réutilise la logique existante : il retient
  // les doublons stricts/probables, valide via mapCardPayload, puis enqueueOutbox +
  // scheduleOutboxProcessing(true) si le réseau est ONLINE. La carte reste is_dirty = 1 jusqu'à
  // confirmation d'envoi par le moteur outbox (comportement inchangé) ; en cas de doublon ou
  // d'échec, l'envoi manuel groupé la reprend. Les BROUILLON ne partent PAS : publishDrafts()
  // les enfile à la publication.
  if (data.statut !== 'BROUILLON') {
    autoEnqueueCorrection(Number(result.lastInsertRowid));
  }

  return { id: result.lastInsertRowid, sync_id: syncId };
}

export function updateCarte(id: number, data: Record<string, unknown>, currentUser?: { role: string; site_id?: number; login?: string; id_user?: number }) {
  const db = getDatabase()!;
  const now = new Date().toISOString();

  if ('date_de_naissance' in data) {
    const ddn = data.date_de_naissance as string;
    if (ddn && !isValidDateStrict(ddn)) {
      throw new Error("Date de naissance invalide. Format attendu : AAAA-MM-JJ (ex : 1990-12-31).");
    }
  }

  if ('date_delivrance' in data) {
    const dateDelivrance = data.date_delivrance as string;
    if (dateDelivrance && !isValidDateStrict(dateDelivrance)) {
      throw new Error("Date de délivrance invalide. Format attendu : AAAA-MM-JJ.");
    }
  }

  // Revalidation serveur des formats sensibles (P0-2) : ne pas se reposer uniquement sur la
  // validation du formulaire client (CorrectionSidePanel). Mêmes regex que qualite:corrigerFormat
  // (handlers.ts) pour rester cohérent — appliquée avant toute écriture, pour les deux branches
  // ci-dessous (standard et transfert d'anomalie).
  if ('num_secu' in data) {
    const numSecu = data.num_secu as string | null | undefined;
    if (numSecu && !/^\d{13}$/.test(numSecu)) {
      throw new Error('Le numéro de sécurité sociale doit faire exactement 13 chiffres.');
    }
  }
  if ('contact' in data) {
    const contact = data.contact as string | null | undefined;
    if (contact && !/^\d{10}$/.test(contact)) {
      throw new Error('Le contact doit faire exactement 10 chiffres locaux.');
    }
  }

  const isAnomaly = data._recordType === 'En Anomalie' || data._recordType === 'AnomalieImport';

  if (isAnomaly) {
    const tx = db.transaction(() => {
      // 1. Lire l'anomalie d'origine
      const anomaly = db.prepare('SELECT * FROM t_import_anomalies WHERE id = ?').get(id) as any;
      if (!anomaly) {
        throw new Error("Anomalie introuvable ou déjà corrigée.");
      }

      // Cloisonnement site (P0-1) : une anomalie n'appartenant pas au site de l'utilisateur
      // (hors SUPER ADMIN) ne doit jamais pouvoir être transférée vers t_cartes par ce canal.
      // Même logique que la vérification déjà appliquée par qualite:fusionnerDoublons (handlers.ts).
      // P1-D : sans utilisateur, le contrôle ci-dessous était sauté (appel sans session = aucun
      // cloisonnement). Les appelants légitimes (cartes:update, cmu:updateCarte) passent la session.
      if (!currentUser) {
        throw new Error("Session invalide : transfert d'anomalie refusé.");
      }
      if (currentUser.role !== 'SUPER ADMIN' && anomaly.site_id !== currentUser.site_id) {
        throw new Error("Accès refusé : cette anomalie n'appartient pas à votre site.");
      }

      // 2. Fusionner avec les nouvelles données
      const mergedData = { ...anomaly, ...data };
      
      const noms = removeAccents(mergedData.noms || anomaly.noms || '');
      const prenoms = removeAccents(mergedData.prenoms || anomaly.prenoms || '');
      const ddn = mergedData.date_de_naissance || anomaly.date_de_naissance || null;
      const lieuN = removeAccents(mergedData.lieu_de_naissance || anomaly.lieu_de_naissance || '');
      const num_secu = mergedData.num_secu || anomaly.num_secu || null;
      const contact = normalizeContact(mergedData.contact || anomaly.contact || '');
      const rangement = removeAccents(mergedData.rangement || anomaly.rangement || '');
      const lieu_enrolement = removeAccents(mergedData.lieu_enrolement || anomaly.lieu_enrolement || '');
      
      const cleDbl = `${noms}|${prenoms}|${ddn || ''}|${lieuN}|${contact}`;
      const cleFlex = `${noms}|${prenoms}|${ddn || ''}|${contact}`;
      
      const newSyncId = uuidv4();
      // P1-D (audit du 27/09/2026) : l'ancien repli `anomaly.site_id || (currentUser?.site_id || 1)`
      // pouvait rattacher une carte au site 1 (ou au site de l'appelant) sans preuve d'appartenance.
      // Le site vient désormais exclusivement de l'anomalie ; pour tout rôle non SUPER ADMIN il a
      // déjà été vérifié égal au site de la session serveur (contrôle ci-dessus).
      const siteId = anomaly.site_id;
      if (!siteId) {
        throw new Error("Anomalie sans site de rattachement : transfert impossible. Contactez un administrateur.");
      }
      
      // 3. Insérer dans t_cartes avec statut EN STOCK
      const stmt = db.prepare(`
        INSERT INTO t_cartes (noms, prenoms, date_de_naissance, lieu_de_naissance, num_secu,
          lieu_enrolement, contact, rangement, statut, sync_id, site_id, cle_doublon, cle_doublon_flex, is_dirty, updated_at, action_at, created_by)
        VALUES (@noms, @prenoms, @date_de_naissance, @lieu_de_naissance, @num_secu,
          @lieu_enrolement, @contact, @rangement, 'EN STOCK', @sync_id, @site_id, @cle_doublon, @cle_doublon_flex, 1, @updated_at, @action_at, @created_by)
      `);
      // P1-A (test terrain 2026-10-26) : created_by = id_user de la session serveur (colonne
      // INTEGER, référence t_users côté cloud ; même convention que createCarte et que les
      // lectures created_by = id_user de stats.queries.ts / OPERATEUR_SAISIE ci-dessous).
      const insertRes = stmt.run({
        noms, prenoms, date_de_naissance: ddn, lieu_de_naissance: lieuN,
        num_secu, lieu_enrolement, contact, rangement, sync_id: newSyncId,
        site_id: siteId, cle_doublon: cleDbl, cle_doublon_flex: cleFlex, updated_at: now, action_at: now,
        created_by: currentUser.id_user ?? null
      });

      // 4. Supprimer de t_import_anomalies
      db.prepare('DELETE FROM t_import_anomalies WHERE id = ?').run(id);

      // 4 bis. P1-A (test terrain 2026-10-26) : enfilage outbox de la carte créée DANS la même
      // transaction que l'INSERT/DELETE (quadriptyque), comme transfererAnomalieVersCarte.
      // autoEnqueueCorrection relit la carte complète (payload complet), retient les doublons
      // et avale ses propres erreurs (log.warn) : il ne peut pas provoquer de rollback ; en cas
      // de non-enfilage la carte reste is_dirty = 1 et l'envoi manuel groupé la reprend.
      autoEnqueueCorrection(Number(insertRes.lastInsertRowid));

      // 5. Trace d'audit
      insertAuditLog(
        currentUser?.login || 'SYSTEM',
        'VALIDATION',
        `[CORRECTION ANOMALIE] Anomalie (ID: ${id}) corrigée et transférée vers t_cartes avec le sync_id: ${newSyncId}`
      );
      
      return { changes: 1 };
    });
    return tx();
  }

  // Comportement standard pour t_cartes

  // noms/prenoms écrits comme à la création (removeAccents), apostrophes typographiques ramenées
  // à l'apostrophe droite : la recherche téléphone (migration serveur 0027) désaccentue la saisie
  // et ne retrouve pas une valeur accentuée. `data` n'est pas muté (les handlers IPC le relisent
  // pour le journal). Un champ absent de `data` n'est pas ajouté.
  const nomsNormalises: { noms?: string; prenoms?: string } = {};
  for (const champ of ['noms', 'prenoms'] as const) {
    const valeur = data[champ];
    if (typeof valeur === 'string') {
      nomsNormalises[champ] = removeAccents(valeur).replace(/[’‘´`ʼ′]/g, "'");
    }
  }

  // Recalcul de la clé anti-doublon si un champ d'identité est modifié (ex: correction
  // d'un brouillon). Sans cela, cle_doublon reste figée sur les anciennes valeurs et le
  // contrôle de doublon à la création (createCarte) devient inopérant pour cette fiche.
  const identityFields = ['noms', 'prenoms', 'date_de_naissance', 'lieu_de_naissance', 'contact'];
  if (identityFields.some(f => f in data)) {
    const current = db.prepare(
      'SELECT noms, prenoms, date_de_naissance, lieu_de_naissance, contact FROM t_cartes WHERE id_carte = ?'
    ).get(id) as { noms: string; prenoms: string; date_de_naissance: string; lieu_de_naissance: string; contact: string } | undefined;

    if (current) {
      const noms = nomsNormalises.noms ?? removeAccents((('noms' in data ? data.noms : current.noms) as string) || '');
      const prenoms = nomsNormalises.prenoms ?? removeAccents((('prenoms' in data ? data.prenoms : current.prenoms) as string) || '');
      const ddn = (('date_de_naissance' in data ? data.date_de_naissance : current.date_de_naissance) as string) || '';
      const lieuN = removeAccents((('lieu_de_naissance' in data ? data.lieu_de_naissance : current.lieu_de_naissance) as string) || '');
      const contact = normalizeContact((('contact' in data ? data.contact : current.contact) as string) || '');

      const cleDbl = `${noms}|${prenoms}|${ddn}|${lieuN}|${contact}`;
      const cleFlex = `${noms}|${prenoms}|${ddn}|${contact}`;

      const existingStrict = db.prepare(`
        SELECT id_carte, noms, prenoms FROM t_cartes
        WHERE cle_doublon = ? AND is_dirty != -1 AND id_carte != ?
      `).get(cleDbl, id) as { id_carte: number; noms: string; prenoms: string } | undefined;

      if (existingStrict) {
        throw new Error(
          `DOUBLON_STRICT: La carte de ${existingStrict.noms} ${existingStrict.prenoms} ` +
          `(ID: ${existingStrict.id_carte}) existe déjà dans la base locale.`
        );
      }

      data.cle_doublon = cleDbl;
      data.cle_doublon_flex = cleFlex;
    }
  }

  const allowedColumns = [
    'noms', 'prenoms', 'date_de_naissance', 'lieu_de_naissance', 'num_secu',
    'lieu_enrolement', 'contact', 'rangement', 'statut', 'date_delivrance',
    'agent_saisie', 'nom_retirant', 'num_retirant', 'agent_distributeur',
    'centre_retrait', 'cle_doublon', 'cle_doublon_flex', 'statut_physique',
    'site_id', 'centre_id', 'poste_id', 'qr_code_data', 'sync_id', 'is_dirty', 'is_exported', 'created_by', 'updated_by'
  ];
  
  if (currentUser && (currentUser as any).id_user) {
    data.updated_by = (currentUser as any).id_user;
  }
  const filteredKeys = Object.keys(data).filter(k => k !== '_recordType' && allowedColumns.includes(k));
  if (filteredKeys.length === 0) {
    return { changes: 0 };
  }
  
  const fields = filteredKeys.map(k => `${k} = @${k}`).join(', ');
  
  let query = `UPDATE t_cartes SET ${fields}, updated_at = @updated_at, action_at = @updated_at, is_dirty = 1 WHERE id_carte = @id`;
  const params: any = {};
  filteredKeys.forEach(k => {
    params[k] = (k === 'noms' || k === 'prenoms') ? nomsNormalises[k] ?? data[k] : data[k];
  });
  params.updated_at = now;
  params.id = id;
  
  if (currentUser && currentUser.role !== 'SUPER ADMIN') {
    query += ' AND site_id = @site_id';
    params.site_id = currentUser.site_id;
  }

  // Verrou serveur pour l'opérateur de saisie : ne peut modifier que ses propres
  // fiches encore non synchronisées (is_dirty = 1), même si l'appel IPC est forgé.
  if (currentUser && currentUser.role === 'OPERATEUR_SAISIE') {
    query += ' AND is_dirty = 1 AND created_by = @created_by_check';
    params.created_by_check = currentUser.id_user ?? null;
  }

  let result: any;
  try {
    result = db.prepare(query).run(params);
  } catch (err: any) {
    if (err.code === 'SQLITE_CORRUPT_VTAB' || (err.message && (err.message.includes('malformed') || err.message.includes('corrupt')))) {
      log.warn('[updateCarte] FTS5 shadow tables corrompues. Suppression du trigger pour UPDATE sécurisé...');
      // Étape 1 : supprimer IMMÉDIATEMENT le trigger de mise à jour FTS5
      db.exec('DROP TRIGGER IF EXISTS trg_cartes_au;');
      // Étape 2 : exécuter l'UPDATE sans trigger (pas de contact avec FTS5)
      result = db.prepare(query).run(params);
      log.info('[updateCarte] Mise à jour exécutée sans FTS5. Reset nucléaire planifié en arrière-plan...');
      // Étape 3 : reset nucléaire complet FTS5 en arrière-plan (non bloquant)
      nuclearResetFts5();
    } else {
      throw err;
    }
  }
  if (!result || result.changes === 0) {
    throw new Error("Accès non autorisé aux données de ce site ou ligne introuvable.");
  }

  // La synchronisation automatique a été désactivée.
  // L'envoi vers Supabase est 100% manuel et basé sur is_dirty = 1.

  return result;
}

export function deleteCarte(id: number, currentUser?: { role: string; site_id?: number; login?: string }) {
  const db = getDatabase()!;

  // Lire les données de la carte en premier pour vérifier son statut
  const carte = db.prepare('SELECT sync_id, site_id, centre_id, statut FROM t_cartes WHERE id_carte = ?').get(id) as { sync_id: string | null; site_id: number; centre_id: number; statut: string } | undefined;
  if (!carte) {
    return { changes: 0 };
  }

  // 1. Validation de l'autorisation : réservé aux administrateurs et opérateurs qualité
  // OU si c'est un OPERATEUR_SAISIE qui supprime un BROUILLON
  let isAllowed = false;
  if (!currentUser) {
    // P1-D (audit du 27/09/2026) : un appel sans utilisateur était autorisé par défaut
    // (isAllowed = true), sans aucun contrôle de rôle ni de site. Les deux appelants
    // (cartes:delete, cmu:deleteCarte) passent toujours la session serveur vérifiée.
    throw new Error("Accès non autorisé : session invalide pour la suppression d'une carte.");
  } else if (['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE', 'OPERATEUR_QUALITE'].includes(currentUser.role)) {
    isAllowed = true;
  } else if (currentUser.role === 'OPERATEUR_SAISIE' && carte.statut === 'BROUILLON') {
    isAllowed = true;
  }

  if (!isAllowed) {
    throw new Error("Accès non autorisé : Rôle insuffisant pour supprimer une carte.");
  }

  if (currentUser && currentUser.role !== 'SUPER ADMIN' && carte.site_id !== currentUser.site_id) {
    throw new Error("Accès non autorisé aux données de ce site");
  }

  // Trace d'audit
  insertAuditLog(
    currentUser?.login || 'ADMIN',
    'VALIDATION',
    `[SUPPRESSION] Par ${currentUser?.login || 'ADMIN'} sur t_cartes (ID: ${id})`
  );

  // 2. Marquer la carte en pending_delete local (is_dirty = -1) au lieu de la supprimer
  // physiquement, et enfiler l'outbox DELETE correspondant dans la même transaction SQLite
  // (P2-2) : l'UPDATE is_dirty et l'enfilage t_outbox doivent réussir ou échouer ensemble,
  // à l'image du pattern déjà utilisé dans qualite:fusionnerDoublons (handlers.ts).
  const tx = db.transaction(() => {
    const res = db.prepare("UPDATE t_cartes SET is_dirty = -1, updated_at = datetime('now'), action_at = datetime('now') WHERE id_carte = ?").run(id);
    if (res.changes === 0) {
      throw new Error("Accès non autorisé aux données de ce site");
    }

    // 3. Enfilage Outbox DELETE
    if (carte.sync_id) {
      const wasLocalOnly = cancelPendingInsert(carte.sync_id, 't_cartes');
      if (!wasLocalOnly) {
        enqueueOutbox(carte.sync_id, 't_cartes', 'DELETE', { sync_id: carte.sync_id });
        if (networkMonitor.getState() === 'ONLINE') {
          // forceCards=true : suppression unitaire d'une carte (une seule par appel), jamais
          // un import massif — doit échapper au toggle "Envoi Automatique" (même principe que
          // autoEnqueueCorrection() plus haut).
          scheduleOutboxProcessing(true);
        }
      } else {
        // Si la carte n'a jamais été synchronisée (local uniquement), suppression physique immédiate
        db.prepare('DELETE FROM t_cartes WHERE id_carte = ?').run(id);
      }
    }

    return res;
  });

  return tx();
}

export function delivrerCarte(
  id: number, 
  data: { nom_retirant: string; num_retirant: string; contact_retirant?: string; type_retirant?: string; agent_distributeur: string; centre_retrait?: string; rangement?: string }, 
  currentUser?: { role: string; site_id?: number; id_user?: number; login?: string; centre_id?: number }
) {
  const db = getDatabase()!;
  
  const siteIdToUse = currentUser?.role === 'SUPER ADMIN' ? null : (currentUser?.site_id ?? null);

  const runTx = db.transaction(() => {
    // Vérifier l'existence et l'accès à la carte
    const carte = db.prepare('SELECT contact, sync_id, site_id, centre_id, statut, rangement FROM t_cartes WHERE id_carte = ? AND (? IS NULL OR site_id = ?)').get(id, siteIdToUse, siteIdToUse) as { contact: string | null; sync_id: string | null; site_id: number; centre_id: number | null; statut: string; rangement: string | null } | undefined;

    if (!carte) {
      throw new Error("Carte introuvable, déjà distribuée, ou accès non autorisé pour votre site.");
    }

    // Même règle que isUnclassifiedCard côté front (useDeliveryFlow.ts) : une carte sans
    // rangement exploitable est considérée non classée.
    const isUnclassified = !carte.rangement || carte.rangement.trim() === '' || carte.rangement.trim().toUpperCase() === 'NON CLASSE';

    // Garde serveur (tous rôles) : le rangement d'urgence, déjà imposé côté client pour une
    // carte non classée, doit aussi l'être ici — un appel IPC direct ne doit pas pouvoir le contourner.
    if (isUnclassified && (!data.rangement || data.rangement.trim() === '')) {
      throw new Error("Le rangement d'urgence est obligatoire pour cette carte.");
    }

    if (currentUser && (currentUser.role === 'OPERATEUR_VERIFICATION' || currentUser.role === 'ADMIN_CENTRE')) {
      if (carte.site_id !== currentUser.site_id) {
        throw new Error("Action refusée : Cette carte appartient à un autre site.");
      }
      if (!isUnclassified && carte.centre_id !== currentUser.centre_id) {
        throw new Error("Action refusée : Cette carte appartient à un autre centre de distribution.");
      }
    }

    // Double verrou DOUBLON (plan validé) : une carte déclarée DOUBLON (déclaration manuelle,
    // cf. declarerDoublon() ci-dessous) ne doit plus jamais être délivrable, quel que soit le
    // circuit emprunté — celui-ci (délivrance classique) ou updateApurementHistorique()
    // (cahier historique). Blocage immédiat, avant toute écriture.
    if (carte.statut === 'DOUBLON') {
      throw new Error("Action refusée : cette carte est déclarée en doublon et ne peut plus être délivrée. Contactez un administrateur pour vérifier ou annuler cette déclaration.");
    }

    // Garde serveur anti-seconde délivrance (P0-B, décision utilisateur validée : seul EN STOCK
    // est délivrable). Sans elle, un second appel (UI contournée, double clic, deux postes sur une
    // même base) écrasait nom_retirant/num_retirant/date_delivrance, donc la preuve de retrait.
    // Contrôle placé dans la même transaction que l'UPDATE : atomique vis-à-vis de tout autre
    // appel IPC (better-sqlite3 synchrone, thread main unique).
    if (carte.statut === 'DELIVRE') {
      throw new Error("Action refusée : cette carte a déjà été délivrée. La preuve de retrait existante ne peut pas être remplacée.");
    }
    if (carte.statut !== 'EN STOCK') {
      throw new Error(`Action refusée : une carte au statut "${carte.statut}" ne peut pas être délivrée.`);
    }

    let contactToUpdate = null;
    let contactChanged = false;

    // Si le retirant est l'ASSURE, on met à jour le contact si celui fourni est différent
    if (data.type_retirant === 'ASSURE' && data.num_retirant) {
      if (carte.contact !== data.num_retirant) {
        contactToUpdate = data.num_retirant;
        contactChanged = true;
      }
    }

    const now = new Date().toISOString();
    
    // Traçabilité de la modification
    if (contactChanged) {
      insertAuditLog(
        currentUser?.login || 'ADMIN',
        'UPDATE_CONTACT',
        `[MISE A JOUR CONTACT] Retrait par l'assuré: ancien ${carte.contact || 'vide'}, nouveau ${contactToUpdate} (ID: ${id})`
      );
    }

    // Rattachement centre_id : une carte non classée délivrée avec un rangement d'urgence saisi
    // se voit désormais affecter le centre déduit du PRÉFIXE de ce rangement (référentiel
    // t_centres.prefixe_rangement, cf. resolveCentreIdFromPrefix() ci-dessus) — priorité au
    // préfixe réellement saisi, repli sur le centre de l'opérateur connecté seulement si aucun
    // préfixe ne matche (décision produit validée, changement de comportement assumé par rapport
    // à l'ancien override systématique sur currentUser.centre_id). siteId dérivé de la carte
    // (carte.site_id), jamais de l'utilisateur (cloisonnement §3). Sinon centre_id reste
    // inchangé (COALESCE plus bas).
    let centreIdOverride: number | null = null;
    if (isUnclassified && data.rangement && data.rangement.trim() !== ''
        && currentUser && (currentUser.role === 'OPERATEUR_VERIFICATION' || currentUser.role === 'ADMIN_CENTRE')) {
      const centreFromPrefix = resolveCentreIdFromPrefix(data.rangement, carte.site_id);
      centreIdOverride = centreFromPrefix ?? (currentUser.centre_id ?? null);
    }

    const query = `
      UPDATE t_cartes SET
        statut = 'DELIVRE',
        date_delivrance = @now,
        nom_retirant = @nom_retirant,
        num_retirant = @num_retirant,
        contact_retirant = @contact_retirant,
        contact = COALESCE(@contact_to_update, contact),
        agent_distributeur = @agent_distributeur,
        centre_retrait = @centre_retrait,
        rangement = COALESCE(@rangement, rangement),
        centre_id = COALESCE(@centre_id_override, centre_id),
        updated_at = @now,
        action_at = @now,
        updated_by = @updated_by,
        is_dirty = 1
      WHERE id_carte = @id
    `;

    const params: any = {
      id,
      nom_retirant: data.nom_retirant,
      num_retirant: data.num_retirant,
      contact_retirant: data.contact_retirant || null,
      contact_to_update: contactToUpdate,
      agent_distributeur: data.agent_distributeur,
      centre_retrait: data.centre_retrait || null,
      rangement: data.rangement || null,
      centre_id_override: centreIdOverride,
      now,
      updated_by: currentUser?.id_user || null
    };
    
    const result = db.prepare(query).run(params);

    if (result.changes === 0) {
      throw new Error("Erreur lors de la mise à jour de la carte.");
    }

    // t_logs (P2 audit non-régression) — CENTRE_CARTE_RECALCULE manquait ici alors que
    // centre_id peut être recalculé ci-dessus (centreIdOverride) sur rangement d'urgence.
    // Mêmes colonnes/action que updateQuickFields()/updateRangementEtFiche()/
    // updateCarteRangementAndStatusRapid() ci-dessous. Dans la même transaction runTx (atomicité).
    if (centreIdOverride !== null && centreIdOverride !== (carte.centre_id ?? null)) {
      const detailMsg = `Centre recalculé pour la carte ID ${id} suite à délivrance avec rangement d'urgence : centre_id ${carte.centre_id ?? 'NULL'} -> ${centreIdOverride}, d'après le rangement "${data.rangement}".`;
      const valeurApres = JSON.stringify({ id_carte: id, centre_id_avant: carte.centre_id ?? null, centre_id_apres: centreIdOverride, rangement: data.rangement });
      try {
        db.prepare(`
          INSERT INTO t_logs (id_user, login_user, action, detail, valeur_apres, sync_id, is_dirty, site_id, centre_id)
          VALUES (?, ?, 'CENTRE_CARTE_RECALCULE', ?, ?, ?, 1, ?, ?)
        `).run(currentUser?.id_user || null, currentUser?.login || 'SYSTEM', detailMsg, valeurApres, uuidv4(), carte.site_id, centreIdOverride);
      } catch (err) {
        log.error('Failed to log CENTRE_CARTE_RECALCULE:', err);
      }
    }

    // Synchroniser vers Supabase — on relit la ligne fraîchement mise à jour
    // (payload complet, avec site_id) : un payload minimal { sync_id } fait
    // systématiquement échouer mapCardPayload() côté outbox.service.ts ("site_id
    // manquant"), l'entrée outbox part alors en ERROR définitif sans jamais
    // atteindre Supabase via ce chemin immédiat (bug confirmé, voir historique).
    if (carte.sync_id) {
      const updatedCarte = db.prepare('SELECT * FROM t_cartes WHERE id_carte = ?').get(id) as any;
      enqueueOutbox(carte.sync_id, 't_cartes', 'UPDATE', updatedCarte);
      if (networkMonitor.getState() === 'ONLINE') {
        // forceCards=true : délivrance unitaire d'une carte (une seule par appel), jamais un
        // import massif — doit échapper au toggle "Envoi Automatique" (même principe que
        // autoEnqueueCorrection() plus haut).
        scheduleOutboxProcessing(true);
      }
    }

    return result;
  });

  // Miroir du garde-fou déjà en place dans updateCarte() (ligne ~463 plus haut) :
  // trg_cartes_au (déclenché ici par le UPDATE ci-dessus, qui touche toujours contact/
  // rangement via COALESCE) peut remonter "database disk image is malformed" en cas de
  // corruption des shadow tables FTS5 — un incident déjà rencontré et documenté sur
  // updateCarte(), mais qui plantait ici de façon non rattrapée (transaction annulée dans
  // son intégralité, l'utilisateur perd son action de délivrance sans recours). On applique
  // le même remède éprouvé : supprimer le trigger fautif, rejouer la même transaction
  // (sûr — le premier essai a été intégralement annulé par SQLite, aucun état partiel),
  // puis planifier un reset nucléaire FTS5 en arrière-plan.
  try {
    return runTx();
  } catch (err: any) {
    if (err.code === 'SQLITE_CORRUPT_VTAB' || (err.message && (err.message.includes('malformed') || err.message.includes('corrupt')))) {
      log.warn('[delivrerCarte] FTS5 shadow tables corrompues. Suppression du trigger pour délivrance sécurisée...');
      db.exec('DROP TRIGGER IF EXISTS trg_cartes_au;');
      const result = runTx();
      log.info('[delivrerCarte] Délivrance exécutée sans FTS5. Reset nucléaire planifié en arrière-plan...');
      nuclearResetFts5();
      return result;
    }
    throw err;
  }
}

/**
 * Déclare manuellement une carte comme DOUBLON — blocage immédiat de la délivrance, sur les
 * deux circuits existants (délivrance classique via delivrerCarte() ET émargement rétroactif
 * du cahier historique via updateApurementHistorique(), voir les verrous ajoutés dans ces deux
 * fonctions ci-dessus/ci-dessous). Traçabilité obligatoire (auteur + date + motif), jamais
 * écrasée silencieusement, même après une annulation ultérieure (cf.
 * annulerDeclarationDoublon()). Utilisée par l'Opérateur Vérification (le requérant affirme
 * déjà détenir la carte, faite ailleurs) et l'Opérateur Apurement (cahier d'émargement
 * rétroactif) — le RBAC exact (rôles autorisés) est appliqué côté IPC handler
 * (cartes:declarerDoublon), jamais ici.
 */
export function declarerDoublon(
  id: number,
  motif: string,
  currentUser?: { role: string; site_id?: number; id_user?: number; login?: string; centre_id?: number }
) {
  const db = getDatabase()!;

  const siteIdToUse = currentUser?.role === 'SUPER ADMIN' ? null : (currentUser?.site_id ?? null);

  const runTx = db.transaction(() => {
    // Vérifier l'existence et l'accès à la carte — même modèle de cloisonnement que delivrerCarte()
    const carte = db.prepare('SELECT sync_id, site_id, centre_id, statut, doublon_declare_par, doublon_declare_le, rangement FROM t_cartes WHERE id_carte = ? AND (? IS NULL OR site_id = ?)').get(id, siteIdToUse, siteIdToUse) as { sync_id: string | null; site_id: number; centre_id: number | null; statut: string; doublon_declare_par: string | null; doublon_declare_le: string | null; rangement: string | null } | undefined;

    if (!carte) {
      throw new Error("Carte introuvable, ou accès non autorisé pour votre site.");
    }

    // Même règle que isUnclassifiedCard côté front (useDeliveryFlow.ts) et que delivrerCarte()
    // ci-dessus : une carte sans rangement exploitable est considérée non classée, et ne doit
    // pas être bloquée par le centre_id d'import par défaut de la carte.
    const isUnclassified = !carte.rangement || carte.rangement.trim() === '' || carte.rangement.trim().toUpperCase() === 'NON CLASSE';

    if (currentUser && (currentUser.role === 'OPERATEUR_VERIFICATION' || currentUser.role === 'ADMIN_CENTRE')) {
      if (carte.site_id !== currentUser.site_id) {
        throw new Error("Action refusée : Cette carte appartient à un autre site.");
      }
      if (!isUnclassified && carte.centre_id !== currentUser.centre_id) {
        throw new Error("Action refusée : Cette carte appartient à un autre centre de distribution.");
      }
    }

    if (carte.statut === 'DELIVRE') {
      throw new Error("Cette carte a déjà été délivrée — utilisez la preuve de retrait existante, contactez un administrateur en cas de suspicion de fraude.");
    }

    if (carte.statut === 'DOUBLON') {
      throw new Error(`Cette carte est déjà déclarée en doublon depuis le ${carte.doublon_declare_le || 'date inconnue'} par ${carte.doublon_declare_par || 'un agent inconnu'}.`);
    }

    const now = new Date().toISOString();

    const query = `
      UPDATE t_cartes SET
        statut = 'DOUBLON',
        statut_avant_doublon = @statut_avant_doublon,
        doublon_declare_par = @declare_par,
        doublon_declare_le = @now,
        doublon_motif = @motif,
        updated_at = @now,
        action_at = @now,
        updated_by = @updated_by,
        is_dirty = 1
      WHERE id_carte = @id
    `;

    const params: any = {
      id,
      statut_avant_doublon: carte.statut,
      declare_par: currentUser?.login || 'ADMIN',
      motif,
      now,
      updated_by: currentUser?.id_user || null
    };

    const result = db.prepare(query).run(params);

    if (result.changes === 0) {
      throw new Error("Erreur lors de la déclaration du doublon.");
    }

    // Synchroniser vers Supabase — même mécanisme (payload complet relu) que delivrerCarte(),
    // pour les mêmes raisons (un payload minimal { sync_id } fait échouer mapCardPayload()).
    if (carte.sync_id) {
      const updatedCarte = db.prepare('SELECT * FROM t_cartes WHERE id_carte = ?').get(id) as any;
      enqueueOutbox(carte.sync_id, 't_cartes', 'UPDATE', updatedCarte);
      if (networkMonitor.getState() === 'ONLINE') {
        // forceCards=true : déclaration de doublon unitaire (une seule carte par appel),
        // jamais un import massif — doit échapper au toggle "Envoi Automatique" (même
        // principe que autoEnqueueCorrection() plus haut).
        scheduleOutboxProcessing(true);
      }
    }

    return result;
  });

  // Filet de rattrapage FTS5 repris de delivrerCarte() par cohérence avec le mécanisme déjà
  // éprouvé sur ce trigger. Coût nul en pratique : cette UPDATE ne touche pas les colonnes
  // surveillées par trg_cartes_au (noms/prenoms/num_secu/contact/lieu_de_naissance/rangement),
  // le trigger ne se déclenchant donc pas ici — filet purement défensif si sa définition venait
  // à évoluer.
  try {
    return runTx();
  } catch (err: any) {
    if (err.code === 'SQLITE_CORRUPT_VTAB' || (err.message && (err.message.includes('malformed') || err.message.includes('corrupt')))) {
      log.warn('[declarerDoublon] FTS5 shadow tables corrompues. Suppression du trigger pour déclaration sécurisée...');
      db.exec('DROP TRIGGER IF EXISTS trg_cartes_au;');
      const result = runTx();
      log.info('[declarerDoublon] Déclaration exécutée sans FTS5. Reset nucléaire planifié en arrière-plan...');
      nuclearResetFts5();
      return result;
    }
    throw err;
  }
}

/**
 * Annule une déclaration de doublon — restaure le statut antérieur exact
 * (statut_avant_doublon, ou 'EN STOCK' par défaut si absent faute d'historique) et journalise
 * l'annulation (auteur + date + motif). Les colonnes de la déclaration d'origine
 * (doublon_declare_par/le/motif) ne sont JAMAIS effacées ni réécrites ici : l'historique de la
 * déclaration initiale reste consultable même après annulation. Réservé aux rôles SUPER ADMIN /
 * ADMINISTRATEUR_SITE / ADMIN_CENTRE (jamais l'opérateur qui a déclaré) — le RBAC exact est
 * appliqué côté IPC handler (cartes:annulerDoublon), jamais ici.
 */
export function annulerDeclarationDoublon(
  id: number,
  motifAnnulation: string,
  currentUser?: { role: string; site_id?: number; id_user?: number; login?: string; centre_id?: number }
) {
  const db = getDatabase()!;

  const siteIdToUse = currentUser?.role === 'SUPER ADMIN' ? null : (currentUser?.site_id ?? null);

  const runTx = db.transaction(() => {
    const carte = db.prepare('SELECT sync_id, site_id, centre_id, statut FROM t_cartes WHERE id_carte = ? AND (? IS NULL OR site_id = ?)').get(id, siteIdToUse, siteIdToUse) as { sync_id: string | null; site_id: number; centre_id: number | null; statut: string } | undefined;

    if (!carte) {
      throw new Error("Carte introuvable, ou accès non autorisé pour votre site.");
    }

    if (currentUser && currentUser.role === 'ADMIN_CENTRE') {
      if (carte.centre_id !== currentUser.centre_id || carte.site_id !== currentUser.site_id) {
        throw new Error("Action refusée : Cette carte appartient à un autre centre de distribution.");
      }
    }

    if (carte.statut !== 'DOUBLON') {
      throw new Error("Cette carte n'est pas déclarée en doublon — aucune annulation à effectuer.");
    }

    const now = new Date().toISOString();

    const query = `
      UPDATE t_cartes SET
        statut = COALESCE(statut_avant_doublon, 'EN STOCK'),
        doublon_annule_par = @annule_par,
        doublon_annule_le = @now,
        doublon_motif_annulation = @motif_annulation,
        updated_at = @now,
        action_at = @now,
        updated_by = @updated_by,
        is_dirty = 1
      WHERE id_carte = @id
    `;

    const params: any = {
      id,
      annule_par: currentUser?.login || 'ADMIN',
      motif_annulation: motifAnnulation,
      now,
      updated_by: currentUser?.id_user || null
    };

    const result = db.prepare(query).run(params);

    if (result.changes === 0) {
      throw new Error("Erreur lors de l'annulation de la déclaration de doublon.");
    }

    if (carte.sync_id) {
      const updatedCarte = db.prepare('SELECT * FROM t_cartes WHERE id_carte = ?').get(id) as any;
      enqueueOutbox(carte.sync_id, 't_cartes', 'UPDATE', updatedCarte);
      if (networkMonitor.getState() === 'ONLINE') {
        // forceCards=true : annulation de déclaration de doublon unitaire (une seule carte par
        // appel), jamais un import massif — doit échapper au toggle "Envoi Automatique" (même
        // principe que autoEnqueueCorrection() plus haut).
        scheduleOutboxProcessing(true);
      }
    }

    return result;
  });

  // Filet de rattrapage FTS5 — voir commentaire équivalent dans declarerDoublon() ci-dessus.
  try {
    return runTx();
  } catch (err: any) {
    if (err.code === 'SQLITE_CORRUPT_VTAB' || (err.message && (err.message.includes('malformed') || err.message.includes('corrupt')))) {
      log.warn('[annulerDeclarationDoublon] FTS5 shadow tables corrompues. Suppression du trigger pour annulation sécurisée...');
      db.exec('DROP TRIGGER IF EXISTS trg_cartes_au;');
      const result = runTx();
      log.info('[annulerDeclarationDoublon] Annulation exécutée sans FTS5. Reset nucléaire planifié en arrière-plan...');
      nuclearResetFts5();
      return result;
    }
    throw err;
  }
}

/**
 * Détecte les cartes "mal-centrées" (portail OPERATEUR_LOGISTIQUE, plan validé) : le rangement
 * physique de la carte matche (par préfixe) un centre du site DIFFÉRENT du centre_id
 * actuellement stocké sur la carte — y compris le cas centre_id IS NULL. Ces cartes sont
 * bloquées à la délivrance pour les agents du centre attendu (voir delivrerCarte() ci-dessus,
 * garde `!isUnclassified && carte.centre_id !== currentUser.centre_id`, qui ne regarde jamais
 * le texte du rangement pour recalculer un centre attendu).
 *
 * Algorithme de matching (longest-prefix-first, préfixes UPPER(rangement).startsWith(prefixe))
 * délibérément RÉIMPLÉMENTÉ ICI de façon isolée et minimale — identique dans son principe à
 * resolveRouting() (schema.ts, migration V50) et à sa 2e implémentation (workers/import-worker.js),
 * mais sans aucun partage de code avec ces deux fichiers (hors périmètre de ce chantier, cf. plan
 * validé) : ne jamais faire évoluer ces trois implémentations en écho les unes des autres.
 *
 * Différence volontaire avec resolveRouting() (V50/import-worker.js) : ici, un rangement qui ne
 * matche AUCUN préfixe d'aucun centre du site n'est PAS traité par défaut comme appartenant au
 * centre principal du site — il est simplement exclu du résultat (rien à corriger, aucun
 * centre_attendu calculable), conformément à la définition exacte de l'anomalie validée avec
 * l'utilisateur (cas exclus : rangement vide/NON CLASSE, ou rangement sans préfixe matchant).
 *
 * Cartes DELIVRE et DOUBLON exclues du résultat (pré-filtre SQL, statut NULL conservé) : ce sont
 * les mêmes statuts que les verrous de corrigerCentreCarte() ci-dessous, qui les refuse
 * (décision produit non renégociable) — la page n'existe que pour débloquer la délivrance, une
 * carte déjà délivrée ou déclarée en doublon n'a rien à débloquer et ne doit donc pas être
 * proposée à la correction.
 *
 * Lecture seule. Cloisonnement site_id obligatoire en paramètre (jamais dérivé d'une re-requête
 * directe sur t_users — §3 CLAUDE.md) : le handler IPC (cartes:getCartesMalCentrees) dérive ce
 * paramètre via getSecureCurrentUser()/resolveScopedSiteId, jamais du paramètre client brut.
 * Pas de pagination backend pour ce cycle (volume attendu faible, décision produit validée).
 */
export function getCartesMalCentrees(siteId: number): Array<{
  id_carte: number;
  noms: string;
  prenoms: string;
  num_secu: string | null;
  date_de_naissance: string | null;
  lieu_de_naissance: string | null;
  rangement: string;
  centre_id_actuel: number | null;
  nom_centre_actuel: string | null;
  centre_id_attendu: number;
  nom_centre_attendu: string;
  statut: string;
}> {
  const db = getDatabase()!;

  // Index de routage (longest-prefix-first) — même construction que getCentresWithPrefixes()
  // ci-dessus dans hierarchy.queries.ts (dépendance directe, réutilisée en lecture seule).
  const centres = getCentresWithPrefixes(siteId) as any[];
  const routingIndex: { centre_id: number; nom_centre: string; prefix: string }[] = [];
  centres.forEach((c: any) => {
    if (c.prefixe_rangement && String(c.prefixe_rangement).trim()) {
      String(c.prefixe_rangement).split(',').forEach((p: string) => {
        const cleanP = p.toUpperCase().trim();
        if (cleanP) routingIndex.push({ centre_id: c.id, nom_centre: c.nom, prefix: cleanP });
      });
    }
  });
  routingIndex.sort((a, b) => b.prefix.length - a.prefix.length);

  const resolveExpectedCentre = (rawRangement: string): { centre_id: number; nom_centre: string } | null => {
    const upper = rawRangement.toUpperCase().trim();
    for (const r of routingIndex) {
      if (upper.startsWith(r.prefix)) return { centre_id: r.centre_id, nom_centre: r.nom_centre };
    }
    return null;
  };

  const centresById = new Map<number, string>(centres.map((c: any) => [c.id, c.nom]));

  // Pré-filtre SQL simple (site_id, rangement non vide/non NON CLASSE — même garde
  // `isUnclassified` que delivrerCarte()/declarerDoublon() ci-dessus) ; le matching
  // longest-prefix reste ensuite fait en mémoire (TypeScript), même approche que la migration
  // V50 (volume analogue, pas d'optimisation supplémentaire nécessaire pour ce cycle).
  // date_de_naissance/lieu_de_naissance (ajout additif) : uniquement pour permettre au renderer
  // (InventaireCartesMalCentrees.tsx) de filtrer côté client sur ces 2 critères en plus du nom —
  // ne change ni le WHERE ni l'algorithme de détection préfixe→centre ci-dessus.
  const rows = db.prepare(`
    SELECT id_carte, noms, prenoms, num_secu, date_de_naissance, lieu_de_naissance, rangement, centre_id, statut
    FROM t_cartes
    WHERE site_id = ?
      AND rangement IS NOT NULL
      AND TRIM(rangement) != ''
      AND UPPER(TRIM(rangement)) != 'NON CLASSE'
      AND (statut IS NULL OR statut NOT IN ('DELIVRE', 'DOUBLON'))
  `).all(siteId) as any[];

  const anomalies: any[] = [];
  for (const row of rows) {
    const expected = resolveExpectedCentre(row.rangement);
    if (!expected) continue; // aucun préfixe ne matche : rien à corriger (cas exclu, plan validé)
    if (expected.centre_id === row.centre_id) continue; // déjà correctement centrée

    anomalies.push({
      id_carte: row.id_carte,
      noms: row.noms,
      prenoms: row.prenoms,
      num_secu: row.num_secu,
      date_de_naissance: row.date_de_naissance,
      lieu_de_naissance: row.lieu_de_naissance,
      rangement: row.rangement,
      centre_id_actuel: row.centre_id ?? null,
      nom_centre_actuel: row.centre_id != null ? (centresById.get(row.centre_id) ?? null) : null,
      centre_id_attendu: expected.centre_id,
      nom_centre_attendu: expected.nom_centre,
      statut: row.statut
    });
  }

  return anomalies;
}

/**
 * Corrige le centre_id d'une carte "mal-centrée" (détectée par getCartesMalCentrees()
 * ci-dessus) — rend la carte délivrable pour le centre attendu (voir garde `centre_id !==
 * currentUser.centre_id` dans delivrerCarte() ci-dessus). Quadriptyque transactionnel complet
 * (transaction + is_dirty=1 + t_logs + t_outbox — skill moteur-sync-offline-first), sur le
 * modèle de declarerDoublon() ci-dessus.
 *
 * Verrous DOUBLON/DELIVRE (plan validé, décisions produit non renégociables) : une carte déjà
 * délivrée ou déclarée en doublon n'est plus corrigible ici, même principe que les verrous déjà
 * en place dans declarerDoublon()/updateApurementHistorique() (cartes.queries.ts).
 *
 * Le centre_attendu cible n'est JAMAIS reçu du renderer — recalculé ici côté serveur à partir du
 * rangement ACTUEL de la carte (relu dans cette même transaction) + getCentresWithPrefixes(),
 * même algorithme que getCartesMalCentrees() ci-dessus (réimplémentation isolée, cf. commentaire
 * de tête de cette dernière) : un centre_id client forgé ne peut donc jamais rediriger une carte
 * vers un centre arbitraire — seul le rangement réellement enregistré fait foi.
 *
 * Filet FTS5 : volontairement absent ici (contrairement à delivrerCarte()/declarerDoublon()/
 * transfererCarte() dans ce même fichier). Vérifié directement dans schema.ts avant d'écrire
 * cette fonction (ne jamais supposer) : trg_cartes_au est défini par
 * `AFTER UPDATE OF noms, prenoms, num_secu, contact, lieu_de_naissance, rangement ON t_cartes`
 * aux 3 endroits où il est (re)créé (schema.ts:1034, 1253, 3052 — définition identique aux 3
 * endroits, dont la recréation V58 qui a justement resserré la liste de colonnes surveillées).
 * `centre_id` n'en fait PAS partie, et l'UPDATE ci-dessous ne touche jamais `rangement` : ce
 * trigger ne peut donc jamais se déclencher sur cette mutation — aucun filet défensif nécessaire.
 */
export function corrigerCentreCarte(
  id: number,
  currentUser?: { role: string; site_id?: number; id_user?: number; login?: string; centre_id?: number }
) {
  const db = getDatabase()!;

  const siteIdToUse = currentUser?.role === 'SUPER ADMIN' ? null : (currentUser?.site_id ?? null);

  const runTx = db.transaction(() => {
    // 2. Relecture complète de la carte + cloisonnement site — même modèle que declarerDoublon()
    // ci-dessus (siteIdToUse = null pour SUPER ADMIN, sinon égalité stricte site_id).
    const carte = db.prepare('SELECT * FROM t_cartes WHERE id_carte = ? AND (? IS NULL OR site_id = ?)').get(id, siteIdToUse, siteIdToUse) as any;

    if (!carte) {
      throw new Error("Carte introuvable ou accès non autorisé pour votre site.");
    }

    // 3. Verrou DOUBLON (décision produit validée)
    if (carte.statut === 'DOUBLON') {
      throw new Error(`Cette carte est déclarée en doublon depuis le ${carte.doublon_declare_le || 'date inconnue'} par ${carte.doublon_declare_par || 'un agent inconnu'} — la correction du centre n'est plus possible tant que la déclaration n'est pas annulée par un administrateur.`);
    }

    // 4. Verrou DELIVRE (décision produit validée)
    if (carte.statut === 'DELIVRE') {
      throw new Error("Cette carte a déjà été délivrée — son centre n'est plus corrigible via cette action.");
    }

    // 5. Recalcul serveur du centre_attendu à partir du rangement ACTUEL relu ci-dessus — même
    // algorithme (isolé) que getCartesMalCentrees(). Même garde `isUnclassified` que
    // delivrerCarte()/declarerDoublon() ci-dessus.
    const rawRangement: string = carte.rangement || '';
    const isUnclassified = !rawRangement.trim() || rawRangement.trim().toUpperCase() === 'NON CLASSE';

    let centreAttendu: number | null = null;
    if (!isUnclassified) {
      const centresDuSite = getCentresWithPrefixes(carte.site_id) as any[];
      const routingIndex: { centre_id: number; prefix: string }[] = [];
      centresDuSite.forEach((c: any) => {
        if (c.prefixe_rangement && String(c.prefixe_rangement).trim()) {
          String(c.prefixe_rangement).split(',').forEach((p: string) => {
            const cleanP = p.toUpperCase().trim();
            if (cleanP) routingIndex.push({ centre_id: c.id, prefix: cleanP });
          });
        }
      });
      routingIndex.sort((a, b) => b.prefix.length - a.prefix.length);

      const upper = rawRangement.toUpperCase().trim();
      for (const r of routingIndex) {
        if (upper.startsWith(r.prefix)) { centreAttendu = r.centre_id; break; }
      }
    }

    if (centreAttendu === null || centreAttendu === carte.centre_id) {
      throw new Error("Cette carte n'est plus mal-centrée — le rangement ou la configuration des centres a changé entre-temps. Rechargez la liste.");
    }

    const now = new Date().toISOString();

    // 6. UPDATE ciblée — ne touche jamais `rangement` (voir décision FTS5 dans le commentaire de
    // tête de cette fonction).
    const result = db.prepare(`
      UPDATE t_cartes SET
        centre_id = @centre_id,
        updated_at = @now,
        action_at = @now,
        updated_by = @updated_by,
        is_dirty = 1
      WHERE id_carte = @id
    `).run({
      id,
      centre_id: centreAttendu,
      now,
      updated_by: currentUser?.id_user || null
    });

    if (result.changes === 0) {
      throw new Error("Erreur lors de la correction du centre de la carte.");
    }

    // 8. t_logs (quadriptyque) — mêmes colonnes que l'exemple réel absence.queries.ts:76-79
    // (signalerAbsence) : id_user, login_user, action, detail, valeur_apres, sync_id, is_dirty,
    // site_id, centre_id. `action` non colllisionnable : 'CENTRE_CARTE_CORRIGE' n'existe nulle
    // part ailleurs dans le code (vérifié). Pas d'enqueueOutbox dédié pour cette ligne t_logs
    // elle-même (même choix que signalerAbsence : seule la mutation t_cartes est propagée via
    // l'outbox explicite ci-dessous, is_dirty=1 suffisant pour t_logs).
    const centreIdAvant = carte.centre_id ?? null;
    const detailMsg = `Centre corrigé pour la carte ID ${id} (${carte.noms} ${carte.prenoms}) : centre_id ${centreIdAvant ?? 'NULL'} -> ${centreAttendu}, d'après le rangement "${carte.rangement}".`;
    const valeurApres = JSON.stringify({ id_carte: id, centre_id_avant: centreIdAvant, centre_id_apres: centreAttendu, rangement: carte.rangement });
    try {
      db.prepare(`
        INSERT INTO t_logs (id_user, login_user, action, detail, valeur_apres, sync_id, is_dirty, site_id, centre_id)
        VALUES (?, ?, 'CENTRE_CARTE_CORRIGE', ?, ?, ?, 1, ?, ?)
      `).run(
        currentUser?.id_user || null,
        currentUser?.login || 'ADMIN',
        detailMsg,
        valeurApres,
        uuidv4(),
        carte.site_id,
        centreAttendu
      );
    } catch (err) {
      log.error('Failed to log CENTRE_CARTE_CORRIGE:', err);
    }

    // 9. Relecture complète (payload complet obligatoire — piège documenté skill
    // moteur-sync-offline-first, déjà rencontré sur ce fichier) + capture t_outbox.
    if (carte.sync_id) {
      const updatedCarte = db.prepare('SELECT * FROM t_cartes WHERE id_carte = ?').get(id) as any;
      enqueueOutbox(carte.sync_id, 't_cartes', 'UPDATE', updatedCarte);
      // 10. forceCards=true : correction unitaire d'une carte (une seule par appel), jamais un
      // import massif — même principe que les autres corrections unitaires de ce fichier.
      if (networkMonitor.getState() === 'ONLINE') {
        scheduleOutboxProcessing(true);
      }
    }

    return result;
  });

  return runTx();
}

export function transfererCarte(
  id: number,
  data: { centre_id: number; rangement?: string; agent_transfert: string },
  currentUser?: { role: string; site_id?: number, login?: string, id_user?: number }
) {
  const db = getDatabase()!;
  const now = new Date().toISOString();

  // Sécurité (cloisonnement §3, même modèle que delivrerCarte() ci-dessus) : pour tout rôle
  // non-SUPER-ADMIN, vérifie côté serveur que la carte source ET le centre cible appartiennent
  // bien au site_id de l'appelant — avant ce correctif, aucune de ces deux appartenances
  // n'était contrôlée, permettant un transfert cross-site via un id/centre_id forgé.
  const siteIdToUse = currentUser?.role === 'SUPER ADMIN' ? null : (currentUser?.site_id ?? null);

  if (siteIdToUse !== null) {
    const carte = db.prepare('SELECT site_id, sync_id FROM t_cartes WHERE id_carte = ? AND statut = ?').get(id, 'EN STOCK') as { site_id: number; sync_id: string | null } | undefined;
    if (!carte || carte.site_id !== siteIdToUse) {
      throw new Error("Carte introuvable, déjà distribuée, ou accès non autorisé pour votre site.");
    }

    const centre = db.prepare('SELECT site_id FROM t_centres WHERE id = ?').get(data.centre_id) as { site_id: number } | undefined;
    if (!centre || centre.site_id !== siteIdToUse) {
      throw new Error("Action refusée : le centre de destination n'appartient pas à votre site.");
    }
  }

  const query = `
    UPDATE t_cartes SET
      centre_id = @centre_id,
      rangement = COALESCE(@rangement, rangement),
      updated_at = @now,
      action_at = @now,
      updated_by = @updated_by,
      is_dirty = 1
    WHERE id_carte = @id AND statut = 'EN STOCK'
  `;
  const params: any = {
    id,
    centre_id: data.centre_id,
    rangement: data.rangement || null,
    now,
    updated_by: currentUser?.id_user || null
  };

  // Même garde-fou FTS5 que delivrerCarte()/updateCarte() : cette UPDATE touche toujours
  // `rangement` (COALESCE), donc déclenche systématiquement trg_cartes_au.
  let result: any;
  try {
    result = db.prepare(query).run(params);
  } catch (err: any) {
    if (err.code === 'SQLITE_CORRUPT_VTAB' || (err.message && (err.message.includes('malformed') || err.message.includes('corrupt')))) {
      log.warn('[transfererCarte] FTS5 shadow tables corrompues. Suppression du trigger pour transfert sécurisé...');
      db.exec('DROP TRIGGER IF EXISTS trg_cartes_au;');
      result = db.prepare(query).run(params);
      log.info('[transfererCarte] Transfert exécuté sans FTS5. Reset nucléaire planifié en arrière-plan...');
      nuclearResetFts5();
    } else {
      throw err;
    }
  }

  if (result.changes === 0) {
    throw new Error("Carte introuvable ou n'est plus EN STOCK.");
  }

  // Synchronisation Supabase (même modèle que delivrerCarte() ci-dessus) — placé après
  // confirmation du succès de l'UPDATE (guard FTS5 + vérification result.changes ci-dessus).
  // Relecture complète du sync_id ici (plutôt que de dépendre de la variable `carte` du bloc
  // de garde ci-dessus, qui n'existe que pour les rôles non-SUPER-ADMIN) pour couvrir tous les
  // appelants, y compris SUPER ADMIN.
  const updatedCarte = db.prepare('SELECT * FROM t_cartes WHERE id_carte = ?').get(id) as any;
  if (updatedCarte?.sync_id) {
    enqueueOutbox(updatedCarte.sync_id, 't_cartes', 'UPDATE', updatedCarte);
    if (networkMonitor.getState() === 'ONLINE') {
      // forceCards=true : transfert unitaire d'une carte (une seule par appel), jamais un
      // import massif — doit échapper au toggle "Envoi Automatique" (même principe que
      // autoEnqueueCorrection() plus haut).
      scheduleOutboxProcessing(true);
    }
  }

  return result;
}

export function getExportRows(filters?: Record<string, string>) {
  const db = getDatabase()!;
  let where = 'WHERE 1=1';
  const params: Record<string, any> = {};

  if (filters?.site_id) {
    where += ' AND site_id = @siteId';
    params.siteId = Number(filters.site_id);
  }
  // P0-1 (audit export) : SANS_RANGEMENT / SANS_SECU sont des pseudo-statuts envoyés par
  // ExportPage.tsx pour cibler les anomalies qualité — ils ne correspondent à aucune valeur
  // possible de la colonne `statut` (contrainte CHECK, schema.ts), donc `statut = @statut`
  // ne matchait jamais rien pour ces deux cas. Conditions reprises à l'identique de
  // getSansRangementPage()/getSansNumSecuPage() (mêmes fonctions, plus bas dans ce fichier)
  // pour rester cohérent avec la détection d'anomalie déjà éprouvée ailleurs.
  if (filters?.statut === 'SANS_RANGEMENT') {
    where += " AND is_dirty != -1 AND (rangement IS NULL OR rangement = '' OR rangement = 'NON CLASSE')";
  } else if (filters?.statut === 'SANS_SECU') {
    where += " AND is_dirty != -1 AND (num_secu IS NULL OR num_secu = '' OR num_secu LIKE '-%')";
  } else if (filters?.statut && filters.statut !== 'ALL') {
    // Bug signalé (2026-09-05) : ExportPage.tsx envoie toujours filters.statut, y compris
    // la valeur par défaut 'ALL' (option "Toute la base (Sans filtre)"). 'ALL' ne correspond
    // à aucune valeur réelle de la colonne `statut` (contrainte CHECK, schema.ts) : sans cette
    // exclusion, la branche générique ajoutait "AND statut = 'ALL'", ne matchant jamais aucune
    // ligne (0 résultat -> "Aucune donnée ne correspond aux critères sélectionnés."). Traité
    // ici comme "pas de filtre du tout", cohérent avec le libellé affiché à l'utilisateur.
    where += ' AND statut = @statut';
    params.statut = filters.statut;
  }
  // P0-2 (audit export) : filters.rangement (envoyé par ExportPage.tsx, filtre "Rangement
  // ciblé") n'était jusqu'ici jamais lu par cette fonction — le filtre UI était inopérant.
  if (filters?.rangement && filters.rangement !== 'ALL') {
    where += ' AND rangement = @rangement';
    params.rangement = filters.rangement;
  }
  if (filters?.export_status === 'exported') {
    where += ' AND is_exported = 1';
  } else if (filters?.export_status === 'pending') {
    where += ' AND (is_exported = 0 OR is_exported IS NULL)';
  }

  return db.prepare(`
    SELECT id_carte, noms, prenoms, date_de_naissance, lieu_de_naissance, num_secu,
      contact, rangement, statut, date_delivrance, nom_retirant, num_retirant,
      agent_saisie, agent_distributeur, centre_retrait, created_at, site_id, cle_doublon
    FROM t_cartes ${where}
    ORDER BY id_carte
  `).all(params);
}

export function getDistinctRangements(siteId?: number) {
  const db = getDatabase()!;
  let query = `
    SELECT DISTINCT rangement 
    FROM t_cartes 
    WHERE rangement IS NOT NULL AND rangement != '' AND rangement != 'NON CLASSE'
  `;
  const params: Record<string, any> = {};
  if (siteId) {
    query += ' AND site_id = @siteId';
    params.siteId = siteId;
  }
  query += ' ORDER BY rangement ASC';
  return db.prepare(query).all(params).map((row: any) => row.rangement);
}

export function marquerCartesExporte(ids: number[], currentUser?: { id_user?: number; login?: string }) {
  const db = getDatabase()!;
  const now = new Date().toISOString();
  const stmt = db.prepare('UPDATE t_cartes SET is_exported = 1, is_dirty = 1, updated_at = ?, action_at = ? WHERE id_carte = ?');
  const selectStmt = db.prepare('SELECT * FROM t_cartes WHERE id_carte = ?');
  const logStmt = db.prepare(`
    INSERT INTO t_logs (id_user, login_user, action, detail, valeur_apres, sync_id, is_dirty, site_id, centre_id)
    VALUES (?, ?, 'CARTE_MARQUEE_EXPORTEE', ?, ?, ?, 1, ?, ?)
  `);
  // Quadriptyque transactionnel (skill moteur-sync-offline-first) : ce marquage "déjà exporté"
  // ne posait jusqu'ici que is_exported=1/is_dirty=1, sans t_logs ni t_outbox — la propagation
  // vers les autres postes du même site n'avait donc lieu que via un bulk-upload manuel, jamais
  // via le cycle de synchro automatique. On relit la carte complète après UPDATE (payload
  // complet avec site_id, pas minimal — cf. piège documenté dans le skill) avant enqueueOutbox.
  // Statements préparés une seule fois hors boucle (Low-Memory §2) : un export "Toute la base"
  // peut porter sur plusieurs milliers d'ids.
  const runTx = db.transaction((idList: number[]) => {
    for (const id of idList) {
      const result = stmt.run(now, now, id);
      if (result.changes === 0) continue;

      const updatedCarte = selectStmt.get(id) as any;
      if (!updatedCarte) continue;

      try {
        logStmt.run(
          currentUser?.id_user || null,
          currentUser?.login || 'SYSTEM',
          `Carte marquée comme déjà exportée (ID ${id}), pour éviter une double exportation lors d'une navette USB.`,
          JSON.stringify({ id_carte: id, is_exported: 1 }),
          uuidv4(),
          updatedCarte.site_id,
          updatedCarte.centre_id ?? null
        );
      } catch (err) {
        log.error('Failed to log CARTE_MARQUEE_EXPORTEE:', err);
      }

      if (updatedCarte.sync_id) {
        enqueueOutbox(updatedCarte.sync_id, 't_cartes', 'UPDATE', updatedCarte);
      }
    }
  });
  runTx(ids);

  // Bulk (potentiellement toute la base) : pas de forceCards=true, même règle que les autres
  // mutations multi-cartes de ce fichier (ex: fusionnerDoublons côté handlers.ts) — respecte
  // le toggle "Envoi Automatique" au lieu de le contourner comme les mutations unitaires.
  if (networkMonitor.getState() === 'ONLINE') {
    scheduleOutboxProcessing();
  }
}

export function exportCartes(ids: number[]) {
  return marquerCartesExporte(ids);
}

// P1-C (audit export, cloisonnement §3) : filtre un ensemble d'id_carte reçus du renderer pour
// ne conserver que ceux appartenant réellement à siteId. Utilisée par le handler IPC
// export:marquerExporte (canal confirmé inutilisé côté src/renderer à ce jour, corrigée quand
// même par défense en profondeur) pour empêcher un rôle non-SUPER-ADMIN de marquer comme
// exportées des cartes d'un autre site via des id_carte forgés côté client. Exclusion
// silencieuse des ids hors-site (retourne le sous-ensemble valide) plutôt qu'un rejet global :
// cohérent avec la nature non sensible de l'opération (marquage d'état, pas une mutation
// de contenu). Découpage par lots de 500 (Low-Memory §2) : la clause IN(...) reste bornée
// même si le renderer transmettait un jour un très grand nombre d'ids.
const FILTRER_IDS_PAR_SITE_CHUNK_SIZE = 500;
export function filtrerIdsCartesParSite(ids: number[], siteId: number): number[] {
  if (ids.length === 0) return [];
  const db = getDatabase()!;
  const validIds: number[] = [];
  for (let i = 0; i < ids.length; i += FILTRER_IDS_PAR_SITE_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + FILTRER_IDS_PAR_SITE_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = db.prepare(
      `SELECT id_carte FROM t_cartes WHERE id_carte IN (${placeholders}) AND site_id = ?`
    ).all(...chunk, siteId) as { id_carte: number }[];
    validIds.push(...rows.map(r => r.id_carte));
  }
  return validIds;
}


export function getInvalidDateRecords(siteId?: number, offset = 0, limit = 50, query?: string) {
  const db = getDatabase()!;
  const params: any[] = [];
  
  let baseWhere = "";
  if (siteId) {
    baseWhere = "AND site_id = ?";
    params.push(siteId);
    params.push(siteId); // For the second part of UNION
  }
  
  let searchWhere = "";
  if (query && query.trim()) {
    const tokens = query.trim().split(/\s+/);
    tokens.forEach(t => {
      searchWhere += " AND ((COALESCE(noms, '') || ' ' || COALESCE(prenoms, '')) LIKE ? OR COALESCE(contact, '') LIKE ? OR COALESCE(num_secu, '') LIKE ? OR CAST(id_carte AS TEXT) LIKE ?)";
      const q = `%${t}%`;
      params.push(q, q, q, q);
    });
  }

  // Common CTE to unify both tables
  const sql = `
    WITH UnifiedInvalidDates AS (
      SELECT
        id_carte,
        noms,
        prenoms,
        date_de_naissance,
        num_secu,
        contact,
        site_id,
        rangement,
        lieu_de_naissance,
        lieu_enrolement,
        statut,
        't_cartes' AS source
      FROM t_cartes
      WHERE (date_de_naissance IS NULL OR TRIM(date_de_naissance) = '' OR LENGTH(TRIM(date_de_naissance)) < 10 OR date_de_naissance NOT LIKE '%-%-%')
        ${baseWhere}
        
      UNION ALL
      
      SELECT
        id AS id_carte,
        noms,
        prenoms,
        date_de_naissance,
        num_secu,
        contact,
        site_id,
        rangement,
        lieu_de_naissance,
        NULL AS lieu_enrolement,
        NULL AS statut,
        't_import_anomalies' AS source
      FROM t_import_anomalies
      WHERE type_anomalie = 'DATE_INVALIDE'
        ${baseWhere}
    )
  `;

  const totalRow = db.prepare(`${sql} SELECT COUNT(*) as count FROM UnifiedInvalidDates WHERE 1=1 ${searchWhere}`).get(...params) as { count: number };
  const total = totalRow?.count || 0;

  const rows = db.prepare(`${sql} SELECT * FROM UnifiedInvalidDates WHERE 1=1 ${searchWhere} ORDER BY id_carte DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);
  return { rows, total };
}

export function getDatesVidesPage(siteId?: number, offset = 0, limit = 50, query?: string) {
  const db = getDatabase()!;
  const params: any[] = [];
  
  let baseWhere = "";
  if (siteId) {
    baseWhere = "AND site_id = ?";
    params.push(siteId);
  }
  
  let searchWhere = "";
  if (query && query.trim()) {
    const tokens = query.trim().split(/\s+/);
    tokens.forEach(t => {
      searchWhere += " AND ((COALESCE(noms, '') || ' ' || COALESCE(prenoms, '')) LIKE ? OR COALESCE(contact, '') LIKE ? OR COALESCE(num_secu, '') LIKE ? OR CAST(id_carte AS TEXT) LIKE ?)";
      const q = `%${t}%`;
      params.push(q, q, q, q);
    });
  }

  const sql = `
    SELECT
      id_carte, noms, prenoms, date_de_naissance, num_secu, contact, site_id, rangement, lieu_de_naissance, lieu_enrolement, statut, 't_cartes' AS source
    FROM t_cartes
    WHERE (date_de_naissance IS NULL OR TRIM(date_de_naissance) = '')
      ${baseWhere}
  `;

  const totalRow = db.prepare(`SELECT COUNT(*) as count FROM (${sql}) WHERE 1=1 ${searchWhere}`).get(...params) as { count: number };
  const total = totalRow?.count || 0;

  const rows = db.prepare(`SELECT * FROM (${sql}) WHERE 1=1 ${searchWhere} ORDER BY id_carte DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);
  return { rows, total };
}

/**
 * Audit 2026-10-26 (point 8) — table d'origine d'une fiche du portail Qualité. Les numéros
 * t_cartes.id_carte et t_import_anomalies.id sont deux séries AUTOINCREMENT indépendantes qui se
 * chevauchent : un numéro seul ne permet jamais de savoir quelle fiche est visée.
 */
export type QualiteCorrectionSource = 't_cartes' | 't_import_anomalies';

/**
 * Transfère l'anomalie d'import (DLQ) `anomalyId` vers t_cartes avec la date `newDate`, puis la
 * supprime de t_import_anomalies. Lit UNIQUEMENT t_import_anomalies (jamais t_cartes, dont les
 * numéros chevauchent ceux des anomalies). INSERT + DELETE + enfilage outbox dans une seule
 * transaction (better-sqlite3 la convertit en SAVEPOINT si l'appelant est déjà en transaction).
 * `createdBy` : id_user de l'auteur de la correction (getSecureCurrentUser()), ou null s'il est
 * inconnu. t_cartes.created_by est un INTEGER (BIGINT REFERENCES t_users côté Supabase) : jamais
 * de texte ici, sinon l'upsert cloud de la carte est refusé.
 * @returns l'id_carte de la carte créée (lastInsertRowid), ou null si l'anomalie n'existe pas.
 */
export function transfererAnomalieVersCarte(anomalyId: number, newDate: string, createdBy?: number | null): number | null {
  const db = getDatabase()!;
  const now = new Date().toISOString();
  const id = anomalyId;

  const anomaly = db.prepare('SELECT * FROM t_import_anomalies WHERE id = ?').get(id) as any;
  if (!anomaly) return null;

  {
    const runTx = db.transaction(() => {
      const noms = removeAccents(anomaly.noms || '');
      const prenoms = removeAccents(anomaly.prenoms || '');
      const ddn = newDate;
      const lieuN = removeAccents(anomaly.lieu_de_naissance || '');
      const contact = normalizeContact(anomaly.contact || '');
      
      const cleDbl = `${noms}|${prenoms}|${ddn}|${lieuN}|${contact}`;
      const cleFlex = `${noms}|${prenoms}|${ddn}|${contact}`;
      const syncId = uuidv4();

      const insertRes = db.prepare(`
        INSERT INTO t_cartes (
          noms, prenoms, date_de_naissance, lieu_de_naissance, num_secu,
          lieu_enrolement, contact, rangement, statut, agent_saisie,
          cle_doublon, cle_doublon_flex, sync_id, site_id, created_at, updated_at, action_at, is_dirty, created_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
      `).run(
        noms,
        prenoms,
        ddn,
        lieuN,
        anomaly.num_secu || null,
        removeAccents(anomaly.lieu_enrolement || ''),
        contact,
        removeAccents(anomaly.rangement || ''),
        anomaly.statut || 'EN STOCK',
        'CORRECTION',
        cleDbl,
        cleFlex,
        syncId,
        anomaly.site_id,
        now,
        now,
        now,
        createdBy ?? null
      );

      db.prepare('DELETE FROM t_import_anomalies WHERE id = ?').run(id);

      // Écriture atomique (P2-2) : l'enfilage outbox de la carte tout juste transférée fait
      // désormais partie de la même transaction SQLite que l'INSERT/DELETE ci-dessus, au lieu
      // d'être exécuté après coup — même exigence que le pattern qualite:fusionnerDoublons.
      // autoEnqueueCorrection avale déjà ses propres erreurs en interne (voir sa doc : une
      // donnée encore invalide ne doit pas bloquer le transfert, la carte reste is_dirty=1),
      // donc cet appel ne peut pas provoquer de rollback inattendu de la transaction.
      autoEnqueueCorrection(Number(insertRes.lastInsertRowid));

      return insertRes;
    });

    const res = runTx();
    console.log(`[CORRECTION DIAGNOSTIC] ✨ Anomalie ID ${id} corrigée. Carte transférée avec succès vers t_cartes et purgée de la DLQ.`);
    return Number(res.lastInsertRowid);
  }
}

/**
 * Corrige la date de naissance de la carte `id` (t_cartes uniquement — ne lit ni ne modifie
 * jamais t_import_anomalies, cf. audit 2026-10-26 point 8). Recalcule cle_doublon/flex, is_dirty=1
 * et enfile la carte dans t_outbox dans la même transaction. `changes` = 0 si la carte n'existe pas.
 */
export function corrigerDateNaissanceCarte(id: number, newDate: string) {
  const db = getDatabase()!;
  const now = new Date().toISOString();

  // P0-4 (audit export) : cle_doublon/cle_doublon_flex n'étaient jamais recalculées ici après
  // correction de la date de naissance sur une carte déjà présente dans t_cartes (elles
  // l'étaient déjà correctement dans la branche "transfert d'anomalie DLQ" ci-dessus, qui sert
  // de modèle pour la formule reproduite à l'identique). UPDATE + autoEnqueueCorrection()
  // regroupés dans une même transaction SQLite (ils ne l'étaient pas) — autoEnqueueCorrection
  // avale déjà ses propres erreurs en interne (cf. commentaire plus haut dans ce fichier, ligne
  // ~1592), donc cet appel ne peut pas provoquer de rollback inattendu.
  const runStandardTx = db.transaction(() => {
    const carte = db.prepare(
      'SELECT noms, prenoms, lieu_de_naissance, contact FROM t_cartes WHERE id_carte = ?'
    ).get(id) as { noms: string; prenoms: string; lieu_de_naissance: string; contact: string } | undefined;

    const noms = removeAccents(carte?.noms || '');
    const prenoms = removeAccents(carte?.prenoms || '');
    const lieuN = removeAccents(carte?.lieu_de_naissance || '');
    const contact = normalizeContact(carte?.contact || '');
    const cleDbl = `${noms}|${prenoms}|${newDate}|${lieuN}|${contact}`;
    const cleFlex = `${noms}|${prenoms}|${newDate}|${contact}`;

    const updateRes = db.prepare(`
      UPDATE t_cartes
      SET date_de_naissance = ?, cle_doublon = ?, cle_doublon_flex = ?, updated_at = ?, action_at = ?, is_dirty = 1
      WHERE id_carte = ?
    `).run(newDate, cleDbl, cleFlex, now, now, id);

    // Pas d'enfilage pour une carte inexistante (aucune ligne modifiée).
    if (updateRes.changes > 0) autoEnqueueCorrection(id);

    return updateRes;
  });

  return runStandardTx();
}

/**
 * @deprecated Audit 2026-10-26 (point 8) : devine la table à partir d'un simple numéro (anomalie
 * d'abord, puis carte) — corriger la carte n°N peut transférer l'anomalie n°N à la place.
 * Conservée (même comportement) uniquement pour l'appelant restant `cartes:updateDate`
 * (handlers.ts, hors périmètre de ce correctif). Tout nouveau code doit appeler
 * transfererAnomalieVersCarte() ou corrigerDateNaissanceCarte() explicitement.
 */
export function updateDateDeNaissance(id: number, newDate: string) {
  const db = getDatabase()!;
  const anomaly = db.prepare('SELECT id FROM t_import_anomalies WHERE id = ?').get(id);
  if (anomaly) {
    // Contrat de retour historique de la branche anomalie : RunResult de l'INSERT.
    // Utilisateur non transmis par cet appelant (cartes:updateDate) : created_by = null.
    const newId = transfererAnomalieVersCarte(id, newDate, null);
    return { changes: newId === null ? 0 : 1, lastInsertRowid: newId ?? 0 };
  }
  return corrigerDateNaissanceCarte(id, newDate);
}

/** Champs modifiables via le portail Qualité (même whitelist que le handler IPC). */
const CHAMPS_QUALITE_CORRIGEABLES = ['date_de_naissance', 'num_secu', 'rangement', 'noms', 'prenoms', 'contact', 'lieu_de_naissance', 'lieu_enrolement'] as const;
type ChampQualiteCorrigeable = typeof CHAMPS_QUALITE_CORRIGEABLES[number];

export interface QualiteCorrectionResult {
  /** false si la fiche visée n'existe pas (déjà traitée/supprimée) : rien n'a été écrit. */
  success: boolean;
  /** Nombre réel de fiches modifiées (0 si valeur déjà identique ou fiche introuvable). */
  changes: number;
  /** id_carte de la carte corrigée (ou créée par transfert), null si rien n'a été trouvé. */
  id_carte: number | null;
  /** true si une anomalie d'import a été transférée vers t_cartes. */
  transferee: boolean;
  error?: string;
}

const MSG_FICHE_INTROUVABLE = 'Fiche introuvable : elle a peut-être déjà été corrigée ou supprimée. Actualisez la liste.';

/**
 * Logique métier de `qualite:corrigerFormat` (audit 2026-10-26 point 8), extraite du handler pour
 * être testable sans Electron. Le handler garde la whitelist/revalidation des formats, la
 * normalisation de date, le contrôle de rôle et l'audit.
 *
 * - `source` est OBLIGATOIRE : seule la table indiquée est lue (aucune devinette par numéro).
 * - t_import_anomalies → toujours un transfert vers t_cartes (`carte_id` de l'anomalie ignoré :
 *   c'est un n° sécu ou une clé nom|prénom|date, jamais un id carte — cf. import-worker.js) ; un
 *   champ autre que la date est appliqué à la carte créée, identifiée par lastInsertRowid.
 * - Cloisonnement §3 : le site contrôlé est celui de la fiche réellement visée ; `currentUser`
 *   doit provenir de getSecureCurrentUser() (rôle actif de la session).
 * - Transaction unique (better-sqlite3, synchrone, savepoints pour les transactions imbriquées) :
 *   INSERT/UPDATE t_cartes (is_dirty=1) + DELETE de l'anomalie + enfilage t_outbox
 *   (autoEnqueueCorrection, payload complet). Une seule fiche par appel : empreinte mémoire nulle.
 * @throws si `source` est absente/invalide, si le champ n'est pas autorisé, si la fiche
 *   appartient à un autre site, ou si une anomalie n'a pas de site de rattachement.
 */
export function corrigerFormatQualite(params: {
  source: unknown;
  id: number;
  champ: string;
  valeur_apres: string;
  currentUser: { role?: string; site_id?: number | null; centre_id?: number; id_user?: number; login?: string };
}): QualiteCorrectionResult {
  const { source, id, champ, valeur_apres, currentUser } = params;
  if (source !== 't_cartes' && source !== 't_import_anomalies') {
    throw new Error("Source de la fiche absente ou invalide : impossible de savoir s'il s'agit d'une carte ou d'une anomalie d'import.");
  }
  if (!(CHAMPS_QUALITE_CORRIGEABLES as readonly string[]).includes(champ)) {
    throw new Error(`Champ non autorisé : ${champ}`);
  }
  const champCorrige = champ as ChampQualiteCorrigeable;
  const quickUser = { ...currentUser, site_id: currentUser.site_id ?? undefined };
  const db = getDatabase()!;

  const record = (source === 't_cartes'
    ? db.prepare('SELECT * FROM t_cartes WHERE id_carte = ?').get(id)
    : db.prepare('SELECT * FROM t_import_anomalies WHERE id = ?').get(id)) as Record<string, unknown> | undefined;

  if (!record) {
    return { success: false, changes: 0, id_carte: null, transferee: false, error: MSG_FICHE_INTROUVABLE };
  }

  const recordSiteId = record.site_id as number | null | undefined;
  if (currentUser.role !== 'SUPER ADMIN' && recordSiteId !== undefined && recordSiteId !== null && recordSiteId !== currentUser.site_id) {
    throw new Error("Accès refusé : cette fiche n'appartient pas à votre site.");
  }

  if (source === 't_cartes') {
    // Idempotence : valeur déjà identique, aucune réécriture.
    if (record[champCorrige] === valeur_apres) {
      return { success: true, changes: 0, id_carte: id, transferee: false };
    }
    const res = db.transaction(() => (champCorrige === 'date_de_naissance'
      ? corrigerDateNaissanceCarte(id, valeur_apres)
      : updateQuickFields(id, { [champCorrige]: valeur_apres }, quickUser)))();
    const changes = Number(res.changes);
    return { success: changes > 0, changes, id_carte: changes > 0 ? id : null, transferee: false, ...(changes > 0 ? {} : { error: MSG_FICHE_INTROUVABLE }) };
  }

  // Anomalie sans site : la carte créée serait orpheline (même refus que updateCarte()).
  if (recordSiteId === undefined || recordSiteId === null) {
    throw new Error('Anomalie sans site de rattachement : transfert impossible.');
  }

  const newId = db.transaction(() => {
    const dateTransfert = champCorrige === 'date_de_naissance' ? valeur_apres : String(record.date_de_naissance ?? '');
    const createdId = transfererAnomalieVersCarte(id, dateTransfert, currentUser.id_user ?? null);
    if (createdId !== null && champCorrige !== 'date_de_naissance') {
      const upd = updateQuickFields(createdId, { [champCorrige]: valeur_apres }, quickUser);
      // Garde-fou : la carte vient d'être créée dans cette même transaction ; un échec annule
      // tout (transfert compris) plutôt que de laisser une correction partielle.
      if (Number(upd.changes) === 0) throw new Error('Correction non appliquée sur la carte transférée.');
    }
    return createdId;
  })();

  if (newId === null) {
    return { success: false, changes: 0, id_carte: null, transferee: false, error: MSG_FICHE_INTROUVABLE };
  }
  return { success: true, changes: 1, id_carte: newId, transferee: true };
}

export function getDoublonsStrictsPage(siteId: number, offset: number, limit: number, query?: string, filters?: QualityFilters) {
  const db = getDatabase()!;
  let where = "WHERE site_id = ? AND is_dirty != -1 AND cle_doublon IS NOT NULL AND cle_doublon != '' AND cle_doublon != '||||'";
  const params: any[] = [siteId];

  const effectiveNom = filters?.nom || query || '';
  if (effectiveNom.trim()) {
    const tokens = effectiveNom.trim().split(/\\s+/);
    tokens.forEach(t => {
      where += " AND ((COALESCE(noms, '') || ' ' || COALESCE(prenoms, '')) LIKE ? OR (COALESCE(prenoms, '') || ' ' || COALESCE(noms, '')) LIKE ? OR contact LIKE ?)";
      const q = `%${t}%`;
      params.push(q, q, q);
    });
  }
  if (filters?.contact?.trim()) { where += " AND contact LIKE ?"; params.push(`%${filters.contact}%`); }
  if (filters?.ddn?.trim())     { where += " AND date_de_naissance = ?"; params.push(filters.ddn.trim()); }
  if (filters?.lieu?.trim())    { where += " AND lieu_de_naissance LIKE ?"; params.push(`%${filters.lieu}%`); }

  const totalRow = db.prepare(`
    SELECT SUM(c - 1) as count FROM (
      SELECT COUNT(*) as c FROM t_cartes ${where} GROUP BY cle_doublon HAVING COUNT(*) > 1
    )
  `).get(...params) as { count: number | null };
  const total = totalRow?.count || 0;

  const duplicateKeys = db.prepare(`
    SELECT cle_doublon, COUNT(*) as count 
    FROM t_cartes 
    ${where}
    GROUP BY cle_doublon 
    HAVING COUNT(*) > 1
    ORDER BY count DESC
    LIMIT ? OFFSET ?
  `).all(...params, limit, offset) as { cle_doublon: string, count: number }[];

  const rows: any[] = [];
  if (duplicateKeys.length > 0) {
    const keys = duplicateKeys.map(k => k.cle_doublon);
    const placeholders = keys.map(() => '?').join(',');
    const sql = `SELECT * FROM t_cartes WHERE site_id = ? AND cle_doublon IN (${placeholders}) ORDER BY cle_doublon, id_carte`;
    rows.push(...db.prepare(sql).all(siteId, ...keys));
  }

  return { rows, total };
}

export function getDoublonsProbablesPage(siteId: number, offset: number, limit: number, query?: string, filters?: QualityFilters) {
  const db = getDatabase()!;
  
  let filterClause = "";
  const filterParams: any[] = [];
  
  const effectiveNom = filters?.nom || query || '';
  if (effectiveNom.trim()) {
    const tokens = effectiveNom.trim().split(/\\s+/);
    tokens.forEach(t => {
      filterClause += " AND ((COALESCE(noms, '') || ' ' || COALESCE(prenoms, '')) LIKE ? OR (COALESCE(prenoms, '') || ' ' || COALESCE(noms, '')) LIKE ? OR contact LIKE ?)";
      const q = `%${t}%`;
      filterParams.push(q, q, q);
    });
  }
  if (filters?.contact?.trim()) { filterClause += " AND contact LIKE ?"; filterParams.push(`%${filters.contact}%`); }
  if (filters?.ddn?.trim())     { filterClause += " AND date_de_naissance = ?"; filterParams.push(filters.ddn.trim()); }
  if (filters?.lieu?.trim())    { filterClause += " AND lieu_de_naissance LIKE ?"; filterParams.push(`%${filters.lieu}%`); }

  const totalQuery = `
    SELECT SUM(c - 1) as count FROM (
      SELECT COUNT(*) as c
      FROM t_cartes
      WHERE site_id = ? AND is_dirty != -1 ${filterClause}
      GROUP BY noms, prenoms, date_de_naissance
      HAVING COUNT(DISTINCT cle_doublon) > 1
    )
  `;
  const totalRow = db.prepare(totalQuery).get(siteId, ...filterParams) as { count: number | null };
  const total = totalRow?.count || 0;

  const groupsQuery = `
    SELECT noms, prenoms, date_de_naissance
    FROM t_cartes
    WHERE site_id = ? AND is_dirty != -1 ${filterClause}
    GROUP BY noms, prenoms, date_de_naissance
    HAVING COUNT(DISTINCT cle_doublon) > 1
    ORDER BY noms ASC, prenoms ASC
    LIMIT ? OFFSET ?
  `;
  const groups = db.prepare(groupsQuery).all(siteId, ...filterParams, limit, offset) as any[];

  const rows: any[] = [];
  if (groups.length > 0) {
    const subClauses: string[] = [];
    const subParams: any[] = [siteId];
    
    groups.forEach(g => {
      subClauses.push("(noms = ? AND prenoms = ? AND date_de_naissance = ?)");
      subParams.push(g.noms, g.prenoms, g.date_de_naissance);
    });

    const sql = `
      SELECT * 
      FROM t_cartes 
      WHERE site_id = ? AND is_dirty != -1
        AND (${subClauses.join(' OR ')})
      ORDER BY noms ASC, prenoms ASC, id_carte ASC
    `;
    rows.push(...db.prepare(sql).all(...subParams));
  }

  return { rows, total };
}

export function getDoublonsProbablesPage_UNUSED_KEEP(siteId: number, offset: number, limit: number, query?: string) { // kept for reference
  return { rows: [], total: 0 };
}

export function getSansNumSecuPage(siteId: number, offset: number, limit: number, query?: string, filters?: QualityFilters) {
  const db = getDatabase()!;
  let where = "WHERE site_id = ? AND is_dirty != -1 AND (num_secu IS NULL OR num_secu = '' OR num_secu LIKE '-%')";
  const params: any[] = [siteId];

  const effectiveNom = filters?.nom || query || '';
  if (effectiveNom.trim()) {
    const tokens = effectiveNom.trim().split(/\\s+/);
    tokens.forEach(t => {
      where += " AND ((COALESCE(noms, '') || ' ' || COALESCE(prenoms, '')) LIKE ? OR (COALESCE(prenoms, '') || ' ' || COALESCE(noms, '')) LIKE ? OR contact LIKE ?)";
      const q = `%${t}%`;
      params.push(q, q, q);
    });
  }
  if (filters?.contact?.trim()) { where += " AND contact LIKE ?"; params.push(`%${filters.contact}%`); }
  if (filters?.ddn?.trim())     { where += " AND date_de_naissance = ?"; params.push(filters.ddn.trim()); }
  if (filters?.lieu?.trim())    { where += " AND lieu_de_naissance LIKE ?"; params.push(`%${filters.lieu}%`); }

  const countQuery = `SELECT COUNT(*) as count FROM t_cartes ${where}`;
  const total = getCachedCount(db, countQuery, params) || 0;
  
  const rows = db.prepare(`SELECT * FROM t_cartes ${where} ORDER BY id_carte DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);

  return { rows, total };
}

export function getSansRangementPage(siteId: number, offset: number, limit: number, query?: string, filters?: QualityFilters, sortOrder?: 'recent' | 'oldest') {
  const db = getDatabase()!;
  let where = "WHERE site_id = ? AND is_dirty != -1 AND (rangement IS NULL OR rangement = '' OR rangement = 'NON CLASSE')";
  const params: any[] = [siteId];

  const effectiveNom = filters?.nom || query || '';
  if (effectiveNom.trim()) {
    const tokens = effectiveNom.trim().split(/\\s+/);
    tokens.forEach(t => {
      where += " AND ((COALESCE(noms, '') || ' ' || COALESCE(prenoms, '')) LIKE ? OR (COALESCE(prenoms, '') || ' ' || COALESCE(noms, '')) LIKE ? OR contact LIKE ?)";
      const q = `%${t}%`;
      params.push(q, q, q);
    });
  }
  if (filters?.contact?.trim()) { where += " AND contact LIKE ?"; params.push(`%${filters.contact}%`); }
  // normalizeDate (ajout additif) : filters.ddn arrive du renderer au format JJ/MM/AAAA (composant
  // DateInput, cf. InventaireSansRangement.tsx) alors que date_de_naissance est stocké en base au
  // format ISO AAAA-MM-JJ (même convention que searchQuickLogistique/searchCombinedInventaire
  // ci-dessous dans ce fichier, qui appliquent déjà normalizeDate avant comparaison). Sans cette
  // conversion, une égalité stricte sur une date JJ/MM/AAAA ne matcherait jamais rien. Comportement
  // inchangé pour l'appelant historique (MissingDataView.tsx), qui ne renseigne jamais filters.ddn.
  if (filters?.ddn?.trim())     { where += " AND date_de_naissance = ?"; params.push(normalizeDate(filters.ddn.trim())); }
  if (filters?.lieu?.trim())    { where += " AND lieu_de_naissance LIKE ?"; params.push(`%${filters.lieu}%`); }

  const countQuery = `SELECT COUNT(*) as count FROM t_cartes ${where}`;
  const total = getCachedCount(db, countQuery, params) || 0;

  // sortOrder (nouveau, additif) : 'oldest' pour la page "Sans rangement" du portail
  // OPERATEUR_LOGISTIQUE (plan validé, plus anciennes en premier) — comportement par défaut
  // ('recent'/non fourni) strictement inchangé pour l'appelant historique (MissingDataView.tsx).
  const orderClause = sortOrder === 'oldest' ? 'ORDER BY id_carte ASC' : 'ORDER BY id_carte DESC';
  const rows = db.prepare(`SELECT * FROM t_cartes ${where} ${orderClause} LIMIT ? OFFSET ?`).all(...params, limit, offset);

  return { rows, total };
}

export function getSansNomPage(siteId: number, offset: number, limit: number, query?: string, filters?: QualityFilters) {
  const db = getDatabase()!;
  let where = "WHERE site_id = ? AND is_dirty != -1 AND (noms IS NULL OR noms = '')";
  const params: any[] = [siteId];

  const effectiveNom = filters?.nom || query || '';
  if (effectiveNom.trim()) {
    const tokens = effectiveNom.trim().split(/\\s+/);
    tokens.forEach(t => {
      where += " AND (prenoms LIKE ? OR contact LIKE ?)";
      const q = `%${t}%`;
      params.push(q, q);
    });
  }
  if (filters?.contact?.trim()) { where += " AND contact LIKE ?"; params.push(`%${filters.contact}%`); }
  if (filters?.ddn?.trim())     { where += " AND date_de_naissance = ?"; params.push(filters.ddn.trim()); }
  if (filters?.lieu?.trim())    { where += " AND lieu_de_naissance LIKE ?"; params.push(`%${filters.lieu}%`); }

  const countQuery = `SELECT COUNT(*) as count FROM t_cartes ${where}`;
  const total = getCachedCount(db, countQuery, params) || 0;

  const rows = db.prepare(`SELECT * FROM t_cartes ${where} ORDER BY id_carte DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);

  return { rows, total };
}

export function getSansPrenomPage(siteId: number, offset: number, limit: number, query?: string, filters?: QualityFilters) {
  const db = getDatabase()!;
  let where = "WHERE site_id = ? AND is_dirty != -1 AND (prenoms IS NULL OR prenoms = '')";
  const params: any[] = [siteId];

  const effectiveNom = filters?.nom || query || '';
  if (effectiveNom.trim()) {
    const tokens = effectiveNom.trim().split(/\\s+/);
    tokens.forEach(t => {
      where += " AND (noms LIKE ? OR contact LIKE ?)";
      const q = `%${t}%`;
      params.push(q, q);
    });
  }
  if (filters?.contact?.trim()) { where += " AND contact LIKE ?"; params.push(`%${filters.contact}%`); }
  if (filters?.ddn?.trim())     { where += " AND date_de_naissance = ?"; params.push(filters.ddn.trim()); }
  if (filters?.lieu?.trim())    { where += " AND lieu_de_naissance LIKE ?"; params.push(`%${filters.lieu}%`); }

  const countQuery = `SELECT COUNT(*) as count FROM t_cartes ${where}`;
  const total = getCachedCount(db, countQuery, params) || 0;

  const rows = db.prepare(`SELECT * FROM t_cartes ${where} ORDER BY id_carte DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);

  return { rows, total };
}

export function updateQuickFields(id: number, fields: {
  num_secu?: string;
  rangement?: string;
  noms?: string;
  prenoms?: string;
  contact?: string;
  lieu_de_naissance?: string;
  date_de_naissance?: string;
  sexe?: string;
  lieu_enrolement?: string;
}, currentUser?: { role?: string; site_id?: number; centre_id?: number; id_user?: number; login?: string }) {
  const db = getDatabase()!;
  const now = new Date().toISOString();
  const sets: string[] = ['updated_at = ?', 'action_at = ?', 'is_dirty = 1'];
  const params: any[] = [now, now];

  // Recalcul centre_id — bloc `rangement` UNIQUEMENT (périmètre strict, ne touche aucun autre
  // champ de cette fonction). Renseigné seulement si le centre_id change réellement.
  let centreLogInfo: { siteId: number; centreAvant: number | null; centreApres: number; rangement: string } | null = null;

  if (fields.num_secu !== undefined) {
    sets.push('num_secu = ?');
    params.push(fields.num_secu.trim());
  }
  if (fields.rangement !== undefined) {
    const newRangement = fields.rangement.trim().toUpperCase();
    sets.push('rangement = ?');
    params.push(newRangement);

    // Relecture préalable (site_id/centre_id) pour recalculer centre_id à partir du nouveau
    // rangement — même règle que updateRangementEtFiche() (repli sur la valeur déjà en base si
    // aucun préfixe ne matche). Cloisonnement §3 : siteId toujours dérivé de la carte relue ici,
    // jamais de l'utilisateur courant.
    const carteAvant = db.prepare('SELECT site_id, centre_id FROM t_cartes WHERE id_carte = ?').get(id) as { site_id: number; centre_id: number | null } | undefined;
    if (carteAvant) {
      const resolved = resolveCentreIdFromPrefix(newRangement, carteAvant.site_id);
      const newCentreId = resolved ?? (carteAvant.centre_id ?? null);
      sets.push('centre_id = ?');
      params.push(newCentreId);
      if (newCentreId !== (carteAvant.centre_id ?? null)) {
        centreLogInfo = { siteId: carteAvant.site_id, centreAvant: carteAvant.centre_id ?? null, centreApres: newCentreId as number, rangement: newRangement };
      }
    }
  }
  if (fields.noms !== undefined) {
    sets.push('noms = ?');
    params.push(removeAccents(fields.noms));
  }
  if (fields.prenoms !== undefined) {
    sets.push('prenoms = ?');
    params.push(removeAccents(fields.prenoms));
  }
  if (fields.contact !== undefined) {
    sets.push('contact = ?');
    // Normalisation : on stocke uniquement les 10 chiffres locaux (format CI)
    params.push(normalizeContact(fields.contact));
  }
  if (fields.lieu_de_naissance !== undefined) {
    sets.push('lieu_de_naissance = ?');
    params.push(removeAccents(fields.lieu_de_naissance));
  }
  if (fields.date_de_naissance !== undefined) {
    sets.push('date_de_naissance = ?');
    params.push(fields.date_de_naissance.trim());
  }
  if (fields.sexe !== undefined) {
    sets.push('sexe = ?');
    params.push(fields.sexe.trim().toUpperCase());
  }
  if (fields.lieu_enrolement !== undefined) {
    sets.push('lieu_enrolement = ?');
    // Même normalisation que lieu_de_naissance (removeAccents) et que le worker d'import
    // (import-worker.js:629) qui applique déjà removeAccents() sur ce champ à l'ingestion.
    params.push(removeAccents(fields.lieu_enrolement));
  }

  params.push(id);

  // Atomicité (skill moteur-sync-offline-first / audit non-régression P1) : l'UPDATE et
  // l'INSERT t_logs CENTRE_CARTE_RECALCULE doivent former une seule transaction SQLite.
  // db.transaction() inconditionnel (aucun appelant connu de cette fonction n'est déjà dans
  // une transaction, et better-sqlite3 gère nativement l'imbrication via savepoints si c'était
  // le cas). autoEnqueueCorrection() reste hors transaction, comportement inchangé.
  // P1-D (audit du 27/09/2026) : noms, prénoms, date/lieu de naissance et contact composent
  // cle_doublon / cle_doublon_flex. Les modifier ici sans recalcul laissait des clés obsolètes :
  // doublons non détectés (ou faux doublons) et blocage d'envoi calculé sur une identité périmée.
  const identityChanged = fields.noms !== undefined || fields.prenoms !== undefined
    || fields.contact !== undefined || fields.lieu_de_naissance !== undefined || fields.date_de_naissance !== undefined;

  const runTx = db.transaction(() => {
    const result = db.prepare(`UPDATE t_cartes SET ${sets.join(', ')} WHERE id_carte = ?`).run(...params);

    if (identityChanged && result.changes > 0) {
      // Même formule que updateCarte() et updateDateDeNaissance(), appliquée aux valeurs
      // réellement stockées après l'UPDATE ci-dessus. Recalcul seul : aucun nouveau blocage
      // métier (la détection/résolution des doublons reste celle du portail Qualité).
      const c = db.prepare(
        'SELECT noms, prenoms, date_de_naissance, lieu_de_naissance, contact FROM t_cartes WHERE id_carte = ?'
      ).get(id) as { noms: string | null; prenoms: string | null; date_de_naissance: string | null; lieu_de_naissance: string | null; contact: string | null };
      const noms = removeAccents(c.noms || '');
      const prenoms = removeAccents(c.prenoms || '');
      const ddn = c.date_de_naissance || '';
      const lieuN = removeAccents(c.lieu_de_naissance || '');
      const contact = normalizeContact(c.contact || '');
      db.prepare('UPDATE t_cartes SET cle_doublon = ?, cle_doublon_flex = ? WHERE id_carte = ?')
        .run(`${noms}|${prenoms}|${ddn}|${lieuN}|${contact}`, `${noms}|${prenoms}|${ddn}|${contact}`, id);
    }

    if (centreLogInfo) {
      // t_logs — mêmes colonnes/action que updateRangementEtFiche() ci-dessus ('CENTRE_CARTE_RECALCULE').
      const detailMsg = `Centre recalculé pour la carte ID ${id} suite à modification du rangement (correction qualité) : centre_id ${centreLogInfo.centreAvant ?? 'NULL'} -> ${centreLogInfo.centreApres}, d'après le rangement "${centreLogInfo.rangement}".`;
      const valeurApres = JSON.stringify({ id_carte: id, centre_id_avant: centreLogInfo.centreAvant, centre_id_apres: centreLogInfo.centreApres, rangement: centreLogInfo.rangement });
      try {
        db.prepare(`
          INSERT INTO t_logs (id_user, login_user, action, detail, valeur_apres, sync_id, is_dirty, site_id, centre_id)
          VALUES (?, ?, 'CENTRE_CARTE_RECALCULE', ?, ?, ?, 1, ?, ?)
        `).run(
          currentUser?.id_user || null,
          currentUser?.login || 'SYSTEM',
          detailMsg,
          valeurApres,
          uuidv4(),
          centreLogInfo.siteId,
          centreLogInfo.centreApres
        );
      } catch (err) {
        log.error('Failed to log CENTRE_CARTE_RECALCULE:', err);
      }
    }

    return result;
  });
  const res = runTx();

  autoEnqueueCorrection(id);
  return res;
}

export function getSansContactPage(siteId: number, offset: number, limit: number, query?: string) {
  const db = getDatabase()!;
  // Contact manquant : null, vide, ou format invalide (+225 00 00 00 00 00 est la valeur de fallback du worker)
  let where = "WHERE site_id = ? AND is_dirty != -1 AND (contact IS NULL OR contact = '' OR contact = '+225 00 00 00 00 00' OR contact = '0000000000')";
  const params: any[] = [siteId];

  if (query && query.trim()) {
    const tokens = query.trim().split(/\\s+/);
    tokens.forEach(t => {
      where += " AND ((COALESCE(noms, '') || ' ' || COALESCE(prenoms, '')) LIKE ? OR (COALESCE(prenoms, '') || ' ' || COALESCE(noms, '')) LIKE ? OR num_secu LIKE ?)";
      const q = `%${t}%`;
      params.push(q, q, q);
    });
  }

  const countQuery = `SELECT COUNT(*) as count FROM t_cartes ${where}`;
  const total = getCachedCount(db, countQuery, params) || 0;

  const rows = db.prepare(`SELECT * FROM t_cartes ${where} ORDER BY id_carte DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);

  return { rows, total };
}

export function getSansLieuNaissancePage(siteId: number, offset: number, limit: number, query?: string) {
  const db = getDatabase()!;
  let where = "WHERE site_id = ? AND is_dirty != -1 AND (lieu_de_naissance IS NULL OR lieu_de_naissance = '')";
  const params: any[] = [siteId];

  if (query && query.trim()) {
    const tokens = query.trim().split(/\\s+/);
    tokens.forEach(t => {
      where += " AND ((COALESCE(noms, '') || ' ' || COALESCE(prenoms, '')) LIKE ? OR (COALESCE(prenoms, '') || ' ' || COALESCE(noms, '')) LIKE ? OR num_secu LIKE ?)";
      const q = `%${t}%`;
      params.push(q, q, q);
    });
  }

  const countQuery = `SELECT COUNT(*) as count FROM t_cartes ${where}`;
  const total = getCachedCount(db, countQuery, params) || 0;

  const rows = db.prepare(`SELECT * FROM t_cartes ${where} ORDER BY id_carte DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);

  return { rows, total };
}

export function getSansLieuEnrolementPage(siteId: number, offset: number, limit: number, query?: string) {
  const db = getDatabase()!;
  let where = "WHERE site_id = ? AND is_dirty != -1 AND (lieu_enrolement IS NULL OR lieu_enrolement = '')";
  const params: any[] = [siteId];

  if (query && query.trim()) {
    const tokens = query.trim().split(/\\s+/);
    tokens.forEach(t => {
      where += " AND ((COALESCE(noms, '') || ' ' || COALESCE(prenoms, '')) LIKE ? OR (COALESCE(prenoms, '') || ' ' || COALESCE(noms, '')) LIKE ? OR num_secu LIKE ?)";
      const q = `%${t}%`;
      params.push(q, q, q);
    });
  }

  const countQuery = `SELECT COUNT(*) as count FROM t_cartes ${where}`;
  const total = getCachedCount(db, countQuery, params) || 0;

  const rows = db.prepare(`SELECT * FROM t_cartes ${where} ORDER BY id_carte DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);

  return { rows, total };
}

export function searchQuickLogistique(siteId: number, critere: string, dateNaissance?: string, lieuNaissance?: string) {
  const db = getDatabase()!;
  const cleaned = critere.trim();
  if (!cleaned) return [];

  const searchPattern = `%${cleaned}%`;

  let where = `
    WHERE site_id = ?
      AND (
        UPPER(num_secu) = UPPER(?)
        OR contact = ?
        OR date_de_naissance = ?
        OR (noms || ' ' || prenoms LIKE ?)
        OR (prenoms || ' ' || noms LIKE ?)
        OR lieu_de_naissance LIKE ?
      )
  `;
  const params: any[] = [siteId, cleaned, cleaned, cleaned, searchPattern, searchPattern, searchPattern];

  // Filtres additionnels facultatifs (AND) : levée de doute homonymes sur le portail Logistique,
  // même convention que searchCombinedInventaire (normalizeDate pour l'égalité stricte sur
  // date_de_naissance, LIKE pour lieu_de_naissance) — n'altère pas la recherche libre ci-dessus
  // quand ces champs sont vides/non fournis.
  if (dateNaissance && dateNaissance.trim()) {
    where += ' AND date_de_naissance = ?';
    params.push(normalizeDate(dateNaissance.trim()));
  }
  if (lieuNaissance && lieuNaissance.trim()) {
    where += ' AND lieu_de_naissance LIKE ?';
    params.push(`%${lieuNaissance.trim()}%`);
  }

  return db.prepare(`
    SELECT id_carte, noms, prenoms, date_de_naissance, lieu_de_naissance, num_secu, contact, rangement, statut, statut_physique
    FROM t_cartes
    ${where}
    ORDER BY noms ASC, prenoms ASC, id_carte ASC
    LIMIT 20
  `).all(...params);
}

export function updateRangementEtFiche(
  id: number,
  fields: { rangement: string, num_secu?: string, contact?: string },
  currentUser?: { role?: string; site_id?: number; centre_id?: number; id_user?: number; login?: string }
) {
  const db = getDatabase()!;
  const now = new Date().toISOString();
  const newRangement = fields.rangement.trim().toUpperCase();

  // Contact facultatif : n'est pris en compte que s'il est non vide après trim. Absent/vide =>
  // le contact existant n'est JAMAIS touché (pas d'écrasement par vide). Normalisé comme
  // updateQuickFields()/createCarte() (normalizeContact) puis validé par la même règle que
  // updateCarte() (10 chiffres locaux). Validation faite AVANT toute écriture : une erreur ne
  // laisse aucune écriture partielle.
  let newContact: string | null = null;
  if (fields.contact !== undefined && fields.contact.trim() !== '') {
    // Pré-contrôle sur le contact BRUT : normalizeContact() tronque silencieusement au-delà de 10
    // chiffres (11/12 chiffres => derniers 10), ce qui enregistrerait un numéro faux. On exige donc
    // exactement 10 chiffres, ou 13 commençant par 225 (forme +225XXXXXXXXXX), et aucune lettre.
    // normalizeContact() lui-même (partagé import/synchro) n'est pas modifié.
    const rawDigits = fields.contact.replace(/\D/g, '');
    const hasLetters = /[A-Za-z]/.test(fields.contact);
    const rawOk = rawDigits.length === 10 || (rawDigits.length === 13 && rawDigits.startsWith('225'));
    if (hasLetters || !rawOk) {
      throw new Error('Le contact doit faire exactement 10 chiffres locaux.');
    }
    newContact = normalizeContact(fields.contact);
    if (!/^\d{10}$/.test(newContact)) {
      throw new Error('Le contact doit faire exactement 10 chiffres locaux.');
    }
  }

  // Relecture préalable (site_id/centre_id) pour recalculer centre_id à partir du nouveau
  // rangement — cloisonnement §3 : le siteId utilisé pour resolveCentreIdFromPrefix est
  // TOUJOURS celui de la carte relue ici, jamais celui de l'utilisateur courant.
  // P1-1 : noms/prenoms/contact relus ici AVANT l'UPDATE pour l'audit CONTACT_CARTE_MODIFIE
  // (ancien contact, sinon écrasé sans trace).
  const carteAvant = db.prepare('SELECT site_id, centre_id, contact, noms, prenoms FROM t_cartes WHERE id_carte = ?').get(id) as
    { site_id: number; centre_id: number | null; contact: string | null; noms: string | null; prenoms: string | null } | undefined;

  const sets: string[] = ['updated_at = ?', 'action_at = ?', 'is_dirty = 1', 'rangement = ?'];
  const params: any[] = [now, now, newRangement];

  let newCentreId: number | null = null;
  let centreChanged = false;
  if (carteAvant) {
    const resolved = resolveCentreIdFromPrefix(newRangement, carteAvant.site_id);
    newCentreId = resolved ?? (carteAvant.centre_id ?? null);
    centreChanged = newCentreId !== (carteAvant.centre_id ?? null);
    sets.push('centre_id = ?');
    params.push(newCentreId);
  }

  if (fields.num_secu !== undefined) {
    sets.push('num_secu = ?');
    params.push(fields.num_secu.trim());
  }

  if (newContact !== null) {
    sets.push('contact = ?');
    params.push(newContact);
  }

  params.push(id);

  // Atomicité (skill moteur-sync-offline-first / audit non-régression P1) : l'UPDATE et
  // l'INSERT t_logs CENTRE_CARTE_RECALCULE doivent former une seule transaction SQLite.
  // db.transaction() inconditionnel (même raisonnement que updateQuickFields() ci-dessus).
  // autoEnqueueCorrection() reste hors transaction, comportement inchangé.
  const runTx = db.transaction(() => {
    const result = db.prepare(`UPDATE t_cartes SET ${sets.join(', ')} WHERE id_carte = ?`).run(...params);

    if (newContact !== null && result.changes > 0) {
      // Le contact compose cle_doublon / cle_doublon_flex : recalcul dans la MÊME transaction,
      // même formule que updateQuickFields(), sur les valeurs réellement stockées.
      const c = db.prepare(
        'SELECT noms, prenoms, date_de_naissance, lieu_de_naissance, contact FROM t_cartes WHERE id_carte = ?'
      ).get(id) as { noms: string | null; prenoms: string | null; date_de_naissance: string | null; lieu_de_naissance: string | null; contact: string | null };
      const noms = removeAccents(c.noms || '');
      const prenoms = removeAccents(c.prenoms || '');
      const ddn = c.date_de_naissance || '';
      const lieuN = removeAccents(c.lieu_de_naissance || '');
      const contact = normalizeContact(c.contact || '');
      db.prepare('UPDATE t_cartes SET cle_doublon = ?, cle_doublon_flex = ? WHERE id_carte = ?')
        .run(`${noms}|${prenoms}|${ddn}|${lieuN}|${contact}`, `${noms}|${prenoms}|${ddn}|${contact}`, id);
    }

    if (carteAvant && centreChanged) {
      // t_logs — mêmes colonnes que l'INSERT réel de corrigerCentreCarte() (cartes.queries.ts
      // ~1187-1198). Action distincte ('CENTRE_CARTE_RECALCULE') pour ne pas confondre avec la
      // correction manuelle ('CENTRE_CARTE_CORRIGE'). Pas d'enqueueOutbox dédié pour cette ligne
      // t_logs elle-même (même choix que corrigerCentreCarte() : la mutation t_cartes elle-même
      // est propagée via autoEnqueueCorrection() plus bas).
      const detailMsg = `Centre recalculé pour la carte ID ${id} suite à modification du rangement : centre_id ${carteAvant.centre_id ?? 'NULL'} -> ${newCentreId}, d'après le rangement "${newRangement}".`;
      const valeurApres = JSON.stringify({ id_carte: id, centre_id_avant: carteAvant.centre_id ?? null, centre_id_apres: newCentreId, rangement: newRangement });
      try {
        db.prepare(`
          INSERT INTO t_logs (id_user, login_user, action, detail, valeur_apres, sync_id, is_dirty, site_id, centre_id)
          VALUES (?, ?, 'CENTRE_CARTE_RECALCULE', ?, ?, ?, 1, ?, ?)
        `).run(
          currentUser?.id_user || null,
          currentUser?.login || 'SYSTEM',
          detailMsg,
          valeurApres,
          uuidv4(),
          carteAvant.site_id,
          newCentreId
        );
      } catch (err) {
        log.error('Failed to log CENTRE_CARTE_RECALCULE:', err);
      }
    }

    // P1-1 : trace d'audit du contact, dans la MÊME transaction. Uniquement si un contact a été
    // réellement écrit ET que la valeur diffère de l'ancienne. Même gestion d'erreur que l'INSERT
    // voisin (try/catch + log.error : un échec de journalisation ne casse pas la mutation).
    // Pas d'enqueueOutbox dédié pour la ligne t_logs (même choix que CENTRE_CARTE_RECALCULE).
    const ancienContact = (carteAvant?.contact ?? '').trim();
    if (carteAvant && newContact !== null && result.changes > 0 && ancienContact !== newContact) {
      const identite = `${carteAvant.noms ?? ''} ${carteAvant.prenoms ?? ''}`.trim();
      const detailContact = `Contact modifié pour la carte ID ${id}${identite ? ` (${identite})` : ''} : ${ancienContact || '(vide)'} -> ${newContact}.`;
      try {
        db.prepare(`
          INSERT INTO t_logs (id_user, login_user, action, detail, valeur_avant, valeur_apres, sync_id, is_dirty, site_id, centre_id)
          VALUES (?, ?, 'CONTACT_CARTE_MODIFIE', ?, ?, ?, ?, 1, ?, ?)
        `).run(
          currentUser?.id_user || null,
          currentUser?.login || 'SYSTEM',
          detailContact,
          JSON.stringify({ id_carte: id, contact: ancienContact || null }),
          JSON.stringify({ id_carte: id, contact_avant: ancienContact || null, contact_apres: newContact }),
          uuidv4(),
          carteAvant.site_id,
          newCentreId
        );
      } catch (err) {
        log.error('Failed to log CONTACT_CARTE_MODIFIE:', err);
      }
    }

    return result;
  });
  const res = runTx();

  autoEnqueueCorrection(id);

  // P1-2 : avertissement doublon strict (non bloquant). autoEnqueueCorrection() (inchangée)
  // abandonne silencieusement l'enfilage t_outbox si un doublon strict existe ; on relit ici
  // EXACTEMENT son critère (cle_doublon non vide et != '||||', COUNT > 1 sur le site) pour que
  // l'écran puisse prévenir l'utilisateur. Uniquement quand un contact a été écrit.
  let doublonBloqueSync = false;
  if (newContact !== null && res.changes > 0) {
    try {
      const card = db.prepare('SELECT site_id, cle_doublon FROM t_cartes WHERE id_carte = ?').get(id) as
        { site_id: number | null; cle_doublon: string | null } | undefined;
      if (card && card.site_id && card.cle_doublon && card.cle_doublon !== '' && card.cle_doublon !== '||||') {
        const strictDup = db.prepare(
          'SELECT COUNT(*) as c FROM t_cartes WHERE site_id = ? AND cle_doublon = ?'
        ).get(card.site_id, card.cle_doublon) as { c: number };
        doublonBloqueSync = strictDup.c > 1;
      }
    } catch (err) {
      log.warn(`[RangementFiche] Détection doublon strict impossible pour la carte ${id} : ${err}`);
    }
  }

  // Retour sérialisable IPC : lastInsertRowid (number|bigint) converti en number.
  return { changes: res.changes, lastInsertRowid: Number(res.lastInsertRowid), doublonBloqueSync };
}

export function searchCombinedInventaire(siteId: number, queryNomsPrenoms: string, dateNaissance?: string, lieuNaissance?: string) {
  const db = getDatabase()!;
  let where = 'WHERE site_id = ?';
  const params: any[] = [siteId];

  const cleanedQuery = queryNomsPrenoms.trim();
  if (cleanedQuery) {
    // Migration LIKE binaire -> FTS5 (bug confirmé : LIKE sur noms||' '||prenoms échouait sur
    // prénoms composés saisis partiellement/dans un autre ordre et sur les écarts d'accentuation,
    // cf. diagnostic). Réutilise exactement le motif de tokenisation/échappement déjà en
    // production dans searchAllRecords (plus bas dans ce fichier) : tokens nettoyés des guillemets
    // internes, wildcard préfixe par token, jointure AND explicite — aucun nouveau motif inventé.
    // Le tokenizer unicode61 de t_cartes_fts normalise les diacritiques, ce qui résout aussi
    // l'écart d'accentuation entre saisie et donnée stockée. site_id, tri alphabétique et LIMIT 20
    // restent inchangés (décision produit : pas de tri par pertinence FTS).
    const tokens = cleanedQuery.split(/\s+/).filter(t => t.length > 0);
    if (tokens.length > 0) {
      const ftsQuery = tokens.map(t => `"${t.replace(/"/g, '')}"*`).join(' AND ');
      where += ' AND id_carte IN (SELECT rowid FROM t_cartes_fts WHERE t_cartes_fts MATCH ?)';
      params.push(ftsQuery);
    }
  }

  if (dateNaissance && dateNaissance.trim()) {
    where += ' AND date_de_naissance = ?';
    params.push(normalizeDate(dateNaissance.trim()));
  }

  if (lieuNaissance && lieuNaissance.trim()) {
    where += ' AND lieu_de_naissance LIKE ?';
    params.push(`%${lieuNaissance.trim()}%`);
  }

  // date_delivrance/agent_distributeur/nom_retirant : ajout pur pour permettre au renderer
  // (InventaireApurement.tsx::selectCard) d'avertir l'agent quand une fiche DELIVRE est
  // sélectionnée pour ré-émargement — comportement de filtre/tri inchangé.
  return db.prepare(`
    SELECT id_carte, noms, prenoms, date_de_naissance, lieu_de_naissance, num_secu, rangement, statut, statut_physique,
           date_delivrance, agent_distributeur, nom_retirant
    FROM t_cartes
    ${where}
    ORDER BY noms ASC, prenoms ASC, id_carte ASC
    LIMIT 20
  `).all(...params);
}

export function updateApurementHistorique(id: number, fields: { date_delivrance: string, nom_retirant: string, num_retirant: string, relation_retirant: string, agent_distributeur: string }) {
  const db = getDatabase()!;
  const now = new Date().toISOString();

  // Double verrou DOUBLON (plan validé) : même verrou que delivrerCarte() — une carte déclarée
  // DOUBLON ne doit plus jamais être délivrable, y compris via l'émargement rétroactif du
  // cahier historique (Apurement). Vérifié avant toute écriture.
  const carte = db.prepare('SELECT statut, sync_id FROM t_cartes WHERE id_carte = ?').get(id) as { statut: string; sync_id: string | null } | undefined;
  if (carte?.statut === 'DOUBLON') {
    throw new Error("Action refusée : cette carte est déclarée en doublon et ne peut plus être émargée. Contactez un administrateur pour vérifier ou annuler cette déclaration.");
  }

  // Verrou DELIVRE (plan de correction/annulation d'un émargement Apurement erroné, validé) :
  // la resaisie silencieuse d'une fiche déjà déchargée écrasait auparavant l'émargement existant
  // sans trace d'audit (bug d'origine documenté dans le plan). Redirection explicite vers le
  // nouveau flux tracé (corrigerApurementRetirant/annulerApurementDechargement ci-dessous),
  // seul moyen désormais de modifier une fiche DELIVRE.
  if (carte?.statut === 'DELIVRE') {
    throw new Error("Action refusée : cette carte a déjà été déchargée. Utilisez l'onglet \"Cartes déchargées\" pour corriger ou annuler cet émargement (action tracée).");
  }

  const result = db.prepare(`
    UPDATE t_cartes
    SET statut = 'DELIVRE',
        date_delivrance = ?,
        nom_retirant = ?,
        num_retirant = ?,
        relation_retirant = ?,
        agent_distributeur = ?,
        updated_at = ?,
        action_at = ?,
        is_dirty = 1
    WHERE id_carte = ?
  `).run(
    fields.date_delivrance,
    fields.nom_retirant.trim().toUpperCase(),
    fields.num_retirant.trim(),
    fields.relation_retirant.trim(),
    fields.agent_distributeur.trim(),
    now,
    now,
    id
  );

  // Synchronisation Supabase (même modèle que delivrerCarte()/transfererCarte() ci-dessus) :
  // l'émargement rétroactif du cahier historique (Apurement) modifiait t_cartes localement
  // sans jamais enfiler l'UPDATE vers Supabase — carte durablement désynchronisée entre postes.
  if (carte?.sync_id) {
    const updatedCarte = db.prepare('SELECT * FROM t_cartes WHERE id_carte = ?').get(id) as any;
    enqueueOutbox(carte.sync_id, 't_cartes', 'UPDATE', updatedCarte);
    if (networkMonitor.getState() === 'ONLINE') {
      // forceCards=true : correction/mutation unitaire (émargement rétroactif du cahier
      // historique), jamais un import massif — doit échapper au toggle "Envoi Automatique"
      // (même principe que autoEnqueueCorrection() plus haut).
      scheduleOutboxProcessing(true);
    }
  }

  return result;
}

/**
 * Vérifie la fenêtre de tolérance "jour même" pour la correction/annulation d'un émargement
 * Apurement (plan validé — correction/annulation d'un émargement Apurement erroné).
 * Comparaison sur `action_at` (horodatage de l'action métier locale — insensible aux
 * réécritures d'`updated_at` par la synchro réseau, lot 2), pas sur `date_delivrance`
 * (saisie libre du cahier historique) — même convention que getApurementStats/
 * getApurementCardsTodayPaginated (stats.queries.ts). Liste blanche explicite des rôles admin
 * (SUPER ADMIN/ADMINISTRATEUR_SITE/ADMIN_CENTRE) : eux seuls n'ont aucune fenêtre de temps ni
 * d'auteur à respecter (déjà cloisonnés par site/centre en amont). Tout rôle non-admin —
 * OPERATEUR_APUREMENT comme tout rôle actif imprévu (ex. compte multi-rôle dont le rôle actif
 * de session diffère du rôle nominal détenteur du gate IPC grossier) — est restreint par défaut
 * à ses propres émargements du jour même. Correctif P0 (audit sécurité août 2026) : l'ancienne
 * logique en liste noire (`role !== 'OPERATEUR_APUREMENT'`) laissait passer sans restriction tout
 * rôle actif autre que ces deux catégories.
 */
function assertApurementToleranceWindow(
  carte: { agent_distributeur: string | null; action_at: string | null },
  currentUser?: { role: string; login?: string }
): void {
  const ADMIN_ROLES = ['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE'];
  if (!currentUser || ADMIN_ROLES.includes(currentUser.role)) return;

  if ((carte.agent_distributeur || '').trim().toUpperCase() !== (currentUser.login || '').trim().toUpperCase()) {
    throw new Error("Action refusée : vous ne pouvez corriger ou annuler que vos propres émargements. Contactez un administrateur.");
  }

  const todayStr = new Date().toISOString().split('T')[0];
  const dTomorrow = new Date();
  dTomorrow.setDate(dTomorrow.getDate() + 1);
  const tomorrowStr = dTomorrow.toISOString().split('T')[0];
  const actionAt = carte.action_at || '';
  if (!(actionAt >= todayStr && actionAt < tomorrowStr)) {
    throw new Error("Action refusée : le délai de correction du jour même est dépassé. Contactez un administrateur (SUPER ADMIN / ADMINISTRATEUR_SITE / ADMIN_CENTRE) pour corriger cet émargement.");
  }
}

/**
 * Cas B (plan validé — correction/annulation d'un émargement Apurement erroné) : corrige les
 * champs du retirant d'une carte déjà déchargée (statut DELIVRE inchangé) — mauvaise carte non
 * concernée, seules les informations saisies étaient erronées. Ne touche JAMAIS
 * `agent_distributeur` (trace historique de qui a déchargé initialement, jamais réécrite — même
 * principe que `doublon_declare_par` face à `doublon_annule_par`). Motif obligatoire. RBAC mixte
 * vérifié dans la même transaction que la lecture de la carte (élimine tout TOCTOU) :
 * OPERATEUR_APUREMENT limité à ses propres émargements du jour même (assertApurementToleranceWindow
 * ci-dessus), sinon réservé aux rôles admin. Le RBAC grossier (liste de rôles autorisés) reste
 * appliqué côté handler IPC (cartes:corrigerApurement), jamais ici — architecture identique à
 * declarerDoublon/annulerDeclarationDoublon ci-dessus. Retourne `{ result, before }` : `before`
 * (valeurs des champs retirant avant correction) alimente le JSON `details` de l'audit
 * (t_audit_log/t_logs), même convention que declarerDoublon pour `statut_avant_doublon`.
 */
export function corrigerApurementRetirant(
  id: number,
  fields: { date_delivrance: string; nom_retirant: string; num_retirant: string; relation_retirant: string },
  motif: string,
  currentUser?: { role: string; site_id?: number; id_user?: number; login?: string; centre_id?: number }
) {
  const db = getDatabase()!;

  const siteIdToUse = currentUser?.role === 'SUPER ADMIN' ? null : (currentUser?.site_id ?? null);

  const runTx = db.transaction(() => {
    const carte = db.prepare(`
      SELECT sync_id, site_id, centre_id, statut, agent_distributeur, updated_at, action_at,
             date_delivrance, nom_retirant, num_retirant, relation_retirant
      FROM t_cartes WHERE id_carte = ? AND (? IS NULL OR site_id = ?)
    `).get(id, siteIdToUse, siteIdToUse) as {
      sync_id: string | null; site_id: number; centre_id: number | null; statut: string;
      agent_distributeur: string | null; updated_at: string | null; action_at: string | null;
      date_delivrance: string | null; nom_retirant: string | null; num_retirant: string | null; relation_retirant: string | null;
    } | undefined;

    if (!carte) {
      throw new Error("Carte introuvable, ou accès non autorisé pour votre site.");
    }

    if (currentUser && currentUser.role === 'ADMIN_CENTRE') {
      if (carte.centre_id !== currentUser.centre_id || carte.site_id !== currentUser.site_id) {
        throw new Error("Action refusée : Cette carte appartient à un autre centre de distribution.");
      }
    }

    if (carte.statut !== 'DELIVRE') {
      throw new Error("Cette carte n'est pas (ou plus) déchargée — aucune correction à effectuer.");
    }

    assertApurementToleranceWindow(carte, currentUser);

    const now = new Date().toISOString();
    const before = {
      date_delivrance: carte.date_delivrance,
      nom_retirant: carte.nom_retirant,
      num_retirant: carte.num_retirant,
      relation_retirant: carte.relation_retirant
    };

    const query = `
      UPDATE t_cartes SET
        date_delivrance = @date_delivrance,
        nom_retirant = @nom_retirant,
        num_retirant = @num_retirant,
        relation_retirant = @relation_retirant,
        apurement_correction_par = @correction_par,
        apurement_correction_le = @now,
        apurement_correction_motif = @motif,
        updated_at = @now,
        action_at = @now,
        updated_by = @updated_by,
        is_dirty = 1
      WHERE id_carte = @id
    `;

    const params: any = {
      id,
      date_delivrance: fields.date_delivrance,
      nom_retirant: fields.nom_retirant.trim().toUpperCase(),
      num_retirant: fields.num_retirant.trim(),
      relation_retirant: fields.relation_retirant.trim(),
      correction_par: currentUser?.login || 'ADMIN',
      motif,
      now,
      updated_by: currentUser?.id_user || null
    };

    const result = db.prepare(query).run(params);

    if (result.changes === 0) {
      throw new Error("Erreur lors de la correction de l'émargement.");
    }

    if (carte.sync_id) {
      const updatedCarte = db.prepare('SELECT * FROM t_cartes WHERE id_carte = ?').get(id) as any;
      enqueueOutbox(carte.sync_id, 't_cartes', 'UPDATE', updatedCarte);
      if (networkMonitor.getState() === 'ONLINE') {
        // forceCards=true : correction unitaire (retirant), jamais un import massif — doit
        // échapper au toggle "Envoi Automatique" (même principe que autoEnqueueCorrection()).
        scheduleOutboxProcessing(true);
      }
    }

    return { result, before };
  });

  // Filet de rattrapage FTS5 — voir commentaire équivalent dans declarerDoublon() ci-dessus.
  try {
    return runTx();
  } catch (err: any) {
    if (err.code === 'SQLITE_CORRUPT_VTAB' || (err.message && (err.message.includes('malformed') || err.message.includes('corrupt')))) {
      log.warn('[corrigerApurementRetirant] FTS5 shadow tables corrompues. Suppression du trigger pour correction sécurisée...');
      db.exec('DROP TRIGGER IF EXISTS trg_cartes_au;');
      const result = runTx();
      log.info('[corrigerApurementRetirant] Correction exécutée sans FTS5. Reset nucléaire planifié en arrière-plan...');
      nuclearResetFts5();
      return result;
    }
    throw err;
  }
}

/**
 * Cas A (plan validé — correction/annulation d'un émargement Apurement erroné) : annule
 * complètement un déchargement erroné (mauvaise carte émargée) — retour à `EN STOCK`, champs du
 * retirant remis à NULL (une carte redevenue disponible n'affiche plus un retirant erroné,
 * valeur effacée conservée dans le JSON d'audit). Motif obligatoire. Même architecture RBAC que
 * corrigerApurementRetirant ci-dessus (fenêtre de tolérance jour même pour OPERATEUR_APUREMENT,
 * vérifiée dans la même transaction que la lecture de la carte). Retourne `{ result, before }`.
 */
export function annulerApurementDechargement(
  id: number,
  motif: string,
  currentUser?: { role: string; site_id?: number; id_user?: number; login?: string; centre_id?: number }
) {
  const db = getDatabase()!;

  const siteIdToUse = currentUser?.role === 'SUPER ADMIN' ? null : (currentUser?.site_id ?? null);

  const runTx = db.transaction(() => {
    const carte = db.prepare(`
      SELECT sync_id, site_id, centre_id, statut, agent_distributeur, updated_at, action_at,
             date_delivrance, nom_retirant, num_retirant, relation_retirant, centre_retrait
      FROM t_cartes WHERE id_carte = ? AND (? IS NULL OR site_id = ?)
    `).get(id, siteIdToUse, siteIdToUse) as {
      sync_id: string | null; site_id: number; centre_id: number | null; statut: string;
      agent_distributeur: string | null; updated_at: string | null; action_at: string | null;
      date_delivrance: string | null; nom_retirant: string | null; num_retirant: string | null;
      relation_retirant: string | null; centre_retrait: string | null;
    } | undefined;

    if (!carte) {
      throw new Error("Carte introuvable, ou accès non autorisé pour votre site.");
    }

    if (currentUser && currentUser.role === 'ADMIN_CENTRE') {
      if (carte.centre_id !== currentUser.centre_id || carte.site_id !== currentUser.site_id) {
        throw new Error("Action refusée : Cette carte appartient à un autre centre de distribution.");
      }
    }

    if (carte.statut !== 'DELIVRE') {
      throw new Error("Cette carte n'est pas (ou plus) déchargée — aucune annulation à effectuer.");
    }

    assertApurementToleranceWindow(carte, currentUser);

    const now = new Date().toISOString();
    const before = {
      statut: carte.statut,
      date_delivrance: carte.date_delivrance,
      nom_retirant: carte.nom_retirant,
      num_retirant: carte.num_retirant,
      relation_retirant: carte.relation_retirant,
      agent_distributeur: carte.agent_distributeur,
      centre_retrait: carte.centre_retrait
    };

    const query = `
      UPDATE t_cartes SET
        statut = 'EN STOCK',
        date_delivrance = NULL,
        nom_retirant = NULL,
        num_retirant = NULL,
        relation_retirant = NULL,
        agent_distributeur = NULL,
        centre_retrait = NULL,
        apurement_annulation_par = @annulation_par,
        apurement_annulation_le = @now,
        apurement_annulation_motif = @motif,
        updated_at = @now,
        action_at = @now,
        updated_by = @updated_by,
        is_dirty = 1
      WHERE id_carte = @id
    `;

    const params: any = {
      id,
      annulation_par: currentUser?.login || 'ADMIN',
      motif,
      now,
      updated_by: currentUser?.id_user || null
    };

    const result = db.prepare(query).run(params);

    if (result.changes === 0) {
      throw new Error("Erreur lors de l'annulation de l'émargement.");
    }

    if (carte.sync_id) {
      const updatedCarte = db.prepare('SELECT * FROM t_cartes WHERE id_carte = ?').get(id) as any;
      enqueueOutbox(carte.sync_id, 't_cartes', 'UPDATE', updatedCarte);
      if (networkMonitor.getState() === 'ONLINE') {
        // forceCards=true : annulation unitaire d'un émargement, jamais un import massif —
        // doit échapper au toggle "Envoi Automatique" (même principe que autoEnqueueCorrection()).
        scheduleOutboxProcessing(true);
      }
    }

    return { result, before };
  });

  // Filet de rattrapage FTS5 — voir commentaire équivalent dans declarerDoublon() ci-dessus.
  try {
    return runTx();
  } catch (err: any) {
    if (err.code === 'SQLITE_CORRUPT_VTAB' || (err.message && (err.message.includes('malformed') || err.message.includes('corrupt')))) {
      log.warn('[annulerApurementDechargement] FTS5 shadow tables corrompues. Suppression du trigger pour annulation sécurisée...');
      db.exec('DROP TRIGGER IF EXISTS trg_cartes_au;');
      const result = runTx();
      log.info('[annulerApurementDechargement] Annulation exécutée sans FTS5. Reset nucléaire planifié en arrière-plan...');
      nuclearResetFts5();
      return result;
    }
    throw err;
  }
}

export function updateCarteRangementAndStatusRapid(identifiant: string, rangement: string, currentUser?: { role: string; site_id?: number; centre_id?: number; id_user?: number; login?: string }) {
  const db = getDatabase()!;
  const now = new Date().toISOString();
  const cleanedId = identifiant.trim().toUpperCase();
  const targetRangement = rangement.trim().toUpperCase();

  // Sécurité (cloisonnement §3) : pour tout rôle non-SUPER-ADMIN, la recherche par identifiant
  // (num_secu) est restreinte au site de l'appelant — absent avant ce correctif (seul appelant :
  // cartes:inventairePhysiqueScan, aucun autre consommateur trouvé dans le code).
  // site_id/centre_id ajoutés à la SELECT pour permettre le recalcul de centre_id ci-dessous.
  const scoped = currentUser && currentUser.role !== 'SUPER ADMIN';
  // Audit 2026-10-26 (point 10, affiné par NR-03) : la recherche ignore les cartes supprimées
  // (is_dirty = -1, convention de suppression logique du fichier) et ne tranche plus au hasard
  // (ancien `LIMIT 1`). declarerDoublon() passe le statut en 'DOUBLON' sur place en conservant
  // le num_secu : l'original EN STOCK et sa copie DOUBLON partagent donc légitimement un
  // num_secu. On lit donc tous les candidats non supprimés (LIMIT 20 : borne mémoire, large
  // devant le nombre de copies plausible) triés par id_carte (ordre déterministe), puis :
  //   - 0 candidat                  -> « Carte introuvable » ;
  //   - exactement 1 EN STOCK       -> c'est elle qui est rangée (les autres statuts sont ignorés) ;
  //   - >= 2 EN STOCK               -> refus « Plusieurs cartes » (ambiguïté réelle) ;
  //   - 0 EN STOCK, >= 1 candidat   -> refus « Carte au statut X », X = statut du premier
  //                                    candidat (plus petit id_carte), choix déterministe.
  // Tous les refus se font AVANT toute écriture (ni t_cartes, ni t_outbox, ni t_logs).
  // `statut` est dans la SELECT pour ces gardes. Lecture seule : aucun effet de bord avant les refus.
  const candidates = (scoped
    ? db.prepare(`SELECT id_carte, noms, prenoms, num_secu, rangement, sync_id, site_id, centre_id, statut FROM t_cartes WHERE UPPER(num_secu) = ? AND site_id = ? AND is_dirty != -1 ORDER BY id_carte LIMIT 20`).all(cleanedId, currentUser!.site_id)
    : db.prepare(`SELECT id_carte, noms, prenoms, num_secu, rangement, sync_id, site_id, centre_id, statut FROM t_cartes WHERE UPPER(num_secu) = ? AND is_dirty != -1 ORDER BY id_carte LIMIT 20`).all(cleanedId)) as any[];

  if (candidates.length === 0) {
    return { success: false, message: "Carte introuvable avec cet identifiant." };
  }
  const enStock = candidates.filter((c) => c.statut === 'EN STOCK');
  if (enStock.length > 1) {
    return { success: false, message: "Plusieurs cartes portent ce numéro : à vérifier par un responsable." };
  }

  // Garde de statut : le scan ne « range » qu'une carte réellement EN STOCK. Sans cette garde,
  // une carte DELIVRE/DOUBLON/DISTRIBUEE/RETIRE/ANNULE/BROUILLON était silencieusement remise
  // en 'EN STOCK' (preuve de retrait contournée). Refus = AUCUNE écriture (ni t_cartes, ni
  // t_outbox, ni t_logs) ; le renderer affiche déjà `message` en toast d'erreur.
  if (enStock.length === 0) {
    return { success: false, message: `Carte au statut ${candidates[0].statut} : à signaler à un responsable.` };
  }
  const carte = enStock[0];

  // Recalcul centre_id à partir du nouveau rangement — même règle que updateRangementEtFiche()
  // (repli sur la valeur déjà en base si aucun préfixe ne matche). Cloisonnement §3 : le siteId
  // utilisé est toujours celui de la carte (carte.site_id), jamais celui de l'utilisateur.
  const resolvedCentreId = resolveCentreIdFromPrefix(targetRangement, carte.site_id);
  const newCentreId = resolvedCentreId ?? (carte.centre_id ?? null);
  const centreChanged = newCentreId !== (carte.centre_id ?? null);

  const query = `
    UPDATE t_cartes
    SET statut = 'EN STOCK',
        rangement = ?,
        centre_id = ?,
        updated_at = ?,
        action_at = ?,
        is_dirty = 1
    WHERE id_carte = ?
  `;

  // Atomicité (skill moteur-sync-offline-first / audit non-régression P1) : l'UPDATE et
  // l'INSERT t_logs CENTRE_CARTE_RECALCULE doivent former une seule transaction SQLite —
  // fusionnée ici avec le garde-fou FTS5 déjà existant (retry sur l'ensemble de runTx(), même
  // raisonnement que delivrerCarte() ci-dessus : en cas d'erreur, SQLite annule intégralement
  // le premier essai, donc rejouer runTx() dans son ensemble est sûr, sans état partiel).
  const runTx = db.transaction(() => {
    db.prepare(query).run(targetRangement, newCentreId, now, now, carte.id_carte);

    if (centreChanged) {
      // t_logs — mêmes colonnes/action que updateRangementEtFiche() ci-dessus ('CENTRE_CARTE_RECALCULE').
      const detailMsg = `Centre recalculé pour la carte ID ${carte.id_carte} suite à un scan d'inventaire (rangement "${targetRangement}") : centre_id ${carte.centre_id ?? 'NULL'} -> ${newCentreId}.`;
      const valeurApres = JSON.stringify({ id_carte: carte.id_carte, centre_id_avant: carte.centre_id ?? null, centre_id_apres: newCentreId, rangement: targetRangement });
      try {
        db.prepare(`
          INSERT INTO t_logs (id_user, login_user, action, detail, valeur_apres, sync_id, is_dirty, site_id, centre_id)
          VALUES (?, ?, 'CENTRE_CARTE_RECALCULE', ?, ?, ?, 1, ?, ?)
        `).run(
          currentUser?.id_user || null,
          currentUser?.login || 'SYSTEM',
          detailMsg,
          valeurApres,
          uuidv4(),
          carte.site_id,
          newCentreId
        );
      } catch (err) {
        log.error('Failed to log CENTRE_CARTE_RECALCULE:', err);
      }
    }
  });

  // Même garde-fou FTS5 que delivrerCarte()/transfererCarte()/updateCarte() (voir plus haut) :
  // cette UPDATE touche toujours `rangement`, donc déclenche systématiquement trg_cartes_au,
  // qui peut remonter "database disk image is malformed" en cas de corruption des shadow
  // tables FTS5 (incident confirmé sur ce chemin précis, cartes:inventairePhysiqueScan).
  try {
    runTx();
  } catch (err: any) {
    if (err.code === 'SQLITE_CORRUPT_VTAB' || (err.message && (err.message.includes('malformed') || err.message.includes('corrupt')))) {
      log.warn('[updateCarteRangementAndStatusRapid] FTS5 shadow tables corrompues. Suppression du trigger pour mise à jour sécurisée...');
      db.exec('DROP TRIGGER IF EXISTS trg_cartes_au;');
      runTx();
      log.info('[updateCarteRangementAndStatusRapid] Mise à jour exécutée sans FTS5. Reset nucléaire planifié en arrière-plan...');
      nuclearResetFts5();
    } else {
      throw err;
    }
  }

  // Synchronisation Supabase (même modèle que delivrerCarte()/transfererCarte() ci-dessus) —
  // placé après confirmation du succès de l'UPDATE (guard FTS5 ci-dessus) pour ne jamais
  // enfiler un payload correspondant à une écriture qui aurait échoué.
  if (carte.sync_id) {
    const updatedCarte = db.prepare('SELECT * FROM t_cartes WHERE id_carte = ?').get(carte.id_carte) as any;
    enqueueOutbox(carte.sync_id, 't_cartes', 'UPDATE', updatedCarte);
    if (networkMonitor.getState() === 'ONLINE') {
      // forceCards=true : correction unitaire (scan d'inventaire physique), jamais un import
      // massif — doit échapper au toggle "Envoi Automatique" (même principe que autoEnqueueCorrection()).
      scheduleOutboxProcessing(true);
    }
  }

  return {
    success: true,
    carte: {
      ...carte,
      rangement: targetRangement,
      centre_id: newCentreId
    }
  };
}

export function searchAllRecords(siteId: number, filters: QualityFilters, limit: number = 50) {
  const db = getDatabase()!;
  
  let conditionsCartes = 'site_id = @siteId';
  let conditionsAnomalies = 'site_id = @siteId';
  const params: any = { siteId, limit };
  
  if (filters?.nom) {
    const tokens = filters.nom.trim().split(/\s+/).filter(t => t.length > 0);
    if (tokens.length > 0) {
      const ftsString = tokens.map(t => `"${t.replace(/"/g, '')}"*`).join(' AND ');
      conditionsCartes += ` AND id_carte IN (SELECT rowid FROM t_cartes_fts WHERE t_cartes_fts MATCH @ftsQuery)`;
      conditionsAnomalies += ` AND id IN (SELECT rowid FROM t_anomalies_fts WHERE t_anomalies_fts MATCH @ftsQuery)`;
      params.ftsQuery = ftsString;
    }
  }
  if (filters?.contact) {
    conditionsCartes += ` AND contact LIKE @contact`;
    conditionsAnomalies += ` AND contact LIKE @contact`;
    params.contact = `%${filters.contact}%`;
  }
  if (filters?.ddn) {
    conditionsCartes += ` AND date_de_naissance = @ddn`;
    conditionsAnomalies += ` AND date_de_naissance = @ddn`;
    params.ddn = filters.ddn;
  }
  if (filters?.lieu) {
    conditionsCartes += ` AND lieu_de_naissance LIKE @lieu`;
    conditionsAnomalies += ` AND lieu_de_naissance LIKE @lieu`;
    params.lieu = `%${filters.lieu}%`;
  }

  const query = `
    SELECT 
      'carte_' || id_carte AS virtual_id,
      id_carte AS original_id,
      noms,
      prenoms,
      date_de_naissance,
      num_secu,
      contact,
      'Valide' AS record_type,
      statut AS status_or_anomaly
    FROM t_cartes
    WHERE ${conditionsCartes}
    
    UNION ALL
    
    SELECT 
      'anomalie_' || id AS virtual_id,
      id AS original_id,
      noms,
      prenoms,
      date_de_naissance,
      num_secu,
      contact,
      'En Anomalie' AS record_type,
      type_anomalie AS status_or_anomaly
    FROM t_import_anomalies
    WHERE ${conditionsAnomalies}
    
    ORDER BY noms, prenoms
    LIMIT @limit
  `;

  return db.prepare(query).all(params);
}

export function getRecordForCorrection(originalId: number | string, recordType: string, siteId?: number) {
  const db = getDatabase()!;
  if (recordType === 'Valide') {
    if (siteId !== undefined && siteId !== null) {
      return db.prepare(`SELECT * FROM t_cartes WHERE id_carte = ? AND site_id = ?`).get(originalId, siteId);
    }
    return db.prepare(`SELECT * FROM t_cartes WHERE id_carte = ?`).get(originalId);
  } else if (recordType === 'En Anomalie') {
    if (siteId !== undefined && siteId !== null) {
      return db.prepare(`SELECT * FROM t_import_anomalies WHERE id = ? AND site_id = ?`).get(originalId, siteId);
    }
    return db.prepare(`SELECT * FROM t_import_anomalies WHERE id = ?`).get(originalId);
  }
  return null;
}

/**
 * Compte le nombre de brouillons pour un agent sur un site.
 */
export function countDrafts(siteId: number, userId: number): number {
  const db = getDatabase()!;
  const row = db.prepare(`
    SELECT COUNT(*) as c FROM t_cartes 
    WHERE site_id = ? AND created_by = ? AND statut = 'BROUILLON' AND is_dirty != -1
  `).get(siteId, userId) as { c: number };
  return row?.c || 0;
}

/**
 * Publie tous les brouillons d'un agent pour un site.
 * Change leur statut en 'EN STOCK' et les enfile dans la t_outbox.
 *
 * Garde-fou (non-régression) : un BROUILLON dont la date de naissance est
 * invalide/vide n'est PAS promu en EN STOCK (une carte "réelle" ne doit
 * jamais entrer en base avec une date invalide) — il reste BROUILLON,
 * is_dirty=1, et n'est pas enfilé dans l'outbox (pas besoin de synchro
 * puisqu'il reste un brouillon local). Ces cartes sont comptabilisées à
 * part dans skippedInvalidDateCount pour que l'agent sache qu'il doit
 * encore les corriger. Les cartes déjà EN STOCK/DELIVRE re-modifiées ne
 * sont pas des brouillons : elles ne sont pas concernées par cette
 * validation et continuent d'être enfilées normalement.
 */
export function publishDrafts(siteId: number, userId: number): { publishedCount: number; skippedInvalidDateCount: number; promotedCount: number } {
  const db = getDatabase()!;
  const now = new Date().toISOString();

  // Scanner uniquement les cartes modifiées appartenant à cet agent (brouillons ou corrections)
  const modifiedCartes = db.prepare(`
    SELECT * FROM t_cartes
    WHERE site_id = ? AND is_dirty = 1 AND created_by = ?
  `).all(siteId, userId) as any[];

  if (modifiedCartes.length === 0) {
    return { publishedCount: 0, skippedInvalidDateCount: 0, promotedCount: 0 };
  }

  let skippedInvalidDateCount = 0;
  // Nombre de brouillons réellement passés de BROUILLON à EN STOCK dans la transaction
  // (somme des .changes de l'UPDATE ci-dessous) — contrairement à publishedCount, qui inclut
  // aussi les cartes déjà EN STOCK encore is_dirty=1 ré-enfilées dans l'outbox.
  let promotedCount = 0;

  const tx = db.transaction(() => {
    const updateBrouillonStmt = db.prepare(`
      UPDATE t_cartes
      SET statut = 'EN STOCK', updated_at = ?, action_at = ?
      WHERE id_carte = ? AND statut = 'BROUILLON'
    `);

    for (const carte of modifiedCartes) {
      if (carte.statut === 'BROUILLON') {
        if (!isValidDateStrict(carte.date_de_naissance)) {
          // Date invalide/vide : le brouillon reste BROUILLON et n'est pas
          // enfilé vers l'outbox (rien à synchroniser tant qu'il n'est pas corrigé).
          skippedInvalidDateCount++;
          continue;
        }
        promotedCount += updateBrouillonStmt.run(now, now, carte.id_carte).changes;
        carte.statut = 'EN STOCK';
        carte.updated_at = now;
        carte.action_at = now;
      }

      const updatedCarte = db.prepare('SELECT noms, prenoms, date_de_naissance, lieu_de_naissance, num_secu, lieu_enrolement, contact, rangement, statut, date_delivrance, agent_saisie, nom_retirant, num_retirant, agent_distributeur, centre_retrait, cle_doublon, cle_doublon_flex, statut_physique, site_id, centre_id, poste_id, qr_code_data, created_by FROM t_cartes WHERE id_carte = ?').get(carte.id_carte) as any;

      enqueueOutbox(carte.sync_id, 't_cartes', 'UPDATE', {
        sync_id: carte.sync_id,
        ...updatedCarte,
        updated_at: carte.updated_at,
        // action_at : simple passager (carte est ici le résultat du SELECT * initial de
        // modifiedCartes, éventuellement mis à jour ci-dessus pour les BROUILLON promus) —
        // sans lui, mapCardPayload() enverrait action_at=null à l'envoi (outbox.service.ts),
        // alors que la ligne locale porte déjà la bonne valeur.
        action_at: carte.action_at
      });
    }
  });

  tx();

  const publishedCount = modifiedCartes.length - skippedInvalidDateCount;

  if (networkMonitor.getState() === 'ONLINE') {
    // Seuil Low-Memory (CLAUDE.md §2) : une publication ponctuelle (≤ 5 cartes)
    // est forcée en envoi immédiat comme les 10 autres mutations unitaires déjà
    // corrigées (092c9ad/b317ae1/3f219a7), indépendamment du toggle "Envoi
    // Automatique". Au-delà, on reste sur le comportement gaté par le toggle :
    // c'est un lot, à protéger comme les traitements de volume.
    const PUBLISH_DRAFTS_IMMEDIATE_THRESHOLD = 5;
    if (publishedCount > 0 && publishedCount <= PUBLISH_DRAFTS_IMMEDIATE_THRESHOLD) {
      scheduleOutboxProcessing(true);
    } else {
      scheduleOutboxProcessing();
    }
  }

  return { publishedCount, skippedInvalidDateCount, promotedCount };
}
