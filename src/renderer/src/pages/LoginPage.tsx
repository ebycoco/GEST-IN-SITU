import { useState, useEffect, useRef, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuthStore } from '../stores/authStore';
import { Shield, Eye, EyeOff, Loader, Info } from 'lucide-react';
import toast from 'react-hot-toast';
import { confirmService } from '../components/confirmService';
import { buildWelcomeMessage, type WelcomeUser } from './loginWelcome';
import {
  canAutoRetry,
  normalizeNetworkState,
  recordAttempt,
  runFirstLaunchSetup,
  shouldShowOfflineBanner,
  type AutoRetryState,
  type NetworkKind,
  type SetupFailureReason
} from './loginFirstLaunch';

// Sondage du rapatriement des comptes (premier démarrage) : le vrai téléchargement est fait par
// le SyncEngine (runSyncInitiale -> preloadUsersFromCloud), quelques secondes après le démarrage.
const FIRST_LAUNCH_POLL_INTERVAL_MS = 1500;
const FIRST_LAUNCH_POLL_TIMEOUT_MS = 60000;

const SETUP_FAILURE_MESSAGES: Record<SetupFailureReason, string> = {
  unreachable: "🔴 Échec de la configuration — Le réseau Supabase est actuellement injoignable.",
  network_error: "🔴 Échec de la configuration — Une erreur réseau est survenue lors de la configuration.",
  no_accounts: "🔴 Échec de la configuration — Aucun compte agent récupéré depuis Supabase."
};

