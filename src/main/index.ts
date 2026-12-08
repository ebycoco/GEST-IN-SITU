// ─── CHRONOMÈTRE DE DÉMARRAGE (COLD START) ─────────────────────────────────
// Doit être la toute première instruction exécutée dans le Main Process
// pour mesurer le temps total de démarrage de l'application.
const appStartTime = performance.now();
// ────────────────────────────────────────────────────────────────────────────

// ─── ENCODAGE UTF-8 (WINDOWS) ────────────────────────────────────────────────
// Force l'encodage UTF-8 sur stdout/stderr pour corriger la corruption CP850
// observée dans les terminaux Windows (code page 850 : "réussi" → "r├®ussi").
// Doit être exécuté AVANT tout appel à electron-log ou console.log.
if (process.platform === 'win32') {
  try {
    if (process.stdout.setEncoding) process.stdout.setEncoding('utf8');
    if (process.stderr.setEncoding) process.stderr.setEncoding('utf8');
  } catch (_) { /* non-fatal */ }
}
// ──────────────────────────────────────────────────────────────────────────────


import { app, BrowserWindow, ipcMain, Notification, shell, nativeTheme, dialog } from 'electron';
import { join, dirname } from 'path';
import { electronApp, optimizer, is } from '@electron-toolkit/utils';
import { initDatabase, getDatabase, setFtsMaintenanceBusyCheck } from './database/connection';
import { registerIpcHandlers, isImportActive } from './ipc/handlers';
import { recoveryMarkerPath, performRestore } from './database/recovery';
import { SCHEMA_VERSION } from './database/schema';
import { ensureSyncIds } from './database/queries/hierarchy.queries';
import { setupAutoUpdater, isUpdateReadyToInstall, triggerUpdateInstall } from './auto-updater';
import { loadInitialNavigation } from './startup-navigation';
import * as fs from 'fs';
import { initBackupScheduler, setBackupBusyCheck } from './backup';
import log from 'electron-log';
import { syncEngine } from './sync/sync-engine';
import { preloadUsersFromCloud } from './sync/downstream';
import { resetOutboxErrors } from './sync/outbox.service';

import { stopSessionHeartbeat, getSecureCurrentUser } from './auth/session-heartbeat';
import { openPreloadGate, isPreloadGateOpen } from './auth/preload-gate';
import { armOfflineBootUserRecovery, type OfflineBootRecoveryHandle } from './auth/offline-first-boot';
import { networkMonitor } from './sync/network-monitor';
import { getSupabaseClient } from './sync/supabase-client';
import { recordPresenceLogoutAndWait, isPresenceTrackedRole } from './sync/presence.service';
import { startClientVersionReporter, stopClientVersionReporter } from './sync/client-version.service';

// ─── ISOLATION DEV/PROD DU DOSSIER userData (SQLite + fichiers annexes) ────────
// Correctif P0 (QA terrain, août 2026) : en mode développement (`npm run dev`),
// Electron faisait pointer `userData` vers le même dossier que l'app packagée
// en production (%APPDATA%\gest-in-situ\...), donc vers la même base SQLite
// (comptes réels, dont un compte SUPER ADMIN réel), sans aucune séparation.
// Un lancement `npm run dev` redirige désormais `userData` vers un
// sous-dossier `dev` distinct — la production (app packagée,
// `app.isPackaged === true`) n'est jamais affectée, ni son chemin ni ses
// données déjà présentes.
// Garde supplémentaire : ne PAS rediriger si `--user-data-dir=...` est déjà
// passé explicitement en ligne de commande (switch natif Chromium/Electron).
// C'est le mécanisme dont dépend toute la suite e2e Playwright (voir
// e2e/fixtures/electron-app.ts) : chaque test lance l'app non empaquetée
// (`app.isPackaged === false`) sur un `userDataDir` temporaire jetable déjà
// pré-seedé (`<userDataDir>/data/gest_in_situ.db`) — sans cette garde, ce
// bloc ajouterait un sous-dossier `dev` inattendu et l'app ne retrouverait
// plus la base seedée par les tests.
// DOIT s'exécuter avant tout appel à `app.getPath('userData')` dans le cycle
// de vie du processus main (connection.ts::getDbPath/getBackupDir,
// checkPendingUpdateMarker ci-dessous, auto-updater.ts) — placé ici, au point
// d'entrée main, avant toute autre logique applicative.
const hasExplicitUserDataDir = process.argv.some((arg) => arg.startsWith('--user-data-dir='));
if (!app.isPackaged && !hasExplicitUserDataDir) {
  app.setPath('userData', join(app.getPath('userData'), 'dev'));
}
// ──────────────────────────────────────────────────────────────────────────────

