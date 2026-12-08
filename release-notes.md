# GEST-IN-SITU — Prochaine version (non publiée)

## 🚨 Sécurité

- **Application téléphone (publiée séparément) : licence expirée ou site suspendu bloqués aussi pendant une session ouverte.** Jusqu'ici, seule la connexion était refusée ; un opérateur déjà connecté pouvait encore chercher et remettre des cartes jusqu'au renouvellement de sa session (environ une heure). Désormais la recherche, la remise et la vue d'ensemble refusent immédiatement, le téléphone affiche « Licence expirée » ou « Accès suspendu » et ferme la session. Migration serveur 0023 ; rien ne change sur les postes Windows.

## 🚀 Nouveautés & Ergonomie

- **Application téléphone (publiée séparément) : écran « Trouver une carte » pour le compte Consultation terrain.** Recherche par nom et prénoms ou par téléphone, sur tous les sites, en lecture seule : le centre et le rangement s'affichent en premier ; une carte déjà retirée indique quand, où, par qui (téléphone appelable) et l'agent qui l'a remise. Aucun résultat n'est conservé sur le téléphone. Nécessite les migrations serveur 0024 / 0025.
  - Recherche par nom : 2 lettres minimum pour le nom et 3 pour le prénom, avec une aide affichée sous les champs tant que la saisie ne suffit pas. Limites par compte annoncées clairement : nombre maximum de recherches du jour atteint (« Réessayez demain »), ou trop de fiches ouvertes en une heure (la fiche reste affichée avec les informations de la recherche, et le délai avant actualisation est indiqué).
- **Application téléphone : bouton « Installer l'application » sur l'écran de connexion**, avec la marche à suivre sur iPhone ou depuis un lien ouvert dans WhatsApp. L'application s'appelle désormais « GEST-IN-SITU » (au lieu de « GIS Vérif »).
- **Nouveau compte « Consultation terrain (téléphone, lecture seule) ».** Un compte partagé par site pour les agents de distribution, créé et géré par l'Administrateur de Site (pour son site) ou le Super Admin : un seul compte actif par site, sans centre ni autre rôle, mot de passe modifiable uniquement par ces deux administrateurs. Ce compte ne peut pas se connecter sur le poste Windows (« Ce compte s'utilise uniquement sur l'application téléphone. »). Nécessite les migrations serveur 0024 / 0025 avant diffusion.
