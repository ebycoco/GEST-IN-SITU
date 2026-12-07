import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useAuthStore } from '../stores/authStore';
import { useCacheStore } from '../stores/cacheStore';
import { IUser } from '../../../shared/types';
import { 
  Users, Plus, Edit, Trash2, Shield, Search, 
  UserCheck, UserX, ShieldCheck, RefreshCw,
  MapPin, Mail, Phone, Calendar, Clock,
  User as UserIcon, Lock, Building, Type, Key, Eye, EyeOff,
  CloudDownload, CloudUpload, Loader
} from 'lucide-react';
import toast from 'react-hot-toast';
import { confirmService } from '../components/confirmService';
import CreateSuperAdminModal from '../components/CreateSuperAdminModal';
import { normalizeEmail, normalizePhone, validateEmail, validatePhone } from '../../../shared/utils/contact';
import { resolveLastLogin, formatLastLoginShort, lastLoginOriginBadge } from './agentsLastLogin';
import { computeRoleToggle } from './agentsRoleToggle';

interface User extends IUser {
  centre_nom?: string;
  site_nom?: string;
}

const AVAILABLE_ROLES = [
  { value: 'OPERATEUR_VERIFICATION', label: 'Opérateur de Vérification (Recherche & Délivrance)' },
  { value: 'OPERATEUR_SAISIE', label: 'Opérateur de Saisie (Nouvelle Saisie)' },
  { value: 'OPERATEUR_LOGISTIQUE', label: 'Opérateur Logistique (Scan, Classement, Apurement)' },
  { value: 'OPERATEUR_INVENTAIRE', label: 'Opérateur Inventaire (Inventaire physique & stocks)' },
  { value: 'OPERATEUR_QUALITE', label: 'Opérateur Qualité (Correction & Fusion)' },
  { value: 'OPERATEUR_APUREMENT', label: 'Opérateur Apurement (Émargement historique)' },
  { value: 'ADMINISTRATEUR_SITE', label: 'Administrateur de Site (Totalité)' },
  { value: 'ADMIN_CENTRE', label: 'Administrateur de Centre (Local)' },
  { value: 'AGENT_CONSULTATION_TERRAIN', label: 'Consultation terrain (téléphone, lecture seule)' },
];

// Compte partagé par site, utilisé sur le téléphone seulement : rôle exclusif, sans centre.
const CONSULTATION_ROLE = 'AGENT_CONSULTATION_TERRAIN';

// Libellés courts des badges de rôle du tableau (libellé complet en title). Affichage seul.
const ROLE_SHORT_LABELS: Record<string, string> = {
  'SUPER ADMIN': 'Super Admin',
  ADMINISTRATEUR_SITE: 'Admin Site',
  ADMIN_CENTRE: 'Admin Centre',
  OPERATEUR_VERIFICATION: 'Vérification',
  OPERATEUR_SAISIE: 'Saisie',
  OPERATEUR_LOGISTIQUE: 'Logistique',
  OPERATEUR_QUALITE: 'Qualité',
  OPERATEUR_APUREMENT: 'Apurement',
  OPERATEUR_INVENTAIRE: 'Inventaire',
  AGENT_CONSULTATION_TERRAIN: 'Consultation tél.',
};

// Grille unique partagée par l'en-tête et les lignes du tableau Agents
// (Agent | Rôle | Centre/Site | Contact | Dernière co. | Statut | Actions).
const AGENTS_GRID_COLUMNS =
  'minmax(150px, 2fr) minmax(110px, 1.2fr) minmax(110px, 1.2fr) minmax(120px, 1.4fr) minmax(100px, 1.1fr) 84px 148px';

const ELLIPSIS: React.CSSProperties = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 };

/**
 * LOT 1c (P2-2) : retire le préfixe technique Electron « Error invoking remote method '<canal>': Error: »
 * des erreurs IPC pour n'afficher que le message métier. Helper local à la page (pas d'utilitaire
 * partagé touché) ; pur, synchrone, sans effet de bord.
 */
const cleanIpcError = (err: unknown): string => {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  return raw.replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, '').trim();
};

// Compte ROOT de secours (id fixe, aucune ligne dans t_users). Sert UNIQUEMENT à l'affichage :
// le serveur (handlers.ts / users.queries.ts) tranche seul d'après la session sécurisée.
const FAILSAFE_ROOT_ID = 999999;

/** Compte détenant le rôle SUPER ADMIN (colonne principale ou rôles multiples). Pur, synchrone. */
const isSuperAdminAccount = (u: { role: string; roles?: string[] }): boolean =>
  u.role === 'SUPER ADMIN' || (u.roles || []).includes('SUPER ADMIN');