export default function LoginPage() {
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [showPwd, setShowPwd] = useState(false);
  const { login: doLogin, isLoading } = useAuthStore();
  const navigate = useNavigate();

  useEffect(() => {
    // Les logs de diagnostique IPC ont été supprimés ici s'ils n'étaient plus nécessaires, 
    // ou remplacés par l'initialisation de l'API.
  }, []);


  const proceedToDashboard = (user: WelcomeUser | null | undefined) => {
    // Toast personnalisé (nom, sinon prénom, sinon repli) — voir loginWelcome.ts
    toast.success(buildWelcomeMessage(user));
    // Le composant RoleRedirect (route index '/') gère la redirection
    // dynamique selon le rôle. Évite les routes hardcodées incorrectes.
    navigate('/');
  };


  const [showImportModal, setShowImportModal] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  // Mot de passe SUPER ADMIN requis par le handler IPC 'database:import' (fail-closed).
  // Conservé en mémoire uniquement le temps de la modale, jamais persisté.
  const [importPassword, setImportPassword] = useState('');
  const [showImportPwd, setShowImportPwd] = useState(false);

  const handleImportDatabase = async () => {
    setShowImportModal(false);
    setIsImporting(true);
    const toastId = toast.loading("Préparation de l'importation...");
    try {
      const res = await window.api.database.import(undefined, importPassword);
      if (res.success) {
        toast.success("Base de données importée avec succès ! Redémarrage...", { id: toastId });
      } else if (res.reason === 'cancelled') {
        toast.error("Importation annulée par l'utilisateur.", { id: toastId });
      } else if (res.reason === 'invalid_extension') {
        toast.error("Extension de fichier invalide. Requis: .db ou .sqlite", { id: toastId });
      } else if (res.reason === 'invalid_sqlite_header') {
        toast.error("Format de fichier SQLite invalide.", { id: toastId });
      } else if (res.reason === 'unauthorized') {
        toast.error("Mot de passe SUPER ADMIN incorrect.", { id: toastId });
      } else if (res.reason === 'invalid_database') {
        toast.error("Base refusée : fichier non valide, incompatible ou en échec d'intégrité. Aucune donnée n'a été modifiée.", { id: toastId, duration: 8000 });
      } else {
        toast.error(`Échec de l'importation : ${res.reason}`, { id: toastId });
      }
    } catch (err: any) {
      toast.error(`Erreur : ${err.message || err}`, { id: toastId });
    } finally {
      // Le mot de passe SUPER ADMIN ne doit jamais rester en mémoire au-delà de la tentative.
      setImportPassword('');
      setIsImporting(false);
    }
  };

  // États pour la première installation et la sécurité réseau
  const [isFirstLaunch, setIsFirstLaunch] = useState(false);
  const [isOnline, setIsOnline] = useState(window.navigator.onLine);
  const [setupStatus, setSetupStatus] = useState<'idle' | 'pulling' | 'success' | 'failed'>('idle');
  const [setupMessage, setSetupMessage] = useState('');
  // Dernier verdict réseau du main (null tant qu'aucun événement reçu) — sert à distinguer un
  // vrai hors-ligne d'un échec de configuration alors que le réseau est en ligne.
  const [mainNetworkKind, setMainNetworkKind] = useState<NetworkKind | null>(null);

  // Annulation de la configuration en cours (sondage inclus) : un seul run actif à la fois
  // (setupPullingRef) ; le démontage annule tout, donc aucun timer ni callback orphelin.
  const cancelSetupRef = useRef<(() => void) | null>(null);
  const setupPullingRef = useRef(false);
  // Miroirs en ref de l'état React : les écouteurs (DOM + IPC) sont posés UNE SEULE fois et lisent
  // ces refs, au lieu de se ré-abonner / relancer la détection à chaque changement d'état
  // (cause de la boucle d'appels IPC corrigée ici).
  const isFirstLaunchRef = useRef(false);
  const setupStatusRef = useRef<'idle' | 'pulling' | 'success' | 'failed'>('idle');
  const lastNetworkKindRef = useRef<NetworkKind | null>(null);
  // Politique de redéclenchement AUTOMATIQUE (retour en ligne) : >= 10 s entre deux tentatives,
  // 5 tentatives auto au maximum ; ensuite seul le bouton manuel relance.
  const autoRetryRef = useRef<AutoRetryState>({ attempts: 0, lastAttemptAt: null });

  const applyStatus = useCallback((status: 'idle' | 'pulling' | 'success' | 'failed', message: string) => {
    setupStatusRef.current = status;
    setSetupStatus(status);
    setSetupMessage(message);
  }, []);

  /**
   * Configuration du premier démarrage (voir runFirstLaunchSetup dans loginFirstLaunch.ts).
   *
   * Flux asynchrone : contrôle -> forcePing -> forceGlobal (non décisif) -> sondage borné de
   * checkFirstLaunch (1,5 s, 60 s max), seul juge. Garde : un run déjà actif => appel ignoré.
   * Un échec ('failed') ne redéclenche JAMAIS rien par lui-même. Sortie d'impasse : dès que
   * t_users est rempli, isFirstLaunch repasse à false et le formulaire s'affiche sans rechargement.
   */
  const triggerFirstLaunchSetup = useCallback(() => {
    if (setupPullingRef.current) return;
    if (cancelSetupRef.current) {
      cancelSetupRef.current();
      cancelSetupRef.current = null;
    }
    setupPullingRef.current = true;
    applyStatus('pulling', "🟡 Rapatriement des comptes agents en cours...");
    cancelSetupRef.current = runFirstLaunchSetup({
      forcePing: () => window.api.sync.forcePing(),
      forceGlobal: () => window.api.sync.forceGlobal(),
      checkFirstLaunch: () => window.api.app.checkFirstLaunch(),
      intervalMs: FIRST_LAUNCH_POLL_INTERVAL_MS,
      timeoutMs: FIRST_LAUNCH_POLL_TIMEOUT_MS,
      onConfigured: () => {
        cancelSetupRef.current = null;
        setupPullingRef.current = false;
        isFirstLaunchRef.current = false;
        setIsFirstLaunch(false);
        applyStatus('success', "🟢 Configuration réussie — Vous pouvez maintenant vous connecter.");
        toast.success("Configuration initiale terminée !");
      },
      onFailed: (reason: SetupFailureReason) => {
        cancelSetupRef.current = null;
        setupPullingRef.current = false;
        applyStatus('failed', SETUP_FAILURE_MESSAGES[reason]);
      }
    });
  }, [applyStatus]);

  /** Redéclenchement automatique : soumis à la politique (délai minimal + plafond). */
  const maybeAutoRetry = useCallback(() => {
    if (!isFirstLaunchRef.current || setupPullingRef.current || setupStatusRef.current === 'success') return;
    const now = Date.now();
    if (!canAutoRetry(autoRetryRef.current, now)) return;
    autoRetryRef.current = recordAttempt(autoRetryRef.current, now, true);
    triggerFirstLaunchSetup();
  }, [triggerFirstLaunchSetup]);

  const handleManualRetry = () => {
    autoRetryRef.current = recordAttempt(autoRetryRef.current, Date.now(), false);
    triggerFirstLaunchSetup();
  };

  // Nettoyage au démontage uniquement.
  useEffect(() => {
    return () => {
      setupPullingRef.current = false;
      if (cancelSetupRef.current) {
        cancelSetupRef.current();
        cancelSetupRef.current = null;
      }
    };
  }, []);

  const [appVersion, setAppVersion] = useState('');

  useEffect(() => {
    if (window.api?.app?.getVersion) {
      window.api.app.getVersion().then(setAppVersion).catch(console.error);
    }
  }, []);

  // 1. Détection du premier démarrage : UNE seule fois au montage.
  useEffect(() => {
    let disposed = false;
    if (window.api?.app?.checkFirstLaunch) {
      window.api.app.checkFirstLaunch().then((res) => {
        if (disposed || !res || !res.isFirstLaunch) return;
        isFirstLaunchRef.current = true;
        setIsFirstLaunch(true);
        // Déjà en ligne : tentative initiale (compte comme tentative auto, sous la même politique).
        if (window.navigator.onLine) maybeAutoRetry();
      }).catch(console.error);
    }
    return () => { disposed = true; };
  }, [maybeAutoRetry]);

  // 2. Écouteurs de connectivité : posés une seule fois (callbacks stables => aucun ré-abonnement
  // ni relance en cascade), nettoyés au démontage.
  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      maybeAutoRetry();
    };
    const handleOffline = () => {
      setIsOnline(false);
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    let unsubscribeSync: (() => void) | undefined;
    if (window.api?.sync?.onStatusChanged) {
      unsubscribeSync = window.api.sync.onStatusChanged((status: any) => {
        // Le main émet les états en MAJUSCULES (ONLINE/OFFLINE/PROBING/DEGRADED/PERMANENT_OFFLINE).
        // DEGRADED compte comme en ligne ; PROBING (transitoire) ne modifie pas l'affichage.
        const kind = normalizeNetworkState(status?.state);
        if (kind === 'unknown') return;
        const previous = lastNetworkKindRef.current;
        lastNetworkKindRef.current = kind;
        setMainNetworkKind(kind);
        setIsOnline(kind === 'online');
        // Seule une TRANSITION vers « en ligne » peut relancer (les ONLINE répétés sont ignorés).
        if (kind === 'online' && previous !== 'online') maybeAutoRetry();
      });
    }

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      if (unsubscribeSync) unsubscribeSync();
    };
  }, [maybeAutoRetry]);

  // Préchargement de démarrage en cours (porte côté main, 20 s max) : la connexion attend sa fin,
  // seul moment où le poste réaligne ses numéros de site / centre sur ceux du cloud.
  // État initial « en attente » tant que le main n'a pas répondu (pas de bouton actif au premier rendu).
  const [isPreloading, setIsPreloading] = useState(true);
  useEffect(() => {
    let cancelled = false;
    window.api.auth.isPreloadingUsers()
      .then((v) => { if (!cancelled) setIsPreloading(v); })
      .catch(() => { if (!cancelled) setIsPreloading(false); });
    const unsubscribe = window.api.auth.onPreloadStatus((v) => setIsPreloading(v));
    // Filet : jamais bloqué si l'événement de fin était perdu (la porte main se ferme à 20 s).
    const safety = setTimeout(() => setIsPreloading(false), 25000);
    return () => {
      cancelled = true;
      unsubscribe();
      clearTimeout(safety);
    };
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isPreloading) return;
    if (!login.trim() || !password.trim()) {
      toast.error('Veuillez remplir tous les champs');
      return;
    }
    
    try {
      const success = await doLogin(login.trim(), password.trim());
      if (success) {
        const user = useAuthStore.getState().user;
        // Log diagnostic de connexion (multi-rôle ou mono-rôle)
        const roles = user?.roles ?? (user?.role ? [user.role] : []);
        console.info(`[LOGIN] Connexion réussie. Login: ${user?.login} | Rôles disponibles: ${roles.join(', ')}`);

        if (roles.length > 1) {
          // Multi-rôle → page dédiée de sélection
          toast.success(buildWelcomeMessage(user, { multiRole: true }));
          navigate('/role-selector');
        } else {
          proceedToDashboard(user);
        }
      } else {
        await confirmService.confirm({
          title: 'Connexion échouée',
          message: 'Identifiant ou mot de passe incorrect',
          isAlert: true,
          isDanger: true
        });
        setPassword('');
      }
    } catch (error: any) {
      // authStore.login() repropage explicitement les erreurs levées par authenticateUser()
      // (cf. handler IPC auth:login) — distinguer les causes licence/site des autres erreurs
      // pour éviter le message trompeur "Identifiants incorrects" quand le mot de passe est
      // pourtant correct.
      // ipcRenderer.invoke enveloppe l'erreur du Main Process : error.message vaut en réalité
      // "Error invoking remote method 'auth:login': Error: LICENCE_EXPIREE" — .includes() (et non
      // ===) est donc requis pour détecter correctement ce cas.
      if (error?.message?.includes('LICENCE_EXPIREE')) {
        await confirmService.confirm({
          title: 'Licence expirée',
          message: 'La licence de votre site a expiré. Veuillez contacter le super administrateur.',
          isAlert: true,
          isDanger: true
        });
      } else if (error?.message?.includes('SITE_SUSPENDU')) {
        await confirmService.confirm({
          title: 'Accès suspendu',
          message: "L'accès de votre site a été suspendu. Veuillez contacter le Super Administrateur.",
          isAlert: true,
          isDanger: true
        });
      } else if (error?.message?.includes('COMPTE_TELEPHONE_UNIQUEMENT')) {
        await confirmService.confirm({
          title: 'Compte téléphone',
          message: "Ce compte s'utilise uniquement sur l'application téléphone.",
          isAlert: true,
          isDanger: true
        });
        setPassword('');
      } else if (error?.message?.includes('TROP_DE_TENTATIVES')) {
        // Verrou anti-bruteforce du handler auth:login (5 échecs / 5 min -> verrou 5 min).
        // Le message utile suit le préfixe "TROP_DE_TENTATIVES:" ; Electron peut le précéder de
        // "Error invoking remote method 'auth:login': Error: " — on ne garde que la partie après
        // le préfixe, avec un texte de repli si elle est vide.
        const rawMessage: string = error.message;
        const marker = 'TROP_DE_TENTATIVES:';
        const markerIndex = rawMessage.indexOf(marker);
        const detail = markerIndex >= 0 ? rawMessage.slice(markerIndex + marker.length).trim() : '';
        await confirmService.confirm({
          title: 'Connexion temporairement bloquée',
          message: detail || 'Trop de tentatives de connexion échouées. Réessayez dans quelques minutes.',
          isAlert: true,
          isDanger: true
        });
        setPassword('');
      } else {
        toast.error("Erreur de connexion. Veuillez réessayer.");
      }
    }
  };

  // « Hors-ligne » réel conservé ; en échec de configuration réseau OK, le message de config prime.
  const showOfflineBanner = shouldShowOfflineBanner({
    isOnline,
    setupStatus,
    navigatorOnLine: window.navigator.onLine,
    mainNetworkKind
  });

  return (
    <div className="login-page">
      <div className="login-card animate-slide-up">
        <div className="login-logo">
          <div style={{
            width: 72, height: 72, borderRadius: 16, margin: '0 auto',
            background: 'var(--gradient-button)', display: 'flex',
            alignItems: 'center', justifyContent: 'center',
            boxShadow: '0 8px 32px rgba(108,99,255,0.3)'
          }}>
            <Shield size={36} color="white" />
          </div>
          <h1>GESTION CARTES IN-SITU</h1>
          <p>Système de Gestion des Cartes CMU</p>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
          {/* ─── BANDEAUX DE SÉCURITÉ PREMIER DÉMARRAGE ─── */}
          {isFirstLaunch && (
            <div 
              style={{
                padding: '12px 16px',
                borderRadius: '12px',
                fontSize: '13px',
                fontWeight: 600,
                lineHeight: '1.4',
                transition: 'all 0.3s ease',
                border: '1px solid transparent',
                ...(showOfflineBanner ? {
                  backgroundColor: 'rgba(239, 68, 68, 0.15)',
                  color: '#fca5a5',
                  borderColor: 'rgba(239, 68, 68, 0.3)'
                } : setupStatus === 'pulling' ? {
                  backgroundColor: 'rgba(234, 179, 8, 0.15)',
                  color: '#fef08a',
                  borderColor: 'rgba(234, 179, 8, 0.3)'
                } : setupStatus === 'success' ? {
                  backgroundColor: 'rgba(34, 197, 94, 0.15)',
                  color: '#bbf7d0',
                  borderColor: 'rgba(34, 197, 94, 0.3)'
                } : {
                  backgroundColor: 'rgba(239, 68, 68, 0.15)',
                  color: '#fca5a5',
                  borderColor: 'rgba(239, 68, 68, 0.3)'
                })
              }}
            >
              {showOfflineBanner ? (
                "🔴 Hors-ligne — Une connexion Internet est requise pour la première configuration de l'application."
              ) : (
                setupMessage || "🟡 Connexion établie — Préparation de la base de données..."
              )}
            </div>
          )}
          {/* ───────────────────────────────────────────── */}

        {isFirstLaunch && setupStatus !== 'success' ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 20, marginTop: 20, alignItems: 'center' }}>
            {setupStatus === 'pulling' || setupStatus === 'idle' ? (
              <>
                <Loader size={32} style={{ animation: 'spin 1s linear infinite', color: 'var(--accent-primary)' }} />
                <p style={{ color: 'var(--text-secondary)', textAlign: 'center', fontSize: 14 }}>
                  Premier démarrage : Rapatriement des comptes...
                </p>
              </>
            ) : null}
            {setupStatus === 'failed' && (
              <button 
                type="button" 
                className="btn btn-secondary" 
                onClick={handleManualRetry}
                style={{ marginTop: 8 }}
              >
                Réessayer la connexion
              </button>
            )}
          </div>
        ) : (
          <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
            <div className="form-group">
              <label className="form-label">Identifiant</label>
              <input className="form-input" type="text" placeholder="Entrez votre identifiant"
                value={login} onChange={(e) => setLogin(e.target.value)} autoFocus
                data-testid="login-input" />
            </div>

            <div className="form-group">
              <label className="form-label">Mot de passe</label>
              <div style={{ position: 'relative' }}>
                <input className="form-input" type={showPwd ? 'text' : 'password'}
                  placeholder="Entrez votre mot de passe" style={{ width: '100%', paddingRight: 44 }}
                  value={password} onChange={(e) => setPassword(e.target.value)}
                  data-testid="password-input" />
                <button type="button" onClick={() => setShowPwd(!showPwd)}
                  style={{
                    position: 'absolute', right: 12, top: '50%', transform: 'translateY(-50%)',
                    background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)'
                  }}>
                  {showPwd ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
            </div>

            <button
              type="submit"
              className="btn btn-primary"
              disabled={isLoading || isPreloading}
              style={{
                width: '100%', justifyContent: 'center', padding: '12px 24px', marginTop: 8,
                ...(isPreloading && !isLoading ? { opacity: 0.55, cursor: 'wait' } : {})
              }}
              data-testid="login-submit"
            >
              {isLoading || isPreloading ? <Loader size={16} style={{ animation: 'spin 1s linear infinite' }} /> : null}
              {isLoading ? 'Connexion...' : isPreloading ? 'Chargement des données...' : 'Se connecter'}
            </button>
            {isPreloading && !isLoading && (
              <p
                role="status"
                data-testid="login-preload-hint"
                style={{ margin: '-8px 0 0', fontSize: '12px', color: '#9ca3af', lineHeight: 1.5, textAlign: 'center' }}
              >
                Mise à jour des comptes en cours — la connexion sera disponible dans quelques secondes (20 s au plus).
              </p>
            )}
          </form>
        )}
        </div>

        {/* Message informatif pour les zones isolées */}
        <div style={{
          marginTop: 20,
          padding: '12px',
          borderRadius: '8px',
          backgroundColor: 'rgba(255, 255, 255, 0.02)',
          border: '1px solid rgba(255, 255, 255, 0.05)',
          display: 'flex',
          gap: 12,
          alignItems: 'flex-start'
        }}>
          <Info size={16} style={{ color: '#9ca3af', flexShrink: 0, marginTop: 2 }} />
          <p style={{ margin: 0, fontSize: '12px', color: '#9ca3af', lineHeight: 1.5 }}>
            <strong>Astuce :</strong> Si vous prévoyez de travailler en zone sans connexion, assurez-vous d'avoir ouvert l'application au moins une fois avec une connexion internet pour synchroniser vos accès.
          </p>
        </div>

        {/* Zone discrète d'importation technique */}
        <div style={{ marginTop: 16, display: 'flex', justifyContent: 'center' }}>
          <button
            type="button"
            onClick={() => setShowImportModal(true)}
            disabled={isImporting}
            style={{
              background: 'none',
              border: 'none',
              color: 'rgba(255, 255, 255, 0.2)',
              fontSize: '11px',
              cursor: isImporting ? 'not-allowed' : 'pointer',
              textDecoration: 'underline',
              transition: 'color 0.2s',
            }}
            onMouseOver={(e) => { if (!isImporting) e.currentTarget.style.color = 'var(--accent-primary)'; }}
            onMouseOut={(e) => { if (!isImporting) e.currentTarget.style.color = 'rgba(255, 255, 255, 0.2)'; }}
          >
            {isImporting ? 'Importation en cours...' : 'Importation Technique (Base locale)'}
          </button>
        </div>

        <p style={{ textAlign: 'center', marginTop: 24, fontSize: 11, color: 'var(--text-muted)' }}>
          GEST-IN-SITU {appVersion ? `v${appVersion}` : ''} - © Ebychoco {new Date().getFullYear()} - Tous droits réservés
        </p>
      </div>

      {/* Modale de confirmation d'importation */}
      {showImportModal && (
        <div style={{
          position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
          background: 'rgba(0,0,0,0.85)', backdropFilter: 'blur(8px)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000
        }}>
          <div className="card" style={{ maxWidth: 500, width: '100%', padding: 32, textAlign: 'center', border: '1px solid rgba(239, 68, 68, 0.3)' }}>
            <div style={{ width: 56, height: 56, borderRadius: 18, background: 'rgba(239,68,68,0.1)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', marginBottom: 20 }}>
              <Shield size={28} color="#ef4444" />
            </div>
            <h3 style={{ fontSize: 20, fontWeight: 900, color: 'white', margin: '0 0 12px 0' }}>
              Importer une Base de Données ?
            </h3>
            <p style={{ fontSize: 14, color: 'var(--text-muted)', lineHeight: 1.6, marginBottom: 24 }}>
              <span style={{ color: '#ef4444', fontWeight: 700 }}>ATTENTION !</span> Cette opération va écraser la base de données locale actuelle.
              <br/><br/>
              Une sauvegarde de sécurité de la base actuelle sera automatiquement créée. Une fois l'importation terminée, l'application redémarrera pour charger les nouvelles données.
              <br/><br/>
              Voulez-vous continuer ?
            </p>
            <div className="form-group" style={{ textAlign: 'left', marginBottom: 24 }}>
              <label className="form-label">Mot de passe SUPER ADMIN</label>
              <div style={{ position: 'relative' }}>
                <input className="form-input" type={showImportPwd ? 'text' : 'password'}
                  placeholder="Entrez le mot de passe SUPER ADMIN" style={{ width: '100%', paddingRight: 44 }}
                  value={importPassword} onChange={(e) => setImportPassword(e.target.value)}
                  data-testid="import-password-input" />
                <button type="button" onClick={() => setShowImportPwd(!showImportPwd)}
                  style={{
                    position: 'absolute', right: 12, top: '50%', transform: 'translateY(-50%)',
                    background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)'
                  }}>
                  {showImportPwd ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
            </div>
            <div style={{ display: 'flex', gap: 12 }}>
              <button onClick={handleImportDatabase} className="btn btn-primary" disabled={!importPassword} style={{ flex: 1, backgroundColor: '#ef4444', backgroundImage: 'none' }}>
                Oui, Importer
              </button>
              <button onClick={() => { setShowImportModal(false); setImportPassword(''); }} className="btn btn-secondary" style={{ flex: 1 }}>
                Annuler
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}