// --- SÉCURITÉ CONTRE LES CRASHS GLOBAUX (MAIN PROCESS) ---
process.on('uncaughtException', (error) => {
  log.error('🚨 [FATAL] Exception non gérée dans le Main Process :', error);
});

process.on('unhandledRejection', (reason, promise) => {
  log.error('🚨 [FATAL] Rejet de promesse non géré à :', promise, 'Raison :', reason);
});

let mainWindow: BrowserWindow | null = null;
let splashWindow: BrowserWindow | null = null;
let isQuitting = false;
// Garde anti-réentrance du flush de présence à la fermeture (voir mainWindow.on('close')).
let isFlushingPresenceOnClose = false;
// Rattrapage du préchargement des comptes au retour du réseau (poste sans compte actif, P1-3) :
// armé au plus une fois par processus (voir src/main/auth/offline-first-boot.ts).
let offlineBootRecovery: OfflineBootRecoveryHandle | null = null;

// Sécurisation de l'instance unique
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  log.warn("🚨 Une autre instance de GEST-IN-SITU est déjà active. Fermeture de celle-ci.");
  app.quit();
  process.exit(0);
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

// ─── AFFICHAGE GARANTI DU SPLASH AVANT LE TRAVAIL SYNCHRONE DE DÉMARRAGE ─────
// initDatabase() (better-sqlite3, entièrement synchrone) bloque la boucle d'événements
// du processus principal, parfois ~16 s à froid. Si le splash n'est pas encore affiché
// à ce moment-là, l'événement 'ready-to-show' n'est traité qu'APRÈS ce blocage : l'agent
// ne voit rien et croit que l'application ne s'ouvre pas.
// createSplashWindow() renvoie donc une promesse que whenReady() attend avant
// initDatabase(). Elle se résout (ne rejette JAMAIS) sur le premier de ces cas :
//   - 'ready-to-show' : show(), puis SPLASH_PAINT_DELAY_MS pour laisser le système
//     peindre la fenêtre avant que le processus principal ne soit bloqué ;
//   - 'did-fail-load' / échec de loadFile() / fermeture du splash : on n'attend pas plus ;
//   - plafond SPLASH_SHOW_TIMEOUT_MS : le démarrage n'est jamais retardé au-delà.
// Le 'ready-to-show' reste branché même après le plafond (comportement d'origine :
// le splash s'affiche dès que possible). Aucune donnée retenue : les écouteurs sont
// à usage unique (once) et la fenêtre est fermée comme avant dans createWindow().
const SPLASH_SHOW_TIMEOUT_MS = 1500;
const SPLASH_PAINT_DELAY_MS = 100;
// Plafond d'attente de l'affichage RÉEL du splash, utilisé uniquement quand une migration est
// en attente (callback onMigrationPending) : le blocage synchrone qui suit peut durer plusieurs
// minutes, il faut donc que le message soit visible avant. Aucun impact sur un démarrage normal.
const SPLASH_ANNOUNCE_WAIT_MS = 10000;
// Plafond d'attente de la confirmation de frame (2 requestAnimationFrame côté renderer) après
// l'application du nouveau texte : rAF peut ne jamais tirer (fenêtre masquée/occultée).
const SPLASH_FRAME_CONFIRM_MS = 1000;
// Délai final après confirmation de frame : laisse le processus GPU/compositeur (séparé du main,
// donc non bloqué par la migration synchrone) présenter l'image soumise avant le gel du main.
// Budget cumulé max : SPLASH_ANNOUNCE_WAIT_MS + SPLASH_FRAME_CONFIRM_MS + ce délai (< 15 s de connection.ts).
const SPLASH_FINAL_PAINT_DELAY_MS = 700;
// Promesse résolue quand le splash est réellement affiché (ready-to-show + délai de peinture),
// ou abandonné (échec de chargement / fermeture). Contrairement à `shown`, elle n'est PAS
// plafonnée à SPLASH_SHOW_TIMEOUT_MS. Ne rejette jamais.
let splashActuallyShown: Promise<void> = Promise.resolve();

