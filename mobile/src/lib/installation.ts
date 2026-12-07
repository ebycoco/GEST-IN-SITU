// Bouton « Installer l'application » (ecran de connexion).
// Chrome / Edge : beforeinstallprompt, qui peut arriver AVANT le montage de React : les
// ecouteurs sont poses au chargement du module (importe statiquement par main -> App) et
// restent pour la duree de la page. iPhone / iPad et navigateurs sans evenement (dont le
// navigateur integre de WhatsApp) : consigne ecrite.
import { useSyncExternalStore } from 'react';

/** Evenement non standard, absent des types DOM (MDN : BeforeInstallPromptEvent). */
interface InviteInstallation extends Event {
  prompt(): Promise<unknown>;
}

export type ModeInstallation = 'masque' | 'invite' | 'ios' | 'autre';

export interface Contexte {
  /** Deja ouverte comme application installee. */
  autonome: boolean;
  /** appinstalled recu pendant cette page. */
  installee: boolean;
  invite: boolean;
  userAgent: string;
  pointsTactiles: number;
}

export function modeInstallation(c: Contexte): ModeInstallation {
  if (c.autonome || c.installee) return 'masque';
  if (c.invite) return 'invite';
  // iPadOS se presente comme un Mac : on le reconnait a l'ecran tactile.
  const ios = /iPhone|iPad|iPod/.test(c.userAgent) || (/Macintosh/.test(c.userAgent) && c.pointsTactiles > 1);
  return ios ? 'ios' : 'autre';
}

let invite: InviteInstallation | null = null;
let installee = false;
const abonnes = new Set<() => void>();
const prevenir = () => abonnes.forEach((f) => f());

export function ecouterInstallation(cible: Pick<EventTarget, 'addEventListener'>): void {
  cible.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    invite = e as InviteInstallation;
    installee = false;
    prevenir();
  });
  cible.addEventListener('appinstalled', () => {
    invite = null;
    installee = true;
    prevenir();
  });
}

if (typeof window !== 'undefined') ecouterInstallation(window);

function autonome(): boolean {
  const ios = (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return ios || window.matchMedia?.('(display-mode: standalone)').matches === true;
}

export function modeActuel(): ModeInstallation {
  return modeInstallation({
    autonome: autonome(),
    installee,
    invite: invite !== null,
    userAgent: navigator.userAgent,
    pointsTactiles: navigator.maxTouchPoints ?? 0,
  });
}

/** Ouvre l'invite du navigateur (a appeler sur un clic ; un evenement ne sert qu'une fois). */
export async function proposerInstallation(): Promise<void> {
  const e = invite;
  if (!e) return;
  invite = null;
  try {
    await e.prompt();
  } catch {
    // invite refusee par le navigateur : la consigne ecrite prend le relais
  }
  prevenir();
}

function abonner(f: () => void): () => void {
  abonnes.add(f);
  return () => {
    abonnes.delete(f);
  };
}

export function useModeInstallation(): ModeInstallation {
  return useSyncExternalStore(abonner, modeActuel);
}
