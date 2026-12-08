// Parcours du profil AGENT_CONSULTATION_TERRAIN : recherche, liste, fiche. LECTURE SEULE.
// Connexion, verrou d'inactivite, deconnexion et mise a jour : App.tsx.
// Donnees personnelles (saisie, resultats, fiche) : etat React de ce composant seulement,
// donc effacees quand App le demonte (verrou, deconnexion). Reponses arrivees apres le
// demontage ou apres un retour : ignorees (compteurs de generation).
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ficheConsultation, localiser, type EchecAppel } from './lib/api';
import {
  messageFinSession,
  messageQuotaJour,
  messageRetrait,
  messageTropDeFiches,
  messageTropDeRecherches,
  MSG_CONSULTATION,
  type Message,
} from './lib/codes';
import {
  criteresLocalisation,
  FORM_LOCALISATION_VIDE,
  type CarteConsultee,
  type CriteresLocalisation,
  type FormLocalisation,
  type ReponseLocalisation,
} from './lib/consultation';
import { Generation } from './lib/generation';
import { EcranFicheConsultation, EcranListe, EcranLocaliser } from './screens/Consultation';
import { BandeHorsLigne, Barre } from './ui';

export function AppConsultation(props: {
  login: string;
  enLigne: boolean;
  miseAJour: ReactNode;
  onDeconnexion: (avis?: Message | null) => void;
  onSessionExpiree: () => void;
}) {
  const [form, setForm] = useState<FormLocalisation>(FORM_LOCALISATION_VIDE);
  const [message, setMessage] = useState<Message | null>(null);
  const [envoi, setEnvoi] = useState(false);
  const [res, setRes] = useState<ReponseLocalisation | null>(null);
  const [fiche, setFiche] = useState<CarteConsultee | null>(null);
  const [ficheEnCours, setFicheEnCours] = useState(false);
  const [avisFiche, setAvisFiche] = useState<Message | null>(null);

  const genRecherche = useRef(new Generation());
  const genFiche = useRef(new Generation());
  const rechercheEnVol = useRef(false);

  useEffect(() => {
    const r = genRecherche.current;
    const f = genFiche.current;
    return () => {
      r.bump();
      f.bump();
    };
  }, []);

  /** Echec commun ; null si deja traite (verrou ou deconnexion). */
  function traiterEchec(e: EchecAppel): Message | null {
    if (e === 'session') {
      props.onSessionExpiree();
      return null;
    }
    if (e === 'role') {
      props.onDeconnexion(messageRetrait('ROLE_NON_AUTORISE'));
      return null;
    }
    return e === 'reseau' ? MSG_CONSULTATION.horsLigne : MSG_CONSULTATION.serveur;
  }

  async function chercher(cr: CriteresLocalisation) {
    if (rechercheEnVol.current) return;
    rechercheEnVol.current = true;
    setEnvoi(true);
    setMessage(null);
    const aJour = genRecherche.current.ticket();
    const r = await localiser(cr);
    rechercheEnVol.current = false;
    if (!aJour()) return;
    setEnvoi(false);
    if (!r.ok) return setMessage(traiterEchec(r.echec));
    const d = r.data;
    const fin = messageFinSession(d.code);
    if (fin) return props.onDeconnexion(fin);
    if (d.code === 'QUOTA_JOUR_ATTEINT') return setMessage(messageQuotaJour(d.reessayerApresS));
    if (d.code === 'TROP_DE_RECHERCHES') return setMessage(messageTropDeRecherches(d.reessayerApresS));
    if (d.code === 'PARAMETRES_INVALIDES') return setMessage(MSG_CONSULTATION.parametres);
    if (d.code !== 'OK') return setMessage(MSG_CONSULTATION.serveur);
    if (d.resultats.length === 0) {
      return setMessage(cr.mode === 'NOM' && cr.ddnIso ? MSG_CONSULTATION.aucuneAvecDate : MSG_CONSULTATION.aucune);
    }
    setRes(d);
  }

  /**
   * Ouvre tout de suite avec les donnees de la liste (reseau faible), puis relit la carte
   * (retrait intervenu entre-temps ; ouverture journalisee par le serveur).
   */
  async function ouvrir(carte: CarteConsultee) {
    genFiche.current.bump();
    const aJour = genFiche.current.ticket();
    setFiche(carte);
    setAvisFiche(null);
    setFicheEnCours(true);
    const r = await ficheConsultation(carte.sync_id);
    if (!aJour()) return;
    setFicheEnCours(false);
    if (!r.ok) {
      if (r.echec === 'session' || r.echec === 'role') traiterEchec(r.echec);
      else setAvisFiche(MSG_CONSULTATION.ficheNonActualisee);
      return;
    }
    const fin = messageFinSession(r.data.code);
    if (fin) return props.onDeconnexion(fin);
    if (r.data.code === 'INTROUVABLE') return setAvisFiche(MSG_CONSULTATION.ficheIntrouvable);
    // Plafond de fiches : la fiche deja affichee (donnees de la liste) est conservee telle quelle.
    if (r.data.code === 'TROP_DE_FICHES') return setAvisFiche(messageTropDeFiches(r.data.reessayerApresS));
    const lue = r.data.carte;
    if (!lue) return setAvisFiche(MSG_CONSULTATION.ficheNonActualisee);
    setFiche(lue);
    // La liste suit : au retour, elle ne contredit pas la fiche.
    setRes((l) => (l ? { ...l, resultats: l.resultats.map((c) => (c.sync_id === lue.sync_id ? lue : c)) } : l));
  }

  function fermerFiche() {
    genFiche.current.bump();
    setFiche(null);
    setFicheEnCours(false);
    setAvisFiche(null);
  }

  const n = res?.resultats.length ?? 0;
  const barre = fiche
    ? { titre: 'Fiche carte', sous: 'Lecture seule', retour: fermerFiche, label: 'Retour aux résultats' }
    : res
      ? { titre: `${n} carte${n > 1 ? 's' : ''}`, sous: 'Lecture seule', retour: () => setRes(null), label: 'Retour à la recherche' }
      : { titre: 'Trouver une carte', sous: `${props.login} · consultation`, retour: undefined, label: undefined };

  return (
    <div className="app">
      <Barre titre={barre.titre} sousTitre={barre.sous} onRetour={barre.retour} retourLabel={barre.label} onDeconnexion={() => props.onDeconnexion()} />
      <BandeHorsLigne enLigne={props.enLigne} texte="Internet est obligatoire pour chercher une carte." />
      {props.miseAJour && <div className="avis-haut">{props.miseAJour}</div>}
      {fiche ? (
        <EcranFicheConsultation carte={fiche} enCours={ficheEnCours} avis={avisFiche} onRetour={fermerFiche} />
      ) : res ? (
        <EcranListe
          res={res}
          onOuvrir={(c) => void ouvrir(c)}
          onNouvelle={() => {
            setRes(null);
            setForm({ ...FORM_LOCALISATION_VIDE, onglet: form.onglet });
          }}
        />
      ) : (
        <EcranLocaliser
          form={form}
          setForm={(f) => {
            setForm(f);
            setMessage(null);
          }}
          message={message}
          envoi={envoi}
          onChercher={() => {
            const cr = criteresLocalisation(form);
            if (cr) void chercher(cr);
          }}
        />
      )}
    </div>
  );
}