function createSplashWindow(): Promise<void> {
  let settleActual: () => void = () => undefined;
  splashActuallyShown = new Promise<void>((resolve) => {
    settleActual = resolve;
  });
  let settle: () => void = () => undefined;
  const shown = new Promise<void>((resolve) => {
    let done = false;
    let cap: NodeJS.Timeout | null = null;
    settle = (): void => {
      if (done) return;
      done = true;
      if (cap) clearTimeout(cap);
      resolve();
    };
    cap = setTimeout(() => {
      if (!done) log.warn(`[PERF] Splash non affiché après ${SPLASH_SHOW_TIMEOUT_MS} ms, démarrage poursuivi.`);
      settle();
    }, SPLASH_SHOW_TIMEOUT_MS);
  });

  splashWindow = new BrowserWindow({
    width: 480,
    height: 320,
    show: false,
    frame: false,
    transparent: false,
    resizable: false,
    center: true,
    alwaysOnTop: true,
    icon: join(__dirname, '../../resources/icon.ico'),
    webPreferences: {
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false
    },
    backgroundColor: '#0a0e27'
  });

  const splash = splashWindow;
  splash.once('ready-to-show', () => {
    if (splash.isDestroyed()) {
      settle();
      settleActual();
      return;
    }
    splash.show();
    log.info(`[PERF] Splash affiché à ${(performance.now() - appStartTime).toFixed(0)} ms`);
    setTimeout(() => {
      settle();
      settleActual();
    }, SPLASH_PAINT_DELAY_MS);
  });
  splash.webContents.once('did-fail-load', () => {
    settle();
    settleActual();
  });
  splash.once('closed', () => {
    settle();
    settleActual();
  });

  const splashPath = join(__dirname, '../../resources/splash.html');
  splash.loadFile(splashPath).catch((e) => {
    log.error('Erreur chargement splash.html:', e);
    settle();
    settleActual();
  });

  return shown;
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 700,
    show: false,
    frame: false,
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#0a0e27',
      symbolColor: '#8b8fa3',
      height: 36
    },
    icon: join(__dirname, '../../resources/icon.ico'),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false
    },
    backgroundColor: '#0a0e27'
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
    if (splashWindow && !splashWindow.isDestroyed()) {
      splashWindow.close();
      splashWindow = null;
    }
    // ─── COLD START CHRONO ───────────────────────────────────────────────────
    // Calcul du temps total entre le lancement du processus et l'affichage
    // de la fenêtre principale (temps de démarrage réel perçu par l'utilisateur).
    const coldStartMs = (performance.now() - appStartTime).toFixed(2);
    log.info(`[PERF] Cold Start — Application démarrée et prête en ${coldStartMs} ms`);
    // ────────────────────────────────────────────────────────────────────────
    if (is.dev) {
      mainWindow?.webContents.openDevTools({ mode: 'detach' });
    }

    // ─── DÉMARRAGE DIFFÉRÉ DU MOTEUR DE SYNCHRONISATION ──────────────────────
    // CRITIQUE : syncEngine.init() est appelé ICI (après ready-to-show) et non
    // plus dans le flux principal whenReady() pour garantir que :
    //   1. La fenêtre est entièrement visible avant le premier ping réseau
    //   2. Le NetworkMonitor ne sature pas le service réseau d'Electron avant
    //      que l'UI ait eu le temps de s'initialiser
    // Le paramètre delayMs=3000 ajoute un délai supplémentaire de 3s avant le
    // premier appel à handleNetworkChange, assurant une ouverture < 3s garantie.
    syncEngine.init(3000);
    log.info('[INIT] SyncEngine démarré (délai 3s) — fenêtre entièrement affichée.');
    // ────────────────────────────────────────────────────────────────────────

    // ─── DÉMARRAGE DIFFÉRÉ DU PRELOAD DES UTILISATEURS ───────────────────────
    // Retardé de 3.5s (après le premier ping SyncEngine) pour éviter que
    // SupabaseClient ne crashe le service réseau.
    // Porte de préchargement (plan site_id, P1-D) : le bouton de connexion reste désactivé jusqu'à
    // la fin du préchargement (20 s max), seul moment où les ids de site/centre sont réalignés.
    // Sans client Supabase (configuration absente, E2E isolé), le préchargement ne fait rien : pas de porte.
    const closePreloadGate = getSupabaseClient()
      ? openPreloadGate((isOpen) => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('auth:preload-status', isOpen);
      })
      : (): void => undefined;
    setTimeout(() => {
      // Garde de Premier Démarrage (Base Vide)
      let hasUsers = false;
      try {
        const db = getDatabase();
        if (db) {
          const userCountRow = db.prepare("SELECT COUNT(*) as count FROM t_users").get() as { count: number };
          hasUsers = userCountRow.count > 0;
        }
      } catch (err) {
        log.error('[INIT] Erreur lors de la vérification des utilisateurs locaux :', err);
      }

      if (hasUsers) {
        log.info('[INIT] Comptes locaux détectés (count > 0). Exécution de R1: preload silencieux en arrière-plan.');
        preloadUsersFromCloud().then(() => {
          log.info('[INIT] Preload silencieux terminé.');
        }).catch((err) => {
          log.warn('[INIT] Échec du preload silencieux (mode hors-ligne) :', err?.message);
        }).finally(() => {
          closePreloadGate();
          // P1-3 (audit 2026-10-31) : le compte seed désactivé garde COUNT(*) > 0, donc ni
          // app:checkFirstLaunch ni l'amorçage du sync-engine ne prennent le relais. Si ce
          // préchargement n'a laissé AUCUN compte actif (hors ligne, erreur cloud), on relance
          // preloadUsersFromCloud() au prochain passage ONLINE du NetworkMonitor, jusqu'au succès
          // (une tentative à la fois, écoute retirée après succès). Mêmes conditions que ci-dessus :
          // client Supabase requis (absent en E2E isolé). La porte de préchargement n'est pas rouverte.
          if (offlineBootRecovery) return;
          try {
            offlineBootRecovery = armOfflineBootUserRecovery({
              network: networkMonitor,
              countActiveUsers: () => {
                const db = getDatabase();
                if (!db) throw new Error('Base locale non initialisée');
                const row = db.prepare('SELECT COUNT(*) as count FROM t_users WHERE statut_actif = 1').get() as { count: number };
                return row.count;
              },
              preload: preloadUsersFromCloud,
              canPreload: () => !!getSupabaseClient(),
              isOnline: () => networkMonitor.getState() === 'ONLINE'
            });
          } catch (armErr: any) {
            log.warn('[INIT] Rattrapage du préchargement des comptes non armé (non bloquant) :', armErr?.message || armErr);
          }
        });
      } else {
        closePreloadGate();
        log.info('[INIT] Base locale vide (Nouvelle machine). On délègue le rapatriement à la page Login (forceGlobal).');
      }
    }, 3500);

  });

  mainWindow.on('close', (e) => {
    if (isQuitting) return;

    e.preventDefault();

    // Un flush de présence est déjà en cours (double clic sur la croix) : ne rien relancer ni
    // empiler, la fermeture déjà programmée aura lieu à la fin du flush (1,5 s au pire).
    if (isFlushingPresenceOnClose) return;

    try {
      const isSyncActive = syncEngine.isCurrentlySyncing();
      const isImporting = isImportActive();
      
      if (isSyncActive || isImporting) {
        const choice = dialog.showMessageBoxSync(mainWindow!, {
          type: 'warning',
          buttons: ['Forcer la fermeture', 'Attendre'],
          defaultId: 1,
          title: 'Opération en cours',
          message: 'Des écritures ou synchronisations sont actuellement actives. Fermer l\'application maintenant pourrait corrompre vos données.',
          detail: 'Veuillez patienter ou forcer la fermeture.'
        });
        
        if (choice === 1) {
          return;
        }
      }

      // ─── FILET DE SÉCURITÉ : MISE À JOUR PRÊTE → INSTALLATION VISIBLE ───────
      // Ajout strictement additif : si une mise à jour a été téléchargée
      // (isUpdateReadyToInstall(), src/main/auto-updater.ts), on déclenche ici
      // explicitement l'installation visible APRÈS le passage réussi de la
      // vérification sync/import ci-dessus — remplace uniquement ce chemin de
      // app.quit() par triggerUpdateInstall(), qui gère lui-même l'appel final
      // à app.quit() en interne (autoUpdater.quitAndInstall). Le chemin normal
      // (pas de mise à jour en attente, immense majorité des fermetures) est
      // inchangé : même comportement qu'avant (isQuitting = true; app.quit()).
      const proceedWithClose = (): void => {
        try {
          if (isUpdateReadyToInstall()) {
            log.info('[AutoUpdater] Mise à jour en attente détectée à la fermeture — déclenchement de l\'installation visible.');
            isQuitting = true;
            triggerUpdateInstall();
          } else {
            isQuitting = true;
            app.quit();
          }
        } catch (err) {
          log.error('Erreur lors du cycle de fermeture:', err);
          isQuitting = true;
          app.quit();
        }
      };

      // ─── PRÉSENCE AGENTS : DÉCONNEXION ÉCRITE À LA FERMETURE ──────────────────
      // Point d'insertion volontairement APRÈS tout contrôle annulable (dialogue
      // « Attendre » ci-dessus) et AVANT la fermeture effective (app.quit() comme
      // triggerUpdateInstall()). Le sync_id est capturé ICI, avant toute fonction qui
      // vide la session. Flux asynchrone : recordPresenceLogoutAndWait() est borné par un
      // timeout dur de 1,5 s et ne rejette jamais ; `.finally()` garantit donc que la
      // fermeture existante est retardée de 1,5 s au pire, jamais bloquée. Sans session /
      // sync_id : aucune attente (comportement inchangé). Sans réseau, la fonction retourne
      // immédiatement. SQLite n'est pas touchée (db.close() de will-quit inchangé).
      // Filtre de rôle : seul le rôle ACTIF de la session (getSecureCurrentUser(), jamais
      // une requête t_users — CLAUDE.md §3) suivi par la présence justifie l'attente ;
      // SUPER ADMIN / ADMINISTRATEUR_SITE n'ont aucune ligne de présence → fermeture directe.
      const closingUser = getSecureCurrentUser();
      const closingSyncId: string | undefined = closingUser?.sync_id;
      if (closingSyncId && isPresenceTrackedRole(closingUser?.role)) {
        isFlushingPresenceOnClose = true;
        void recordPresenceLogoutAndWait(closingSyncId)
          .catch(() => { /* ne rejette jamais ; filet de sécurité */ })
          .finally(() => {
            isFlushingPresenceOnClose = false;
            proceedWithClose();
          });
      } else {
        proceedWithClose();
      }
    } catch (err) {
      log.error('Erreur lors du cycle de fermeture:', err);
      isQuitting = true;
      app.quit();
    }
  });

  // Repère de mesure du démarrage (journal seul, aucun effet) : fin du chargement du renderer.
  mainWindow.webContents.once('did-finish-load', () => {
    log.info(`[PERF] Fenêtre principale chargée (did-finish-load) à ${(performance.now() - appStartTime).toFixed(0)} ms`);
  });

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url);
    return { action: 'deny' };
  });

  // Chargement initial : même cible qu'avant, avec une seule récupération si le Network Service
  // a été perdu pendant le démarrage (voir src/main/startup-navigation.ts).
  const win = mainWindow;
  const rendererUrl = process.env['ELECTRON_RENDERER_URL'];
  const loadInitialPage = is.dev && rendererUrl
    ? () => win.loadURL(rendererUrl)
    : () => win.loadFile(join(__dirname, '../renderer/index.html'));
  void loadInitialNavigation(loadInitialPage, { log, canRetry: () => !win.isDestroyed() });
}

