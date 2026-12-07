// « Installer l'application » : invite du navigateur si disponible, sinon consigne.
import { useState } from 'react';
import { proposerInstallation, useModeInstallation } from '../lib/installation';

export function BoutonInstaller() {
  const mode = useModeInstallation();
  const [aide, setAide] = useState(false);
  if (mode === 'masque') return null;
  return (
    <div className="installer">
      <button
        className="btn btn-second"
        type="button"
        aria-expanded={mode === 'invite' ? undefined : aide}
        onClick={() => (mode === 'invite' ? void proposerInstallation() : setAide((v) => !v))}
      >
        ⬇ Installer l'application
      </button>
      {aide && mode === 'ios' && (
        <p className="consigne" role="status">
          Dans Safari : touchez « Partager » → « Sur l'écran d'accueil ». Si le lien s'est ouvert dans WhatsApp, ouvrez-le d'abord dans Safari.
        </p>
      )}
      {aide && mode === 'autre' && (
        <p className="consigne" role="status">
          Ouvrez ce lien dans Chrome (menu ⋮ → « Ouvrir dans Chrome »), puis menu ⋮ → « Installer l'application ».
        </p>
      )}
    </div>
  );
}
