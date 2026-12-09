# GEST-IN-SITU — Release v2.29.1

*Date : 2026-12-09*

## 🚨 Sécurité

- **Journal d'audit : plus aucun numéro de téléphone en clair lors d'une modification de carte.** Le journal de la modification d'une carte masque désormais le téléphone du titulaire, celui du retirant et son numéro, et n'enregistre plus les clés anti-doublon (qui contenaient le contact en clair).

## 🚀 Nouveautés & Ergonomie

- **Application téléphone, compte de consultation terrain (publiée séparément) : date de naissance facultative** dans la recherche par nom et prénoms, avec le conseil « Essayez sans la date de naissance » si rien n'est trouvé (migration serveur 0026).
- **Application téléphone : signature « © Ebychoco »** sur l'écran de connexion.
- **Application téléphone, compte de consultation terrain utilisé à plusieurs : plus de limite de recherches par jour** ; 600 recherches par 10 minutes et 1 000 fiches par heure (migration serveur 0027).

## 🛠️ Corrections & Fiabilité

- **Application téléphone (consultation et opérateurs de vérification) : recherche insensible aux accents.** La recherche trouve la carte même si le nom est tapé avec des accents ou avec l'apostrophe courbe du clavier ; dans les prénoms, un tiret et un espace sont équivalents (migration serveur 0027).
- **Application Windows : modification d'une carte.** Le nom et les prénoms sont désormais enregistrés sans accents et avec l'apostrophe droite, comme à la création ; la carte modifiée sur un poste reste ainsi trouvable depuis le téléphone.

## ℹ️ À savoir (administrateurs)

- Aucune migration de base locale dans cette version : `SCHEMA_VERSION` reste à 74.
- **Côté serveur** : les migrations Supabase `0026` (date de naissance facultative) et `0027` (limites du compte de consultation relevées, saisie sans accents, tiret assimilé à un espace dans les prénoms) sont **déjà appliquées en production depuis le 2026-12-08** ; aucune action requise. Les deux correctifs Windows de cette version sont nécessaires pour que les cartes modifiées sur un poste restent trouvables depuis le téléphone.
- **Site téléphone** : hébergé à part, non inclus dans le paquet Windows ; version de production déjà publiée.