// Window controls IPC
function setupWindowControls(): void {
  ipcMain.on('window:minimize', () => mainWindow?.minimize());
  ipcMain.on('window:maximize', () => {
    if (mainWindow?.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow?.maximize();
    }
  });
  ipcMain.on('window:close', () => mainWindow?.close());
  ipcMain.handle('window:isMaximized', () => mainWindow?.isMaximized());
}

// Notifications
function setupNotifications(): void {
  ipcMain.handle('notification:show', (_, { title, body }) => {
    if (Notification.isSupported()) {
      new Notification({ title, body, icon: join(__dirname, '../../resources/icon.ico') }).show();
    }
  });
}

// Theme
function setupTheme(): void {
  ipcMain.handle('theme:get', () => nativeTheme.shouldUseDarkColors ? 'dark' : 'light');
  ipcMain.handle('theme:set', (_, theme: 'dark' | 'light' | 'system') => {
    nativeTheme.themeSource = theme;
    return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
  });
}

// ─── FILET DE SÉCURITÉ : VÉRIFICATION DU MARQUEUR DE MISE À JOUR AU DÉMARRAGE ───
// Si triggerUpdateInstall() (src/main/auto-updater.ts) a écrit un marqueur
// juste avant la fermeture précédente, on compare ici la version effectivement
// démarrée à la version attendue. Purement déclaratif (log) : pas de UI, pas
// de nouvelle tentative — le marqueur est supprimé dans tous les cas après ce
// constat pour ne pas ré-évaluer indéfiniment aux démarrages suivants.
// Placé délibérément tôt, avant initDatabase(), pour ne dépendre d'aucune
// migration/état SQLite.
function checkPendingUpdateMarker(): void {
  const markerPath = join(app.getPath('userData'), 'pending-update.json');
  try {
    if (!fs.existsSync(markerPath)) return;

    const raw = fs.readFileSync(markerPath, 'utf-8');
    const marker = JSON.parse(raw) as { expectedVersion?: string; triggeredAt?: string };
    const currentVersion = app.getVersion();

    if (marker.expectedVersion === currentVersion) {
      log.info(`[AutoUpdater] Mise à jour vers v${currentVersion} confirmée au redémarrage (déclenchée le ${marker.triggeredAt}).`);
    } else {
      log.warn(`[AutoUpdater] Mise à jour vers v${marker.expectedVersion ?? '?'} non confirmée après redémarrage — l'app tourne toujours en v${currentVersion}.`);
    }
  } catch (err: any) {
    log.warn('[AutoUpdater] Erreur lors de la lecture du marqueur de mise à jour (non bloquant) :', err?.message || err);
  } finally {
    try {
      if (fs.existsSync(markerPath)) fs.unlinkSync(markerPath);
    } catch (err: any) {
      log.warn('[AutoUpdater] Échec de la suppression du marqueur de mise à jour :', err?.message || err);
    }
  }
}
// ──────────────────────────────────────────────────────────────────────────────