export default function AgentsPage() {
  const { user: userContext, activeSiteId } = useAuthStore();
  const isRootSession = userContext?.id_user === FAILSAFE_ROOT_ID && userContext?.role === 'SUPER ADMIN';

  const visibleRoles = useMemo(() => {
    if (userContext?.role === 'SUPER ADMIN') {
      return AVAILABLE_ROLES;
    }
    // M-2 fix : un ADMIN_CENTRE ne doit pas pouvoir créer un autre ADMIN_CENTRE
    if (userContext?.role === 'ADMIN_CENTRE') {
      return AVAILABLE_ROLES.filter(r => !['SUPER ADMIN', 'ADMINISTRATEUR_SITE', 'ADMIN_CENTRE', CONSULTATION_ROLE].includes(r.value));
    }
    return AVAILABLE_ROLES.filter(r => !['SUPER ADMIN', 'ADMINISTRATEUR_SITE'].includes(r.value));
  }, [userContext?.role]);

  const [users, setUsers] = useState<User[]>([]);
  const [showPassword, setShowPassword] = useState(false);
  const [centres, setCentres] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [showModal, setShowModal] = useState(false);
  // Modal de création d'un SUPER ADMIN (bouton visible seulement en session ROOT ; le serveur reste l'autorité).
  const [showSuperAdminModal, setShowSuperAdminModal] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [editId, setEditId] = useState<number | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [currentPage, setCurrentPage] = useState(1);
  const itemsPerPage = 10;

  // Libère la sidebar et l'interface globale (audit agent-9 : cette page ne
  // levait jamais l'overlay "Chargement sécurisé en cours...", gel permanent).
  useEffect(() => {
    useAuthStore.getState().setInitialDataLoading(false);
  }, []);

  // OPTIM-1 fix : ne réinitialiser la page que sur le changement de filtre, pas sur chaque rechargement de la liste
  useEffect(() => {
    setCurrentPage(1);
  }, [searchTerm]);

  // OPTIM-4 fix : réinitialisation sécurisée via confirmService avec requirePassword: true
  const handleConfirmAndResetPassword = async (user: User) => {
    if (!userContext) return;
    // Action sensible : cible Super Admin (visible uniquement pour le compte ROOT de secours).
    const targetIsSuper = isSuperAdminAccount(user);
    const isConfirmed = await confirmService.confirm({
      title: targetIsSuper ? "Réinitialisation du mot de passe d'un SUPER ADMIN" : "Réinitialisation du mot de passe",
      message: targetIsSuper
        ? `ATTENTION : vous allez réinitialiser le mot de passe du SUPER ADMIN @${user.login}. Son mot de passe actuel cessera immédiatement de fonctionner. Un mot de passe temporaire aléatoire vous sera affiché une seule fois : communiquez-le à cette personne de vive voix.`
        : `Voulez-vous réinitialiser le mot de passe de l'agent @${user.login} ? Un nouveau mot de passe temporaire aléatoire lui sera attribué et vous sera affiché une seule fois. Communiquez-le ensuite à l'agent de vive voix.`,
      isDanger: true,
      requirePassword: true,
      actionName: `Réinitialisation du mot de passe de l'agent ${user.login}`
    });
    if (!isConfirmed) return;

    try {
      // SEC fix : le backend génère désormais un mot de passe temporaire aléatoire et
      // unique par appel (cf. users.queries.ts::resetAgentPassword) et le retourne une
      // seule fois dans cette réponse IPC. `tempPassword` est une variable locale à cette
      // fonction : elle n'est stockée dans aucun state React (useState/Zustand) et devient
      // donc inaccessible dès la fermeture du toast — aucune rétention en mémoire renderer.
      const { temporaryPassword: tempPassword } = await window.api.users.resetAgentPassword(user.id_user);

      toast.success(
        (t) => (
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <Key size={20} color="#fbbf24" style={{ flexShrink: 0 }} />
            <div>
              <div style={{ fontWeight: 800, color: '#ffffff' }}>Mot de passe réinitialisé !</div>
              <div style={{ fontSize: 13, color: '#fbbf24', marginTop: 4, fontWeight: 700, letterSpacing: 1, fontFamily: 'monospace' }}>
                {tempPassword}
              </div>
              <div style={{ fontSize: 11, color: '#c7c9d9', marginTop: 4 }}>
                Communiquez ce mot de passe à l’agent de vive voix — il ne sera plus jamais affiché.
              </div>
            </div>
            <button
              onClick={() => {
                navigator.clipboard.writeText(tempPassword);
                toast.dismiss(t.id);
                toast.success('Mot de passe copié dans le presse-papiers.');
              }}
              style={{
                background: 'rgba(251, 191, 36, 0.15)',
                color: '#fbbf24',
                border: '1px solid rgba(251, 191, 36, 0.3)',
                borderRadius: 8,
                padding: '4px 8px',
                fontSize: 11,
                fontWeight: 700,
                cursor: 'pointer',
                flexShrink: 0,
              }}
            >
              Copier
            </button>
          </div>
        ),
        {
          // id fixe (react-hot-toast) : un nouveau toast de mot de passe temporaire remplace le
          // précédent au lieu de s'empiler, pour qu'un ancien temporaire ne soit pas pris pour
          // le plus récent. Durée d'affichage inchangée (15 s).
          id: 'agents-temp-password-toast',
          duration: 15000,
          style: {
            background: '#12131e',
            color: '#fff',
            border: '2px dashed #fbbf24',
            borderRadius: '16px',
            padding: '12px 18px',
          },
        }
      );
    } catch (err: any) {
      toast.error('Erreur: ' + cleanIpcError(err));
    }
  };
  
  const [formData, setFormData] = useState<{
    login: string;
    password?: string;
    role: string;
    roles: string[];
    nom_user: string;
    prenom_user: string;
    centre_id: string;
    email: string;
    telephone: string;
  }>({ 
    login: '', 
    password: '', 
    role: 'OPERATEUR_VERIFICATION', 
    roles: ['OPERATEUR_VERIFICATION'],
    nom_user: '', 
    prenom_user: '',
    centre_id: '',
    email: '',
    telephone: ''
  });

  // 3C : validation en direct des coordonnées (mêmes règles que ProfilePage, via shared/utils/contact).
  // Champs facultatifs : vide => null => aucune erreur. Calcul pur et synchrone (négligeable en RAM/CPU).
  // P1-A : en édition, les valeurs de contact initiales sont mémorisées à l'ouverture du modal ;
  // un contact historique invalide NON modifié ne bloque ni n'affiche d'erreur (seule une valeur
  // qui diffère de l'initiale est validée, et seule celle-ci est envoyée au main).
  const [initialContact, setInitialContact] = useState<{ email: string; telephone: string }>({ email: '', telephone: '' });
  const emailChanged = !isEditing || normalizeEmail(formData.email) !== normalizeEmail(initialContact.email);
  const phoneChanged = !isEditing || normalizePhone(formData.telephone) !== normalizePhone(initialContact.telephone);
  const rawEmailError = useMemo(() => validateEmail(normalizeEmail(formData.email)), [formData.email]);
  const rawPhoneError = useMemo(() => validatePhone(normalizePhone(formData.telephone)), [formData.telephone]);
  const emailError = emailChanged ? rawEmailError : null;
  const phoneError = phoneChanged ? rawPhoneError : null;
  // Mention discrète non bloquante : champ historique invalide laissé inchangé.
  const emailLegacy = !emailChanged && !!rawEmailError;
  const phoneLegacy = !phoneChanged && !!rawPhoneError;

  const isConsultationForm = formData.roles.includes(CONSULTATION_ROLE);
  // Ni conversion ni cumul : à l'édition, un compte consultation ne propose que son rôle (verrouillé)
  // et les autres comptes ne se voient pas proposer ce rôle. Le serveur reste l'autorité.
  const formRoles = isEditing
    ? (isConsultationForm
      ? AVAILABLE_ROLES.filter(r => r.value === CONSULTATION_ROLE)
      : visibleRoles.filter(r => r.value !== CONSULTATION_ROLE))
    : visibleRoles;

  const toggleRole = (role: string) => {
    // Rôle exclusif : le cocher remplace tous les autres et retire le centre ; le décocher
    // (création uniquement) revient au rôle proposé par défaut.
    if (role === CONSULTATION_ROLE) {
      const next = isConsultationForm ? 'OPERATEUR_VERIFICATION' : CONSULTATION_ROLE;
      setFormData({ ...formData, roles: [next], role: next, centre_id: '' });
      return;
    }
    // Principal conservé tant qu'il reste coché ; s'il est décoché, le premier rôle restant
    // hors SUPER ADMIN le remplace (règles détaillées dans agentsRoleToggle.ts).
    const result = computeRoleToggle(formData.roles, formData.role, role);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    setFormData({ ...formData, roles: result.roles, role: result.role });
  };

  // M-1 fix : loadData mémoïsé pour éviter les races conditions
  // Les centres sont chargés séparément dans un useEffect dédié (OPTIM-3)
  const loadData = useCallback(async (silent?: boolean) => {
    const isSilent = !!silent;
    if (!isSilent) setLoading(true);
    try { 
      const siteIdToUse = userContext?.role === 'SUPER ADMIN' ? activeSiteId : userContext?.site_id;
      const centreIdToUse = userContext?.role === 'ADMIN_CENTRE' ? userContext?.centre_id : undefined;
      
      const fetchedUsers = await window.api.users.getAll(siteIdToUse || undefined, centreIdToUse || undefined);
      console.log(`[AgentsPage] Loaded ${fetchedUsers.length} users for site_id=${siteIdToUse}, centre_id=${centreIdToUse}`);
      setUsers(fetchedUsers);
      useCacheStore.getState().setAgentsCache(fetchedUsers);

      if (siteIdToUse) {
        const unsyncedCount = await window.api.stats.getUnsyncedUsersCount(siteIdToUse);
        setPendingPushUsersCount(unsyncedCount);
      }
    }
    catch (e) { 
      console.error('[AgentsPage] loadData error:', e);
      toast.error("Erreur lors du chargement des données");
    }
    finally { if (!isSilent) setLoading(false); }
  }, [userContext?.role, userContext?.site_id, userContext?.centre_id, activeSiteId]);

  // Chargement initial des agents (avec gestion cache)
  useEffect(() => { 
    const cache = useCacheStore.getState().agentsCache;
    let hasCache = false;
    if (cache.cachedAt && cache.list.length > 0) {
      setUsers(cache.list);
      setLoading(false);
      hasCache = true;
    }
    loadData(hasCache);

    const handleDataUpdated = () => loadData(true);
    window.addEventListener('app:data-updated', handleDataUpdated);

    return () => window.removeEventListener('app:data-updated', handleDataUpdated);
  }, [loadData]);

  // Rafraîchissement silencieux du badge "Envoyer vers le Cloud" dès qu'un push d'agents
  // (t_users) réussit côté outbox — quel que soit le déclencheur (immédiat post-création/
  // modification, cycle périodique, ou bouton manuel). Sans cela, pendingPushUsersCount
  // restait figé jusqu'au prochain rechargement manuel de la page (voir outbox.service.ts,
  // canal IPC 'sync:users-synced').
  useEffect(() => {
    if (!window.api?.onUsersSynced) return;
    const unsubscribe = window.api.onUsersSynced(() => {
      loadData(true); // silencieux : ne pas remettre loading=true, juste rafraîchir le badge/liste
    });
    return () => unsubscribe();
  }, [loadData]);

  // OPTIM-3 : Chargement des centres séparé — ne se déclenche que si le site change
  useEffect(() => {
    const siteIdToUse = userContext?.role === 'SUPER ADMIN' ? activeSiteId : userContext?.site_id;
    window.api.hierarchy.getCentres(siteIdToUse || undefined)
      .then(setCentres)
      .catch((e) => console.error('[AgentsPage] getCentres error:', e));
  }, [userContext?.role, userContext?.site_id, activeSiteId]);

  // 3D : dernière connexion cloud (Map<sync_id, last_login_at ISO>, seule donnée conservée — RAM).
  // Un seul appel presence.getAgents() au montage et au clic sur Rafraîchir : PAS de polling et PAS
  // d'appel dans app:data-updated / onUsersSynced. Sauté si l'état réseau n'est pas ONLINE ; course
  // contre un timeout de 8 s ; tout échec => Map inchangée (repli local silencieux, sans toast).
  const CLOUD_LOGIN_TIMEOUT_MS = 8000;
  const [cloudLogins, setCloudLogins] = useState<ReadonlyMap<string, string>>(() => new Map());
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const loadCloudLogins = useCallback(async (isCancelled: () => boolean) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!window.api?.presence?.getAgents) return;
      if (window.api.sync?.getStatus) {
        const status = await window.api.sync.getStatus();
        if (isCancelled()) return;
        if (status && status.state !== 'ONLINE') return; // hors ligne : repli local
      }
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('presence.getAgents timeout')), CLOUD_LOGIN_TIMEOUT_MS);
      });
      const rows = await Promise.race([window.api.presence.getAgents(), timeout]);
      if (isCancelled()) return;
      const map = new Map<string, string>();
      for (const r of rows || []) {
        if (r.sync_id && r.last_login_at) map.set(r.sync_id, r.last_login_at);
      }
      setCloudLogins(map);
    } catch (e) {
      // Échec/timeout/accès refusé : silencieux (repli local), simple trace console.
      console.warn('[AgentsPage] presence.getAgents indisponible, repli sur last_login local:', e);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    loadCloudLogins(() => cancelled);
    return () => { cancelled = true; };
  }, [loadCloudLogins]);

  const [isPullingAgents, setIsPullingAgents] = useState(false);
  const [isPushingAgents, setIsPushingAgents] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [pendingPushUsersCount, setPendingPushUsersCount] = useState<number>(0);

  const handlePullAgents = async () => {
    if (!navigator.onLine) {
      toast.error("⚠️ Connexion Internet requise : Veuillez vous connecter pour récupérer les comptes des agents.");
      return;
    }

    const siteIdToUse = userContext?.role === 'SUPER ADMIN' ? activeSiteId : userContext?.site_id;
    if (!siteIdToUse) {
      toast.error("Veuillez d'abord sélectionner un site actif.");
      return;
    }

    setIsPullingAgents(true);
    setIsSyncing(true);
    const toastId = toast.loading("☁️ Récupération des comptes agents depuis le cloud...");

    try {
      const res = await window.api.sync.pullAgents(Number(siteIdToUse), userContext);
      if (res.success) {
        // Champs additifs (L2-1b) non déclarés dans le type préload : lecture via cast local.
        const extra = res as { skipped?: number; conflicts?: number };
        const skippedN = extra.skipped ?? 0;
        const conflictsN = extra.conflicts ?? 0;
        const detail = (skippedN > 0 || conflictsN > 0)
          ? ` (${skippedN} ignoré(s), ${conflictsN} conflit(s) de login)`
          : '';
        toast.success(`✅ Téléchargement réussi : ${res.count} profil(s) d'agent(s) récupéré(s) ou mis à jour.${detail}`, { id: toastId, duration: detail ? 8000 : 5000 });
        await loadData();
      } else {
        toast.error(`Échec du téléchargement : ${res.message || 'Erreur inconnue'}`, { id: toastId });
      }
    } catch (err: any) {
      toast.error(`Erreur de connexion cloud : ${err.message || err}`, { id: toastId });
    } finally {
      setIsPullingAgents(false);
      setIsSyncing(false);
    }
  };

  const handlePushAgents = async () => {
    if (!navigator.onLine) {
      toast.error("⚠️ Connexion Internet requise : Veuillez vous connecter pour envoyer les comptes des agents.");
      return;
    }

    const siteIdToUse = userContext?.role === 'SUPER ADMIN' ? activeSiteId : userContext?.site_id;
    if (!siteIdToUse) {
      toast.error("Veuillez d'abord sélectionner un site actif.");
      return;
    }

    setIsPushingAgents(true);
    setIsSyncing(true);
    const toastId = toast.loading("☁️ Envoi des comptes agents vers le cloud...");

    try {
      const res = await window.api.sync.forceAgents(Number(siteIdToUse));
      if (res && res.success) {
        toast.success(`✅ Envoi réussi : ${res.count} profil(s) d'agent(s) envoyé(s) ou mis à jour sur le cloud.`, { id: toastId, duration: 5000 });
        await loadData();
      } else {
        toast.error(`Échec de l'envoi : ${res?.message || 'Erreur inconnue'}`, { id: toastId });
      }
    } catch (err: any) {
      toast.error(`Erreur de connexion cloud : ${err.message || err}`, { id: toastId });
    } finally {
      setIsPushingAgents(false);
      setIsSyncing(false);
    }
  };

  const stats = useMemo(() => {
    return {
      total: users.length,
      active: users.filter(u => u.statut_actif === 1).length,
      admins: users.filter(u => ['ADMINISTRATEUR_SITE', 'ADMIN_CENTRE', 'SUPER ADMIN'].includes(u.role)).length,
      operators: users.filter(u => !['ADMINISTRATEUR_SITE', 'ADMIN_CENTRE', 'SUPER ADMIN'].includes(u.role)).length
    };
  }, [users]);

  // OPTIM-2 fix : recherche étendue aux multi-rôles
  const filteredUsers = useMemo(() => {
    const term = searchTerm.toLowerCase();
    if (!term) return users;
    return users.filter(u =>
      u.login.toLowerCase().includes(term) ||
      u.nom_user?.toLowerCase().includes(term) ||
      u.prenom_user?.toLowerCase().includes(term) ||
      u.role.toLowerCase().includes(term) ||
      (u.roles || []).some(r => r.toLowerCase().includes(term))
    );
  }, [users, searchTerm]);

  const totalPages = Math.ceil(filteredUsers.length / itemsPerPage);
  const indexOfFirstItem = (currentPage - 1) * itemsPerPage;
  const indexOfLastItem = Math.min(currentPage * itemsPerPage, filteredUsers.length);
  const paginatedUsers = useMemo(() => {
    return filteredUsers.slice(indexOfFirstItem, currentPage * itemsPerPage);
  }, [filteredUsers, currentPage, itemsPerPage]);

  const handleToggleStatus = async (user: User) => {
    const newStatus = user.statut_actif === 1 ? 0 : 1;
    const actionText = newStatus === 1 ? 'activer' : 'désactiver';
    
    const isConfirmed = await confirmService.confirm({
      title: `${newStatus === 1 ? 'Activation' : 'Désactivation'} d'un agent`,
      message: `Êtes-vous sûr de vouloir ${actionText} cet utilisateur ?`,
      isDanger: newStatus !== 1,
      requirePassword: newStatus !== 1,
      actionName: `${newStatus === 1 ? 'Activation' : 'Désactivation'} de l'agent ${user.login}`
    });
    if (!isConfirmed) return;

    try {
      await window.api.users.update(user.id_user, { statut_actif: newStatus });
      toast.success(`Utilisateur ${newStatus === 1 ? 'activé' : 'désactivé'}`);
      await loadData();
    } catch (err: any) {
      toast.error('Erreur: ' + cleanIpcError(err));
    }
  };

  const handleHardDelete = async (id: number) => {
    const userToDel = users.find(u => u.id_user === id);
    const isConfirmed = await confirmService.confirm({
      title: "Suppression définitive",
      message: "ATTENTION: Êtes-vous sûr de vouloir supprimer DÉFINITIVEMENT cet utilisateur de la base de données ? Cette action est irréversible. Si l'agent a une activité enregistrée, il sera désactivé au lieu d'être supprimé.",
      isDanger: true,
      requirePassword: true,
      actionName: `Suppression définitive de l'agent ${userToDel?.login || id}`
    });
    if (!isConfirmed) return;

    try {
      const res = await window.api.users.hardDelete(id);
      if (res?.outcome === 'deactivated') {
        // L2-3 : agent avec activité métier -> désactivé côté main au lieu d'être supprimé.
        toast.success("Cet agent a une activité enregistrée (cartes ou actions) : il ne peut pas être supprimé définitivement. Il a été désactivé à la place.");
      } else {
        toast.success('Utilisateur supprimé définitivement');
      }
      await loadData();
    } catch (err: any) {
      toast.error('Erreur: ' + cleanIpcError(err));
    }
  };

  const handleCreateOrUpdate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formData.login || !formData.nom_user) {
      toast.error('Veuillez remplir les champs obligatoires');
      return;
    }
    if (emailError || phoneError) {
      toast.error(emailError || phoneError || 'Coordonnées invalides');
      return;
    }

    try {
      if (isEditing && editId) {
        const updateData: any = { 
          login: formData.login, 
          role: formData.role, 
          roles: formData.roles,
          nom_user: formData.nom_user, 
          prenom_user: formData.prenom_user,
          centre_id: formData.centre_id ? parseInt(formData.centre_id) : null
        };
        // P1-A : contact envoyé uniquement s'il a changé par rapport à l'ouverture du modal.
        if (emailChanged) updateData.email = formData.email;
        if (phoneChanged) updateData.telephone = formData.telephone;
        if (formData.password) updateData.password = formData.password;
        await window.api.users.update(editId, updateData);
        toast.success('Agent modifié avec succès');
      } else {
        if (!formData.password) {
          toast.error('Le mot de passe est obligatoire');
          return;
        }
        // M-4 fix : validation de la complexité du mot de passe
        if (formData.password.length < 6) {
          toast.error('Le mot de passe doit contenir au moins 6 caractères');
          return;
        }
        const siteIdToUse = userContext?.role === 'SUPER ADMIN' ? activeSiteId : userContext?.site_id;
        await window.api.users.create({ 
          ...formData, 
          statut_actif: 1, 
          site_id: siteIdToUse,
          centre_id: formData.centre_id ? parseInt(formData.centre_id) : null
        });
        toast.success('Agent créé avec succès');
      }
      
      closeModal();
      await loadData();
    } catch (err: any) {
      toast.error('Erreur: ' + cleanIpcError(err));
    }
  };

  const openEditModal = (user: User) => {
    setIsEditing(true);
    setEditId(user.id_user);
    setFormData({ 
      login: user.login, 
      password: '', 
      role: user.role, 
      roles: user.roles || [user.role],
      nom_user: user.nom_user, 
      prenom_user: user.prenom_user || '',
      centre_id: user.centre_id?.toString() || '',
      email: user.email || '',
      telephone: user.telephone || ''
    });
    setInitialContact({ email: user.email || '', telephone: user.telephone || '' });
    setShowModal(true);
  };

  const closeModal = () => {
    setShowModal(false);
    setIsEditing(false);
    setEditId(null);
    setFormData({ 
      login: '', 
      password: '', 
      role: 'OPERATEUR_VERIFICATION', 
      roles: ['OPERATEUR_VERIFICATION'],
      nom_user: '', 
      prenom_user: '', 
      centre_id: '',
      email: '', 
      telephone: ''
    });
    setInitialContact({ email: '', telephone: '' });
    setShowPassword(false);
  };

  return (
    <div className="animate-fade-in" style={{ display: 'flex', flexDirection: 'column', gap: 24, paddingBottom: '6rem' }}>
      {/* Header & Search */}
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 20 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 16, flex: '1 1 min-content' }}>
          <div className="icon-box" style={{ background: 'var(--premium-glass)', border: '1px solid rgba(255,255,255,0.1)' }}>
            <Users size={24} color="var(--accent-primary)" />
          </div>
          <div>
            <h2 style={{ fontSize: 24, fontWeight: 800, margin: 0, letterSpacing: '-0.5px' }}>Gestion des Agents</h2>
            <p style={{ margin: 0, color: 'var(--text-muted)', fontSize: 13 }}>
              {userContext?.role === 'SUPER ADMIN' ? 'Administration globale du personnel' : `Agents de votre site : ${users[0]?.site_nom || '...'}`}
            </p>
          </div>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, flex: '1 1 auto', justifyContent: 'flex-start' }}>
          <div style={{ position: 'relative', flex: '1 1 min-content' }}>
            <Search size={16} style={{ position: 'absolute', left: 14, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
            <input 
              className="form-input" 
              placeholder="Rechercher un agent..." 
              style={{ paddingLeft: 40, width: '100%', minWidth: 200, maxWidth: 280, borderRadius: 14, height: 44 }}
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
            />
          </div>
          <button className="btn btn-primary" style={{ borderRadius: 14, height: 44, padding: '0 20px', fontWeight: 700, flex: '1 1 auto', minWidth: 'max-content' }} onClick={() => { closeModal(); setShowModal(true); }}>
            <Plus size={18} /> Nouvel Agent
          </button>
          {isRootSession && (
            <button className="btn btn-outline" data-testid="agents-create-superadmin" style={{ borderRadius: 14, height: 44, padding: '0 20px', fontWeight: 700, flex: '1 1 auto', minWidth: 'max-content', display: 'flex', alignItems: 'center', gap: 8 }} onClick={() => setShowSuperAdminModal(true)}>
              <ShieldCheck size={18} /> Créer un SUPER ADMIN
            </button>
          )}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div style={{ display: 'flex', gap: 8 }}>
              <button 
                className="btn btn-outline" 
                style={{ 
                  borderRadius: 14, height: 44, padding: '0 20px', fontWeight: 700, 
                  display: 'flex', alignItems: 'center', gap: '8px', flex: '1 1 auto', minWidth: 'max-content',
                  opacity: (isSyncing || loading) ? 0.5 : 1,
                  cursor: (isSyncing || loading) ? 'not-allowed' : 'pointer'
                }} 
                onClick={handlePullAgents}
                disabled={isSyncing || loading}
                title="Télécharger les agents créés sur le Cloud vers cet ordinateur"
              >
                {isPullingAgents ? <Loader size={18} className="animate-spin" /> : <CloudDownload size={18} />}
                {isPullingAgents ? "Synchronisation en cours..." : "Télécharger les agents"}
              </button>
              
              <button 
                className="btn btn-primary" 
                style={{ 
                  borderRadius: 14, height: 44, padding: '0 20px', fontWeight: 700, 
                  display: 'flex', alignItems: 'center', gap: '8px', flex: '1 1 auto', minWidth: 'max-content',
                  opacity: (isSyncing || loading || pendingPushUsersCount === 0) ? 0.5 : 1,
                  cursor: (isSyncing || loading || pendingPushUsersCount === 0) ? 'not-allowed' : 'pointer'
                }} 
                onClick={handlePushAgents}
                disabled={isSyncing || loading || pendingPushUsersCount === 0}
                title="Envoyer les agents créés localement vers le Cloud"
              >
                {isPushingAgents ? <Loader size={18} className="animate-spin" /> : <CloudUpload size={18} />}
                {isPushingAgents ? "Synchronisation en cours..." : (pendingPushUsersCount > 0 ? `Envoyer vers le Cloud (${pendingPushUsersCount})` : "Envoyer vers le Cloud")}
              </button>
            </div>
            {pendingPushUsersCount === 0 && !isSyncing && (
              <span style={{ fontSize: 11, color: 'var(--accent-green)', fontWeight: 600, textAlign: 'right', paddingRight: 4 }}>
                ✅ À jour
              </span>
            )}
          </div>
          {/* OPTIM-5 fix : désactiver pendant synchro cloud pour éviter rechargement concurrent */}
          <button 
            className="btn btn-outline" 
            style={{ width: 44, height: 44, padding: 0, borderRadius: 14, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }} 
            onClick={() => { loadData(); void loadCloudLogins(() => !mountedRef.current); }}
            disabled={loading || isPullingAgents || isPushingAgents}
            title="Rafraîchir la liste"
          >
            <RefreshCw size={18} className={loading ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      {/* Stats Dashboard */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}>
        {[
          { label: 'Total Agents', value: stats.total, icon: Users, color: 'var(--accent-primary)' },
          { label: 'Agents Actifs', value: stats.active, icon: UserCheck, color: 'var(--accent-green)' },
          { label: 'Administrateurs', value: stats.admins, icon: ShieldCheck, color: 'var(--accent-purple)' },
          { label: 'Opérateurs', value: stats.operators, icon: UserX, color: 'var(--text-muted)' }
        ].map((s, i) => (
          <div key={i} className="card" style={{ padding: '12px 16px', background: 'var(--premium-glass)', border: '1px solid rgba(255,255,255,0.05)' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div>
                <p style={{ margin: 0, color: 'var(--text-muted)', fontSize: 13, fontWeight: 500 }}>{s.label}</p>
                <h3 style={{ margin: '4px 0 0 0', fontSize: 24, fontWeight: 800 }}>{s.value}</h3>
              </div>
              <div style={{ width: 40, height: 40, borderRadius: 12, background: `${s.color}15`, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <s.icon size={20} color={s.color} />
              </div>
            </div>
          </div>
        ))}
      </div>

      {/* Agents Table */}
      <div className="table-responsive-wrapper" style={{ overflowX: 'auto', overflowY: 'hidden', width: '100%', borderRadius: 24, border: '1px solid rgba(255,255,255,0.05)' }}>
        <div style={{ minWidth: 910, display: 'flex', flexDirection: 'column', background: 'var(--bg-secondary)' }}>
          
          {/* L'En-tête des colonnes (Header) avec son padding de synchronisation */}
          <div style={{ display: 'grid', gridTemplateColumns: AGENTS_GRID_COLUMNS, columnGap: 10, alignItems: 'center', padding: '12px 12px', background: 'rgba(255,255,255,0.02)', borderBottom: '1px solid rgba(255,255,255,0.05)' }}>
            {['AGENT / LOGIN', 'RÔLE / ACCÈS', 'CENTRE / SITE', 'CONTACT', 'DERNIÈRE CO.', 'STATUT', 'ACTIONS'].map((h, i) => (
              <div key={h} style={{ ...ELLIPSIS, fontSize: 12, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', textAlign: i === 6 ? 'right' : 'left' }}>{h}</div>
            ))}
          </div>

          {/* La liste ou le corps du tableau (si virtualisé ou classique sous forme de lignes) */}
          <div style={{ display: 'flex', flexDirection: 'column' }}>
            {paginatedUsers.map(u => (
              <div key={u.id_user} data-testid={`agent-row-${u.login}`} className="table-row-hover" style={{ display: 'grid', gridTemplateColumns: AGENTS_GRID_COLUMNS, columnGap: 10, alignItems: 'center', padding: '10px 12px', background: 'rgba(255,255,255,0.01)', borderBottom: '1px solid rgba(255,255,255,0.02)', transition: 'all 0.2s' }}>
                
                {/* AGENT */}
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                  <div style={{ 
                    width: 34, height: 34, borderRadius: 10, flexShrink: 0,
                    background: u.role === 'SUPER ADMIN' ? 'var(--gradient-primary)' : 'rgba(255,255,255,0.05)',
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    fontSize: 14, fontWeight: 700, color: 'white'
                  }}>
                    {u.nom_user?.charAt(0)}{u.prenom_user?.charAt(0)}
                  </div>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div title={`${u.nom_user} ${u.prenom_user}`} style={{ ...ELLIPSIS, fontWeight: 700, fontSize: 13, color: 'white' }}>{u.nom_user} {u.prenom_user}</div>
                    <div title={`@${u.login}`} style={{ ...ELLIPSIS, fontSize: 12, color: 'var(--text-muted)' }}>@{u.login}</div>
                  </div>
                </div>

                {/* RÔLE / ACCÈS */}
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'flex-start', minWidth: 0 }}>
                  {(u.roles || [u.role]).map(r => {
                    const isSuper = r === 'SUPER ADMIN';
                    return (
                      <span
                        key={r}
                        data-testid={`agent-role-badge-${u.login}-${r}`}
                        title={AVAILABLE_ROLES.find(ar => ar.value === r)?.label || r}
                        style={{
                          fontSize: 11, fontWeight: 700, lineHeight: 1.3, padding: '2px 8px', borderRadius: 6, whiteSpace: 'nowrap',
                          border: `1px solid ${isSuper ? 'rgba(251, 191, 36, 0.6)' : 'rgba(255,255,255,0.25)'}`,
                          background: isSuper ? 'rgba(251, 191, 36, 0.15)' : 'rgba(255,255,255,0.06)',
                          color: isSuper ? '#fbbf24' : 'var(--text-secondary)'
                        }}
                      >
                        {ROLE_SHORT_LABELS[r] || r}
                      </span>
                    );
                  })}
                </div>

                {/* CENTRE / SITE */}
                <div style={{ minWidth: 0 }}>
                  <div title={u.centre_nom || 'Libre'} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 700, color: 'white', minWidth: 0 }}>
                    <MapPin size={12} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
                    <span style={ELLIPSIS}>{u.centre_nom || 'Libre'}</span>
                  </div>
                  <div title={u.site_nom || 'Non spécifié'} style={{ ...ELLIPSIS, fontSize: 12, color: 'var(--text-muted)', paddingLeft: 18 }}>
                    {u.site_nom || 'Non spécifié'}
                  </div>
                </div>

                {/* CONTACT */}
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                    {u.email && <div title={u.email} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-muted)', minWidth: 0 }}><Mail size={10} style={{ flexShrink: 0 }} /> <span style={ELLIPSIS}>{u.email}</span></div>}
                    {u.telephone && <div title={u.telephone} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-muted)', minWidth: 0 }}><Phone size={10} style={{ flexShrink: 0 }} /> <span style={ELLIPSIS}>{u.telephone}</span></div>}
                    {!u.email && !u.telephone && <span style={{ fontSize: 12, fontStyle: 'italic', color: 'var(--text-muted)' }}>Non renseigné</span>}
                  </div>
                </div>

                {/* DERNIÈRE CO. */}
                <div style={{ minWidth: 0 }}>
                  {(() => {
                    const ll = resolveLastLogin(u.role, u.sync_id, u.last_login, cloudLogins);
                    const whenFull = ll.iso ? new Date(ll.iso).toLocaleString('fr-FR') : '';
                    const label = ll.source === 'untracked' ? 'Non suivi' : ll.source === 'never' ? 'Jamais' : formatLastLoginShort(ll.iso);
                    const badge = lastLoginOriginBadge(ll.source);
                    const tip = ll.source === 'untracked'
                      ? "Ce rôle n'est pas suivi par la présence cloud"
                      : ll.source === 'local'
                        ? `${whenFull} - Dernière connexion enregistrée sur ce poste (donnée cloud indisponible)`
                        : ll.source === 'cloud' ? `${whenFull} - Dernière connexion (cloud)` : 'Aucune connexion enregistrée';
                    return (
                      <div title={tip} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-muted)', minWidth: 0 }}>
                        <Clock size={12} style={{ flexShrink: 0 }} />
                        <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, lineHeight: 1.2 }}>
                          <span style={ELLIPSIS}>{label}</span>
                          {badge && <span style={{ fontSize: 10, opacity: 0.7 }}>{badge}</span>}
                        </div>
                      </div>
                    );
                  })()}
                </div>

                {/* STATUT */}
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <div style={{ 
                      width: 8, height: 8, borderRadius: '50%', 
                      background: u.statut_actif === 1 ? 'var(--accent-green)' : 'var(--text-muted)',
                      boxShadow: u.statut_actif === 1 ? '0 0 10px var(--accent-green)' : 'none'
                    }} />
                    <span style={{ fontSize: 13, fontWeight: 600, color: u.statut_actif === 1 ? 'var(--accent-green)' : 'var(--text-muted)' }}>
                      {u.statut_actif === 1 ? 'Actif' : 'Désactivé'}
                    </span>
                  </div>
                </div>

                {/* ACTIONS */}
                <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end', flexShrink: 0 }}>
                  {/* Un compte SUPER ADMIN (visible seulement pour ROOT) n'offre que la réinitialisation du mot de passe */}
                  {/* Compte consultation terrain : aucune action pour un ADMIN_CENTRE (refusées aussi par le serveur) */}
                  {!(userContext?.role === 'ADMIN_CENTRE' && u.role === CONSULTATION_ROLE) && (<>
                  {u.role !== 'SUPER ADMIN' && (isRootSession || !isSuperAdminAccount(u)) && (
                    <button className="btn btn-icon btn-outline btn-sm" onClick={() => openEditModal(u)} title="Modifier">
                      <Edit size={14} />
                    </button>
                  )}
                  {u.id_user !== userContext?.id_user && (!isSuperAdminAccount(u) || isRootSession) && (
                    <button className="btn btn-icon btn-outline btn-sm" data-testid={`agent-reset-password-${u.login}`} onClick={() => handleConfirmAndResetPassword(u)} title={isSuperAdminAccount(u) ? "Réinitialiser le mot de passe de ce Super Admin" : "Réinitialiser le mot de passe"} style={{ borderColor: 'rgba(251, 191, 36, 0.3)' }}>
                      <Key size={14} color="#fbbf24" />
                    </button>
                  )}
                  {u.role !== 'SUPER ADMIN' && (isRootSession || !isSuperAdminAccount(u)) && u.id_user !== userContext?.id_user && (
                    <>
                      <button className="btn btn-icon btn-outline btn-sm" onClick={() => handleToggleStatus(u)} title={u.statut_actif === 1 ? "Désactiver" : "Activer"}>
                        {u.statut_actif === 1 ? <UserX size={14} color="var(--text-muted)" /> : <UserCheck size={14} color="var(--accent-green)" />}
                      </button>
                      <button className="btn btn-icon btn-outline btn-sm" onClick={() => handleHardDelete(u.id_user)} title="Supprimer définitivement">
                        <Trash2 size={14} color="var(--accent-red)" />
                      </button>
                    </>
                  )}
                  </>)}
                </div>

              </div>
            ))}

            {filteredUsers.length === 0 && !loading && (
              <div style={{ padding: '80px 0', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 16 }}>
                <Users size={48} style={{ opacity: 0.2 }} />
                <div style={{ textAlign: 'center' }}>
                  <div style={{ fontSize: 18, fontWeight: 700, color: 'white' }}>Aucun agent trouvé</div>
                  <div style={{ color: 'var(--text-muted)', fontSize: 14 }}>Essayez de modifier vos filtres ou de créer un nouvel agent</div>
                </div>
                <button className="btn btn-primary" onClick={() => setShowModal(true)}>Créer le premier agent</button>
              </div>
            )}
          </div>

        </div>
      </div>

      {/* Pagination Controls */}
      {totalPages > 1 && (
        <div style={{ 
          display: 'flex', 
          alignItems: 'center', 
          justifyContent: 'space-between', 
          padding: '16px 24px', 
          background: 'var(--bg-secondary)', 
          borderRadius: 16,
          border: '1px solid rgba(255, 255, 255, 0.05)',
          marginTop: 16 
        }}>
          <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>
            Affichage de <span style={{ color: 'white', fontWeight: 600 }}>{filteredUsers.length > 0 ? indexOfFirstItem + 1 : 0}</span> à <span style={{ color: 'white', fontWeight: 600 }}>{indexOfLastItem}</span> sur <span style={{ color: 'white', fontWeight: 600 }}>{filteredUsers.length}</span> agents
          </div>
          
          <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
            <button 
              type="button"
              className="btn btn-outline btn-sm" 
              onClick={() => setCurrentPage(prev => Math.max(prev - 1, 1))}
              disabled={currentPage === 1}
              style={{ 
                borderRadius: 10, 
                height: 36, 
                padding: '0 16px', 
                opacity: currentPage === 1 ? 0.4 : 1,
                cursor: currentPage === 1 ? 'not-allowed' : 'pointer',
                borderColor: 'rgba(255, 255, 255, 0.1)',
                background: 'transparent',
                color: 'white'
              }}
            >
              Précédent
            </button>
            <span style={{ fontSize: 13, color: 'var(--text-muted)' }}>
              Page <span style={{ color: '#fbbf24', fontWeight: 700 }}>{currentPage}</span> sur <span style={{ color: 'white', fontWeight: 600 }}>{totalPages}</span>
            </span>
            <button 
              type="button"
              className="btn btn-outline btn-sm" 
              onClick={() => setCurrentPage(prev => Math.min(prev + 1, totalPages))}
              disabled={currentPage === totalPages}
              style={{ 
                borderRadius: 10, 
                height: 36, 
                padding: '0 16px', 
                opacity: currentPage === totalPages ? 0.4 : 1,
                cursor: currentPage === totalPages ? 'not-allowed' : 'pointer',
                borderColor: 'rgba(255, 255, 255, 0.1)',
                background: 'transparent',
                color: 'white'
              }}
            >
              Suivant
            </button>
          </div>
        </div>
      )}

      {isRootSession && showSuperAdminModal && (
        <CreateSuperAdminModal onClose={() => setShowSuperAdminModal(false)} onCreated={() => { void loadData(); }} />
      )}

      {/* Modal - Modern Premium Style */}
      {showModal && (
        <div style={{ 
          position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, 
          backgroundColor: 'rgba(2, 4, 12, 0.85)', 
          backdropFilter: 'blur(24px)', 
          display: 'flex', alignItems: 'center', justifyContent: 'center', 
          zIndex: 1000,
          animation: 'fadeIn 0.3s ease'
        }}>
          <div 
            style={{ 
              background: 'linear-gradient(145deg, rgba(45, 50, 85, 0.95) 0%, rgba(20, 22, 40, 0.98) 100%)', 
              width: 'min(90vw, 580px)', 
              maxHeight: '90vh',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
              padding: 0,
              borderRadius: 32,
              border: '1px solid rgba(255, 255, 255, 0.15)',
              boxShadow: '0 40px 80px rgba(0, 0, 0, 0.9), 0 0 40px rgba(99, 102, 241, 0.15), inset 0 1px 1px rgba(255, 255, 255, 0.2)',
              animation: 'slideUp 0.4s cubic-bezier(0.16, 1, 0.3, 1)',
              position: 'relative'
            }}
          >
            <div style={{ position: 'absolute', top: 32, left: 0, width: 6, height: 32, background: 'var(--gradient-primary)', borderRadius: '0 4px 4px 0' }} />
            
            {/* Header fixe (modal-adaptatif-terrain) */}
            <div style={{ flexShrink: 0, padding: '24px 48px 12px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 16, marginBottom: 8 }}>
              <div style={{ width: 48, height: 48, borderRadius: 16, background: 'rgba(99, 102, 241, 0.1)', border: '1px solid rgba(99, 102, 241, 0.2)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                <Users size={24} color="var(--accent-primary)" />
              </div>
              <h3 style={{ margin: 0, fontSize: 26, color: 'white', fontWeight: 800, letterSpacing: '-0.5px' }}>
                {isEditing ? 'Modifier l\'agent' : 'Nouvel Agent'}
              </h3>
            </div>
            
            <p style={{ color: 'var(--text-muted)', fontSize: 14, margin: 0, lineHeight: 1.5 }}>
              Définissez les informations de connexion et les niveaux d'accès pour ce compte.
            </p>
            </div>

            <form onSubmit={handleCreateOrUpdate} style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
              {/* Corps défilant */}
              <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '12px 48px', display: 'flex', flexDirection: 'column', gap: 20 }}>

              <div style={{ display: 'flex', gap: 20 }}>
                <div className="form-group" style={{ flex: 1 }}>
                  <label className="form-label" style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 8, display: 'block' }}>Identifiant (Login)<span style={{ color: '#ef4444', marginLeft: '4px' }}>*</span></label>
                  <div style={{ position: 'relative' }}>
                    <UserIcon size={18} style={{ position: 'absolute', left: 16, top: '50%', transform: 'translateY(-50%)', color: 'var(--accent-primary)' }} />
                    <input className="form-input" style={{ width: '100%', paddingLeft: 44, borderRadius: 16, background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.1)', height: 48, transition: 'all 0.2s', color: 'white', outline: 'none' }} type="text" placeholder="ex: agent_abobo" value={formData.login} onChange={e => setFormData({ ...formData, login: e.target.value })} required />
                  </div>
                </div>
                {!isEditing && (
                  <div className="form-group" style={{ flex: 1 }}>
                    <label className="form-label" style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 8, display: 'block' }}>Mot de passe<span style={{ color: '#ef4444', marginLeft: '4px' }}>*</span></label>
                    <div style={{ position: 'relative' }}>
                      <Lock size={18} style={{ position: 'absolute', left: 16, top: '50%', transform: 'translateY(-50%)', color: 'var(--accent-primary)' }} />
                      <input 
                        className="form-input" 
                        style={{ width: '100%', paddingLeft: 44, paddingRight: 44, borderRadius: 16, background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.1)', height: 48, transition: 'all 0.2s', color: 'white', outline: 'none' }} 
                        type={showPassword ? "text" : "password"} 
                        placeholder="••••••••" 
                        value={formData.password} 
                        onChange={e => setFormData({ ...formData, password: e.target.value })} 
                        required={!isEditing} 
                      />
                      <button
                        type="button"
                        onClick={() => setShowPassword(!showPassword)}
                        style={{
                          position: 'absolute',
                          right: 16,
                          top: '50%',
                          transform: 'translateY(-50%)',
                          background: 'none',
                          border: 'none',
                          color: 'var(--text-muted)',
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          padding: 0
                        }}
                      >
                        {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                      </button>
                    </div>
                  </div>
                )}
              </div>

              <div style={{ display: 'flex', gap: 20 }}>
                <div className="form-group" style={{ flex: 1 }}>
                  <label className="form-label" style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 8, display: 'block' }}>Nom<span style={{ color: '#ef4444', marginLeft: '4px' }}>*</span></label>
                  <div style={{ position: 'relative' }}>
                    <Type size={18} style={{ position: 'absolute', left: 16, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
                    <input className="form-input" style={{ width: '100%', paddingLeft: 44, borderRadius: 16, background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.1)', height: 48, transition: 'all 0.2s', color: 'white', outline: 'none' }} type="text" placeholder="NOM DE FAMILLE" value={formData.nom_user} onChange={e => setFormData({ ...formData, nom_user: e.target.value.toUpperCase() })} required />
                  </div>
                </div>
                <div className="form-group" style={{ flex: 1 }}>
                  <label className="form-label" style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 8, display: 'block' }}>Prénom</label>
                  <div style={{ position: 'relative' }}>
                    <Type size={18} style={{ position: 'absolute', left: 16, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
                    <input className="form-input" style={{ width: '100%', paddingLeft: 44, borderRadius: 16, background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.1)', height: 48, transition: 'all 0.2s', color: 'white', outline: 'none' }} type="text" placeholder="Prénoms" value={formData.prenom_user} onChange={e => setFormData({ ...formData, prenom_user: e.target.value.toUpperCase() })} />
                  </div>
                </div>
              </div>

              <div style={{ display: 'flex', gap: 20 }}>
                <div className="form-group" style={{ flex: 1, minWidth: 0 }}>
                  <label className="form-label" htmlFor="agent-email" style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 8, display: 'block' }}>Email</label>
                  <div style={{ position: 'relative' }}>
                    <Mail size={18} style={{ position: 'absolute', left: 16, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
                    <input
                      id="agent-email"
                      className="form-input"
                      style={{ width: '100%', paddingLeft: 44, borderRadius: 16, background: 'rgba(255,255,255,0.03)', border: `1px solid ${emailError ? '#ef4444' : 'rgba(255,255,255,0.1)'}`, height: 48, transition: 'all 0.2s', color: 'white', outline: 'none' }}
                      type="text"
                      inputMode="email"
                      autoComplete="off"
                      placeholder="utilisateur@domaine.com"
                      value={formData.email}
                      onChange={e => setFormData({ ...formData, email: e.target.value })}
                      aria-invalid={!!emailError}
                      aria-describedby={emailError ? 'agent-email-err' : undefined}
                    />
                  </div>
                  {emailError && <div id="agent-email-err" role="alert" style={{ color: '#ef4444', fontSize: 12, marginTop: 6, lineHeight: 1.3 }}>{emailError}</div>}
                  {emailLegacy && <div style={{ color: 'var(--text-muted)', fontSize: 11, marginTop: 6, lineHeight: 1.3 }}>Format ancien (non bloquant) : modifiez-le pour le corriger.</div>}
                </div>
                <div className="form-group" style={{ flex: 1, minWidth: 0 }}>
                  <label className="form-label" htmlFor="agent-tel" style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 8, display: 'block' }}>Téléphone</label>
                  <div style={{ position: 'relative' }}>
                    <Phone size={18} style={{ position: 'absolute', left: 16, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
                    <input
                      id="agent-tel"
                      className="form-input"
                      style={{ width: '100%', paddingLeft: 44, borderRadius: 16, background: 'rgba(255,255,255,0.03)', border: `1px solid ${phoneError ? '#ef4444' : 'rgba(255,255,255,0.1)'}`, height: 48, transition: 'all 0.2s', color: 'white', outline: 'none' }}
                      type="tel"
                      autoComplete="off"
                      placeholder="+225 07 00 00 00 00"
                      value={formData.telephone}
                      onChange={e => setFormData({ ...formData, telephone: e.target.value })}
                      aria-invalid={!!phoneError}
                      aria-describedby={phoneError ? 'agent-tel-err' : undefined}
                    />
                  </div>
                  {phoneError && <div id="agent-tel-err" role="alert" style={{ color: '#ef4444', fontSize: 12, marginTop: 6, lineHeight: 1.3 }}>{phoneError}</div>}
                  {phoneLegacy && <div style={{ color: 'var(--text-muted)', fontSize: 11, marginTop: 6, lineHeight: 1.3 }}>Format ancien (non bloquant) : modifiez-le pour le corriger.</div>}
                </div>
              </div>

              <div className="form-group">
                <label className="form-label" style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 8, display: 'block' }}>Permissions & Rôles multiples (Cochez tout ce qui s'applique)<span style={{ color: '#ef4444', marginLeft: '4px' }}>*</span></label>
                <div style={{ 
                  display: 'grid', 
                  gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', 
                  gap: 12,
                  background: 'rgba(255, 255, 255, 0.02)',
                  padding: 16,
                  borderRadius: 16,
                  border: '1px solid rgba(255, 255, 255, 0.05)'
                }}>
                  {formRoles.map(r => {
                    const locked = isConsultationForm && (isEditing || r.value !== CONSULTATION_ROLE);
                    return (
                      <label key={r.value} style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: locked ? 'not-allowed' : 'pointer', color: 'white', fontSize: 13, padding: '4px 0', opacity: locked && !isEditing ? 0.45 : 1 }}>
                        <input
                          type="checkbox"
                          data-testid={`agent-role-checkbox-${r.value}`}
                          checked={formData.roles.includes(r.value)}
                          disabled={locked}
                          onChange={() => toggleRole(r.value)}
                          style={{
                            accentColor: '#fbbf24',
                            width: 16,
                            height: 16,
                            cursor: locked ? 'not-allowed' : 'pointer'
                          }}
                        />
                        <span>{r.label}</span>
                      </label>
                    );
                  })}
                </div>
                {isConsultationForm && (
                  <div style={{ color: 'var(--text-secondary)', fontSize: 12, marginTop: 8, lineHeight: 1.4 }}>
                    Compte partagé du site, utilisable uniquement sur l'application téléphone. Un seul compte actif par site, sans centre ni autre rôle.
                  </div>
                )}
              </div>

              {!isConsultationForm && (
              <div className="form-group">
                <label className="form-label" style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 8, display: 'block' }}>
                  Affectation Centre
                  {formData.roles.some(r => r.startsWith('OPERATEUR_')) && <span style={{ color: '#ef4444', marginLeft: '4px' }}>*</span>}
                  {!formData.roles.some(r => r.startsWith('OPERATEUR_')) && <span style={{ color: 'var(--text-muted)', marginLeft: '4px', fontSize: 11 }}>(optionnel pour les admins)</span>}
                </label>
                <div style={{ position: 'relative' }}>
                  <Building size={18} style={{ position: 'absolute', left: 16, top: '50%', transform: 'translateY(-50%)', color: 'var(--accent-primary)', zIndex: 1 }} />
                  <select 
                    className="form-select" 
                    style={{ width: '100%', paddingLeft: 44, borderRadius: 16, background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.1)', height: 48, transition: 'all 0.2s', color: 'white', appearance: 'none', position: 'relative', outline: 'none' }} 
                    value={formData.centre_id} 
                    onChange={e => setFormData({ ...formData, centre_id: e.target.value })} 
                    required={formData.roles.some(r => r.startsWith('OPERATEUR_'))}
                  >
                    <option value="">-- Choisir un centre d'affectation --</option>
                    {centres.map(c => <option key={c.id} value={c.id}>{c.nom} ({c.site_nom})</option>)}
                  </select>
                  <div style={{ position: 'absolute', right: 16, top: '50%', transform: 'translateY(-50%)', pointerEvents: 'none', color: 'var(--text-muted)' }}>▼</div>
                </div>
              </div>
              )}

              </div>

              {/* Footer fixe : boutons toujours visibles */}
              <div style={{ flexShrink: 0, display: 'flex', justifyContent: 'flex-end', gap: 16, padding: '16px 48px 24px', borderTop: '1px solid rgba(255,255,255,0.08)' }}>
                <button type="button" className="btn btn-outline" onClick={closeModal} style={{ borderRadius: 16, padding: '0 28px', height: 52, fontWeight: 600, border: '1px solid rgba(255,255,255,0.1)', background: 'transparent' }}>
                  Annuler
                </button>
                <button type="submit" className="btn btn-primary" style={{ borderRadius: 16, padding: '0 36px', height: 52, fontWeight: 800, background: 'var(--gradient-primary)', boxShadow: '0 8px 16px rgba(99, 102, 241, 0.3)', transition: 'all 0.3s', display: 'flex', alignItems: 'center', gap: 8 }}>
                  {isEditing ? <Edit size={18} /> : <Plus size={18} />}
                  {isEditing ? 'Mettre à jour' : 'Créer l\'agent'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

    </div>
  );
}
