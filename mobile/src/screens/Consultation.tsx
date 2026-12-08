// Ecrans du profil consultation : recherche, liste, fiche. Lecture seule, aucun retrait.
// Chaque carte dit d'abord OU elle est ; hors « en stock », rien n'affirme sa presence.
import type { FormEvent } from 'react';
import { MSG_CONSULTATION, type Message } from '../lib/codes';
import {
  AIDE_DDN,
  AIDE_SAISIE_NOM,
  ALERTES,
  criteresLocalisation,
  dateRetrait,
  etatDdn,
  FORM_LOCALISATION_VIDE,
  lienTel,
  phraseLieu,
  situationDe,
  type CarteConsultee,
  type FormLocalisation,
  type ReponseLocalisation,
  type Retrait,
} from '../lib/consultation';
import { formatDateInput, formatIsoDate } from '../lib/masks';
import { Bandeau, Pied } from '../ui';

export function EcranLocaliser(props: {
  form: FormLocalisation;
  setForm: (f: FormLocalisation) => void;
  message: Message | null;
  envoi: boolean;
  onChercher: () => void;
}) {
  const { form, setForm } = props;
  const pret = criteresLocalisation(form) !== null;
  // Aide du mode NOM visible seulement tant que nom / prenoms sont insuffisants (la date,
  // facultative, a sa propre aide sous son champ).
  const aideNom = form.onglet === 'NOM' && criteresLocalisation({ ...form, ddn: '' }) === null;
  const ddn = etatDdn(form.ddn);

  function soumettre(e: FormEvent) {
    e.preventDefault();
    if (pret && !props.envoi) props.onChercher();
  }

  const champTexte = (id: 'nom' | 'prenoms', label: string, exemple: string, max: number) => (
    <div className="champ">
      <label htmlFor={`c-${id}`}>{label}</label>
      <input
        id={`c-${id}`}
        className="saisie"
        type="text"
        autoCapitalize="characters"
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        maxLength={max}
        placeholder={exemple}
        value={form[id]}
        onChange={(e) => setForm({ ...form, [id]: e.target.value.toUpperCase() })}
        aria-describedby={aideNom ? 'c-nom-aide' : undefined}
      />
    </div>
  );

  return (
    <form onSubmit={soumettre} noValidate style={{ display: 'contents' }}>
      <main className="corps">
        <div className="onglets" role="tablist" aria-label="Façon de chercher">
          <button type="button" className="onglet" role="tab" aria-selected={form.onglet === 'NOM'} onClick={() => setForm({ ...form, onglet: 'NOM' })}>
            Nom et prénoms
          </button>
          <button type="button" className="onglet" role="tab" aria-selected={form.onglet === 'TEL'} onClick={() => setForm({ ...form, onglet: 'TEL' })}>
            Téléphone
          </button>
        </div>
        {props.message && <Bandeau m={props.message} role={props.message.variante === 'info' ? 'status' : 'alert'} />}
        {form.onglet === 'NOM' ? (
          <>
            {champTexte('nom', 'Nom', 'Ex : KOFFI', 100)}
            {champTexte('prenoms', 'Prénoms (un seul suffit)', 'Ex : AYA', 150)}
            {aideNom && <span className="aide" id="c-nom-aide">{AIDE_SAISIE_NOM}</span>}
            <div className="champ">
              <label htmlFor="c-ddn">Date de naissance (facultatif)</label>
              <input
                id="c-ddn"
                className={`saisie${ddn === 'INVALIDE' ? ' err' : ''}`}
                type="text"
                inputMode="numeric"
                maxLength={10}
                autoComplete="off"
                placeholder="JJ/MM/AAAA"
                value={form.ddn}
                onChange={(e) => setForm({ ...form, ddn: formatDateInput(e.target.value) })}
                aria-invalid={ddn === 'INVALIDE'}
                aria-describedby="c-ddn-aide"
              />
              <span className="aide" id="c-ddn-aide">{AIDE_DDN[ddn]}</span>
            </div>
          </>
        ) : (
          <div className="champ">
            <label htmlFor="c-tel">Numéro de téléphone</label>
            <input
              id="c-tel"
              className="saisie"
              type="tel"
              inputMode="tel"
              autoComplete="off"
              maxLength={20}
              placeholder="07 01 02 03 04"
              value={form.tel}
              onChange={(e) => setForm({ ...form, tel: e.target.value.replace(/[^\d +]/g, '') })}
              aria-describedby="c-tel-aide"
            />
            <span className="aide" id="c-tel-aide">Le numéro complet du titulaire (8 à 10 chiffres).</span>
          </div>
        )}
      </main>
      <Pied>
        <button className="btn btn-soleil btn-grand" type="submit" disabled={!pret || props.envoi}>
          {props.envoi ? (<><span className="spin" aria-hidden="true" /> Recherche...</>) : 'Chercher la carte'}
        </button>
        <button
          className="btn btn-second btn-petit"
          type="button"
          disabled={props.envoi}
          onClick={() => setForm({ ...FORM_LOCALISATION_VIDE, onglet: form.onglet })}
        >
          Effacer
        </button>
      </Pied>
    </form>
  );
}