app.whenReady().then(async () => {
  log.info('GEST-IN-SITU starting...');

  // ─── AVERTISSEMENT : SESSION DEV CONNECTÉE À LA PRODUCTION SUPABASE ─────────
  // Incident QA (août 2026) : un `npm run dev` "nu" (mode `is.dev` sans
  // GEST_IN_SITU_E2E_DISABLE_SYNC=1) charge le `.env` de développement, qui
  // pointe délibérément vers le vrai projet Supabase de PRODUCTION
  // (comportement documenté et volontaire, electron.vite.config.ts:35-56 — ne
  // pas modifier). Un agent/développeur de test qui l'ignore peut synchroniser
  // par erreur avec des données réelles. Ce simple log rend le risque visible
  // dès le démarrage, sans changer aucun comportement de connexion réseau.
  if (is.dev && process.env.GEST_IN_SITU_E2E_DISABLE_SYNC !== '1') {
    log.warn(
      '⚠️ [DEV] Cette session de développement est connectée au projet Supabase de PRODUCTION réel (comportement voulu, electron.vite.config.ts). ' +
      'Pour isoler cette session (aucune synchro réseau), relancer avec GEST_IN_SITU_E2E_DISABLE_SYNC=1.'
    );
  }
  // ──────────────────────────────────────────────────────────────────────────────

  electronApp.setAppUserModelId('com.ebycoco.gest-in-situ');
  const splashShown = createSplashWindow();

  checkPendingUpdateMarker();

  // Attente bornée (1,5 s max, ne rejette jamais) : le splash doit être visible AVANT le
  // blocage synchrone de initDatabase(). Voir createSplashWindow().
  await splashShown;

  // Initialize database
  try {
    // Annonce sur le splash AVANT le blocage synchrone d'une migration (message constant, aucune
    // donnée externe injectée). Les erreurs sont journalisées ici ; connection.ts les avale aussi
    // et plafonne l'attente (MIGRATION_ANNOUNCE_TIMEOUT_MS) : le démarrage n'est jamais bloqué
    // indéfiniment par cette annonce. Le callback n'est appelé que si une migration est en attente.
    await initDatabase({
      onMigrationPending: async () => {
        try {
          // Le plafond de 1,5 s de whenReady() peut avoir laissé passer un splash pas encore
          // affiché : on attend ici son affichage réel (jusqu'à SPLASH_ANNOUNCE_WAIT_MS) AVANT que
          // le blocage synchrone de la migration ne démarre. La boucle d'événements est libre
          // pendant ces await, donc 'ready-to-show' est bien traité.
          let waitTimer: NodeJS.Timeout | null = null;
          await Promise.race([
            splashActuallyShown,
            new Promise<void>((resolve) => {
              waitTimer = setTimeout(resolve, SPLASH_ANNOUNCE_WAIT_MS);
            })
          ]);
          if (waitTimer) clearTimeout(waitTimer);
          if (!splashWindow || splashWindow.isDestroyed()) return;
          const message = "Optimisation de la base de données en cours… Ne fermez pas l'application (cela peut durer plusieurs minutes, une seule fois).";
          // Le JS applique le texte puis renvoie une Promise résolue après 2 requestAnimationFrame :
          // la 1re frame suivant la mutation DOM est produite/soumise au compositeur côté renderer.
          // Côté main, cette attente est plafonnée (SPLASH_FRAME_CONFIRM_MS) : timeout/erreur avalés.
          let frameTimer: NodeJS.Timeout | null = null;
          await Promise.race([
            splashWindow.webContents.executeJavaScript(
              `(function(){var e=document.getElementById('status');if(e){e.textContent=${JSON.stringify(message)};}` +
                `return new Promise(function(r){requestAnimationFrame(function(){requestAnimationFrame(function(){r(true);});});});})();`
            ),
            new Promise<void>((resolve) => {
              frameTimer = setTimeout(resolve, SPLASH_FRAME_CONFIRM_MS);
            })
          ]);
          if (frameTimer) clearTimeout(frameTimer);
          // Laisse le compositeur/GPU présenter l'image avant le blocage synchrone.
          await new Promise<void>((resolve) => setTimeout(resolve, SPLASH_FINAL_PAINT_DELAY_MS));
        } catch (err) {
          log.warn('[STARTUP] Mise à jour du message du splash impossible (ignoré) :', err);
        }
      }
    });
  } catch (dbErr: any) {
    if (dbErr?.code === 'RECOVERY_REQUIRED') {
      // Base existante dont la migration a échoué : aucune réinstallation, aucune écriture automatique.
      // Sortie unique : restauration explicite d'une sauvegarde validée, puis redémarrage.
      log.error('[STARTUP] Base en RECOVERY_REQUIRED, démarrage arrêté.', dbErr.info);
      // Le splash est désormais visible à ce stade et reste « toujours au premier plan » :
      // on le MASQUE (sans le détruire) pour qu'il ne couvre pas la boîte de dialogue (sans
      // parent) ci-dessous. Le détruire fermerait la dernière fenêtre et pourrait déclencher
      // 'window-all-closed' → app.quit() pendant que la boîte de dialogue est ouverte. La
      // référence est conservée ; ce chemin se termine toujours par app.exit()/relaunch, qui
      // libère la fenêtre.
      if (splashWindow && !splashWindow.isDestroyed()) {
        splashWindow.setAlwaysOnTop(false);
        splashWindow.hide();
      }
      const dbPath: string = dbErr.info.dbPath;
      const choice = dialog.showMessageBoxSync({
        type: 'error',
        title: 'GEST-IN-SITU — Base de données à restaurer',
        message: 'La mise à jour de la base locale a échoué.',
        detail:
          "Aucune donnée n'a été supprimée ni réinitialisée.\n\n" +
          `Snapshot de l'état en échec : ${dbErr.info.snapshotPath ?? 'non créé'}\n` +
          `Marqueur : ${recoveryMarkerPath(dbPath)}\n\n` +
          'Vous pouvez restaurer une sauvegarde valide (fichier .db) ou quitter et contacter le support.',
        buttons: ['Restaurer une sauvegarde…', 'Quitter'],
        defaultId: 1,
        cancelId: 1,
      });
      if (choice === 0) {
        const picked = dialog.showOpenDialogSync({
          title: 'Choisir une sauvegarde à restaurer',
          properties: ['openFile'],
          filters: [{ name: 'Base SQLite', extensions: ['db', 'sqlite'] }],
        });
        if (picked && picked[0]) {
          try {
            performRestore({
              sourcePath: picked[0],
              dbPath,
              backupDir: join(dirname(dbPath), 'backups_recovery'),
              liveDb: null,
              targetVersion: SCHEMA_VERSION,
            });
            log.warn(`[STARTUP] Restauration validée depuis ${picked[0]} : redémarrage.`);
            app.relaunch();
            app.exit(0);
            return;
          } catch (restoreErr: any) {
            log.error('[STARTUP] Restauration refusée :', restoreErr);
            dialog.showErrorBox(
              'GEST-IN-SITU — Restauration refusée',
              `${restoreErr.message}

Aucune modification n'a été appliquée à la base locale. Le marqueur RECOVERY_REQUIRED est conservé.`
            );
          }
        }
      }
      app.exit(1);
      return;
    }
    if (dbErr?.code === 'ESPACE_DISQUE_INSUFFISANT') {
      // Migration abandonnée avant toute écriture (schema.ts / migration-disk-guard.ts) : base intacte,
      // user_version inchangé, pas de RECOVERY_REQUIRED. Message clair puis arrêt : la migration
      // sera retentée au prochain lancement, une fois l'espace libéré. Splash masqué (même raison
      // que ci-dessus : il est « toujours au premier plan » et couvrirait la boîte de dialogue).
      log.error('[STARTUP] Espace disque insuffisant pour la migration, démarrage arrêté.', dbErr.message);
      if (splashWindow && !splashWindow.isDestroyed()) {
        splashWindow.setAlwaysOnTop(false);
        splashWindow.hide();
      }
      dialog.showErrorBox(
        'GEST-IN-SITU — Espace disque insuffisant',
        `${dbErr.userMessage ?? "Espace disque insuffisant pour mettre à jour la base : libérez de l'espace puis relancez l'application."}\n\n` +
          "Aucune donnée n'a été supprimée."
      );
      app.exit(1);
      return;
    }
    throw dbErr;
  }
  log.info('Database initialized');
  resetOutboxErrors();

  try {
    ensureSyncIds();
    log.info('Vérification et génération des sync_ids terminées.');
  } catch (err) {
    log.error('Échec de la correction automatique des sync_ids:', err);
  }

  // Create main window IMMÉDIATEMENT (non bloquant)
  createWindow();

  // Handler IPC pour que le Renderer puisse interroger l'état au montage (porte de préchargement,
  // src/main/auth/preload-gate.ts ; mises à jour poussées sur 'auth:preload-status').
  ipcMain.handle('auth:isPreloadingUsers', () => isPreloadGateOpen());

  // Le lancement effectif de preloadUsersFromCloud a été déplacé dans ready-to-show
  // pour éviter de saturer/crasher le network_service_instance_impl au démarrage.

  // Register IPC handlers
  if (mainWindow) {
    registerIpcHandlers(mainWindow);
    setupWindowControls();
    setupNotifications();
    setupTheme();
    
    // Injection de la référence fenêtre dans le SyncEngine pour permettre
    // l'envoi de notifications IPC discrètes vers le Renderer (footer "sync en cours").
    syncEngine.setMainWindow(mainWindow);

    // ⚠️ NOTE : syncEngine.init() est appelé dans le callback ready-to-show ci-dessus
    // (avec un délai de 3s) pour garantir que l'UI est visible avant tout ping réseau.

    // ─── HANDLER IPC : Bouton "Réessayer" de l'UI ──────────────────────────
    // Permet au Renderer de déclencher une nouvelle session de tentatives
    // de connexion après un état PERMANENT_OFFLINE.
    ipcMain.handle('network:retry', async () => {
      log.info('[IPC] network:retry reçu — déclenchement de retryConnection().');
      return syncEngine.retryConnection();
    });
  }

  // Garde « occupé » du contrôle FTS5 différé (connection.ts) : le contrôle synchrone est
  // reporté pendant une synchronisation/un transfert de masse, un import, ou une opération
  // destructrice tenant le verrou global du SyncEngine (purges locale, d'urgence et cloud via
  // acquireGlobalSyncLock). Injecté ici pour éviter que connection.ts importe sync/handlers.
  setFtsMaintenanceBusyCheck(
    () => syncEngine.isCurrentlySyncing() || syncEngine.isGlobalSyncLocked() || isImportActive()
  );
  // Même garde pour la sauvegarde quotidienne (backup.ts) : report d'1 h si occupé (sauf > 48 h).
  setBackupBusyCheck(
    () => syncEngine.isCurrentlySyncing() || syncEngine.isGlobalSyncLocked() || isImportActive()
  );

  // Auto-updater (production only / temporairement activé en dev)
  try {
    setupAutoUpdater(mainWindow!, syncEngine);
  } catch (updaterError: any) {
    log.warn("L'auto-updater n'a pas pu être initialisé (non bloquant) :", updaterError?.message || updaterError);
  }

  // Versions des postes (docs/PLAN_ECRAN_VERSIONS_POSTES.md) : planifie un essai de
  // déclaration ~20 s plus tard (timer unref, ou au premier retour en ligne). Retour
  // immédiat, aucune attente sur le chemin de démarrage, désactivé en dev (sauf
  // GIS_REPORT_VERSION_IN_DEV=1) ; toutes erreurs absorbées dans le service.
  startClientVersionReporter();

  if (!is.dev) {
    try {
      initBackupScheduler();
    } catch (backupError: any) {
      log.error("Le planificateur de sauvegarde n'a pas pu être initialisé :", backupError?.message || backupError);
    }
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });

  // ─── SURVEILLANCE RAM PÉRIODIQUE (ANTI-FUITE MÉMOIRE) ───────────────────
  // Cycle discret toutes les 5 minutes dans le Main Process.
  // Permet de détecter les fuites mémoires progressives avant le gel de l'IHM
  // sur les machines à 8 Go de RAM. Non-bloquant : setInterval est asynchrone
  // et n'occupe pas le thread principal.
  const RAM_MONITOR_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
  setInterval(() => {
    const mem = process.memoryUsage();
    const rssMb      = (mem.rss       / 1024 / 1024).toFixed(2);
    const heapTotMb  = (mem.heapTotal / 1024 / 1024).toFixed(2);
    const heapUsedMb = (mem.heapUsed  / 1024 / 1024).toFixed(2);
    const extMb      = (mem.external  / 1024 / 1024).toFixed(2);
    log.info(
      `[MONITORING RAM] RSS: ${rssMb} MB | Heap Total: ${heapTotMb} MB | Heap Used: ${heapUsedMb} MB | External: ${extMb} MB`
    );
    // Alerte si le Heap dépasse 500 MB (signe de fuite mémoire significative)
    if (mem.heapUsed > 500 * 1024 * 1024) {
      log.warn(
        `[ALERTE RAM] Consommation Heap élevée : ${heapUsedMb} MB. Risque de gel sur machine 8 Go.`
      );
    }
  }, RAM_MONITOR_INTERVAL_MS).unref(); // .unref() : n'empêche pas l'app de quitter proprement
  // ────────────────────────────────────────────────────────────────────────
});

app.on('window-all-closed', () => {
  stopSessionHeartbeat();
  if (process.platform !== 'darwin') app.quit();
});

app.on('will-quit', () => {
  // Versions des postes : timer de démarrage et écouteur réseau éventuels (ne lève jamais).
  stopClientVersionReporter();
  const db = getDatabase();
  if (db) {
    try {
      db.close();
      log.info('Database connection closed cleanly on quit.');
    } catch (err) {
      log.error('Error closing database connection:', err);
    }
  }
});
