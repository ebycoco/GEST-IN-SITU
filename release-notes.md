# GEST-IN-SITU — Prochaine version (non publiée)

## 🚨 Sécurité

- Journal d'audit : plus aucun numéro de téléphone en clair lors d'une modification de carte (titulaire, retirant, clés anti-doublon).

## 🚀 Nouveautés & Ergonomie

- Application téléphone, compte de consultation terrain : date de naissance facultative dans la recherche par nom et prénoms, avec le conseil « Essayez sans la date de naissance » si rien n'est trouvé (migration serveur 0026).
- Application téléphone : signature « © Ebychoco » sur l'écran de connexion.
- Application téléphone, compte de consultation terrain utilisé à plusieurs : plus de limite de recherches par jour ; 600 recherches par 10 minutes et 1 000 fiches par heure (migration serveur 0027).

## 🛠️ Corrections & Fiabilité

- Application téléphone (consultation et opérateurs de vérification) : la recherche trouve la carte même si le nom est tapé avec des accents ou avec l'apostrophe courbe du clavier ; dans les prénoms, un tiret et un espace sont équivalents (migration serveur 0027).
- Application Windows : la modification d'une carte enregistre le nom et les prénoms sans accents et avec l'apostrophe droite, comme à la création ; la carte reste trouvable depuis le téléphone.