function Info({ k, v }: { k: string; v: string }) {
  return (
    <div>
      <div className="k">{k}</div>
      <p className="v">{v}</p>
    </div>
  );
}

function BlocRetrait({ r }: { r: Retrait }) {
  const href = lienTel(r.tel_retirant);
  return (
    <>
      <div className="bandeau-rouge" role="status">
        <b>⛔ DÉJÀ RETIRÉE</b>
        <p>Le {dateRetrait(r.date_delivrance)}</p>
      </div>
      <section className="preuve">
        <div className="grille">
          <Info k="Retirée au centre" v={r.centre_retrait ?? 'Non renseigné'} />
          <Info k="Retirée par" v={r.nom_retirant ?? 'Non renseigné'} />
          <div>
            <div className="k">Son téléphone</div>
            {href ? (
              <a className="tel-lien" href={href}>📞 {r.tel_retirant}</a>
            ) : (
              <p className="v">{r.tel_retirant ?? 'Non renseigné'}</p>
            )}
          </div>
          {r.relation_retirant && <Info k="Lien avec le titulaire" v={r.relation_retirant} />}
          <Info k="Agent qui a délivré" v={r.agent_distributeur ?? 'Non renseigné'} />
        </div>
      </section>
    </>
  );
}

/** Contenu d'une carte : le lieu (ou le retrait, ou l'anomalie) d'abord, l'identite ensuite. */
function CarteLocalisee({ c, complet }: { c: CarteConsultee; complet?: boolean }) {
  const s = situationDe(c);
  // Contact masque par le serveur : seuls les 2 derniers chiffres sont connus.
  const finTel = /\d{2}$/.exec(c.contact_masque ?? '')?.[0];
  const autreSite = !c.site_est_celui_de_l_agent && <p className="autre-site">⚠ AUTRE SITE que le vôtre</p>;

  let situation;
  if (s === 'RETIREE') {
    situation = (
      <>
        {c.retrait && <BlocRetrait r={c.retrait} />}
        {autreSite}
        <p className="detail">{phraseLieu(c, false)}</p>
      </>
    );
  } else if (s === 'EN_STOCK') {
    situation = (
      <>
        <p className="lieu">{phraseLieu(c, true)}</p>
        {autreSite}
        {c.non_classee || !c.rangement ? (
          <div className="rangement vide">
            <div className="v">⚠ Carte NON CLASSÉE : aucun rangement enregistré</div>
          </div>
        ) : (
          <div className="rangement">
            <div className="k">Rangement :</div>
            <div className="v">{c.rangement}</div>
          </div>
        )}
        {c.statut_physique === 'RETROUVE' && <p className="detail">Carte signalée retrouvée : vérifiez son emplacement.</p>}
      </>
    );
  } else {
    situation = (
      <>
        <div className="bandeau-rouge absente" role="status">
          <b>{ALERTES[s].titre}</b>
          <p>{ALERTES[s].texte}</p>
        </div>
        <p className="detail">{phraseLieu(c, false)}</p>
        {autreSite}
        {!c.non_classee && c.rangement && <p className="detail">Dernier rangement enregistré : {c.rangement}</p>}
      </>
    );
  }

  return (
    <>
      {situation}
      <div className="qui">
        <p className="nom">{`${c.noms} ${c.prenoms}`.trim()}</p>
        {c.date_naissance && <p className="detail">Né(e) le {formatIsoDate(c.date_naissance)}</p>}
        {complet && c.lieu_naissance && <p className="detail">À {c.lieu_naissance}</p>}
        {finTel && <p className="detail">Téléphone du titulaire : finit par <b>{finTel}</b></p>}
      </div>
    </>
  );
}

export function EcranListe(props: { res: ReponseLocalisation; onOuvrir: (c: CarteConsultee) => void; onNouvelle: () => void }) {
  const { res } = props;
  return (
    <>
      <main className="corps">
        {res.inversion && <Bandeau role="status" m={MSG_CONSULTATION.inversion} />}
        {res.tronque && <Bandeau role="status" m={MSG_CONSULTATION.tronque} />}
        <ul className="liste">
          {res.resultats.map((c) => (
            <li key={c.sync_id} className="loc">
              <CarteLocalisee c={c} />
              <button type="button" className="btn btn-second btn-petit" onClick={() => props.onOuvrir(c)}>
                Voir la fiche ›
              </button>
            </li>
          ))}
        </ul>
      </main>
      <Pied>
        <button className="btn btn-soleil" type="button" onClick={props.onNouvelle}>Nouvelle recherche</button>
      </Pied>
    </>
  );
}

export function EcranFicheConsultation(props: { carte: CarteConsultee; enCours: boolean; avis: Message | null; onRetour: () => void }) {
  return (
    <>
      <main className="corps">
        {props.enCours && <p className="compteur" role="status">Actualisation…</p>}
        {props.avis && <Bandeau m={props.avis} />}
        <div className="loc">
          <CarteLocalisee c={props.carte} complet />
        </div>
      </main>
      <Pied>
        <button className="btn btn-second" type="button" onClick={props.onRetour}>‹ Retour aux résultats</button>
      </Pied>
    </>
  );
}
