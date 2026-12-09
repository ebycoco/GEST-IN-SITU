# Changelog

Toutes les modifications notables de ce projet seront documentées dans ce fichier.
Le format est basé sur [Keep a Changelog](https://keepachangelog.com/fr/1.0.0/)
et ce projet adhère au [Versionnage Sémantique](https://semver.org/spec/v2.0.0.html).

## [2.29.1] - 2026-12-09

### 🚨 Sécurité
- **Journal d'audit : plus aucun numéro de téléphone en clair lors d'une modification de carte.** Le journal de la modification d'une carte masque désormais le téléphone du titulaire, celui du retirant et son numéro, et n'enregistre plus les clés anti-doublon (qui contenaient le contact en clair).

### 🚀 Nouveautés & Ergonomie
- **Application téléphone, compte de consultation terrain (publiée séparément) : date de naissance facultative** dans la recherche par nom et prénoms, avec le conseil « Essayez sans la date de naissance » si rien n'est trouvé (migration serveur 0026).
- **Application téléphone : signature « © Ebychoco »** sur l'écran de connexion.
- **Application téléphone, compte de consultation terrain utilisé à plusieurs : plus de limite de recherches par jour** ; 600 recherches par 10 minutes et 1 000 fiches par heure (migration serveur 0027).

### 🛠️ Corrections & Fiabilité
- **Application téléphone (consultation et opérateurs de vérification) : recherche insensible aux accents.** La recherche trouve la carte même si le nom est tapé avec des accents ou avec l'apostrophe courbe du clavier ; dans les prénoms, un tiret et un espace sont équivalents (migration serveur 0027).
- **Application Windows : modification d'une carte.** Le nom et les prénoms sont désormais enregistrés sans accents et avec l'apostrophe droite, comme à la création ; la carte modifiée sur un poste reste ainsi trouvable depuis le téléphone.

### ℹ️ À savoir (administrateurs)
- Aucune migration de base locale dans cette version : `SCHEMA_VERSION` reste à 74.
- **Côté serveur** : les migrations Supabase `0026` et `0027` sont déjà appliquées en production (2026-12-08) ; aucune action requise. Le site téléphone est hébergé à part et n'est pas inclus dans le paquet Windows.

## [2.29.0] - 2026-12-08

### 🚨 Sécurité
- **Application téléphone (publiée séparément) : licence expirée ou site suspendu bloqués aussi pendant une session ouverte.** Jusqu'ici, seule la connexion était refusée ; un opérateur déjà connecté pouvait encore chercher et remettre des cartes jusqu'au renouvellement de sa session (environ une heure). Désormais la recherche, la remise et la vue d'ensemble refusent immédiatement, le téléphone affiche « Licence expirée » ou « Accès suspendu » et ferme la session. Migration serveur 0023 ; rien ne change sur les postes Windows.

### 🚀 Nouveautés & Ergonomie
- **Nouveau compte « Consultation terrain (téléphone, lecture seule) ».** Un compte partagé par site pour les agents de distribution, créé et géré par l'Administrateur de Site (pour son site) ou le Super Admin : un seul compte actif par site, sans centre ni autre rôle, mot de passe modifiable uniquement par ces deux administrateurs. Ce compte ne peut pas se connecter sur le poste Windows (« Ce compte s'utilise uniquement sur l'application téléphone. »).
- **Application téléphone (publiée séparément) : écran « Trouver une carte » pour le compte Consultation terrain.** Recherche par nom et prénoms ou par téléphone, sur tous les sites, en lecture seule : le centre et le rangement s'affichent en premier ; une carte déjà retirée indique quand, où, par qui (téléphone appelable) et l'agent qui l'a remise. Aucun résultat n'est conservé sur le téléphone.
  - Recherche par nom : 2 lettres minimum pour le nom et 3 pour le prénom, avec une aide affichée sous les champs tant que la saisie ne suffit pas. Limites par compte annoncées clairement : nombre maximum de recherches du jour atteint (« Réessayez demain »), ou trop de fiches ouvertes en une heure (la fiche reste affichée avec les informations de la recherche, et le délai avant actualisation est indiqué).
- **Application téléphone : bouton « Installer l'application » sur l'écran de connexion**, avec la marche à suivre sur iPhone ou depuis un lien ouvert dans WhatsApp. L'application s'appelle désormais « GEST-IN-SITU » (au lieu de « GIS Vérif »).

### 🛠️ Corrections & Fiabilité
- **Mise à jour de la base sur les postes : contrôle de l'espace disque et nettoyage des anciennes sauvegardes.** Avant une mise à jour lourde de la base (sauvegarde complète préalable), l'application vérifie qu'il reste assez de place (deux fois la taille de la base et de son journal, plus 200 Mo). S'il en manque, rien n'est écrit, la base reste intacte et un message clair s'affiche (« Espace disque insuffisant pour mettre à jour la base : libérez au moins X Go puis relancez l'application ») au lieu d'un passage en restauration qui aurait rempli encore plus le disque. Par ailleurs, seules les 2 sauvegardes de mise à jour les plus récentes sont désormais conservées (dossier `backups_migrations`) ; les plus anciennes sont supprimées en arrière-plan, y compris sur les postes déjà à jour. Les sauvegardes de restauration et les sauvegardes manuelles ou journalières ne sont pas touchées.

### ℹ️ À savoir (administrateurs)
- **Migration de base locale V74** : `SCHEMA_VERSION` passe de 73 à 74. Elle ajoute le rôle `AGENT_CONSULTATION_TERRAIN` aux rôles autorisés des comptes (tables `t_users` et `t_user_roles`, reconstruites par copie complète) ; aucun rôle existant n'est retiré, aucune donnée de carte n'est touchée. Sauvegarde complète de la base avant la migration (d'où le contrôle d'espace disque ci-dessus), vérification d'intégrité avant validation et retour arrière automatique en cas d'échec.
- **Côté serveur** : cette version suppose les migrations Supabase `0024` et `0025` (rôle de consultation terrain et index de sa recherche), **appliquées en production le 2026-12-08**, ainsi que `0023` déjà en production.
- **Site téléphone** : hébergé à part, il n'est pas inclus dans le paquet Windows ; sa version de production a été republiée le 2026-12-08.

## [2.28.1] - 2026-11-29

### 🛠️ Corrections & Fiabilité
- **Vue d'ensemble de l'opérateur de vérification : semaine, mois et année exacts.** « Cette semaine » compte désormais du lundi au dimanche (avant : les 8 derniers jours) et « Ce mois » à partir du 1er du mois (avant : les 31 derniers jours). Les dates de délivrance situées dans le futur à la suite d'une mauvaise saisie ne sont plus comptées. Le libellé « 7 derniers jours » de l'écran de recherche devient « Cette semaine ».

### ℹ️ À savoir (administrateurs)
- Aucune migration de base locale dans cette version : `SCHEMA_VERSION` reste à 73.
- **Application téléphone (publiée séparément)** : vue d'ensemble de l'opérateur (retraits du jour, de la semaine, du mois et de l'année), nom du site dans l'en-tête, bouton « Actualiser » et mise à jour sans réinstallation. Le site téléphone est hébergé à part et n'est pas inclus dans le paquet Windows ; la migration Supabase `0022` qu'il utilise est déjà appliquée en production.

## [2.28.0] - 2026-11-24

### 🚨 Sécurité
- **Rôle SUPER ADMIN** : il ne peut plus être donné en rôle secondaire à un compte, à la création comme à la modification (message clair affiché). Un SUPER ADMIN l'est désormais uniquement par son rôle principal, comme le cloud l'exige déjà. La création d'un SUPER ADMIN en rôle principal ne change pas. Les comptes qui avaient déjà ce rôle en secondaire ne sont pas modifiés.

### 🚀 Nouveautés & Ergonomie
- **Alerte « Retrait non retenu »** : quand un retrait fait sur le poste (souvent hors connexion) est écarté parce que la carte avait déjà été remise ailleurs, une bannière rouge persistante indique qui l'a remise et quand, jusqu'à ce que l'opérateur clique « J'ai vérifié ». Elle s'affiche en une bande rouge compacte (44 px, quel que soit le nombre d'alertes) qui s'ouvre au clic sans décaler la page. L'alerte ne concerne que les retraits réellement faits sur ce poste (pas de fausse alerte quand le poste renvoie une carte déjà délivrée ailleurs), elle est visible par les opérateurs de tout le site et seuls les rôles qui délivrent peuvent la voir et l'acquitter. Elle est conservée dans le journal local du poste, n'est pas envoyée au cloud, et un échec d'enregistrement de l'alerte n'empêche jamais la mise à jour de la carte.
- **Récupération automatique des cartes** : activée par défaut pour le rôle Opérateur de vérification (un choix déjà fait dans le profil reste respecté). Le poste reçoit ainsi en un peu plus d'une minute les retraits enregistrés ailleurs (téléphone, autre poste). La préférence suit aussi le changement de rôle d'un compte multi-rôles.
- **Écran de chargement** : un message « Optimisation de la base de données en cours… » s'affiche quand une mise à jour de la base est en attente (voir « À savoir » ci-dessous).

### 🛠️ Corrections & Fiabilité
- **Réception automatique des cartes : fin des téléchargements répétés.** Après avoir reçu des cartes, le poste relançait toutes les ~75 s un téléchargement complet des mêmes cartes (le comptage léger partait du curseur reculé de 2 min par sécurité). Le comptage part désormais du point exact atteint ; la marge de sécurité reste appliquée au vrai téléchargement. Environ 190 appels cloud par heure et par poste en moins, et plus d'écriture locale inutile.
- **Rôle principal des agents** : modifier un compte qui a plusieurs rôles (par exemple seulement son nom) pouvait changer son rôle principal sans le vouloir, selon l'ordre interne des rôles. Le rôle principal est maintenant conservé tant qu'il reste coché ; s'il est décoché, le premier rôle restant le remplace, comme avant.
- **Comptes ayant SUPER ADMIN en rôle secondaire (anciens comptes)** : décocher le rôle principal ne fait plus jamais de SUPER ADMIN le nouveau rôle principal ; s'il ne reste que SUPER ADMIN, l'écran refuse avec un message clair.
- **Journal des droits** : la modification d'un agent enregistre maintenant les rôles réellement attribués (la liste était toujours vide auparavant).

### ⚡ Performances & Optimisations
- **Rattrapage des cartes manquantes limité à environ une fois par jour et par poste** (22 h minimum entre deux passages réussis) : la date du dernier passage réussi est mémorisée par site ; une reconnexion, un changement de rôle ou une bascule de la récupération automatique ne le relance plus ; une date enregistrée avec une horloge en avance est ignorée. En cas d'échec, nouvel essai espacé (1 h, 2 h, 4 h, puis 8 h maximum), sans répétition immédiate de la requête en échec (auparavant jusqu'à 4 envois par page pendant une panne Supabase). Réduit fortement le trafic Supabase (offre gratuite) ; indispensable avec la récupération automatique désormais active par défaut pour les opérateurs de vérification.
- **Statistiques par centre (administrateur de centre, opérateur de vérification)** : nouvel index local (migration V73) qui accélère le calcul des doublons et des dates par centre (mesuré sur une copie de base : de ~7 s à ~1,5 s pour le plus gros centre, de 2 s à quelques centièmes pour un petit centre).
- **Badge « cartes du centre »** : il est maintenant calculé par un simple comptage au lieu du calcul complet des statistiques (jusqu'à plusieurs secondes de moins à l'ouverture de l'écran de vérification, et le tableau de bord n'attend plus derrière ce calcul). Le nombre affiché ne change pas.

### ℹ️ À savoir (administrateurs)
- **Migration de base locale V73** : `SCHEMA_VERSION` passe de 72 à 73. Migration purement additive (création d'un index, aucune colonne ni donnée modifiée, rien d'envoyé au cloud) ; un échec éventuel ne bloque pas l'application et l'index est retenté au démarrage suivant.
- **Premier démarrage plus long** : la création de l'index se fait une seule fois, au premier démarrage de cette version. L'écran de chargement peut rester immobile plus longtemps que d'habitude (de quelques secondes à plusieurs minutes selon le poste et la taille de la base ; mesuré de 17 s à plus de 4 minutes sur une grosse base de test). **Ne pas fermer l'application pendant ce premier démarrage.**
- **Côté serveur** : les migrations Supabase `0019`, `0020` et `0021` (ainsi que `0011` à `0018` du chantier B) sont déjà appliquées en production. Cette version du poste n'exige aucune autre migration Supabase.
- **Site téléphone** : le client téléphone de l'opérateur de vérification (dossier `mobile/`) est hébergé à part ; il n'est pas inclus dans le paquet Windows.

## [2.27.1] - 2026-11-17

### 🛠️ Corrections & Fiabilité
- **Outillage (développeurs)** : `npm run lint` fonctionne enfin (ESLint 10 configuré dans `eslint.config.mjs`, règles des hooks React sur l'interface). Aucun changement pour les postes : 0 erreur, les remarques sur le code existant sont en avertissement.
- **Espace Qualité (anomalies brutes, doublons, format invalide, données manquantes)** : si l'on changeait de page ou de filtre pendant un chargement, la liste pouvait rester sur l'ancienne page. Seule la réponse la plus récente s'affiche désormais.
- **Tableau de bord (SUPER ADMIN)** : après un changement de site actif, les chiffres de l'ancien site (ou un « 0 ») pouvaient rester affichés. Les chiffres mémorisés sont maintenant liés au site, au rôle actif et au centre, et une réponse tardive d'un ancien site n'écrase plus l'affichage. Le bouton « Actualiser » ne reste plus bloqué quand on change de site pendant une action longue (« Récupérer les cartes », synchronisation forcée).
- **Import (SUPER ADMIN)** : le compteur de cartes et l'état du bouton « Purger les cartes locales de ce PC » suivent maintenant le site actif au lieu de rester sur le site précédent. La purge elle-même (confirmation et mot de passe) est inchangée.
- **Retraits (SUPER ADMIN et tous rôles)** : les chiffres suivent maintenant le site actif, la période, la date et le centre ; auparavant le changement de site ou de période gardait les chiffres précédents.
- **Espace Qualité, vue « Dates invalides »** : le filtre par nom et prénom n'avait aucun effet (la liste et le total restaient inchangés). Il filtre maintenant la liste et le total.
- **Maintenance System** : le rafraîchissement automatique (toutes les 10 s) ne ramène plus l'ancienne page ou l'ancien filtre des journaux après un changement.

### ℹ️ À savoir (administrateurs)
- Aucune migration de base locale ni de changement côté serveur dans cette version : `SCHEMA_VERSION` reste à 72.

## [2.27.0] - 2026-11-14

### 🚀 Nouveautés & Ergonomie
- **Versions des postes (suivi)** : chaque poste reçoit un identifiant unique et déclare sa version en arrière-plan (20 s après l'ouverture et après chaque connexion, au plus une fois par heure, jamais en mode développement, sans aucun ralentissement du démarrage). Le cœur de l'application sait lire la liste des postes, réservée au SUPER ADMIN (contrôle du rôle actif côté serveur) ; noms de sites et d'utilisateurs retrouvés sur le poste, jamais transmis par le cloud. Envoi aussi toutes les 12 h (un poste resté ouvert n'apparaît plus « silencieux » à tort), numéro de poste protégé contre un blocage momentané du fichier (antivirus), déclaration de connexion jamais perdue pendant un envoi en cours.

- **Écran « Versions des postes » (SUPER ADMIN)** : nouvelle page, dans le menu, qui montre pour chaque poste sa version, son site, son état (à jour, en retard, inconnu, silencieux depuis plus de 7 jours), sa dernière remontée et le dernier utilisateur connu, avec synthèse, filtres par site et par état, et bouton Actualiser. Plus besoin d'aller dans Supabase. Seuls les postes ayant installé cette version se déclarent. Tableau lisible sur les petits écrans (un seul défilement, bandeau repliable), tri au clic sur les colonnes, anciennes données conservées (grisées, restant lisibles) si l'actualisation échoue ; la colonne « Première vue » se masque sur les écrans étroits.

### 🛠️ Corrections & Fiabilité
- **Tests** : le test « horloge reculée » de la sauvegarde quotidienne ne dépend plus de l'heure à laquelle il est lancé (il échouait avant midi).

### ℹ️ À savoir (administrateurs)
- Aucune migration de base locale dans cette version : `SCHEMA_VERSION` reste à 72. Côté serveur, la migration Supabase `0010` (lecture des versions de postes) est déjà appliquée en production.

## [2.26.2] - 2026-11-13

### ⚡ Performances & Optimisations

- **Ouverture plus rapide** — le contrôle complet de l'index de recherche ne bloque plus le démarrage (environ 13 s gagnées à froid sur disque lent). Il tourne désormais en arrière-plan, au plus une fois par semaine, avec réparation automatique conservée. Il est reporté automatiquement pendant une synchronisation, un import ou une purge, pour ne pas figer l'application en plein travail.

- **Écran de démarrage visible tout de suite** — le logo s'affiche dès le double-clic, avant la préparation de la base, au lieu de rester invisible pendant l'attente.

- **Sauvegarde automatique une fois par jour** — elle n'est plus faite à chaque ouverture (environ 80 s de disque occupé juste après la connexion), mais seulement si la dernière a plus de 24 h, 10 min après l'ouverture et jamais pendant une synchronisation, un import ou une purge (sauf si aucune sauvegarde depuis 48 h).

### 🛠️ Corrections & Fiabilité

- **Historique des sauvegardes fiable** — on garde désormais une sauvegarde par jour sur les 7 derniers jours, au lieu des 7 derniers fichiers (7 ouvertures effaçaient tout l'historique). Une sauvegarde interrompue n'est plus jamais prise pour une sauvegarde valide.

- **Sauvegardes robustes** — une horloge de poste qui recule ne bloque plus les sauvegardes automatiques ; première sauvegarde après 2 min si aucune sauvegarde récente ; en cas d'échec (disque plein, fichier bloqué par l'antivirus), nouvel essai du renommage puis attente de 6 h au lieu d'une copie complète toutes les heures.

### ℹ️ À savoir (administrateurs)

- Aucune migration de base locale ni de changement côté serveur dans cette version : `SCHEMA_VERSION` reste à 72.

## [2.26.1] - 2026-11-13

### 🚨 Sécurité

- **Protection des comptes SUPER ADMIN sur le serveur** (côté cloud : migration Supabase `0007`, appliquée en production) — le serveur refuse désormais, sans bloquer la synchronisation des postes, toute tentative de créer un SUPER ADMIN actif, de transformer un compte en SUPER ADMIN, de changer le mot de passe ou l'identifiant d'un SUPER ADMIN, ou de le supprimer. Chaque tentative est notée dans un journal réservé à l'administrateur. Conséquence temporaire : un SUPER ADMIN créé, ou un mot de passe SUPER ADMIN réinitialisé depuis un poste, doit être validé par l'administrateur sur le serveur. Sans cette validation, le compte ou le nouveau mot de passe ne fonctionne nulle part, même sur le poste qui l'a créé, après le prochain redémarrage.

- **Garde-fou des cartes délivrées en service** (côté cloud : migration Supabase `0006`, désormais appliquée en production) — une carte déjà délivrée ne peut plus être remise « en stock » par un poste qui revient en ligne avec une ancienne copie.

- **Clé de connexion au serveur renouvelée** — l'installeur utilise désormais la clé publique Supabase de nouvelle génération (« publishable ») à la place de l'ancienne clé `anon`, en prévision du retrait des anciennes clés par Supabase. Aucune action n'est requise sur les postes.

### 🛠️ Corrections & Fiabilité

- **Rôles des agents conservés lors de l'envoi au serveur** — quand on ajoute un rôle à un agent, le rôle qu'il avait déjà n'est plus perdu sur le serveur : la suppression des anciens rôles d'un compte part toujours avant l'envoi des nouveaux. Les autres postes reçoivent désormais l'agent avec tous ses rôles, et si un envoi échoue, les rôles attendent au lieu d'être effacés.

### ℹ️ À savoir (administrateurs)

- La création d'un SUPER ADMIN ou la réinitialisation de son mot de passe depuis un poste doit être validée par l'administrateur sur le serveur.
- Aucune migration de base locale dans cette version : `SCHEMA_VERSION` reste à 72.

## [2.26.0] - 2026-11-01

### 🚨 Sécurité

- **Compte « superadmin » par défaut neutralisé** — le compte local au mot de passe d'origine est désactivé automatiquement au démarrage (une trace est écrite dans le journal d'audit local, sans aucun envoi au cloud) et créé désactivé sur un poste neuf. Un compte local « superadmin » dont le mot de passe a été changé reste actif et un avertissement est noté dans le journal technique. L'importation technique de base n'accepte plus que le mot de passe d'un SUPER ADMIN actif et synchronisé avec le cloud.

- **Limite de tentatives** — la connexion et l'importation de base sont bloquées 5 minutes après 5 mots de passe erronés. L'écran de connexion affiche en clair le délai d'attente.

- **Compte de secours ROOT par empreinte chiffrée** — il n'utilise plus de mot de passe en clair : il est vérifié par une empreinte bcrypt (coût 12) intégrée à l'installeur et reste protégé par le verrou anti-tentatives. Il fonctionne désormais aussi sur les postes installés, une fois l'empreinte définie avant la compilation.

- **Secrets et journaux retirés de Git** — code d'authentification inutilisé et mots de passe de repli supprimés, mots de passe retirés de l'installeur, fichiers de notes, scripts de dépannage et journaux locaux sortis du dépôt et ignorés.

- **Création de SUPER ADMIN sécurisée** — suppression du canal de création d'un SUPER ADMIN sans session (qui rattachait le compte au site 1). Seul ROOT peut créer un SUPER ADMIN, depuis la page Agents, avec confirmation par son mot de passe. Les comptes d'un autre niveau ne voient plus les boutons de gestion d'un compte qui détient aussi le rôle SUPER ADMIN.

- **Mots de passe des administrateurs** — seul ROOT peut poser ou réinitialiser le mot de passe d'un SUPER ADMIN (autre que soi), y compris via la modification d'un agent. Une confirmation renforcée par mot de passe est demandée avant de toucher à un SUPER ADMIN.

### 🚀 Nouveautés & Ergonomie

- **Réinitialisation des mots de passe des administrateurs** — ROOT peut réinitialiser le mot de passe d'un SUPER ADMIN et d'un Administrateur de site (de n'importe quel site). Un SUPER ADMIN peut réinitialiser celui d'un Administrateur de site, mais plus celui d'un autre SUPER ADMIN.

- **Page Agents : bouton « Créer un SUPER ADMIN »** — réservé à ROOT (identifiant, nom, mot de passe d'au moins 12 caractères, confirmation par le mot de passe ROOT).

- **Garde-fou de compilation** — `npm run build:win` et `npm run release` s'arrêtent avec un message clair si la configuration de compilation est incomplète (adresse ou clé Supabase absentes, empreinte ROOT absente ou mal écrite), au lieu de produire un installeur sans synchronisation et sans compte de secours. Une Release GitHub qui reconstruit l'installeur sans cette configuration échouera désormais.

### 🛠️ Corrections & Fiabilité

- **Verrou de confirmation du mot de passe dans tous les écrans** — les purges de la base locale et du cloud, la réinitialisation du mot de passe d'un site, le changement de statut d'un site et la gestion des sites affichent « Trop de tentatives… Réessayez dans N minute(s) » au lieu d'une erreur générique ou technique. La fenêtre de confirmation fait de même au lieu de « Mot de passe incorrect ».

- **Notifications et audit** — les réinitialisations successives n'empilent plus les notifications de mot de passe temporaire (la plus récente remplace la précédente) ; la création d'un SUPER ADMIN laisse une trace explicite dans le journal d'audit.

- **ROOT peut de nouveau confirmer une action sensible par son mot de passe** — la confirmation refusait le bon mot de passe ROOT lors de la réinitialisation du mot de passe d'un agent ou d'un SUPER ADMIN.

- **Poste démarré hors ligne sans compte actif** — le rapatriement des comptes se relance tout seul au retour du réseau, jusqu'à réussir (y compris quand le réseau reste stable après une tentative manquée : nouvel essai différé, espacé progressivement jusqu'à 10 minutes).

### ℹ️ À savoir (administrateurs)

- Le compte « superadmin » par défaut est désactivé au premier démarrage : utilisez un compte SUPER ADMIN personnel.
- Un SUPER ADMIN créé ou réinitialisé par ROOT n'apparaît sur les autres postes qu'après le redémarrage de l'application sur ces postes.
- Le compte de secours ROOT n'est actif que si l'installeur est compilé avec l'empreinte ROOT définie ; un poste neuf doit être démarré une première fois en ligne.
- Aucune migration de base (locale ou cloud) dans cette version : `SCHEMA_VERSION` reste à 72.

## [2.25.0] - 2026-10-31

### 🛠️ Corrections & Fiabilité

- **« Forcer la synchronisation » n'annonce plus un succès à tort** — quand aucun site n'était actif sur le poste, le bouton répondait « Synchronisation terminée avec succès » sans rien envoyer. Il vide désormais la file d'envoi dans ce cas, et si des éléments restent en attente il le dit clairement (« Synchronisation partielle : N élément(s) restent en attente d'envoi »). Les cartes en attente d'envoi manuel ne sont pas comptées dans ce message.

- **Correction d'une date de naissance (Qualité) : le format JJ/MM/AAAA est converti** — une date saisie au format JJ/MM/AAAA dans les écrans de correction était enregistrée telle quelle : la carte devenait introuvable par nom et date à la vérification, et revenait sans fin dans « Dates invalides ». Elle est désormais convertie au format AAAA-MM-JJ avant l'enregistrement, et une date impossible (par exemple 31/02/1990) est refusée avec un message clair. Les cartes déjà enregistrées au mauvais format restent à corriger une fois depuis l'écran « Dates invalides ».

- **Scan d'inventaire : une carte déjà délivrée (ou en doublon) n'est plus remise en stock** — le scan physique repassait en « EN STOCK » n'importe quelle carte trouvée par son numéro, y compris une carte déjà remise, ce qui permettait de la délivrer une seconde fois. Le scan ne range désormais que les cartes réellement en stock ; pour les autres il affiche « Carte au statut X : à signaler à un responsable » sans rien modifier. Il ignore aussi les cartes supprimées. Une carte en stock dont une copie a été déclarée « doublon » reste scannable ; le scan refuse seulement quand plusieurs cartes en stock portent le même numéro.

- **Saisie : les nouvelles cartes sont envoyées automatiquement vers le cloud** — une carte saisie restait sur le poste tant que personne ne cliquait sur l'envoi manuel, malgré l'indication « envoi automatique » du bouton. Elle est maintenant mise en file d'envoi dès l'enregistrement, comme les corrections et les délivrances. Les brouillons ne partent pas (ils partent à leur publication), et une carte au doublon probable reste retenue pour l'envoi manuel groupé. Dans l'aperçu du portail Saisie, le badge d'une carte non encore envoyée indique désormais « En attente d'envoi » (au lieu de « À synchroniser (admin) »).

- **Synchronisation : une modification faite pendant un envoi n'est plus perdue** — quand une carte était modifiée une deuxième fois pendant que sa version précédente partait vers le cloud, la réussite de cet envoi marquait aussi la nouvelle modification comme « envoyée », alors qu'elle ne l'était pas ; le téléchargement suivant l'effaçait ensuite sans message. Le poste vérifie désormais que la file d'envoi contient toujours la version qu'il vient d'envoyer avant de la marquer envoyée (ou en erreur) : si la carte a changé entre-temps, la nouvelle version reste en attente et part au prochain envoi.

- **Portail Qualité : corriger une fiche ne modifie plus la carte d'une autre personne ni ne perd une ligne importée** — les numéros des cartes et ceux des lignes d'import en anomalie se recoupent ; quand les deux existaient (carte n°6 et anomalie n°6), corriger l'une pouvait modifier l'autre, ou supprimer la ligne importée sans créer la carte, tout en affichant « succès ». L'écran indique désormais au poste s'il s'agit d'une carte ou d'une anomalie : seule la fiche affichée est corrigée, une anomalie corrigée devient toujours une carte (avec la correction appliquée), le contrôle du site porte sur la bonne fiche, et si rien n'a pu être corrigé l'écran affiche une erreur au lieu d'un succès.

- **Portail Qualité, « Dates invalides » : le bouton « Corriger » ne modifie plus la carte d'une autre personne** — pour une ligne venant d'un import en anomalie, le panneau de correction modifiait la carte portant le même numéro. Il transforme désormais bien l'anomalie en carte. Dans cette même liste, une carte et une anomalie de même numéro ne s'ouvrent plus ensemble et n'affichent plus le même indicateur de chargement.

- **Portail Qualité : une anomalie corrigée par le bouton « Corriger » part au cloud automatiquement** — la carte créée à partir d'une ligne d'import en anomalie restait sur le poste jusqu'au clic sur « Envoyer les corrections », contrairement aux autres corrections. Elle est désormais mise en file d'envoi dès l'enregistrement, et l'agent qui l'a corrigée est enregistré comme son auteur (elle compte donc dans ses statistiques du jour).

- **Portail Qualité : les cartes créées en corrigeant une anomalie peuvent être envoyées au cloud** — ces cartes étaient enregistrées avec le mot « CORRECTION » comme auteur, alors que le cloud attend le numéro d'un utilisateur : leur envoi aurait été refusé. L'auteur enregistré est désormais l'agent connecté qui a fait la correction.

- **Synchronisation : le journal d'activité et les éléments en attente partent bien vers le cloud** — sans le réglage « Récupération automatique », le cycle de synchronisation périodique ne traitait plus la file d'envoi après le démarrage : les éléments en attente (dont les lignes du journal d'activité) pouvaient y rester indéfiniment. Il la traite désormais toutes les 5 minutes, réglage activé ou non (les cartes restent soumises au réglage « Envoi automatique »). Un envoi refusé par le cloud est maintenant noté dès le premier échec avec son motif, au lieu de rester en attente sans explication.

- **Synchronisation : un poste qui revient en ligne n'efface plus une délivrance faite ailleurs** (côté cloud : nécessite la migration Supabase `0006_t_cartes_status_guard.sql`, appliquée en dev seulement à ce stade ; sans elle le comportement est celui de la version précédente) — le cloud gardait toujours la dernière copie reçue : la vieille copie « EN STOCK » d'un poste resté hors ligne écrasait la délivrance faite entre-temps sur un autre poste, puis la faisait disparaître de celui-ci. Le cloud arbitre désormais le statut d'une carte (délivrance, retirant, doublon, apurement) sur la date de son dernier événement : une copie plus ancienne ne peut plus le faire reculer, tandis que les autres champs (par exemple un contact corrigé) sont bien pris en compte. En cas de deux délivrances différentes, la première arrivée au cloud est conservée. Chaque conflit écarté est tracé dans une table réservée au cloud. Protège aussi les postes non encore mis à jour.

- **Synchronisation : le poste reprend aussitôt le statut gardé par le cloud** — quand le cloud a conservé un statut plus récent que celui envoyé (par exemple une délivrance faite sur un autre poste), le poste continuait d'afficher sa vieille copie jusqu'au téléchargement suivant, ce qui laissait le risque d'une seconde délivrance. Après chaque envoi (automatique ou envoi manuel en masse), il lit maintenant la réponse du cloud et applique le statut retenu, avec le retirant et les informations de doublon ou d'apurement, en gardant ses propres corrections des autres champs (contact, rangement…). Une ligne « CONFLIT_SYNC_STATUT » est ajoutée au journal du poste. Si la carte a été modifiée de nouveau pendant l'envoi, cette nouvelle modification n'est pas perdue : elle reste en attente et sera arbitrée à l'envoi suivant. Sans le garde-fou cloud, rien ne change.

- **Connexion : un SUPER ADMIN rattaché à un site inconnu du poste peut de nouveau se connecter** — un compte SUPER ADMIN dont le site, dans le cloud, n'existait pas sur le poste n'était pas récupéré au démarrage : sa connexion était refusée sur ce poste. Il est désormais récupéré sans site (un SUPER ADMIN n'est lié à aucun site). Les autres comptes dans ce cas restent écartés, mais leur motif est maintenant noté dans le journal technique du poste (au lieu d'être ignoré sans trace).

- **Création d'un agent par un SUPER ADMIN : plus de rattachement automatique au site n°1** — quand aucun site n'était choisi, le compte créé était rattaché au site n°1, qui peut ne pas exister : le compte était ensuite refusé par les autres postes. Un compte qui n'a que le rôle SUPER ADMIN est maintenant créé sans site. Pour les autres rôles, le site est celui sélectionné dans la barre latérale ou, en vue globale, celui du centre choisi ; un centre qui n'appartient pas au site sélectionné est refusé. Sans site ni centre, un message demande d'en choisir un.

- **Poste ayant créé un site ou un centre : il reprend le numéro attribué par le cloud** — le poste qui créait un site ou un centre lui donnait son propre numéro, différent de celui du cloud. Au téléchargement suivant, la fiche du site pouvait disparaître du poste (comptes et cartes rattachés à un site inexistant) et les centres apparaître en double. Au démarrage, le poste aligne désormais ces numéros sur ceux du cloud et met à jour les comptes, cartes, journaux et envois en attente qui s'y rattachent ; les centres en double sont fusionnés. Un site de même code (ou un centre de même site, numéro et nom) est toujours reconnu comme le même, même si son identifiant interne diffère de celui du cloud : il n'est alors ni déplacé ni dupliqué. Aucun numéro n'est modifié pendant qu'un agent est connecté : l'alignement se fait au démarrage suivant, avant la connexion. Les anciennes modifications d'un site ou d'un centre restées en attente sous son ancien identifiant (jamais acceptées par le cloud) sont alors abandonnées au lieu d'être envoyées : elles ne peuvent plus rétablir dans le cloud un ancien état (blocage, date d'expiration de licence, nombre de centres).

- **Création d'un site ou d'un centre : envoi au cloud dans le bon ordre** — l'administrateur d'un nouveau site n'est plus envoyé au cloud avant le site lui-même, et un nouveau centre attend que son site soit accepté par le cloud. Dès que le cloud a attribué son numéro au site ou au centre, le poste le reprend aussitôt lorsque personne n'est connecté (sinon au démarrage suivant). La création d'un centre et sa mise en file d'envoi sont désormais faites ensemble : l'une ne peut plus exister sans l'autre.

- **Synchronisation : plus d'envoi au cloud rattaché au mauvais site ou centre** — avant d'envoyer un agent, un centre, une carte ou une ligne du journal, le poste vérifie que le numéro de site et de centre qu'il porte désigne bien le même site ou centre dans le cloud. Si ce n'est pas le cas (poste qui a créé le site ou le centre et pas encore réaligné), l'envoi est mis en attente avec le motif « [NON ALIGNÉ] … envoi reporté jusqu'au réalignement, au prochain démarrage de l'application », sans compter de tentative, au lieu de partir rattaché à un autre site ou d'être refusé. Il en va de même quand le site ou le centre lui-même n'a pas encore été accepté par le cloud (en attente ou en échec), ou quand la vérification est impossible faute de réseau : le motif est toujours indiqué. Ces envois en attente passent après les autres et ne bloquent plus la file d'envoi du poste.

- **Comptes : un changement de site fait dans le cloud est appliqué sur tous les postes** — le site d'un agent déjà présent sur un poste n'était jamais mis à jour depuis le cloud : une correction faite dans le cloud (par exemple un compte rattaché par erreur à un site inexistant) n'atteignait pas les postes qui avaient déjà ce compte. Le site du cloud est désormais repris, après vérification que ce site est bien le même sur le poste ; si le centre de l'agent n'appartient pas au nouveau site, il est retiré. Un SUPER ADMIN n'est jamais rattaché à un site par le cloud, mais il en est détaché quand le cloud ne lui en donne plus. Les modifications locales non encore envoyées ne sont pas écrasées.

- **Envoi en masse des cartes : refusé sur un poste non aligné** — le bouton d'envoi en masse vérifie d'abord que le site et les centres des cartes à envoyer désignent bien les mêmes dans le cloud. Si ce n'est pas le cas, l'envoi est refusé avec un message invitant à redémarrer l'application, au lieu d'envoyer les cartes rattachées à un autre site.

- **Envoi en masse : bouton « Annuler » fiable et plus d'attente sans fin** — l'annulation d'un envoi en masse en cours laissait la fenêtre de transfert bloquée et suspendait les synchronisations automatiques jusqu'au redémarrage ; elle se termine désormais proprement. Un clic sur « Annuler » pendant la vérification préalable est aussi pris en compte. Cette vérification est limitée à 15 secondes : sur un réseau bloqué, l'envoi est refusé avec le message « Vérifiez la connexion et réessayez ».

- **Envoi en masse : le motif d'un refus est affiché, et la main est rendue aussitôt** — quand l'envoi est refusé avant d'avoir commencé (réseau injoignable, poste non aligné), l'agent voit désormais le message (« Vérifiez la connexion et réessayez », ou « Redémarrez l'application… ») au lieu d'une fenêtre qui disparaît sans explication ; il n'attend plus les 5 secondes de vérification réseau et de vidage de la file qui suivaient inutilement le refus. Un transfert annulé par l'agent affiche aussi son message « Transfert annulé ».

- **Envoi en masse : bouton « Annuler le transfert » et fin du blocage sur réseau défaillant** — l'écran de transfert de l'administrateur de site propose désormais un bouton « Annuler le transfert », pris en compte aussitôt (y compris pendant la vérification préalable, sans attendre ses 15 secondes). Chaque requête d'envoi a un délai maximal de 60 secondes, et l'envoi s'arrête après deux blocs consécutifs en échec réseau : l'agent obtient « Envoi interrompu : le réseau est devenu indisponible… Vérifiez la connexion et réessayez » en quelques secondes, au lieu d'attendre environ 5 minutes puis de voir un faux « terminé, 0 carte traitée ». Les cartes non envoyées restent à envoyer. Ce message d'échec s'affiche à l'écran (toast d'erreur) ; l'annulation rend la main aussitôt (sans les 5 secondes de vérification réseau qui suivaient) et n'affiche plus qu'un seul message.

- **Monitoring de synchronisation : les envois suspendus faute d'alignement sont comptés** — quand le site ou le centre d'un poste n'a pas le même numéro dans le cloud, les envois concernés sont suspendus (sans être perdus) jusqu'au redémarrage de l'application. Le tableau « Outbox Locale » affiche désormais un badge orange « N en attente d'alignement » et la consigne de redémarrer, au lieu de les noyer dans le total « en attente ».

- **Comptes : un agent n'est plus rattaché à un site qui désigne un autre site sur le poste** — au rattachement d'un compte qui n'avait pas de site, et à la création d'un compte reçu du cloud, le site du cloud est vérifié (même identité sur le poste) comme pour un changement de site. Un SUPER ADMIN reçu avec un site d'une autre identité est créé sans site ; tout autre compte est refusé plutôt que rattaché au mauvais site.

- **Envoi en masse : la vérification couvre toutes les cartes à envoyer** — le contrôle d'alignement avant l'envoi prend désormais en compte les centres des cartes jamais envoyées au cloud, et plus seulement ceux des cartes modifiées.

- **Comptes : le centre d'un agent reste toujours dans son site** — le centre reçu du cloud n'est appliqué que s'il désigne bien le même centre sur le poste et s'il appartient au site de l'agent ; sinon le centre local est conservé (ou retiré s'il n'appartient pas au site). Un agent ne peut plus se retrouver rattaché au centre d'un autre site.

- **Synchronisation : plus de téléchargement des données d'un autre site sur un poste non aligné** — si le numéro local du site d'un poste correspond, dans le cloud, à un autre site (code différent), le téléchargement des cartes, des agents et des centres est désormais refusé avec le message « Ce poste n'est pas aligné sur le cloud pour ce site — redémarrez l'application et attendez la fin du chargement avant de vous connecter », au lieu d'écrire sur ce poste les données de l'autre site.

- **Démarrage : la connexion attend la fin du chargement des comptes (20 secondes au plus)** — au lancement de l'application, le bouton affiche « Chargement des données... », apparaît grisé avec un curseur d'attente, et la phrase « Mise à jour des comptes en cours — la connexion sera disponible dans quelques secondes (20 s au plus). » s'affiche dessous, le temps que le poste récupère les comptes et aligne ses numéros de site et de centre sur ceux du cloud. Auparavant, une connexion trop rapide empêchait cet alignement. Sans réseau ou sur un réseau lent, le bouton se réactive au plus tard après 20 secondes.

### 🚨 Sécurité

- **Le numéro interne d'un agent n'est plus envoyé au cloud** — chaque poste numérote ses agents à sa façon, sans rapport avec la numérotation du cloud : l'auteur d'une carte et l'agent d'une ligne du journal pouvaient être refusés par le cloud, ou attribués à un autre agent, sans aucun message. Ces numéros ne sont plus transmis (le journal garde l'identifiant de connexion de l'agent) ; ils restent enregistrés sur le poste pour les statistiques locales.

- **Les lignes du journal reçues d'autres postes ne sont plus attribuées à un agent de ce poste** — en récupérant le journal d'activité depuis le cloud, le poste recopiait le numéro d'agent d'origine, qui pouvait désigner un agent inexistant ou un autre agent du poste (statistiques Qualité du jour faussées). Ces lignes sont désormais enregistrées sans numéro d'agent, avec l'identifiant de connexion de leur auteur. Les lignes déjà récupérées avant cette version ne sont pas modifiées.

- **Le mot de passe chiffré des agents n'est plus écrit dans le journal technique du poste** — à chaque création ou modification d'un agent, puis à son envoi vers le cloud, le fichier `main.log` recevait toute sa fiche, mot de passe chiffré compris. Ce champ y est désormais remplacé par « [MASQUÉ] » ; l'envoi vers le cloud est inchangé. Les fichiers `main.log` déjà présents sur les postes contiennent encore ces anciennes lignes.

## [2.24.1] - 2026-10-17

### 🛠️ Corrections & Fiabilité

- **Carte sans rangement : message clair au lieu de « Non classé »** — quand une carte n'a pas de rangement, l'opérateur de vérification lit désormais « Aucun rangement renseigné pour cette carte » (avec une icône d'avertissement dans la fenêtre de vérification physique) à la place de « NON CLASSÉ ». Le même message remplace « Non classé » dans la liste des résultats de recherche, les signalements résolus / non résolus, la file d'attente de l'admin centre, les notifications, l'écran qualité « Sans rangement » et la détection de doublons. Le libellé du champ obligatoire à la délivrance devient « RANGEMENT D'URGENCE OBLIGATOIRE (Carte sans rangement) ». Aucun changement de comportement : le rangement d'urgence reste obligatoire pour délivrer une carte sans rangement.

- **Récupération automatique : les nouvelles cartes ajoutées au cloud sont enfin téléchargées sur les postes déjà installés** — jusqu'ici, seules les mises à jour de cartes déjà présentes arrivaient, et il fallait désinstaller puis réinstaller l'application pour récupérer les nouvelles cartes (par exemple un second import CSV de l'administrateur du site). Un rattrapage compare désormais, au plus une fois par heure (premier passage environ 2 minutes après la connexion), la liste des cartes du site sur Supabase à celle du poste et télécharge uniquement les cartes manquantes, quel que soit le rôle. Il ne modifie pas l'envoi vers le cloud ni la position de synchronisation, reste limité au site de l'utilisateur, est ignoré si la base locale du site est vide (après une purge, par exemple) et abandonne une requête qui dépasse 15 secondes.

- **Import CSV : un numéro de sécurité sociale invalide ou un statut inconnu ne fait plus échouer l'import** — un fichier dont la colonne « NUM SECU » avait été abîmée par Excel (notation scientifique du type « 3,84E+11 ») affichait « Toutes les lignes ont été rejetées (706/704) » alors que les cartes étaient bien créées. Ces deux anomalies, non bloquantes, ne sont plus comptées comme des lignes rejetées : la carte est créée sans numéro (ou en « EN STOCK » pour un statut inconnu) et le bilan ajoute un avertissement clair (« N numéro(s) de sécu invalide(s) ignoré(s) : cartes créées sans numéro, à compléter dans l'application », « N statut(s) inconnu(s) ramené(s) à EN STOCK : à vérifier »). La tuile « Anomalies Signalées » affiche le total réel des anomalies enregistrées. Seules les vraies lignes rejetées (date de naissance invalide) restent comptées comme rejets.

## [2.24.0] - 2026-10-13

### 🛠️ Corrections & Fiabilité

- **Mises à jour : recherche automatique toutes les 4 heures** — l'application ne cherchait une nouvelle version qu'une seule fois, 10 secondes après son ouverture ; un poste resté ouvert plusieurs jours n'en trouvait donc pas de plus récente et semblait avancer version par version. Elle vérifie maintenant périodiquement (sans doublon, erreur réseau silencieuse hors ligne) et le poste récupère directement la dernière version publiée.

- **Synchronisation des comptes : les comptes ignorés sont désormais expliqués dans le journal** — quand un téléchargement des comptes laisse de côté un compte (modification locale en attente, envoi en cours, compte supprimé, ou ligne locale plus récente que la lecture cloud), le journal indique le login et la raison exacte, ce qui facilite le diagnostic sur le terrain. Aucun mot de passe n’est journalisé et le volume est plafonné.

### 🚀 Nouveautés & Ergonomie

- **Panneau de succès animé pour les validations importantes** — après une délivrance de carte, un import réussi ou la publication de brouillons, un petit panneau avec une coche animée remplace le message furtif : « Carte délivrée avec succès ! », « Import terminé » ou « N brouillon(s) publié(s) ». Il s'affiche en bas à gauche de la zone de travail (sans recouvrir le menu), disparaît seul après 4 secondes, reste affiché tant que la souris ou le clavier est dessus, se ferme avec la croix ou Échap, et respecte le réglage « réduire les animations » de Windows. Les messages d'erreur et d'avertissement restent inchangés.

- **Mise à jour : bouton « Installer maintenant » et reprise de la page en cours** — le bandeau « Mise à jour prête » propose désormais « Installer maintenant » : l'application se ferme, installe la mise à jour puis se relance seule (une confirmation s'affiche si un agent est connecté ; la croix reste « plus tard »). La page où l'agent travaillait est mémorisée et retrouvée à la reconnexion (même agent, même rôle, même site/centre, dans les 30 minutes). Les saisies de formulaire non enregistrées ne sont pas conservées.

- **Gestion des agents : tableau lisible sur les écrans 1366×768** — le tableau tient désormais dans la largeur d'un petit écran : colonnes Centre et Site regroupées, badges de rôle plus grands (libellés courts, libellé complet au survol), textes longs tronqués avec leur contenu complet au survol, lignes et cartes de statistiques plus compactes. Le rôle « Opérateur Inventaire » est maintenant proposé à la création et à la modification d'un agent.

- **Gestion des agents : l'email et le téléphone d'un agent sont enregistrés** — à la création et à la modification d'un agent, le contact (facultatif) est désormais validé, enregistré et envoyé au cloud ; il n'était auparavant pas pris en compte. Un simple changement de statut (désactivation, réactivation) n'envoie jamais un contact périmé. Les coordonnées n'apparaissent pas dans le journal d'audit.

- **Gestion des agents : champs Email et Téléphone dans le formulaire, et colonne « Dernière connexion » fiable** — le formulaire de création/modification propose maintenant l'email et le téléphone (facultatifs, vérifiés à la saisie) et reste utilisable sur un petit écran (en-tête et boutons toujours visibles). La colonne « Dernière co. » affiche la dernière connexion connue du cloud, ou à défaut celle de ce poste (marquée « local »), « Non suivi » pour les administrateurs et « Jamais » si aucune connexion.

## [2.23.1] - 2026-10-12

### 🛠️ Corrections & Fiabilité

- **Synchronisation des comptes : une désactivation qui vient d'être envoyée n'est plus annulée par un téléchargement concurrent** — si un téléchargement des comptes démarrait juste avant l'envoi d'une modification (désactivation, changement de rôle...), il pouvait réécrire pendant quelques secondes l'ancienne valeur du cloud et laisser un agent désactivé se connecter. Le téléchargement ignore désormais une ligne locale synchronisée après le début de sa lecture ; elle est réalignée au cycle suivant.

- **Gestion des agents : plus de compte invisible bloqué quand le cloud refuse la suppression d'un agent** — si le cloud refuse de supprimer définitivement un agent parce qu'il a une activité enregistrée côté serveur, le compte est désormais désactivé (localement et dans le cloud) au lieu de rester bloqué en suppression en attente et de se rejouer indéfiniment. L'événement est tracé dans le journal d'audit.

- **Gestion des agents : la suppression définitive d'un agent qui a une activité le désactive à la place** — un agent ayant créé ou traité des cartes (saisie, distribution, signalement d'absence, doublon, apurement) ou réalisé des actions enregistrées ne peut plus être supprimé définitivement : il est désactivé, et un message l'explique. Cela évite que le cloud refuse la suppression et laisse un compte invisible bloqué. Un agent sans aucune activité est toujours supprimé comme avant.

## [2.23.0] - 2026-10-11

### 🚨 Sécurité

- **Gestion des agents : sécurité des comptes renforcée** — la création d'un agent avec un identifiant déjà utilisé (même avec une casse différente) est désormais refusée (« Ce login est déjà utilisé ») au lieu d'écraser silencieusement le compte existant, y compris celui d'un autre site ou d'un super administrateur. La modification d'un agent valide désormais tous les rôles, interdit à un administrateur de site de changer le site d'un agent (réservé au super administrateur, vers un site existant), de modifier l'identité de synchronisation ou de forcer l'état d'envoi, et refuse un identifiant déjà pris ou un centre d'un autre site. Un utilisateur ne peut plus désactiver ni supprimer son propre compte, et un administrateur de site ne peut plus retirer le dernier administrateur actif de son site (le super administrateur reste libre d'intervenir). « Modifier » fonctionne de nouveau sur le compte d'un administrateur de site (le rôle déjà détenu n'est plus refusé), sans ouvrir la possibilité d'ajouter un rôle non autorisé.

- **Gestion des agents : verrouillage complémentaire côté serveur** — la création d'un compte valide désormais aussi son rôle principal (un administrateur de centre ne peut plus créer un compte super administrateur) ; un compte super administrateur ne peut plus être modifié, désactivé, supprimé ou voir son mot de passe réinitialisé par un administrateur de site ou de centre, même rattaché au même site ; l'état actif/inactif n'accepte plus que 0 ou 1 ; un administrateur de centre reste cantonné à son centre et ne peut plus viser un administrateur ; un compte supprimé d'un autre site ne peut plus être « recréé » ; les identifiants sont nettoyés (espaces, accents normalisés) et comparés sans tenir compte de la casse ni des accents ; une valeur de mot de passe chiffré ne peut plus être imposée de l'extérieur.

### 🚀 Nouveautés & Ergonomie

- **Portail Opérateur logistique : contact renseignable en même temps que le rangement** — les écrans « Inventaire logistique » (recherche d'une carte) et « Sans rangement » (liste en masse) proposent désormais un champ « Contact (facultatif) », au même format que la recherche par téléphone : préfixe `+225` et chiffres groupés par deux (`+225 07 08 09 00 10`), collage accepté avec ou sans espaces et avec ou sans `+225`. Il est prérempli avec le contact de la fiche, n'est jamais obligatoire, et un champ vide conserve le contact existant. Un contact modifié doit comporter exactement 10 chiffres (sinon un message clair s'affiche et rien n'est enregistré, rangement compris) ; les clés de détection de doublons sont recalculées dans la même transaction. Le tableau « Sans rangement » est resserré pour limiter le défilement horizontal sur petit écran.

- **Inventaire logistique : champ « Nouveau rangement » vide pour une carte « NON CLASSE »** — le champ n'est plus prérempli avec `NON CLASSE` (l'opérateur devait l'effacer avant de saisir le bon rangement) ; une carte avec un vrai rangement le conserve. Dans la liste des résultats, une carte « NON CLASSE » affiche désormais le badge « Sans rangement », comme une carte sans rangement.

- **Page « Sans rangement » : saisie plus fluide** — la touche Entrée dans le champ contact d'une ligne dont le rangement est vide place désormais le curseur sur le rangement de cette ligne (au lieu d'un message d'erreur), et les rangements/contacts déjà saisis mais non enregistrés sur les autres lignes ne sont plus perdus quand une ligne est enregistrée. Les champs contact et rangement sont aussi mieux repérables pour les lecteurs d'écran.

- **N° de sécurité sociale : plus d'affichage en notation scientifique** — un numéro corrompu par Excel et enregistré sous la forme `3,84E+12` s'affiche désormais en 13 chiffres (`3840000000000`) dans toute l'application (listes, recherches, fiches, portails Qualité/Apurement/Logistique/Vérification, fenêtres de délivrance) ainsi que dans les exports CSV et Excel. Il s'agit d'un affichage seul : la valeur stockée n'est pas modifiée. Les champs de correction du portail Qualité s'ouvrent vides pour un numéro stocké en notation scientifique (le vrai numéro doit être saisi ; ils se préremplissaient auparavant avec un numéro faux, `38412`, car la virgule et l'exposant étaient retirés), et un formulaire (correction Qualité, modification d'un brouillon de saisie, rangement logistique) n'envoie plus le n° de sécurité s'il n'a pas été modifié par l'utilisateur, afin qu'aucun numéro reconstitué ne soit enregistré à son insu.

- **Tableau de bord Administrateur de site : carte « Licence » avec les jours restants** — une carte en haut de l'onglet « Indicateurs Système » affiche le nombre de jours restants avant l'expiration de la licence du site, la date d'échéance en toutes lettres, un code couleur (vert au-delà de 30 jours, orange de 8 à 30 jours, rouge à 7 jours ou moins) et le badge « Pro ». Un site permanent affiche « Licence permanente » ; un site sans échéance affiche « Échéance non définie » ; l'administrateur de site est invité à contacter le super administrateur pour le renouveler. Le super administrateur la voit aussi lorsqu'il consulte un site. Le calcul des jours est le même que celui de la bannière d'expiration et la règle de blocage à l'expiration est inchangée.

- **Barre latérale : badge « Licence Pro » sous le nom du site** — tous les comptes, sauf le super administrateur, voient désormais « Licence » et le badge « Pro » sous le nom du site, avec une pastille de couleur qui signale l'état de la licence (vert : plus de 30 jours ou permanente ; orange : de 8 à 30 jours ou échéance non définie ; rouge : 7 jours ou moins ou expirée). Lorsqu'il reste 7 jours ou moins, la mention « Expire bientôt » apparaît sous le badge ; une infobulle indique à qui s'adresser pour renouveler (le super administrateur pour l'administrateur de site, l'administrateur du site pour les autres comptes). Aucun nombre de jours n'y figure (il reste sur la carte du tableau de bord) ; le badge est masqué lorsque la barre latérale est repliée. Les textes du badge sont en 11 px minimum, avec un libellé « Licence » plus contrasté, pour rester lisibles en plein soleil.

- **Connexion : message de bienvenue personnalisé** — à la connexion, le message affiche désormais « Bienvenue » suivi du nom de l'utilisateur (à défaut, de son prénom, jamais les deux), par exemple « Bienvenue Yeo ! », au lieu d'un message identique pour tout le monde. Un nom saisi entièrement en majuscules s'affiche avec la première lettre en majuscule. Pour un compte à plusieurs rôles, le message invite en plus à choisir le rôle de la session.

### 🛠️ Corrections & Fiabilité

- **Première installation : l'écran de connexion n'affiche plus « Hors-ligne » à tort et attend la récupération des comptes** — sur un poste neuf avec Internet, la page de connexion pouvait afficher « Hors-ligne — Une connexion Internet est requise » sans formulaire alors que les comptes étaient en cours de téléchargement. Le bandeau reflète désormais l'état réel du réseau, et la page attend (jusqu'à 60 secondes) l'arrivée des comptes avant de conclure à un échec, au lieu d'exiger de cliquer sur « Réessayer la connexion ». Les relances automatiques sont espacées et plafonnées (plus de rafale d'appels), et le formulaire s'affiche dès que les comptes sont arrivés, sans rechargement.

- **Démarrage : le préchargement des comptes ne bloque plus sur un login renommé et n'écrase plus les modifications locales** — au lancement de l'application, les comptes du cloud sont désormais appliqués agent par agent (identifiés par leur identifiant de synchronisation) : un login renommé ou un conflit n'empêche plus la mise à jour des autres comptes, et une modification locale non envoyée ou un compte supprimé en attente ne sont plus écrasés.

- **Connexion : un agent connecté n'est plus déconnecté quand un administrateur renomme son login** — la session est désormais suivie par l'identifiant du compte (et non plus par son login), le login de session est aligné après le renommage, et un ancien login repris par un autre compte n'est jamais confondu avec la session. Les désactivations, suppressions et retraits de rôle continuent de fermer la session comme avant.

- **Synchronisation automatique des comptes : plus de blocage après un renommage de login, et plus d'écrasement des modifications locales** — le cycle de fond (toutes les 3 minutes) identifie désormais les agents par leur identifiant de synchronisation. Un login renommé par un administrateur ne bloque plus la mise à jour des comptes (mots de passe, rôles, désactivation de la session), et une modification locale pas encore envoyée ou un compte supprimé en attente ne sont plus écrasés. Le message du bouton « Télécharger les agents » indique aussi le nombre d'agents ignorés et de conflits de login.

- **Gestion des agents : « Télécharger les agents » ne tombe plus en échec quand un login a été renommé** — le téléchargement identifie désormais chaque agent par son identifiant de synchronisation (et non plus par son seul login). Un agent en échec ou en conflit n'empêche plus la mise à jour des autres ; les modifications locales non encore envoyées et les comptes supprimés en attente ne sont plus écrasés ni ressuscités. Le résultat indique le nombre d'agents ignorés et de conflits.

- **Connexion : un agent connecté n'est plus déconnecté quand un administrateur renomme son login** — la vérification du statut du compte côté cloud se fait désormais par identifiant de synchronisation (et non plus par le seul login), et un compte simplement introuvable côté cloud n'est plus désactivé localement : seule une désactivation explicite l'est.

- **Gestion des agents : un compte supprimé définitivement ne peut plus être réactivé ni modifié** — une modification, désactivation, suppression ou réinitialisation de mot de passe visant un compte déjà supprimé est désormais refusée (« Utilisateur introuvable »). Seule la recréation du compte par un administrateur autorisé reste possible. Les messages d'erreur de la page (doublon de login, etc.) n'affichent plus le préfixe technique.

- **Licence de site : la date d'échéance est désormais le dernier jour utilisable** — un site dont la licence « finit le 10 octobre » était bloqué dès 00:00 le 10 octobre, donc toute la journée de l'échéance. L'accès reste désormais possible toute la journée de la date d'échéance et n'est bloqué qu'à partir du lendemain à 00:00 (heure d'Abidjan, UTC+0). La même règle s'applique à la connexion, à la session ouverte, à la bannière d'expiration, à la carte « Licence » du tableau de bord, au badge de la barre latérale et à la couleur de la date dans la page Sites (qui n'est plus rouge le jour même de l'échéance). La bannière précise « (dernier jour inclus) » et s'affiche le jour de l'échéance et les 3 jours précédents ; le jour de l'échéance, la carte affiche « Expire aujourd'hui ». Les dates déjà enregistrées ne sont pas modifiées : chaque site bénéficie simplement d'un jour de plus.

- **Bannière d'expiration de licence : elle ne reste plus affichée après la déconnexion** — la bannière « Attention, votre licence expire le… » (3 derniers jours) persistait sur l'écran de connexion après une déconnexion, y compris pour le compte qui se connectait ensuite (un super administrateur, ou un compte d'un autre site). Elle est désormais effacée à toute déconnexion (manuelle, forcée ou session expirée), et son minuteur de réapparition est annulé ; elle s'affiche toujours normalement à la connexion suivante d'un compte concerné.

- **Rangement + contact : traçabilité et avertissement de doublon** — la modification d'un contact depuis les écrans « Inventaire logistique » et « Sans rangement » est désormais journalisée (ancien et nouveau contact, auteur, dans la même transaction que la mise à jour). Si le contact saisi rend la fiche strictement identique à une autre carte du site, l'enregistrement reste possible mais un avertissement précise que la fiche reste en local tant que le doublon n'est pas résolu dans le portail Qualité (auparavant, un succès était affiché sans mention de ce blocage d'envoi).

- **Cartes mal-centrées : les cartes déjà délivrées ou déclarées en doublon ne sont plus listées** — elles apparaissaient avec un bouton « Corriger » que le serveur refusait systématiquement après confirmation (la correction du centre d'une carte délivrée ou en doublon reste volontairement impossible) ; la liste ne propose plus que des cartes réellement corrigibles. Le message d'erreur n'affiche plus le préfixe technique d'Electron, et le tableau est resserré pour que la colonne « Identité » ne soit plus écrasée.

- **Rangement + contact : un numéro de plus de 10 chiffres n'est plus tronqué en silence** — côté serveur, il est refusé au lieu d'enregistrer un numéro faux (ex. `07080900101` devenait `7080900101`). Côté écran, un collage de plus de 10 chiffres n'est plus raccourci : le champ reste inchangé et un message demande de vérifier les chiffres. Un contact déjà enregistré avec plus de 10 chiffres s'affiche tel quel, avec une bordure d'alerte, et ne bloque pas l'enregistrement du rangement tant qu'il n'est pas modifié. Les messages d'erreur de ces deux écrans n'affichent plus le préfixe technique d'Electron.

- **Présence des agents : un agent connecté n'apparaît plus « Inactif » à tort** — le statut ne dépend plus de la dernière action enregistrée (qui ne couvre que les écritures de cartes : un agent qui cherche ou consulte était « Inactif » en permanence). Il repose désormais sur le signe de vie de l'application : « En ligne » si le dernier signe date de moins de 6 minutes, « Inactif » entre 6 et 15 minutes, « Hors ligne » au-delà de 15 minutes ou après une déconnexion. La colonne « Dernière déconnexion » n'affiche plus la déconnexion de la veille lorsque l'agent a fermé l'application sans se déconnecter : elle indique « Fermé sans déconnexion » avec l'heure du dernier signe. Correction côté affichage seulement : elle s'applique à tous les agents, y compris ceux restés sur une version précédente.

- **Présence des agents : la fermeture de l'application enregistre désormais la déconnexion** — jusqu'ici, un agent qui fermait l'application sans cliquer sur « Se déconnecter » restait affiché « En ligne » ou « Inactif » jusqu'à 15 minutes. La fermeture de la fenêtre enregistre maintenant la déconnexion avant de quitter, avec une attente de 1,5 seconde au maximum (aucune attente sans réseau ou sans session ; la fermeture n'est jamais bloquée, et le choix « Attendre » lors d'une synchronisation en cours n'enregistre rien). Le signe de vie est aussi renvoyé immédiatement au retour du réseau (au lieu d'attendre jusqu'à 2 minutes), et une déconnexion forcée (licence expirée, compte désactivé ou site suspendu) est désormais enregistrée dans la présence. Une fermeture brutale (arrêt forcé, coupure de courant) reste détectée par l'absence de signe de vie, comme avant.

- **Présence des agents : un agent connecté avant la synchronisation de son compte n'est plus invisible toute la session** — lorsque l'écriture de présence échouait parce que le compte de l'agent n'avait pas encore été remonté dans le cloud (compte créé localement, première connexion avant la synchronisation), l'erreur était mal interprétée comme un « site inconnu » et l'agent n'était plus jamais suivi jusqu'au redémarrage de l'application. La cause de l'échec est désormais correctement identifiée : seul un véritable site inexistant désactive la présence pour cette session, tandis qu'un compte ou un centre pas encore synchronisé, ou une cause non identifiée, sont retentés au battement suivant (toutes les 2 minutes). Les messages d'erreur répétés dans les journaux sont limités à un toutes les 10 minutes.

- **Présence des agents : trois finitions** — (1) à la fermeture de l'application, le super administrateur et l'administrateur de site (qui ne figurent pas dans la présence des agents) ferment immédiatement, sans l'attente d'enregistrement de déconnexion ; (2) lorsque l'horloge du poste d'un agent est en avance de plus de 2 minutes, son signe de vie n'est plus compté « En ligne » à tort (il apparaît « Inactif »), sans quoi un agent déjà parti pouvait rester « En ligne » pendant la durée de l'avance ; l'heure du serveur serait la seule vraie correction, laissée pour plus tard ; (3) le badge de statut (« En ligne », « Inactif », « Hors ligne ») passe à 11 px, sur une seule ligne, pour rester lisible en plein soleil.

- **Présence des agents : le tableau « Détail par agent » tient de nouveau dans sa carte sur un écran 1366×768** — les cellules sont resserrées (marges latérales réduites) et les noms ou identifiants très longs passent à la ligne au lieu d'élargir la colonne. Le tableau ne nécessite plus de défilement horizontal à cette taille, tout en conservant les badges de statut sur une ligne à 11 px.

- **Présence des agents : la « Dernière connexion » reste renseignée même si la première écriture de connexion a échoué** — lorsque l'écriture de présence à la connexion était perdue (poste hors réseau au moment de la connexion, ou compte pas encore synchronisé dans le cloud), la ligne de l'agent était créée plus tard par un simple signe de vie, sans date de connexion, et la colonne affichait « — » toute la session. L'heure réelle de connexion est désormais conservée et renvoyée avec les signes de vie suivants jusqu'à ce qu'elle soit enregistrée. Dans le cas normal, rien ne change.

## [2.22.0] - 2026-10-04

### 🚨 Sécurité

- **Synchronisation de masse : contrôle d'accès côté serveur** : le lancement d'un envoi de masse vers Supabase n'était soumis à aucune vérification de rôle ni de session active. Il exige désormais une session valide appartenant à un compte actif ayant un rôle d'opérateur ou d'administrateur ; les comptes inactifs, les identifiants inconnus et les sessions absentes sont refusés sans lancer l'envoi.
- **Synchronisation forcée : session obligatoire et identité vérifiée côté serveur** : la demande de synchronisation forcée est désormais refusée sans session ouverte (« Session invalide. Veuillez vous reconnecter. »), et l'utilisateur inscrit au journal d'audit est celui de la session serveur, et non plus celui annoncé par l'interface. Tous les rôles conservent le bouton.
- **File d'attente de Traitement : déclaration de perte et escalade au site non transactionnelles** — contrairement aux autres résolutions d'anomalie (relocalisation, réactivation), un échec de propagation vers Supabase après la mise à jour locale pouvait laisser une carte marquée perdue ou escaladée sans entrée d'historique ni garantie de synchronisation, tout en affichant un message d'erreur trompeur à l'écran. Ces deux actions sont désormais regroupées dans une transaction unique, à l'identique des autres.
- **File d'attente de Traitement : cloisonnement par centre absent sur les 4 actions de résolution d'anomalie** (relocalisation, déclaration de perte, réactivation, escalade) pour un Administrateur de Centre — un identifiant de carte forgé appartenant à un autre centre du même site aurait pu être accepté par le serveur alors qu'il n'apparaît jamais dans la liste normale de ce centre. Restriction par centre ajoutée pour ce rôle (Administrateur de Site et Super Administrateur conservent leur portée sur tout le site, inchangée).
- **Canal IPC `export:marquerExporte` sans contrôle d'accès ni cantonnement site** : contrairement à ses 4 canaux frères (`export:csv/excel/pdf/getRows`), il ne passait par aucun contrôle de rôle, et n'excluait pas non plus les `id_carte` d'un autre site que celui de l'appelant. Aligné sur `assertExportAccess()` puis filtrage par site ajouté — canal confirmé inutilisé côté interface à ce jour, corrigé par cohérence et défense en profondeur.

### 🚀 Nouveautés & Ergonomie

- **Portail Qualité : nouvelle section "Travail du jour"** — liste paginée (20/page) des corrections de format et fusions de doublons effectuées aujourd'hui par l'agent connecté, sur le même principe que les portails Vérification/Saisie/Apurement/Inventaire. Ce portail ne disposait jusqu'ici que de compteurs d'anomalies globaux, sans visibilité sur les actions individuelles du jour.
- **Page Cartes CMU : statut physique visible sur la fiche individuelle** — un badge d'alerte apparaît désormais dans le panneau de détail quand une carte est signalée absente/perdue/retrouvée, information auparavant invisible malgré son agrégation en tête de page ("Anomalies / Absent"). Cette carte statistique est désormais cliquable pour filtrer directement la liste sur ces cartes.
- **Page Cartes CMU : centre actuel de la carte affiché dans le panneau de détail** — utile pour décider un transfert en vue "tous les centres" (SUPER ADMIN / ADMINISTRATEUR_SITE).
- **Nettoyage de fiabilité (`handlers.ts`)** : suppression de 6 diffusions IPC mortes (`cartes:updated`, transfert/déclaration/annulation de doublon, correction/annulation d'apurement) qu'aucun listener n'écoutait côté interface — le rafraîchissement réel repose sur la convention déjà en place (`app:data-updated`).
- **Statistiques de cartes (Total/En Stock/Distribuées/Anomalies) gonflées par les cartes supprimées en attente de synchro et les brouillons de saisie non finalisés** : ces cartes n'apparaissent jamais dans la liste réelle mais étaient tout de même comptées dans les chiffres affichés — pouvait notamment masquer à tort l'alerte "base de données locale vide" sur un centre sans aucune carte réelle. Corrigé sur les deux calculs concernés (`getStats`, utilisé par Cartes CMU/Vue Qualité/Dashboard/Recherche Vérification, et `getCentreStats`, utilisé par le rôle Admin Centre) — un même compte affichait auparavant des totaux différents selon l'écran consulté.

### 🛠️ Corrections & Fiabilité

- **Échec de migration de base : plus de démarrage sur une base à moitié migrée** : en cas d'échec pendant une migration, la base reste dans son état d'origine (annulation complète), un instantané de secours est conservé et l'application passe en mode récupération au lieu de continuer sur une base incohérente. La migration V71 installe aussi les déclencheurs de recherche canoniques ; si l'index de recherche a dérivé, il est reconstruit de façon contrôlée et vérifiée, sans toucher aux données des cartes. Une restauration refuse désormais les instantanés issus d'un échec de migration.
- **Bouton « Envoyer les corrections » absent pour les cartes stockées localement** : la synchronisation manuelle n'apparaissait pas pour les cartes modifiées localement sans entrée dans la file d'envoi (cas d'un opérateur logistique après mise à jour). Le bouton tient désormais compte de ces cartes et les envoie.
- **Import : seul le CSV est accepté, avec un bilan clair** : les autres formats sont refusés avant lecture, et l'import affiche un bilan SUCCES / PARTIEL / ECHEC avec le nombre de lignes concernées.
- **Mise en veille du réseau : reprise automatique de la synchronisation** : après une coupure prolongée, la synchronisation reprend seule, avec des tentatives espacées (1, 2, 4, 8 puis 10 minutes), au lieu de rester bloquée jusqu'au redémarrage.
- **Navigation après coupure réseau au démarrage** : l'écran initial se rechargeait sans fin quand le réseau tombait pendant le démarrage ; une seule nouvelle tentative est faite après 1,5 seconde.
- **Délivrance et modification de cartes : contrôles renforcés** : une carte ne peut être délivrée que si elle est en stock, et la modification ou suppression d'une carte exige une session active.

- **Bouton « Forcer la synchronisation » : rafales de cycles de synchronisation** : un bouton maintenu ou cliqué en boucle lançait jusqu'à une cinquantaine de cycles complets et d'écritures d'audit en quelques secondes (relevé sur un poste le 24/09). Une seule demande est désormais acceptée toutes les 3 secondes ; les demandes suivantes sont ignorées (côté interface comme côté processus principal) et le bouton reste désactivé pendant le traitement.
- **Écran de démarrage (splash) absent de l'installation** : le fichier `splash.html` n'était pas embarqué dans le paquet, si bien que la fenêtre de démarrage restait vide pendant plusieurs secondes (jusqu'à plus d'une minute au démarrage à froid relevé sur un poste). Il est désormais inclus dans l'application, ainsi que l'icône `icon.ico` utilisée par la fenêtre, l'écran de démarrage et les notifications (elle manquait de la même façon). Prend effet à la prochaine version publiée.
- **Journal d'activité (`t_logs`) en échec sur les postes terrain (`no such table: main.t_users_backup_v63`)** : la migration V64 avait laissé la clé étrangère de `t_logs` pointer vers une table temporaire supprimée, si bien que plus aucune action n'était journalisée. La migration V72 reconstruit `t_logs` uniquement quand cette référence est cassée (toutes les lignes, index et numérotation conservés ; base saine laissée intacte), et V64 ne recasse plus la référence si elle est rejouée au démarrage. D'éventuelles autres références cassées sont seulement signalées dans le journal.
- **Suppression définitive d'un agent ayant un historique d'activité** : avec la référence de `t_logs` rétablie, la suppression aurait échoué en laissant un compte sans rôle. Les lignes de journal de l'agent sont désormais détachées (identifiant vidé, login conservé) puis rôles et compte supprimés en une seule opération, sans état partiel. La réparation de `t_logs` est aussi retentée à chaque démarrage si elle avait échoué, et la détection des lignes orphelines ne charge plus toute la liste en mémoire.
- **Portail Qualité : historique d'audit d'une correction de format enregistrant un texte illisible (ex. "*********ide)") au lieu de "Vide"** quand le champ corrigé (numéro de sécurité sociale ou contact) était vide avant la correction — le marqueur interne "(Vide)" se retrouvait tronqué par le masquage de sécurité appliqué à ces champs sensibles. Corrigé sur les deux vues concernées (Champs Manquants, Dates/Formats Invalides), révélé par la nouvelle section "Travail du jour" ci-dessus.
- **Tuile "Anomalies / Absent" (Cartes CMU) et "Absentes" (Dashboard Admin Centre) affichant un chiffre introuvable dans la File d'attente de Traitement** — ces tuiles comptaient toutes les cartes signalées absentes du site/centre, alors que la File d'attente n'en affiche qu'une partie à la fois selon le palier d'escalade déjà atteint (Centre → Site → Résolu), propre à ce que chaque rôle peut réellement traiter. Les deux tuiles affichent désormais un compte dédié aligné sur ce même palier — un Administrateur de Centre ou de Site retrouve maintenant exactement le nombre de dossiers visibles dans sa propre file.
- **File d'attente de Traitement : l'historique d'audit d'une relocalisation de carte enregistrait systématiquement "Nouveau rangement : undefined"** au lieu du rangement réellement saisi, corrompant la traçabilité administrative de cette action pourtant réussie. Corrigé.
- **Environnement de développement : `npm test` échouait systématiquement (mismatch `NODE_MODULE_VERSION` sur `better-sqlite3`)** — le binaire natif restait compilé pour l'ABI Electron après un `npm run dev`, incompatible avec le Node.js utilisé par Vitest. `predev`/`prestart` (rebuild pour Electron) et `pretest`/`pretest:watch` (rebuild pour Node) automatisent désormais ce recompilage à chaque bascule, sans impact sur le build packagé (`build:win`/`release`, qui gère déjà ce point séparément).
- **File d'attente de Traitement : nettoyage de fiabilité** — ajout d'un garde-fou mémoire (limite de 500 lignes) sur les listes d'anomalies actives, d'historique des pertes et d'escalades résolues, sans changement d'UX au volume actuel ; suppression d'un paramètre transmis par l'interface mais déjà ignoré côté serveur (sécurité déjà assurée uniquement par la session serveur).
- **File d'attente de Traitement : les onglets "Anomalies Actives" et "Historique des Pertes" ne se rafraîchissaient pas automatiquement** lors d'un nouveau signalement ou d'une escalade venant d'un autre poste (seul un clic manuel sur "Rafraîchir" les mettait à jour), contrairement à l'onglet "Escalades Résolues" de la même page. Alignés sur le même comportement temps réel — y compris pour le cas le plus courant en terrain : un changement synchronisé depuis un autre poste du même site/centre via Supabase (audit de non-régression du correctif initial).
- **Export "Toute la base (Sans filtre)" retournant toujours "Aucune donnée ne correspond aux critères sélectionnés"**, y compris quand des cartes existent bien en base — l'option par défaut de la Centrale d'Exportation ajoutait à tort un filtre sur une valeur de statut inexistante. Reproduit puis corrigé.
- **Filtres d'anomalie de la Centrale d'Exportation inopérants** : "Anomalie : Sans Rangement physique" et "Sans numéro de Sécurité Sociale" ciblaient des valeurs de statut qui n'existent pas dans le schéma de la base — l'export retournait donc toujours "aucune donnée" pour ces deux filtres, masquant silencieusement les vraies anomalies terrain. Appliquent désormais les mêmes conditions que les vues d'anomalies équivalentes.
- **Filtre "Rangement ciblé" de l'export ignoré** : accepté par l'interface mais jamais appliqué à la requête — un export "ciblé sur une boîte" exportait en réalité toute la base filtrée par statut seul. Corrigé.
- **Export en mode incrémental ("nouveautés uniquement") faisant systématiquement échouer l'export à l'écran** : le marquage interne des cartes déjà exportées plantait (identifiant de carte manquant dans la requête), alors que le fichier CSV/Excel/PDF avait déjà été généré avec succès sur le disque juste avant. L'utilisateur croyait son export raté et pouvait le relancer inutilement.
- **`cle_doublon`/`cle_doublon_flex` non recalculées après une correction Qualité de la date de naissance** sur une carte déjà en base — risquait de fausser la détection de doublons lors d'une fusion entre sites. Recalculées désormais, dans la même transaction que la correction.
- **Marquage "nouveautés déjà exportées" sans propagation automatique entre postes d'un même site** : ne suivait pas le circuit standard de synchronisation d'une mutation de carte (seul un envoi manuel en masse le propageait). Suit désormais ce circuit, avec traçabilité dans l'historique.
- **Export ciblé par rangement sur la page Cartes préservé** : le nouveau filtre exact de la Centrale d'Exportation aurait pu vider silencieusement cet export historique, qui utilise un filtre texte libre partiel — comportement d'origine conservé sur cette page.
- **Recherche de rangements pour un Super Administrateur sans site actif sélectionné** : échouait silencieusement (aucun message, liste vide en permanence). Corrigé.
- Précision du texte d'information sur la garantie anti-doublon de l'export : s'applique aux formats CSV/Excel, pas au PDF (document d'émargement imprimable).
- **Numéro de sécurité sociale réinterprété par Excel en notation scientifique (ex. "3,84E+12") à l'ouverture d'un export CSV** : confirmé par test réel, cause probable de corruptions constatées après un cycle export → Excel → réimport. L'export protège désormais ce champ contre cette réinterprétation, sans effet sur son réimport par l'application elle-même.
- **Numéro de sécurité sociale corrompu en notation scientifique (ex. "3,84E+12") après un import** : aucun contrôle de format n'existait à l'ingestion, contrairement aux autres champs sensibles (date de naissance, statut). Un fichier source déjà altéré par Excel pouvait ainsi enregistrer une valeur illisible et irrécupérable. L'import rejette désormais ce format (carte conservée, numéro vidé, anomalie tracée pour traitement) au lieu de l'accepter tel quel.
- **Page Cartes CMU : recherche par nom provoquant un rechargement/clignotement de la liste à chaque frappe** — la recherche est désormais différée (~350ms après la dernière frappe), avec annulation propre du délai si une autre action (changement de filtre, pagination) survient entretemps, pour éviter qu'un résultat de recherche obsolète n'écrase silencieusement l'affichage courant.
- **Page Cartes CMU : modal de transfert de carte fermable pendant la soumission en cours** — un clic sur "Annuler" ou en dehors du modal pendant l'attente réseau n'empêchait pas le transfert de s'appliquer réellement en base malgré l'apparence d'une annulation. L'overlay, le bouton "Annuler" et le bouton de fermeture "X" sont désormais bloqués tant que la requête est en cours.
- **Page Cartes CMU : libellé "Distribuer" trompeur** sur le bouton de réassignation d'une carte vers un autre centre de stock (pouvait laisser croire à tort à une délivrance au bénéficiaire final) — renommé en "Transférer vers un autre centre".
- **Page Cartes CMU : panneau de détail affichant des données obsolètes après un changement de page** — désormais réinitialisé automatiquement lors de la pagination ou d'un changement de taille de page.
- **Page Cartes CMU : badge "Absent" pouvant sembler contradictoire avec un statut "En Stock"** — les deux reflètent des dimensions différentes (cycle administratif vs dernier contrôle physique), non expliquées à l'écran. Ajout d'une info-bulle et d'une légende clarifiant la distinction.
- **Page Cartes CMU : impossible de filtrer les cartes signalées "Absentes"** — aucune option ne le permettait dans le menu de filtre statut, et cliquer sur la carte stat "Anomalies / Absent" pouvait se combiner à tort avec un filtre statut déjà actif et ne renvoyer aucun résultat. Une option "Absentes (anomalie)" a été ajoutée au menu, et les deux points d'entrée partagent désormais le même comportement fiable.
- **Page Cartes CMU : filtre de statut incomplet** — le menu ne permettait pas d'isoler les brouillons de saisie non finalisés ni les cartes déclarées en doublon, qui apparaissaient mélangés aux cartes normales sans distinction possible. Deux options ajoutées ("Brouillons" / "Doublons déclarés").
- **Page Cartes CMU : nettoyage de fiabilité** — suppression d'une fonction d'export interne devenue morte (jamais reliée à un bouton, l'export réel passe par la Centrale d'Exportation) et de deux boutons décoratifs sans action ; le type de carte utilisé par la page est désormais aligné sur le type partagé de l'application, pour éviter toute divergence silencieuse avec les données réellement renvoyées par le serveur.

### ⚡ Performances

- **Génération des exports CSV et Excel volumineux rendue non-bloquante** (écriture disque asynchrone, remplissage du classeur Excel par lots) : évite un gel de l'application sur un export "Toute la base" conséquent, en particulier sur les postes terrain à 8 Go de RAM.

**Migrations `SCHEMA_VERSION` 70 → 72** (additives, aucune perte de données) : `migrateV71` installe les déclencheurs FTS5 canoniques sur `t_cartes_fts` et `t_anomalies_fts` (l'index existant n'est pas reconstruit par la migration) ; `migrateV72` reconstruit `t_logs` uniquement si sa clé étrangère pointe vers une table absente, sinon la base reste intacte.

---

## [2.21.0] - 2026-09-04

### 🚨 Sécurité

- **Correction d'une fuite de cloisonnement site sur le portail Qualité (transfert d'une anomalie d'import vers une carte)** : le panneau de correction global ne vérifiait jamais que l'anomalie corrigée appartenait bien au site de l'opérateur avant de créer la carte correspondante, permettant potentiellement de transférer des données d'un autre site.
- **Le nouveau bouton "Resynchronisation complète" (page Monitoring Synchronisation) n'avait aucune vérification de rôle côté serveur** : la restriction Administrateur de Site/Super Admin n'existait que côté interface (bouton caché + confirmation par mot de passe), contournable par n'importe quel compte authentifié via un appel direct depuis la console développeur, permettant de déclencher l'opération de synchronisation la plus coûteuse du système sans y être autorisé. Une vérification de rôle serveur a été ajoutée, alignée sur le même contrôle déjà en place pour les autres synchronisations forcées sensibles.

### 🚀 Nouveautés & Ergonomie

- **Assistant d'identification guidée (portail Qualité) : les boutons d'action restent désormais visibles en pied de fenêtre** au lieu de défiler avec le contenu, notamment utile sur les petites résolutions terrain.
- **Nouveau bouton "Forcer l'envoi malgré tout" dans le bandeau "corrections non conformes" du portail Qualité** : jusqu'ici, une carte corrigée (ex. rangement) mais restant classée doublon strict/probable ou données manquantes n'offrait aucun moyen de la transmettre au cloud sans attendre une résolution complète — l'agent devait patienter. Ce bouton reprend exactement le comportement déjà en production du bouton Admin "2E ÉTAPE : ENVOYER LES ANOMALIES" (force doublons stricts/probables et données manquantes, jamais les dates invalides), avec une confirmation explicite avant envoi indiquant le nombre exact de cartes concernées.
- **Nouveau portail dédié pour l'Opérateur Logistique** : son interface Inventaire & Logistique passe d'un système à onglets internes à un portail multi-pages avec sidebar dédiée (Vue d'ensemble, Logistique, Scan, Cartes mal-centrées), sur le modèle déjà en place pour le portail Apurement — navigation par URL, plus lisible sur le terrain. Les autres rôles qui partagent cette même interface (Super Admin, Administrateur de Site, Opérateur Inventaire) conservent l'ancien système à onglets, strictement inchangé pour eux.
- **Nouvelle page "Vue d'ensemble" (portail Logistique)** : 4 indicateurs (Aujourd'hui/Semaine/Mois/Année) et une liste "Travail du jour" récapitulant le volume de cartes scannées/classées sur le site.
- **Nouvelle page "Cartes mal-centrées" (portail Logistique)** : signale les cartes dont le rangement physique correspond au préfixe d'un centre différent de celui enregistré sur la fiche — un écart qui les bloquait silencieusement à la délivrance pour ce centre, malgré un classement cohérent sur le terrain. Un bouton "Corriger" permet de réaligner le centre de la carte sur son rangement réel (verrouillé sur les cartes déjà délivrées ou déclarées en doublon, pour ne jamais modifier une carte au statut sensible).
- **Nouvelle page "Sans rangement" (portail Logistique)** : liste en masse les cartes sans rangement assigné (plus anciennes en premier) et permet de saisir/enregistrer un rangement directement depuis la liste, sans avoir à les chercher une par une via "Classement Logistique" (inchangée). Pagination de 15 cartes par page, sans confirmation modale avant enregistrement (juste un toast de succès).
- **Pagination ajoutée à la page "Cartes mal-centrées" (portail Logistique)**, qui affichait jusqu'ici toute la liste des anomalies détectées d'un coup : l'affichage est désormais découpé par pages de 15 lignes (même valeur que "Sans rangement", pour la cohérence entre les deux pages), ce qui réduit le nombre de lignes affichées simultanément à l'écran sur les postes terrain. Le chargement des données reste inchangé côté serveur (la liste complète est toujours récupérée en une fois), seul l'affichage est paginé.
- **Champ de recherche de la page "Classement Logistique" affiné pour lever le doute entre homonymes** : le libellé passe de "Rechercher une fiche (Nom, Prénom, DDN, Sécu)" à "Rechercher une fiche (Nom et Prénom)" — la recherche libre continue de fonctionner aussi par numéro de Sécu en arrière-plan, seul le texte affiché change. Deux champs facultatifs "Date de Naissance" et "Lieu de Naissance" s'ajoutent en filtres complémentaires pour affiner les résultats lorsque plusieurs fiches partagent le même Nom/Prénom.
- **Les 3 champs de recherche de "Classement Logistique" (Nom/Prénom, Date de Naissance facultative, Lieu de Naissance facultatif) sont désormais aussi disponibles sur "Sans rangement" et "Cartes mal-centrées" (portail Logistique)** : sur "Sans rangement", la recherche interroge directement le serveur (page recalée en tête à chaque changement de critère) ; sur "Cartes mal-centrées", elle filtre la liste déjà chargée à l'écran, avant la pagination déjà en place.
- **Colonne "Date de Naissance" ajoutée au tableau de la page "Sans rangement" (portail Logistique)** : la donnée était déjà remontée par le serveur (utilisée pour le filtre de recherche) mais jamais affichée dans le tableau — elle apparaît désormais entre "N° Sécu" et "Rangement", au format JJ/MM/AAAA.

### 🛠️ Corrections & Fiabilité

- **Validation du format du numéro de sécurité sociale (13 chiffres) et du contact (10 chiffres) désormais appliquée sur le panneau de correction global du portail Qualité** (fusion de doublons, dates invalides, recherche universelle) — ces contrôles existaient déjà pour la complétion de données manquantes mais pas sur ce circuit.
- **Champ "Rangement" désormais modifiable depuis l'onglet "Autres Anomalies" du portail Qualité** : la sauvegarde échouait systématiquement (champ non autorisé côté serveur) malgré sa présence dans l'interface.
- **Validation de format (numéro de sécurité sociale, contact) désormais appliquée à la correction d'une anomalie brute** (onglet "Autres Anomalies"), alignée sur les autres circuits de correction du portail Qualité.
- **Fiabilise l'enregistrement de certaines corrections de cartes qualité (suppression, transfert d'anomalie)** : la mise à jour de la base locale et son enfilage vers la synchronisation cloud s'exécutent désormais de façon atomique, réduisant le risque qu'une correction reste bloquée localement sans jamais être transmise en cas d'incident.
- **Récupération manuelle des cartes depuis le cloud ("RÉCUPÉRER LES CARTES DEPUIS LE CLOUD") : un compte dont le site référence un identifiant introuvable côté Supabase affichait à tort "Vos données locales sont déjà à jour"** au lieu d'un message actionnable. Un message explicite ("Site introuvable côté cloud — contactez le SUPER ADMIN") s'affiche désormais dans ce cas précis.
- **Les corrections unitaires de carte (portail Qualité, panneau de correction) ne remontaient jamais automatiquement vers Supabase lorsque le toggle "Envoi Automatique" du compte était désactivé** — ce qui est le cas par défaut pour tout compte connecté avec le rôle actif Administrateur de Site, censé protéger uniquement les imports massifs. L'envoi immédiat d'une correction unitaire est désormais forcé indépendamment de ce toggle, sans affecter la protection existante des imports massifs (cycle périodique et retour réseau inchangés).
- **Le même correctif est étendu à 4 autres mutations unitaires de carte** (correction/annulation d'un émargement Apurement, rangement issu du scan d'inventaire physique) : elles ne remontaient elles non plus jamais automatiquement vers Supabase lorsque le toggle "Envoi Automatique" était désactivé. Le texte du toggle (page Profil) et la documentation interne du moteur de synchronisation ont été précisés en conséquence.
- **Le même correctif est étendu à 5 mutations unitaires de carte supplémentaires** (suppression, délivrance, déclaration de doublon, annulation d'une déclaration de doublon, transfert de carte entre centres) : elles ne remontaient elles non plus jamais automatiquement vers Supabase lorsque le toggle "Envoi Automatique" était désactivé. La publication groupée de brouillons (`publishDrafts`), qui peut traiter plusieurs cartes en un seul appel, est volontairement restée soumise au toggle pour préserver la protection Low-Memory sur les opérations de volume.
- **La publication de brouillons (`publishDrafts`) applique désormais un seuil de 5 cartes** : une publication ponctuelle (5 cartes ou moins) force elle aussi l'envoi immédiat vers Supabase comme les autres mutations unitaires, tandis qu'une publication de lot (plus de 5 cartes) reste soumise au toggle "Envoi Automatique" pour préserver la protection Low-Memory sur les opérations de volume.
- **Correction d'une rare fenêtre de course pouvant laisser une correction unitaire de carte bloquée en attente d'envoi (`t_outbox`) malgré l'envoi immédiat forcé** : si un traitement de la file d'attente était déjà en cours au moment précis où une nouvelle correction demandait son envoi immédiat (ex. correction Qualité juste après la création de la carte), la demande était jusqu'ici silencieusement ignorée sans être rejouée — révélé par un test end-to-end cloud vivant (agent-13-qa-terrain-tester). Un tel appel déclenche désormais systématiquement un nouveau passage immédiat dès la fin du traitement en cours.
- **Refonte du comptage de résultat du vidage forcé manuel de la file d'attente ("Envoyer vers le cloud")**, après trois correctifs ponctuels insuffisants découverts par des audits successifs (agent-9-senior-auditor) : le rerun automatique interne de la file (1er correctif) peut traiter des cartes en dehors de la boucle du bouton manuel, y compris lorsque ce traitement se solde par un échec réel — un 1er correctif les rendait invisibles au compteur affiché (sous-comptage), un 2e correctif intermédiaire pouvait à l'inverse les compter à tort comme "transmises avec succès" alors qu'elles avaient échoué (sur-comptage). Un 3e correctif a mesuré le résultat par un comptage direct en base (avant/après le vidage), fiable pour les cartes transmises avec succès mais pas pour les échecs : le nombre d'entrées en erreur en base peut aussi diminuer entre-temps (une carte en échec réessayée automatiquement et resynchronisée avec succès), ce qui pouvait masquer une carte réellement bloquée en échec derrière une simple coïncidence numérique (une entrée sort de l'échec pendant qu'une autre y entre, le compte net ne bouge pas). Le comptage des échecs compare désormais les identifiants précis des cartes en erreur avant/après (et non plus seulement leur nombre), pour ne jamais masquer une nouvelle carte réellement bloquée. Aucune perte de donnée n'était en cause à aucune étape, uniquement un compteur/message affiché à l'admin.
- **Bandeau "correction(s) prête(s) à l'envoi" du portail Qualité désormais synchronisé avec la disparition du bouton "Envoyer les corrections"** : après l'envoi automatique d'une correction (quelques centaines de ms après la sauvegarde), le bouton se cachait correctement mais le bandeau restait figé sur son texte d'origine, invitant l'agent à cliquer sur un bouton qui n'était plus affiché. Le bandeau se recalcule désormais aussi sur l'événement de statut de synchro (`sync:onStatusChanged`), comme le bouton lui-même.
- **Filet de sécurité complémentaire sur le bandeau "correction(s) prête(s) à l'envoi" du portail Qualité** : le correctif précédent (événement `sync:onStatusChanged`) ne couvre qu'un changement d'état réseau, pas la fin d'un cycle d'envoi automatique sur une connexion restée stable. Un polling léger (toutes les 90s, actif uniquement s'il reste des corrections en attente) recalcule désormais aussi le bandeau dans ce cas.
- **Les portails Inventaire et Apurement n'affichaient jamais à jour le nombre de corrections en attente d'envoi** : contrairement au portail Qualité, aucune action de correction (rangement logistique, scan physique, émargement/doublon d'apurement, correction/annulation d'une décharge) n'y déclenchait de rafraîchissement — le compteur du bouton "Envoyer les corrections" ne se recalculait qu'au montage de la page ou après une synchronisation manuelle. Ces actions notifient désormais les deux portails immédiatement après chaque correction réussie, avec le même filet de sécurité par polling 90s qu'au correctif ci-dessus.
- **Sur le portail de recherche/vérification (SUPER ADMIN/ADMIN_CENTRE), le compteur du bouton "Envoyer les cartes vers le cloud" pouvait rester jusqu'à 30 secondes en retard après une délivrance** : la page n'écoutait pas le signal de mise à jour déjà émis par la délivrance et attendait le prochain cycle de sondage périodique. Elle recalcule désormais ce compteur immédiatement après chaque délivrance réussie.
- **Le `centre_id` d'une carte n'était jamais recalculé lorsque son rangement était modifié** (fiche carte, scan d'inventaire, correction qualité) : il restait figé sur l'ancien centre même si le nouveau rangement pointait vers un centre différent, ce qui pouvait la rendre indûment bloquée ou visible pour le mauvais centre. Le centre est désormais recalculé à partir du préfixe du nouveau rangement (référentiel `t_centres.prefixe_rangement`) sur les trois points d'écriture concernés, avec repli sur la valeur déjà en base si aucun préfixe ne matche, et une trace d'audit (`t_logs`) dès que le centre change réellement.
- **Délivrance d'une carte non classée avec un rangement d'urgence : le centre affecté à la carte était systématiquement celui de l'opérateur connecté, sans jamais tenir compte du préfixe du rangement saisi** — un agent pouvait ainsi rattacher une carte à son propre centre alors que le rangement pointait vers un autre. Le préfixe du rangement saisi est désormais prioritaire ; le centre de l'opérateur connecté ne sert plus que de repli si ce préfixe ne correspond à aucun centre.
- **Fiabilise l'atomicité de la trace d'audit du recalcul de centre sur modification de rangement** (fiche carte, scan d'inventaire, correction qualité) : la mise à jour de la carte et l'enregistrement de l'événement correspondant dans l'historique (`t_logs`) s'exécutent désormais dans une seule transaction, pour ne jamais laisser un centre recalculé sans trace d'audit associée en cas d'incident. La délivrance d'une carte non classée avec un rangement d'urgence enregistre par ailleurs désormais elle aussi cette trace, jusqu'ici absente sur ce circuit précis.
- **Retrait d'un rôle fantôme (`OPERATEUR_RECHERCHE`) de la liste des rôles autorisés à délivrer une carte** : ce rôle n'a jamais existé dans l'application (absent de la liste des rôles attribuables à un compte) et ne pouvait donc jamais être utilisé — nettoyage sans impact fonctionnel, découvert lors d'une vérification RBAC ciblée.
- **Page "Sans rangement" (portail Logistique) : la pagination pouvait se figer à tort sur "Aucune carte sans rangement détectée"** après l'enregistrement du rangement de la dernière carte visible d'une page autre que la première, alors qu'il restait des cartes sur la page 1 — `currentPage` n'était jamais recalé sur le nouveau nombre de pages après la décrémentation locale du total. `currentPage` est désormais reclampé au moment de l'enregistrement (même modèle que "Cartes mal-centrées"), et le rechargement lui-même se corrige aussi si un rechargement interne concurrent (déclenché par la notification du reste du hub) partait encore d'un offset obsolète.
- **Page "Cartes mal-centrées" (portail Logistique) : avec une recherche active, un rafraîchissement silencieux (notification du reste du hub) ou une correction pouvait laisser la page affichée vide à tort** — le recalage de `currentPage` se basait sur le nombre total de lignes non filtrées plutôt que sur le nombre de lignes réellement affichées après filtrage, pouvant pointer vers une page qui n'existait plus côté filtré. Le recalage se base désormais sur le total filtré aux deux points concernés (chargement, correction), sans changer le comportement du filtrage lui-même (toujours 100% côté renderer, aucun rechargement réseau supplémentaire à la saisie d'un critère).
- **L'application se figeait systématiquement pendant ~10 secondes à chaque connexion, pour tout compte opérateur** (Vérification, Saisie, Inventaire/Logistique, Apurement, Qualité) : l'écran restait verrouillé (assombri, non cliquable) jusqu'au déclenchement d'un filet de sécurité codé en dur, faute pour la page "Vue d'ensemble" d'atterrissage de chaque rôle de lever elle-même ce verrouillage une fois prête à s'afficher. Les 5 pages concernées lèvent désormais ce verrouillage dès leur montage, comme le font déjà les autres pages de l'application.
- **Des cartes envoyées vers Supabase pendant que le toggle "Envoi Automatique" était désactivé pouvaient ne plus jamais redescendre sur les autres postes**, même après activation de la "récupération automatique" ou une déconnexion/reconnexion — seul un vidage complet de la base locale suivi d'un retéléchargement intégral les faisait réapparaître. Cause : le circuit d'envoi différé (`t_outbox`) tamponnait la carte avec sa date de dernière modification locale plutôt que l'heure réelle d'envoi vers le cloud, contrairement au bouton d'envoi massif qui le faisait déjà correctement ; si cette date se retrouvait antérieure au repère de synchronisation déjà atteint par un autre poste, la carte devenait invisible à son tirage incrémental, sans aucun moyen de la récupérer autrement qu'en reconstruisant la base locale depuis zéro. Le circuit d'envoi différé tamponne désormais lui aussi l'heure réelle d'envoi, et un nouveau bouton "Resynchronisation complète" (page Monitoring Synchronisation, Administrateur de Site/Super Admin, avec confirmation par mot de passe) permet de réinitialiser ce repère et retélécharger intégralement les cartes d'un site en dernier recours, sans avoir à supprimer la base locale.
- **Un agent resté hors-ligne plusieurs heures ou jours voyait, à la reconnexion, toutes ses actions accumulées sur des cartes (émargements Apurement, corrections, résolutions de signalements d'absence) datées à tort de l'heure de reconnexion** au lieu de l'heure réelle de chaque action — conséquence du correctif ci-dessus, qui fait désormais de `updated_at` un pur repère technique de synchronisation. Cela pouvait fausser les statistiques quotidiennes du portail Apurement et de la Vue d'ensemble Inventaire & Logistique, et rouvrir à tort la fenêtre de tolérance "correction le jour même" d'un émargement en réalité déjà ancien. Une nouvelle date dédiée à l'action métier elle-même (distincte du repère de synchronisation, jamais affectée par un envoi réseau différé) a été introduite et est désormais utilisée par ces statistiques, cette fenêtre de tolérance, et les affichages "Heure d'apurement"/"Résolue le" concernés.
- **La purge locale ("Purger les cartes locales de ce PC") se figeait systématiquement vers 10% sur un site à fort volume de cartes, sans jamais progresser** : une étape de préparation (capture des cartes du site pour les retirer ensuite de l'index de recherche) chargeait la totalité des cartes en une seule requête synchrone, gelant tout le Main Thread Electron — donc toute l'application, pas seulement la barre de progression — pendant sa durée. Cette lecture est désormais découpée par lots de 500, avec un point de reprise entre chaque lot, comme le sont déjà toutes les autres étapes lourdes de cette purge. Le même correctif est appliqué à "Réparer & Forcer la Synchronisation Locale", qui présentait le même risque latent.

### ⚡ Performances

- **Débounce du rafraîchissement des statistiques du layout après un scan d'inventaire physique** : le correctif précédent notifiant `InventaireLayout.tsx` après chaque scan réussi (`app:data-updated`) déclenchait un rafraîchissement complet (~8 requêtes IPC/SQL/réseau, dont 2 appels Supabase fire-and-forget) à chaque scan individuel — problème révélé par un audit de non-régression (agent-9-senior-auditor) sur une rafale de scans consécutifs au pistolet scanner, usage normal de ce flux. Le signal n'est désormais émis qu'une seule fois, ~900ms après le dernier scan de la rafale, sans retarder le feedback utilisateur immédiat (toast, refocus, liste locale).
- **Requête "dates invalides" du tableau de bord Admin/Super Admin/Admin Centre harmonisée sur un motif indexable (`GLOB`) plutôt qu'un calcul par ligne (`TRIM`/`LENGTH`)**, alignée sur le pattern déjà utilisé par une autre statistique du même worker — réduit le coût de cette sous-requête, l'une des contributrices identifiées à des pics de latence occasionnels observés au chargement du tableau de bord sur les sites à fort volume de cartes. La cause de fond de ces pics (contention avec le moteur de synchronisation actif en tâche de fond) reste à l'étude.

**Migration `SCHEMA_VERSION` 69 → 70** (additive, aucune perte de données) : `migrateV70` ajoute la colonne `action_at` à `t_cartes` (horodatage d'action métier, distinct du watermark réseau `updated_at`), avec backfill automatique (`action_at = updated_at`) — limite connue et acceptée sur la valeur de départ du backfill pour les cartes déjà envoyées via un circuit d'envoi différé plus ancien, sans impact fonctionnel (voir détail dans le code de la migration). Validé par `agent-12-deploy-validator` (GO officiel) et `npx tsc --noEmit` : 0 erreur.

---

## [2.20.1] - 2026-08-29

### 🚨 Sécurité

- **Purge de la base locale, réparation forcée et purge des cartes Cloud sont désormais refusées si une synchronisation ou un transfert vers le cloud est en cours** (et inversement, un transfert vers le cloud est refusé pendant une purge), au lieu de pouvoir s'exécuter en même temps sur la même base de données.

### 🚀 Nouveautés & Ergonomie

- **La bannière d'alerte d'expiration de licence adresse désormais une consigne différente selon le profil** : l'administrateur du site est invité à contacter le super administrateur, tandis que les autres utilisateurs (opérateurs, etc.) sont invités à en informer l'administrateur de leur site.

### 🛠️ Corrections & Fiabilité

- **Modification de la date d'expiration de licence d'un site (SUPER ADMIN)** : le changement ne se synchronisait jamais vers Supabase — il échouait silencieusement à cause d'un identifiant local erroné inclus dans la charge utile envoyée au cloud, et était néanmoins marqué à tort comme synchronisé. Corrigé, aligné sur le comportement déjà correct de la mise à jour d'un centre.
- **Import de cartes suivi d'un envoi vers le cloud** : le nombre réel de cartes transmises (ou en échec) via la file d'attente de synchronisation n'était jamais remonté à l'utilisateur, pouvant afficher à tort "0 carte envoyée" alors que des cartes étaient en réalité traitées en arrière-plan. Le message affiché inclut désormais le nombre exact de cartes transmises/en échec/en attente, avec un message explicite indiquant la marche à suivre lorsque la connexion est jugée définitivement indisponible.
- **Réduit le risque qu'une connexion terrain lente (réseau mobile dégradé) soit détectée à tort comme totalement hors-ligne au démarrage de l'application** : le délai accordé à chaque tentative de connexion est désormais plus tolérant.
- **Un envoi manuel vers le cloud (après un import) revérifie désormais réellement l'état de la connexion juste avant de transmettre**, au lieu de se fier uniquement à un état mis en cache pouvant être obsolète.
- **Création d'un site** : choisir un identifiant déjà utilisé par un autre compte affiche désormais un message clair au lieu d'une erreur technique brute.
- **Corrige des erreurs répétées en arrière-plan liées au suivi de présence d'un compte SUPER ADMIN ou administrateur de site rattaché à un site orphelin** (supprimé ou jamais synchronisé) — sans impact visible pour l'utilisateur, mais générait du bruit continu dans les journaux techniques.
- **Corrige un bug empêchant toute création ou modification de site de se synchroniser vers Supabase** (échec systématique en boucle, "invalid input syntax for type integer") : une conversion de type appliquée à tort sur le statut actif/inactif du site.
- **Corrige une erreur bloquante lors de l'affichage du compteur de centres non synchronisés** (canal de communication interne manquant).
- **Création d'un centre pour un site introuvable** : affiche désormais un message clair au lieu de faire planter l'action.
- **Envoi vers le cloud après un import : la barre de progression pouvait rester bloquée à 0%** pendant la transmission réelle des cartes (notamment si de nouvelles cartes continuaient d'arriver dans la file d'attente pendant l'envoi, ex. import encore en cours). Elle reflète désormais correctement l'avancement réel tout au long du transfert.
- **Un transfert de masse manuel vers le cloud pouvait tourner en même temps qu'un cycle de synchronisation automatique en arrière-plan**, se gênant mutuellement sans qu'aucun message clair n'explique le blocage. Les deux s'excluent désormais correctement.
- **Réimport d'un fichier corrigé** : une entrée récapitulative apparaît désormais dans le Journal d'activité (cartes créées/mises à jour/complétées par l'import), et une anomalie "Statut inconnu" précédemment signalée pour une carte est automatiquement effacée si ce même réimport corrige le problème pour cette carte.
- **Envoi vers le cloud après un import ("ENVOYER LES CARTES VERS LE CLOUD") : la barre de progression pouvait rester silencieuse plusieurs dizaines de secondes** (jusqu'à 50 cartes transmises) sans se mettre à jour, alors que les cartes partaient bien en arrière-plan. Elle progresse désormais carte par carte en temps quasi réel.

Aucune migration de schéma ce cycle (`SCHEMA_VERSION` inchangé, reste à 69). Validé par `agent-12-deploy-validator` (GO officiel) et `npx tsc --noEmit` : 0 erreur.

---

## [2.20.0] - 2026-08-26

### 🚀 Nouveautés & Ergonomie

- **Bannière d'alerte préventive d'expiration de licence de site** : affichée automatiquement à tous les utilisateurs connectés sur un site dont la licence approche de son expiration (3 jours ou moins), quel que soit leur poste, avec la date exacte d'expiration. Fermable, mais réapparaît périodiquement (toutes les 5 minutes, toutes les minutes pour l'administrateur du site) tant que la licence n'est pas renouvelée. Repose sur un nouveau canal IPC dédié et remplace l'ancien avertissement ponctuel qui ne s'affichait qu'une seule fois à la connexion.

### 🛠️ Corrections & Fiabilité

- **Écran de connexion : les erreurs (identifiant/mot de passe incorrect, licence de site expirée, accès au site suspendu) s'affichent désormais dans une fenêtre modale explicite** au lieu d'une simple notification temporaire facilement manquée, avec réinitialisation automatique du champ mot de passe après une erreur de saisie.
- **Corrige un bug empêchant l'affichage du bon message d'erreur à la connexion (licence expirée / accès suspendu)** : l'enveloppe technique ajoutée par Electron autour du message d'erreur du processus principal faisait échouer sa détection côté interface, ce qui provoquait à tort l'affichage d'un message générique "Erreur de connexion".

Aucune migration de schéma ce cycle (`SCHEMA_VERSION` inchangé, reste à 69). Validé par `agent-12-deploy-validator` (GO officiel) et `npx tsc --noEmit` : 0 erreur.

---

## [2.19.0] - 2026-08-26

### 🚨 Sécurité

- **Réinitialisation du mot de passe d'un administrateur de site sans aucune vérification de rôle** : cette action, censée être réservée au SUPER ADMIN, était accessible sans aucune vérification côté serveur, permettant potentiellement à n'importe quel compte authentifié de réinitialiser le mot de passe de l'administrateur d'un site quelconque.
- **Nettoyage des incohérences qualité (cartes sans numéro de sécu/sans rangement) accessible sans vérification de rôle ni de site** : permettant potentiellement à n'importe quel compte authentifié de supprimer en masse des données d'un site autre que le sien.
- **Exports de cartes (CSV/Excel/PDF) accessibles sans vérification de rôle**, avec un filtrage par site optionnel : permettant potentiellement à n'importe quel compte authentifié d'exporter les données nominatives (dont le numéro CMU) de tous les sites au lieu du seul site autorisé.
- **Purge du journal d'audit accessible sans vérification de rôle** (seule protection : une confirmation visuelle côté interface, pas une barrière serveur) : permettant potentiellement à n'importe quel compte authentifié d'effacer irréversiblement tout l'historique d'audit de l'application.
- **Nettoyage des données temporaires d'import accessible sans vérification de rôle ni de site**, même lacune que celle corrigée sur le nettoyage des incohérences qualité.
- **Quatre lacunes RBAC supplémentaires (moins critiques) corrigées** : synchronisation globale forcée accessible à un rôle autre que SUPER ADMIN, résumé des sites exposant les identifiants d'administrateurs de tous les sites, purge des logs système protégée par mot de passe mais pas par rôle, et modification de la configuration système sans aucune vérification.

### 🚀 Nouveautés & Ergonomie

- **Complétion automatique des cartes existantes au réimport (Centre de Migration)** : réimporter un fichier corrigé pour un site déjà importé complète désormais automatiquement les champs manquants des cartes déjà existantes (numéro de sécu, lieu d'enrôlement, rangement, et — quand le numéro de sécu permet une identification fiable et non ambiguë — nom, prénom, date de naissance, lieu de naissance, contact), sans jamais écraser une valeur déjà renseignée et sans jamais modifier le statut d'une carte déjà traitée sur le terrain (délivrée/déchargée).
- **Module Qualité → Données Manquantes : nouvel onglet "Sans Lieu Enrôl."** permettant de compléter le lieu d'enrôlement d'une carte, seul champ qui n'avait jusqu'ici aucune voie de correction (ni automatique ni manuelle).
- **Sélecteur de rôle actif dans la barre supérieure** : un utilisateur possédant plusieurs rôles peut désormais basculer instantanément entre ses rôles accordés (ex. opérateur d'apurement ↔ opérateur de vérification) sans se déconnecter ni ressaisir ses identifiants. Une confirmation est demandée avant chaque bascule, puis l'application redirige automatiquement vers l'interface du rôle choisi.

### 🛠️ Corrections & Fiabilité

- **Import de cartes (Centre de Migration) : les lignes totalement vides ne créent plus de "carte fantôme"** : une ligne où nom, prénom, date de naissance, numéro de sécu, lieu de naissance, contact, lieu d'enrôlement, statut et date de délivrance sont tous vides n'est désormais plus importée du tout, au lieu de créer une carte avec un rangement automatiquement mis à "non classé". Les imports partiels légitimes (au moins une donnée réelle renseignée) restent inchangés.
- **Journal d'audit : traçabilité des changements de rôle actif (`ROLE_SWITCH`) corrigée** : enregistre désormais correctement le rôle réellement actif juste avant chaque bascule, au lieu d'afficher à tort le rôle de connexion initial dès la deuxième bascule d'une même session.
- **Suppression d'un site : nettoyage de l'outbox des centres/agents/rôles rattachés** : évite qu'ils ne soient recréés côté cloud lors de la prochaine synchronisation.
- **Suppression d'un site ou d'un centre : élimination d'une fenêtre de course avec la synchronisation en cours**, qui pouvait, dans de rares cas, laisser une entité supprimée localement réapparaître depuis le cloud lors d'une synchronisation ultérieure.
- **Contexte multi-site (SUPER ADMIN)** : le sélecteur de site de la barre latérale se met désormais à jour immédiatement après création d'un site (sans nécessiter de reconnexion), et revient automatiquement à la vue globale si le site actuellement sélectionné vient d'être supprimé.
- **Journal d'audit : traçabilité complétée sur Sites/Centres et mutations d'agent** : la création/modification d'un site ou d'un centre est désormais tracée (auparavant seule la suppression l'était), et la réinitialisation du mot de passe d'un agent y apparaît également. Corrige aussi une entrée d'audit qui affichait "Login: Inconnu" lors de la modification d'un agent.
- **Compteur "à synchroniser" de la page Infrastructures** : un centre nouvellement créé y apparaît désormais correctement, au lieu d'être ignoré tant qu'aucune autre modification ne le touche.
- **Badge de statut d'un centre rattaché à un site révoqué** : affiche désormais "SITE RÉVOQUÉ" au lieu du badge "OPÉRATIONNEL" affiché à tort quel que soit l'état réel du site.
- **Licence de site expirée ou accès suspendu : blocage désormais appliqué aux sessions déjà ouvertes** : une session déjà ouverte est fermée automatiquement (dans les 3 minutes) avec un message explicite, au lieu de continuer à fonctionner indéfiniment. Une nouvelle tentative de connexion affiche également le motif réel ("licence expirée" / "accès suspendu") au lieu du message générique "Identifiants incorrects".

Aucune migration de schéma ce cycle (`SCHEMA_VERSION` inchangé, reste à 69). Validé par `agent-12-deploy-validator` (GO officiel) et `npx tsc --noEmit` : 0 erreur.

---

## [2.18.0] - 2026-08-24

### 🚀 Nouveautés & Ergonomie

- **Indicateurs d'état "Envoi Automatique"/"Récupération Automatique"** : deux badges compacts (vert si actif, gris sinon, avec info-bulle) sont désormais visibles sur les 7 vues où apparaît le bouton de synchronisation manuelle (Admin Centre, Vérification, Saisie, Inventaire, Apurement, Qualité, Recherche Vérification), pour que l'agent sache d'un coup d'œil si ces deux automatismes sont actifs sans avoir à ouvrir son profil.
- **Onglets déplacés dans la sidebar pour 4 rôles** (`OPERATEUR_QUALITE`, `ADMIN_CENTRE`, `OPERATEUR_APUREMENT`, `OPERATEUR_VERIFICATION`) : la barre d'onglets horizontale de leur portail débordait sur les résolutions terrain et obligeait à faire défiler vers la droite — tous les onglets sont désormais des liens directs dans la sidebar verticale, groupés par section. `ADMINISTRATEUR_SITE` et `SUPER ADMIN` ne sont pas concernés : ils conservent la barre horizontale d'origine sur les pages partagées avec ces rôles. Le portail Apurement (jusqu'ici piloté par un état interne sans routage) est converti en vraies routes (`/apurement`, `/apurement/travail`, `/apurement/cartes-dechargees`) pour permettre cette intégration. Vérifié par test terrain vivant (15 scénarios) couvrant les 4 rôles migrés et la non-régression `ADMINISTRATEUR_SITE`/`SUPER ADMIN`.
- **Notifications de récupération automatique distinguant ajout et mise à jour, et compteurs de cartes dynamiques** : les notifications "carte récupérée" (cycles automatiques silencieux uniquement) précisent désormais s'il s'agit d'une carte **ajoutée** ou **mise à jour**, individuellement et dans le résumé agrégé au-delà de 5 cartes. Le badge « Cartes disponibles en local » (portail Recherche/Vérification et Admin Centre) s'incrémente désormais automatiquement dès qu'une nouvelle carte est ajoutée en tâche de fond, sans requête complète ; le badge « Les cartes de ce centre » (Opérateur de Vérification et Admin Centre) fait de même uniquement quand l'ajout concerne le centre de l'utilisateur connecté. Aucun mouvement sur une simple mise à jour. Les deux badges sont aussi désormais visibles sur le portail Admin Centre (jusqu'ici absents de cette interface).

### 🛠️ Corrections & Fiabilité

- **Bouton d'envoi manuel ("Synchroniser mes actions"/"Envoyer les corrections") masqué tant que l'Envoi Automatique fonctionne** : sur les 7 vues concernées, ce bouton restait auparavant toujours affiché, simplement grisé quand il n'y avait rien à envoyer. Il disparaît désormais complètement quand l'Envoi Automatique est actif et que le réseau fonctionne, et ne réapparaît que dans 2 cas : hors-ligne avec des actions locales en attente (avec leur nombre, et un message explicite si l'agent tente de cliquer sans réseau), ou en ligne quand une carte reste bloquée après l'échec d'un envoi automatique (avec son propre compteur, distinct du badge de backlog réel déjà existant sur Inventaire/Apurement/Qualité, conservé à l'identique). Vérifié par audit de non-régression (`agent-9-senior-auditor`) et test terrain vivant (`agent-13-qa-terrain-tester`, 7 scénarios, base SQLite contrôlée avant/après).
- **Modal "Compte désactivé"/"Rôle modifié"/"Session fermée ailleurs" professionnalisé** : ces 3 messages, affichés quand un administrateur désactive un compte connecté, modifie son rôle, ou quand ce compte se reconnecte sur un autre poste, passaient par une alerte brute du navigateur, sans style. Ils utilisent désormais le même modal premium que le reste de l'application (fond glassmorphism, accent rouge), avec au passage la correction d'une animation d'entrée manquante depuis longtemps sur ce type de modal (classe CSS déclarée mais jamais définie, `.animate-scale-up`), qui bénéficie donc aussi aux 3 autres modals du projet qui l'utilisaient déjà silencieusement.
- **Bouton "Récupérer les cartes depuis le cloud" grisé quand l'auto-récupération est active** : ce bouton manuel (et son compteur de cartes en attente) restait actif sur les 9 vues où il apparaît (Recherche/Vérification, tableau de bord Opérateur et Administrateur de Site, portails Admin Centre, Vérification, Qualité, Apurement, Inventaire, Saisie) même quand l'utilisateur avait activé la préférence "Récupération automatique des cartes" depuis son profil — laissant croire à tort qu'une action manuelle restait nécessaire. Un nouveau hook partagé (`useAutoDownstreamPreference`) désactive désormais ce bouton et masque son compteur dans ce cas, avec reflet immédiat entre vues déjà ouvertes si la préférence est modifiée en cours de session.
- **Récupération automatique des cartes plus réactive, et notification de synchronisation qui ne s'affichait plus en double** : le cycle automatique de récupération des cartes depuis le cloud attendait jusqu'à 2h entre deux passages ; un second cycle léger (~75s) vient désormais compléter ce cycle long (inchangé, toujours actif en filet de sécurité), avec un simple comptage avant toute écriture pour rester très discret quand rien de nouveau n'est disponible. À l'occasion, le toast "Synchronisation terminée" qui s'affichait deux fois de suite à chaque cycle automatique ayant ramené des cartes a été corrigé, et une notification carte par carte apparaît désormais pour un petit nombre de cartes récupérées (jusqu'à 5), avec le résumé agrégé habituel au-delà.
- **Notifications empilées sur un pull manuel de cartes** : un clic sur "Récupérer les cartes"/"Actualiser" (Recherche/Vérification, tableau de bord Administrateur de Site) qui ramenait un petit nombre de cartes affichait jusqu'à 6 notifications superposées (le toast de confirmation propre à la page, plus une notification par carte via le canal dédié introduit ci-dessus). La notification carte par carte est désormais réservée aux deux cycles automatiques silencieux (2h et court ~75s), qui n'ont pas de toast de page propre ; les pulls manuels gardent uniquement leur toast de confirmation existant.
- **Avertissement au démarrage quand une session `npm run dev` est connectée à la production Supabase réelle** : suite à un incident QA (un lancement `npm run dev` "nu" se connecte silencieusement au vrai projet Supabase de production, comportement délibéré et documenté), l'application émet désormais un `log.warn` clair et visible dans `main.log` au démarrage, uniquement en mode développement et quand la synchro n'est pas explicitement désactivée (`GEST_IN_SITU_E2E_DISABLE_SYNC=1`), pour éviter qu'un développeur ou un agent de test ne l'ignore.
- **Compteur "Système" du tableau de bord parfois incrémenté par-dessus une valeur filtrée par centre** : suite à un audit de non-régression sur l'incrémentation optimiste de `stats.total` (`useDashboardStats.ts`), un cas résiduel a été corrigé — quand `SUPER ADMIN`/`ADMINISTRATEUR_SITE` consultait l'onglet « Supervision » d'un centre précis puis revenait sur l'onglet « Système » sans actualisation manuelle, une nouvelle carte reçue en tâche de fond pouvait incrémenter le total encore affiché sur la base centre-scopée précédente, produisant un chiffre ni exact au niveau site ni au niveau centre. L'incrément optimiste est désormais ignoré tant que la dernière vue chargée était filtrée par centre (rôle non structurellement centre-scopé) ; comportement inchangé pour `ADMIN_CENTRE` et pour tous les autres rôles qui n'utilisent jamais ce filtre.

Aucune migration de schéma ce cycle (`SCHEMA_VERSION` inchangé, reste à 69). Validé par `agent-12-deploy-validator` (GO officiel) et `npx tsc --noEmit` : 0 erreur.

---

## [2.17.0] - 2026-08-23

### 🚀 Nouveautés & Ergonomie

- **Correction/annulation d'un émargement Apurement erroné** : nouvel onglet "Cartes déchargées" dans le portail Apurement (`OPERATEUR_APUREMENT`, `SUPER ADMIN`, `ADMINISTRATEUR_SITE`, `ADMIN_CENTRE`), permettant de corriger les informations du retirant sur une carte déjà déchargée, ou d'annuler complètement une décharge faite par erreur (retour `EN STOCK`). Motif obligatoire dans les deux cas, traçabilité complète (qui/quand/pourquoi) dans le Journal d'Audit. `OPERATEUR_APUREMENT` peut corriger ses propres émargements le jour même ; passé ce délai, seuls les rôles admin peuvent intervenir. La resaisie silencieuse d'une carte déjà déchargée (sans trace, sans contrôle) est désormais bloquée.
- **`ADMIN_CENTRE` disposait de l'accès technique au portail Apurement sans jamais avoir de lien de navigation pour y accéder** : entrée "Apurement Historique" ajoutée au menu de ce rôle. Détecté par test terrain vivant.

### 🚨 Sécurité

- **Contournement possible du contrôle d'accès sur la correction/annulation d'un émargement Apurement pour un compte multi-rôle** : la vérification de la fenêtre de tolérance (propriétaire + jour même) ne s'appliquait qu'au rôle actif `OPERATEUR_APUREMENT` exact ; un compte disposant de ce rôle parmi ses rôles accordés mais actif sous un autre rôle passait outre toute restriction. Passage en liste blanche des rôles admin exemptés, tout le reste restreint par défaut. Détecté par `agent-9-senior-auditor`. Corrigé.
- **Déclaration/annulation de doublon (`cartes:declarerDoublon`/`cartes:annulerDoublon`) invisible dans le Journal d'Audit Système depuis un autre poste** : `CRUD_SYNC_WHITELIST` (`audit.ts`) ne listait pas les actions `CARTE_DOUBLON_DECLAREE`/`CARTE_DOUBLON_ANNULEE`, alors que le code affirmait déjà les rendre visibles cross-poste — sans cette entrée, `logAudit()` écrivait uniquement dans `t_audit_log` (local au poste), jamais dans `t_logs` (synchronisé). La carte elle-même restait correctement synchronisée ; seul le trail d'audit manquait. Détecté par `agent-9-senior-auditor`. Corrigé.
- **Canal IPC `logs:add` sans dérivation de session** : `userId`/`login` étaient acceptés bruts depuis le renderer au lieu d'être dérivés de `getSecureCurrentUser()`, contrairement aux autres handlers d'écriture d'audit — surface exposée mais sans appelant renderer câblé à ce jour. Restriction a minima appliquée, même pattern que `users:getProfile`. Détecté par `agent-9-senior-auditor`. Corrigé.

### 🛠️ Corrections & Fiabilité

- **Délivrance d'une carte non classée bloquée à tort par le cloisonnement centre pour `OPERATEUR_VERIFICATION`/`ADMIN_CENTRE`** : une carte sans rangement peut porter un `centre_id` d'import par défaut (ou `NULL`) différent de celui de l'opérateur qui la retrouve physiquement — le contrôle strict de cloisonnement (`delivrerCarte`) bloquait alors la délivrance même quand le site correspondait, empêchant l'opérateur de finaliser un retrait pourtant légitime. Le contrôle `centre_id` est désormais ignoré pour une carte non classée (le site suffit), à condition qu'un rangement d'urgence soit saisi — obligation déjà imposée côté client, désormais aussi vérifiée côté serveur (impossible à contourner via un appel IPC direct). Le bouton de délivrance de l'IHM (grisé à tort dans ce cas précis par un contrôle d'autorisation dupliqué et non aligné) a été corrigé en cohérence. La carte non classée délivrée est en prime rattachée au centre de l'opérateur `OPERATEUR_VERIFICATION`/`ADMIN_CENTRE` qui l'a retrouvée (ce rattachement automatique ne s'applique volontairement pas à `ADMINISTRATEUR_SITE`, dont le centre de session par défaut ne reflète pas le centre de travail réellement sélectionné à l'écran). La déclaration de doublon (`declarerDoublon`) bénéficie désormais de la même exception de cloisonnement pour une carte non classée (le site suffit), en cohérence avec la délivrance.
- **Colonnes de traçabilité de la correction/annulation d'un émargement Apurement absentes du mapping de synchronisation Supabase** : ajoutées aux 4 points de mapping (`payload-mapper.ts`, `upstream.ts`, `upload-worker.js`, `download-worker.js`) ainsi qu'au schéma Supabase (migration `0003_apurement_correction_annulation.sql`, appliquée en dev/staging puis en production — application en production confirmée par `agent-12-deploy-validator` via requête PostgREST live, HTTP 200, avant publication de cette version). Sans ce correctif, la trace "qui a corrigé/quand/pourquoi" restait bloquée sur le poste d'origine.
- **Aucune isolation entre le chemin de base SQLite d'un lancement `npm run dev` et celui de l'application packagée en production** : un lancement dev utilise désormais un sous-dossier `userData/dev` distinct, sans impact sur le chemin de production existant. Détecté lors d'un test terrain vivant.
- **L'auto-updater effectuait un appel réseau réel (GitHub) même en environnement de test isolé** (`GEST_IN_SITU_E2E_DISABLE_SYNC=1`) : garde ajoutée, symétrique à celle déjà en place sur le moteur de synchronisation Supabase.
- **Mojibake (corruption d'encodage UTF-8) dans des messages d'erreur affichés aux agents terrain** (`handlers.ts`, ex. "Accès refusé…" affiché "AccÃ¨s refusÃ©…") : ~230 occurrences corrigées (messages `throw new Error` remontés en toast côté renderer, logs internes, commentaires), aucune logique touchée. Détecté par `agent-9-senior-auditor`.

### ⚠️ Points de vigilance connus

- **`SCHEMA_VERSION` passé de 68 à 69** : migration locale `migrateV69` (`src/main/database/schema.ts`) additive (`ALTER TABLE t_cartes ADD COLUMN`, colonnes de traçabilité correction/annulation d'un émargement Apurement), rétrocompatible et idempotente (vérifie la présence de chaque colonne avant ajout) — auto-appliquée sans intervention manuelle par chaque poste terrain à sa prochaine ouverture de l'application, sans risque de corruption des bases SQLite existantes. Migration Supabase associée (`0003_apurement_correction_annulation.sql`) confirmée appliquée en production par `agent-12-deploy-validator` (requête PostgREST live, HTTP 200) avant publication de cette version.

Validé par `agent-12-deploy-validator` (GO officiel : technique/typage, sécurité/accès, BDD/purge, auto-updater, schéma Supabase prod) et `npx tsc --noEmit` : 0 erreur.

---

## [2.16.1] - 2026-08-19

### 🛠️ Corrections & Fiabilité

- **Table `t_user_presence` absente sur l'environnement Supabase dev/staging** : créée à la main en production le 17/08/2026 (module "Présence des Agents") sans geste équivalent côté dev, faute de mécanisme de migration tracé — un test vivant multi-rôles/multi-sites du module échouait silencieusement sur cet environnement (écritures de présence rejetées). Table créée sur dev ; cloisonnement site du module (commit `88d9070`) revalidé en conditions réelles, aucun impact constaté en production (table déjà saine, données réelles en place).
- **Mise en place d'un dossier `supabase/migrations/` versionné**, cause directe de l'écart ci-dessus (`supabase_schema.sql` servait jusqu'ici de document de référence statique, jamais rejoué sur aucun projet). Schéma actuel découpé en migrations baseline versionnées ; toute évolution future du schéma devra désormais passer par un nouveau fichier de migration (dev puis prod) avant d'être reportée dans `supabase_schema.sql`.
- **Filtre de site de la page "Présence des Agents" non synchronisé avec le sélecteur "CONTEXTE OPÉRATIONNEL" du Sidebar (SUPER ADMIN)** : les deux étaient indépendants, pouvant induire en erreur un admin habitué au sélecteur du Sidebar sur les autres pages. Le filtre de la page s'initialise désormais sur le site actif du Sidebar, sans écraser un choix local fait ensuite sur la page elle-même. `data-testid` ajouté sur le bouton de déconnexion au passage (fiabilise les tests automatisés, qui butaient sur une collision de texte avec une colonne du tableau).
- **`npm run build` (sans packaging) restait bloqué par le hook `.claude/hooks/block-build-release.sh` malgré `CLAUDE.md` §1 déjà assoupli pour ne l'interdire qu'à `build:*`/`release`/`make`** : seul le message d'erreur du hook avait été mis à jour, pas sa regex de détection. Corrigé pour refléter l'intention documentée — le build simple (`electron-vite build`, aucun artefact de distribution) n'est plus bloqué, seul le packaging réel le reste.
- **`tests/sync-workflow.test.ts` cassé depuis une évolution du schéma/des workers**, masqué jusqu'ici par une incompatibilité `better-sqlite3`/version Node : colonnes de table obsolètes (`id_site`/`nom_site`...), `workerData` erroné passé à `stats-worker.js`/`upload-worker.js`, et données de test incomplètes faussant le comptage `getDetailedSyncStats`. Les 4 tests passent à nouveau.
- Suppression du système d'agents legacy `.agents/` (15 anciens `SKILL.md`, config, storage), intégralement remplacé par `.claude/agents/` — 2 références obsolètes corrigées au passage.
- **Badge "Envoyer vers le Cloud (N)" de la page "Gestion des Agents" restait bloqué après un envoi automatique réussi** : la création/modification d'un agent déclenche déjà un envoi immédiat vers Supabase en arrière-plan, mais rien ne prévenait le Renderer une fois cet envoi terminé — le compteur affichait donc un agent "en attente" indéfiniment, jusqu'à un rechargement manuel de la page. Nouveau canal IPC dédié (`sync:users-synced`, distinct de `sync:updated-data` pour ne pas déclencher à tort le toast de téléchargement de cartes) : le badge se met désormais à jour tout seul dès qu'un push d'agents aboutit, quel que soit le déclencheur (immédiat, cycle périodique, ou bouton manuel).
- **Nouvelle règle transverse `CLAUDE.md` §12 « Fiabilité factuelle »** : impose à la session principale et à tous les sous-agents de ne jamais citer un fichier/fonction/handler/comportement de l'application sans l'avoir réellement vérifié dans la session (lecture, grep, exécution), de ne jamais annoncer un succès sans preuve (`tsc`, test), et d'assumer explicitement une incertitude plutôt que de la combler par une supposition présentée comme un fait — objectif : réduire au minimum le risque d'informations inventées dans les réponses et le code produits.
- **Dérivation bloquée pour un OPERATEUR_VERIFICATION malgré un rangement pourtant valide dans son propre centre** : le portail réel de ce rôle (`RechercheView.tsx`, route `/agent-verification`) pilotait l'affichage du bouton "Procéder au Retrait" avec une logique d'autorisation permissive (préfixe du rangement + bypass "centre principal"), divergente du verrou réel de délivrance (`DeliveryModal.canDeliver` + verrou serveur `delivrerCarte`), strictement basé sur `centre_id`/`site_id` — un correctif de sécurité antérieur ("P0-5") avait déjà aligné le second portail (`ADMIN_CENTRE`) sur cette règle stricte, jamais porté sur celui-ci. Un agent pouvait donc voir une carte s'afficher comme "autorisée" puis se retrouver avec les 3 boutons de la modale de vérification physique grisés sans explication, y compris pour une carte de son propre centre si le rangement induisait l'ancienne heuristique en erreur. `isAgentAuthorisedForCard` alignée sur la même comparaison stricte que le verrou réel : le badge/bouton reflète désormais fidèlement ce que la dérivation autorisera. Audit de non-régression et test terrain vivant (5/5 scénarios PASS, 4 rôles couverts, cloisonnement site/centre revérifié) réalisés avant fusion.
- **7 specs e2e committées inexécutables** : elles référençaient en dur un script de seed dans le dossier temporaire d'une session Claude Code passée, disparu du disque pour 6 d'entre elles. Scripts relocalisés sous `e2e/fixtures/seeds/` (1 récupéré tel quel, 6 reconstruits à partir de la documentation inline de chaque spec), chemins mis à jour. `tsc` à 0 erreur ; exécution complète des 7 specs pas encore reconfirmée en conditions réelles — à valider avant de s'appuyer dessus pour un GO/NO-GO.
- **`signalerAbsence()` ne vérifiait que le site de l'agent, pas son centre** : contrairement à `delivrerCarte()`/`declarerDoublon()` déjà stricts sur `centre_id`+`site_id`, un OPERATEUR_VERIFICATION/ADMIN_CENTRE pouvait en théorie signaler l'absence d'une carte d'un autre centre de son site, avec écrasement silencieux du `centre_id` de la carte par le sien. Même verrou `centre_id` désormais appliqué, dans la même transaction que l'écriture (pas de fenêtre de course possible). Libellé "Non autorisé pour votre Box" renommé en "Carte hors de votre centre" (n'évoquait plus la vraie raison du blocage depuis l'alignement ci-dessus) — assertions e2e concernées resynchronisées sur le nouveau texte. Audit de non-régression réalisé avant fusion (0 P0/P1 sur le code applicatif).

### 🚀 Nouveautés & Ergonomie

- **Deux nouveaux skills de développement** (`/prompt-builder`, `/run-tests`) pour fiabiliser le flux de travail avec les agents : le premier transforme une demande vague en prompt précis (contexte, fichiers/lignes, contraintes `CLAUDE.md` pertinentes) et propose l'agent cible de la table de routage sans jamais l'invoquer lui-même ; le second enchaîne `tsc`/Vitest/Playwright selon le mode demandé, et propose `agent-13-qa-terrain-tester` si aucune spec e2e ne couvre le scénario visé — les deux s'arrêtent toujours avant une action nécessitant validation explicite.
- **Pagination du tableau "Détail par agent"** sur la page "Présence des Agents" (10 lignes/page, navigation Précédent/Suivant) — la liste s'affichait jusqu'ici en entier sans pagination. Les widgets récapitulatifs (En ligne/Inactif/Hors ligne) continuent de compter sur l'ensemble des agents filtrés, pas seulement la page affichée.
- **Nouvel agent `agent-14-debugger`**, spécialiste du débogage réactif : point d'entrée dédié dès qu'un problème est signalé en manipulant l'application. Investigation en analyse statique (code, logs `electron-log`, base SQLite en lecture seule) pour remonter à la cause racine ; corrige directement si le périmètre est simple et non-ambigu, ou recommande précisément le bon agent spécialiste (STOP & WARN) sinon.
- **6 nouveaux skills de référence** (`deploy-checklist`, `moteur-sync-offline-first`, `rapport-p0-p1-p2`, `low-memory-patterns`, `semver-release-rules`, `modal-adaptatif-terrain`), extraits du contenu déjà présent dans 9 agents pour un chargement à la demande plutôt qu'inline à chaque invocation — plusieurs skills sont désormais partagés entre agents (ex: le format de rapport P0/P1/P2 entre `agent-9-senior-auditor` et `agent-13-qa-terrain-tester`) là où le contenu était auparavant dupliqué à l'identique. Nettoyage au passage du paragraphe "réflexe Context7" redondant avec `CLAUDE.md` §11 dans `agent-3-coder`/`agent-4-db-sync`.

### ⚠️ Points de vigilance connus

- **`SCHEMA_VERSION` inchangé (68)** : aucune migration SQLite locale ce cycle — confirmé par diff (`git diff v2.16.0..HEAD -- src/main/database/schema.ts` vide) et par `agent-12-deploy-validator` (GO) avant publication.
- **Exécution complète des 7 specs e2e relocalisées (`e2e/fixtures/seeds/`) pas encore reconfirmée en conditions réelles** (runs longs, plusieurs minutes chacun) — à valider lors d'une prochaine session avant de s'appuyer dessus pour un futur GO/NO-GO.

Validé par `agent-12-deploy-validator` (GO officiel : technique/typage, sécurité/accès, BDD/purge, auto-updater, schéma Supabase prod) et `npx tsc --noEmit` : 0 erreur.

---

## [2.16.0] - 2026-08-17

### 🚨 Sécurité

- **Cantonnement site/centre basé sur le rôle brut en base au lieu du rôle actif de session, pour les comptes multi-rôles** : plusieurs handlers (`cartes:search`, `debug:getAllAnomalies`, `hierarchy:getCentres`, `db:purge`, `db:emergency-purge`, `maintenance:clearCloudCartes`) et fonctions (`createUser`, `resetAgentPassword`) re-interrogeaient directement `t_users.role` en base pour déterminer le cantonnement, au lieu d'utiliser le rôle **actif** de la session (`getSecureCurrentUser()`, maintenu par `setActiveRole()` lors d'un changement de rôle pour un compte multi-rôles). Découvert via un signalement terrain (recherche de carte devenue introuvable après réaffectation de centre d'un agent multi-rôles) : le rôle stocké en base peut différer du rôle réellement utilisé en session, ce qui pouvait à la fois bloquer indûment un accès légitime (recherche) et, plus grave, contourner des restrictions de portée dans `createUser`/`resetAgentPassword`/les purges destructives pour un compte dont le rôle primaire stocké est plus permissif que le rôle actif choisi. Les 8 occurrences identifiées par audit dédié ont été corrigées pour dériver systématiquement le cantonnement de la session active.

### 🚀 Nouveautés & Ergonomie

- **Indicateur de synchronisation Supabase pour l'opérateur, sur "Travail du jour" (Apurement)** : même badge par carte (Synchronisé/En attente/Échec) + récapitulatif agrégé + rafraîchissement automatique déjà validé sur Vérification/Saisie, porté à l'identique sur le portail Apurement — toutes les actions d'écriture de ce portail (émargement rétroactif, déclaration de doublon) enfilent déjà systématiquement dans `t_outbox`, donc les 3 états sont tous atteignables et l'auto-refresh 30 s a le même sens que côté Vérification.
- **Récapitulatif agrégé de synchronisation sur la Vue d'ensemble Qualité** : contrairement à Vérification/Saisie/Apurement, aucune colonne fiable n'attribue une correction Qualité à un agent et une date précise, et les corrections de ce portail suivent 3 régimes de synchro différents selon l'action (automatique inconditionnel, automatique conditionnel avec abandon silencieux si la carte appartient encore à un groupe de doublons non résolu, ou 100 % manuel) — une vraie liste "mes cartes du jour" par carte n'y est donc pas fiable. À la place, un compteur agrégé site-wide ("X cartes en attente de synchro, dont Y en échec") a été ajouté sur toutes les cartes non synchronisées du site, correct quel que soit le régime de synchro de l'action d'origine, mis à jour via l'écouteur `app:data-updated` déjà utilisé par le compteur existant — aucun nouveau timer.
- **Date de naissance affichée au format JJ/MM/AAAA sur l'écran Apurement Historique** (liste de résultats et fiche du dossier sélectionné) : `date_de_naissance` est stockée en ISO (`AAAA-MM-JJ`) et s'affichait telle quelle, format peu lisible en usage terrain. Reformatée à l'affichage avec le même helper déjà utilisé côté Vérification (`SearchResults.tsx`) — aucune donnée modifiée, purement cosmétique.
- **Nouveau réglage "Envoi Automatique" des cartes vers Supabase** : jusqu'ici, l'envoi automatique des cartes vers le cloud n'avait aucun interrupteur — il tournait en continu dès que le réseau était disponible. Ajout d'une préférence par utilisateur (bascule "Envoi Automatique" sur "Mon Profil", miroir du réglage "Récupération Automatique" existant mais pour le sens envoi), activée par défaut sauf pour `ADMINISTRATEUR_SITE` (désactivée par défaut, ce rôle réalisant les imports massifs). Un bandeau non bloquant rappelle sur l'écran Importation de désactiver ce réglage avant de lancer un import (avec un bouton "Désactiver maintenant"). Le bouton "Envoyer les corrections" (Inventaire, Apurement, Qualité) affiche désormais un badge du nombre de cartes en attente, et reste dans tous les cas une porte de sortie garantie pour toute carte en attente, quel que soit l'état du réglage.
- **Nouvelle page "Présence des Agents"** (Pilotage & Monitoring, réservée `SUPER ADMIN`/`ADMINISTRATEUR_SITE`) : liste des agents `OPERATEUR_*`/`ADMIN_CENTRE` de leur périmètre, avec statut En ligne/Inactif/Hors ligne, dernière connexion/déconnexion et dernière action effectuée. Alimentée par un battement périodique (toutes les 2 min, réutilisant un timer déjà existant) écrit directement vers une nouvelle table Supabase dédiée, en écritures "fire-and-forget" hors du moteur de synchro habituel (donnée éphémère, jamais bloquante pour la connexion/déconnexion). Rôle affiché = rôle actif de la session, cohérent avec les comptes multi-rôles.

Validé par audit de non-régression et QA terrain via harnais Playwright isolé (badge, rafraîchissement, cloisonnement site) et `npx tsc --noEmit` : 0 erreur.

### 🛠️ Corrections & Fiabilité

- **Rôle `OPERATEUR_APUREMENT` ignoré par le bouton manuel "Récupérer les agents depuis le Cloud"** : la liste de rôles valides de `pullAgentsFromCloud` (`users.queries.ts`) avait été oubliée lors de l'introduction de ce rôle (v2.13.0) — un agent Apurement remonté via ce bouton spécifique était silencieusement filtré (`Rôle invalide ignoré`), alors que les autres chemins de synchro (cycle automatique, préchargement au démarrage) le géraient déjà correctement. Corrigé.
- **`ADMIN_CENTRE` ne pouvait pas créer/promouvoir un agent `OPERATEUR_APUREMENT`** : la liste `ASSIGNABLE_ROLES_BY_CREATOR` (`users.queries.ts`) avait le même oubli — `SUPER ADMIN` et `ADMINISTRATEUR_SITE` incluaient déjà ce rôle, pas `ADMIN_CENTRE`, alors qu'il s'agit d'un rôle opérationnel de centre au même titre que les autres `OPERATEUR_*` déjà assignables par ce rôle. Corrigé.
- **Case `OPERATEUR_APUREMENT` toujours absente du formulaire de création d'agent pour `ADMIN_CENTRE`** : le correctif backend ci-dessus n'avait pas d'effet visible côté terrain — `AgentsPage.tsx` excluait encore explicitement ce rôle de la liste proposée à un créateur `ADMIN_CENTRE`, alors que le serveur l'accepte désormais. Retiré de l'exclusion, sans toucher aux autres branches (`SUPER ADMIN`, `ADMINISTRATEUR_SITE`) qui géraient déjà correctement ce rôle.
- **Timeout systématique de la synchronisation descendante des cartes sur les sites à fort volume (constaté site 4, ~40 700 cartes)** : le pull chunké (`runDownstreamChunk`/`runLogsDownstreamChunk`, `downstream.ts`) utilisait un filtre PostgREST `.or(updated_at.gt.X, and(updated_at.eq.X, sync_id.gt.Y))` pour sa pagination par curseur — une construction que Postgres ne peut pas toujours résoudre par un simple parcours d'index trié ; selon le volume restant, le planificateur pouvait retomber sur un plan `BitmapOr` + tri complet, dépassant le `statement_timeout` du serveur et bloquant silencieusement la synchro du site concerné. Remplacé par deux fonctions RPC Postgres (`fn_downstream_cartes_chunk`, `fn_downstream_logs_chunk`) portant une vraie comparaison de tuple `(colonne_date, sync_id) > (watermark, dernier_sync_id)`, associées à deux nouveaux index composites (`idx_cartes_site_updated_syncid`, `idx_logs_site_date_syncid`) garantissant un unique Index Scan trié quel que soit le volume à parcourir.
- **Recherche Apurement "Nom & Prénoms" + "Date de Naissance" ne retrouvait jamais la carte** : `searchCombinedInventaire` (`cartes.queries.ts`, écran OPERATEUR_APUREMENT et identification guidée Qualité) comparait la date saisie au format libre `JJ/MM/AAAA` directement contre `date_de_naissance`, stockée au format ISO `AAAA-MM-JJ` — la comparaison exacte échouait donc systématiquement dès que ce champ optionnel était renseigné, quel que soit le nom. Normalisation ajoutée via l'utilitaire partagé `normalizeDate` déjà utilisé ailleurs dans le projet pour cette même conversion.
- **Même bug de date sur l'écran "Recherche FTS5"** : `searchCartesFTS` (`cartes.queries.ts`) souffrait du même défaut de normalisation sur son filtre `date_de_naissance`, découvert par l'audit de non-régression du correctif ci-dessus — corrigé avec le même utilitaire `normalizeDate`.

Validé par audit de non-régression (`agent-9-senior-auditor`, verdict GO sur les 2 premiers correctifs, et audit dédié ayant révélé le second bug de date), diagnostic et correctif RPC produits par `agent-4-db-sync`, correctifs recherche produits par `agent-3-coder`, et `npx tsc --noEmit` : 0 erreur.

### ⚠️ Points de vigilance connus

- **`SCHEMA_VERSION` inchangé (68)** : aucune migration SQLite additive ce cycle — les évolutions de synchro (RPC Postgres, index composites) sont côté Supabase, hors du schéma local. Confirmé par `agent-12-deploy-validator` puis `agent-11-release-manager` avant publication.
- **Ligne corrompue non bloquante détectée dans `.env`** lors de l'audit GO/NO-GO du 17/08/2026 (`agent-12-deploy-validator`) — sans impact fonctionnel constaté sur ce cycle, à corriger hors de ce chantier.

---

## [2.15.0] - 2026-08-17

### 🚨 Sécurité (Critique)

- **Recherche cloud d'urgence (`searchCloudEmergency`) sans contrôle de rôle ni cloisonnement centre** : ce handler, déclenché en repli quand la recherche locale ne trouve rien, n'imposait aucune vérification de rôle (contrairement aux handlers voisins) et ne recadrait pas le rôle ADMIN_CENTRE sur son propre centre — un ADMIN_CENTRE pouvait ainsi obtenir téléphone et n° CMU en clair de bénéficiaires d'un autre centre du même site. Corrigé : contrôle de rôle ajouté (SUPER ADMIN, ADMINISTRATEUR_SITE, ADMIN_CENTRE, OPERATEUR_VERIFICATION) et filtre centre appliqué pour ADMIN_CENTRE, basé sur la session serveur.
- **Modification de date de naissance (`updateDate`) sans aucune vérification** : ce handler d'écriture ne vérifiait ni la session, ni le rôle, ni le site de la fiche ciblée — une donnée d'identité sensible pouvait être modifiée sans contrôle. Corrigé : contrôle de rôle (OPERATEUR_APUREMENT, OPERATEUR_INVENTAIRE, ADMINISTRATEUR_SITE, SUPER ADMIN) et vérification que la fiche appartient au site de l'utilisateur avant toute écriture.
- **11 handlers du portail Qualité (doublons, données manquantes, dates invalides, recherche universelle) sans contrôle de rôle** : le cloisonnement par site était correct mais n'importe quel rôle authentifié pouvait, via un appel IPC direct, accéder à ces listings de cartes. Contrôle de rôle ajouté (SUPER ADMIN, ADMINISTRATEUR_SITE, OPERATEUR_QUALITE) sur les 11 handlers concernés.
- **`cartes:searchQuickLogistique` (portail Logistique) sans contrôle de rôle** : même défaut, corrigé (SUPER ADMIN, ADMINISTRATEUR_SITE, OPERATEUR_INVENTAIRE, OPERATEUR_LOGISTIQUE).
- **Identité utilisateur falsifiable sur 5 handlers d'écriture/lecture sensibles** : `cartes:create`, `cartes:countDrafts`/`publishDrafts`, `cartes:signalerAbsence`, `cartes:archiveSignalement`/`getArchivedSignalements` dérivaient l'identité (rôle, site, login) d'un objet fourni par l'interface plutôt que de la session serveur — falsifiable via un appel direct, permettant par exemple de forger un rôle SUPER ADMIN pour contourner le cloisonnement site, ou d'agir sous l'identité d'un autre agent. Identité et site désormais dérivés exclusivement de la session serveur non falsifiable sur les 5 handlers. `cartes:getRangements` recevait aussi un site_id non vérifié (fuite de nomenclature inter-sites) — corrigé.
- **`cartes:getPage` (listing cartes/brouillons, 3 écrans) sans contrôle de rôle** : même défaut que les lots précédents, corrigé (SUPER ADMIN, ADMINISTRATEUR_SITE, ADMIN_CENTRE, OPERATEUR_SAISIE), sans toucher au cloisonnement site/centre et au scoping des brouillons déjà en place.
- **`cartes:search` sans contrôle de rôle, et route `/search` totalement non protégée** : contrairement à toutes les autres routes de l'application, `/search` n'avait aucune restriction de rôle. Handler et route désormais alignés (SUPER ADMIN, ADMINISTRATEUR_SITE, ADMIN_CENTRE, OPERATEUR_VERIFICATION), cohérent avec le lien "Recherche Rapide" du menu latéral déjà réservé à OPERATEUR_VERIFICATION.
- **Session déjà ouverte non rafraîchie après création/modification d'un compte** : quand un administrateur créait ou modifiait un compte OPERATEUR/ADMIN_CENTRE puis synchronisait vers le Cloud, un poste déjà connecté sur un autre ordinateur ne voyait la mise à jour (nouveau compte, rôle ajouté ou retiré) qu'après un cycle passif de ~2h ou une fermeture/réouverture complète de l'application. Corrigé de bout en bout : un cycle de synchronisation dédié aux comptes/rôles (3 minutes, toujours actif) rapproche rapidement la base locale de l'état Cloud ; la session serveur en mémoire se recalcule automatiquement après chaque cycle réussi ; et l'interface déjà ouverte est désormais notifiée en temps réel (déconnexion automatique si le compte est désactivé ou le rôle actif retiré, mise à jour silencieuse de la liste des rôles disponibles si un rôle est ajouté).
- **Fenêtre de session non fermée en cas de rôle retiré, et comptes désactivés jamais détectés (durcissement du correctif ci-dessus)** : sur un poste dont la fenêtre restait minimisée ou figée, le cantonnement site/centre pouvait continuer à s'appliquer sur la base de l'ancien rôle sans limite de durée ; le cas d'un compte totalement désactivé n'était en réalité jamais détecté. Corrigé : la session est désormais coupée immédiatement côté serveur dès la détection, sans dépendre de l'interface ; une vérification ciblée et légère du statut du compte comble l'angle mort de la synchronisation pour les comptes désactivés ; le message affiché à la déconnexion distingue maintenant rôle retiré, compte désactivé, et conflit de connexion sur un autre poste.

*Ce chantier de durcissement RBAC (recherche, listings, écritures sensibles) est désormais complet sur la famille de handlers `cartes:*` identifiée par l'audit initial. Un pattern similaire (identité fournie par le renderer) a été repéré sans audit approfondi sur les familles `sync:*`/`database:*`/`cmu:*` — à traiter dans un chantier séparé si souhaité.*

### 🚀 Nouveautés & Ergonomie

- **Journal d'Audit Système visible entre postes d'un même site** : les actions CRUD métier significatives (délivrance et transfert de carte, création/modification/suppression d'utilisateur) sont désormais répliquées cross-poste via la table `t_logs` (déjà cloisonnée par `site_id`/`centre_id`), avec un pull dédié câblé sur le cycle de synchro automatique (2 h) et sur "Récupérer les cartes". Les connexions, déconnexions, consultations et exports restent volontairement en trace locale uniquement (postes terrain 8 Go). RBAC déjà en place conservé à l'identique ; la purge d'un log reste locale au poste qui l'exécute et est désactivée sur les entrées provenant d'un autre poste.
- **Journal d'Audit Système enfin lisible par un admin non-technique** : les ~90 types d'action sont désormais traduits en libellés français avec badge coloré cohérent, et les détails s'affichent en phrase naturelle (ex. "Carte n°123 délivrée à Jean Kouassi (pièce n°CI0012345) par l'agent admin_abobo.") avec repli clé/valeur traduit pour les cas non couverts — plus aucun JSON brut à l'écran. La colonne "Opérateur" affiche désormais le nom et le prénom de l'agent (avec son centre).
- **Déclaration manuelle de carte "Doublon" (Opérateur Vérification et Opérateur Apurement)** : quand un requérant affirme détenir déjà sa carte (faite dans une autre ville), ou qu'une carte est identifiée doublon dans le cahier d'émargement rétroactif (Apurement), l'opérateur concerné peut désormais la déclarer explicitement en doublon (motif obligatoire, auteur et date tracés). Une carte ainsi déclarée est bloquée en délivrance sur les deux circuits existants — délivrance classique et émargement rétroactif — avec un bandeau explicite à la recherche, et un avertissement précoce dès la sélection de la carte côté cahier d'apurement. La déclaration reste réversible mais uniquement par un rôle superviseur (SUPER ADMIN, ADMINISTRATEUR_SITE, ADMIN_CENTRE), jamais par l'opérateur qui l'a posée (motif d'annulation obligatoire, historique jamais effacé). Validé par un test fonctionnel vivant dédié (10 scénarios) — 0 anomalie bloquante.
- **Synchronisation cross-poste des 7 colonnes de traçabilité doublon** : les mappings montant/descendant (`payload-mapper.ts`, `upstream.ts`, `upload-worker.js`, `download-worker.js`) propagent désormais ces colonnes vers/depuis Supabase sur les deux sens de synchro.
- **Dashboard de synchronisation — visibilité des entrées `t_outbox` en échec définitif** : un badge d'alerte (rouge, affiché uniquement si > 0) affiche désormais le compteur d'entrées passées en `ERROR` après épuisement des tentatives, à côté du nombre d'opérations en attente.
- **Pilotage des Activités de Terrain — 3 évolutions de l'onglet supervision** : l'onglet "Contrôles & Délivrances" compte désormais aussi les délivrances OPERATEUR_VERIFICATION ; le bouton "Actualiser" déclenche une récupération cloud avant de recharger les indicateurs, avec un indicateur "Dernière synchro : il y a X min" ; nouvel onglet "Mon équipe" dans le portail ADMIN_CENTRE (lecture seule de l'activité du jour des agents de son centre).
- **Indicateur de synchronisation Supabase pour l'opérateur, sur "Travail du jour" (Vérification et Saisie)** : un badge par carte (Synchronisé / En attente / Échec côté Vérification) et un récapitulatif agrégé, avec rafraîchissement automatique côté Vérification (30 s). Côté Saisie (workflow 100 % manuel), le libellé ("À synchroniser (admin)") reflète la réalité du circuit sans polling dédié. Validé par audit de non-régression (`agent-9-senior-auditor`) et QA terrain via harnais Playwright isolé.

### 🛠️ Corrections & Sécurité

- **Bouton de synchro restant inactif après une action métier, sur 3 portails** (OPERATEUR_VERIFICATION, OPERATEUR_QUALITE, ADMIN_CENTRE) : le compteur pilotant l'état actif/inactif du bouton n'était jamais recalculé après une délivrance/correction — corrigé sur les 3 portails. Validé par un test e2e dédié.
- **Recherche de carte introuvable en apurement alors que trouvée en vérification, sur le même site** : la recherche apurement utilise désormais le même index FTS5 que la vérification (au lieu d'une correspondance texte stricte), avec tri alphabétique conservé.
- **Accès refusé sur "Identification Guidée" pour OPERATEUR_QUALITE** : ce rôle appelait la même recherche que l'apurement mais n'était pas autorisé côté handler — corrigé.
- **Compteur "ACTIONS DU JOUR" (Contrôles & Délivrances / Mon équipe) comptant toute action journalière** au lieu du seul contrôle qualité/délivrance : seules `CARTE_DELIVREE` et `CMU_MODIFICATION` sont désormais comptées.
- **`database is locked` (SQLITE_BUSY) sur le DownloadWorker pendant un pull de cartes**, provoqué par une collision avec le cycle comptes/rôles (3 min) : le pull manuel pose désormais le même verrou que le cycle automatique de 2h, et le cycle comptes/rôles attend le tick suivant si un downstream est en cours. Un chunk en échec transitoire est désormais retenté automatiquement (2 tentatives, léger backoff).
- **`t_outbox` : entrées en échec définitif (`ERROR`) jamais retentées automatiquement** : retry automatique avec backoff progressif (doublement par tentative, plafonné à 24h) ajouté au cycle périodique et au retour réseau, sans jamais réinitialiser le compteur de tentatives.
- **Retry automatique `t_outbox` (ci-dessus) : les entrées repromues en `PENDING` ne recevaient en réalité jamais de nouvelle tentative réseau** : le garde-fou de seuil de tentatives ne s'applique désormais qu'au chemin rapide/immédiat ; sur le cycle périodique, l'entrée obtient toujours une vraie tentative réseau.
- **4 écritures `t_cartes` ne propageaient jamais leur modification vers Supabase** : `updateApurementHistorique`, `reactiverCarte`, `transfererCarte` et `updateCarteRangementAndStatusRapid` enfilent désormais systématiquement l'écriture vers Supabase après succès local, sur le même modèle que `delivrerCarte`/`signalerAbsence`.
- **6 payloads `t_users` partiels risquant un rejet ou une écriture incomplète côté Supabase** (`resetSiteAdminPassword`, `resetAgentPassword`, `deleteUser`, `deleteSite`/`deleteCentre`, `updateSelfProfile`) : `login`, `password_hash` et `role` sont désormais systématiquement inclus, sans jamais faire de `SELECT *` sur `t_users`.
- **Cartes issues d'un import massif jamais suivies par le circuit de synchro standard** : chaque carte importée est désormais enfilée dans `t_outbox` (même transaction que la fusion du chunk), suivant le même circuit que toute autre écriture de carte ; "Forcer la synchronisation" exclut les cartes déjà en attente pour éviter un double-envoi. Validé par audit de non-régression et QA terrain (import réel, vérification `t_outbox`, non-double-envoi).

### 🧱 Base de Données

- **Migrations `SCHEMA_VERSION` 66 → 68** (additives, aucune perte de données) : `migrateV67` ajoute 7 colonnes de traçabilité doublon sur `t_cartes` (`doublon_declare_par`, `doublon_declare_le`, `doublon_motif`, `statut_avant_doublon`, `doublon_annule_par`, `doublon_annule_le`, `doublon_motif_annulation`) ; `migrateV68` ajoute `last_attempt_at` sur `t_outbox`. Nouveaux handlers IPC `cartes:declarerDoublon` / `cartes:annulerDoublon` avec RBAC serveur strict.

### ⚠️ Points de vigilance connus

- **Schéma Supabase (production) — vérifié conforme avant build** : les 7 colonnes de traçabilité doublon ont été créées sur `public.t_cartes` en production et vérifiées présentes (audit `agent-12-deploy-validator` du 2026-08-17, lecture directe des 7 colonnes). Aucun mécanisme de migration Supabase versionné n'existe encore dans ce dépôt — toute évolution future de schéma nécessitera là aussi une vérification manuelle équivalente avant diffusion.
- Pattern d'identité fournie par le renderer (plutôt que dérivée de la session serveur) repéré sans audit approfondi sur les familles `sync:*`/`database:*`/`cmu:*` — à traiter dans un chantier séparé si souhaité.

---

## [2.14.0] - 2026-08-13

### 🚨 Sécurité (Critique)

- **7 fuites P0 de cloisonnement centre sur le portail ADMIN_CENTRE (jusque-là jamais audité)** : un ADMIN_CENTRE pouvait consulter les données d'autres centres — y compris des informations personnelles (téléphone, numéro CMU) — via une recherche 100% normale, sans forgeage d'appel IPC. Corrigé sur les 7 points d'entrée concernés. Corrige au passage un bug de suppression de log qui ciblait la mauvaise table.

### 🚀 Nouveautés & Ergonomie

- **Portail ADMIN_CENTRE : nouvel onglet "Escalades Résolues"** : quand un ADMIN_CENTRE escalade un signalement d'absence au site, il peut désormais suivre ce qu'il en advient au lieu de perdre toute visibilité après l'escalade. Corrige au passage un bug où une carte déclarée définitivement perdue restait invisible pour l'opérateur d'origine.

### 🛠️ Corrections & Sécurité

- **Cycle signalement/escalade/résolution d'absence de carte ne se propageant en réalité jamais correctement entre plusieurs postes physiques distincts (chantier le plus important de ce cycle)** : plusieurs colonnes manquantes sur le schéma Supabase (production ET test) et trois couches de code (mappers d'envoi ET de réception) omettaient silencieusement des champs métier clés (`escalade_niveau`, `has_invalid_date`, `note_signalement_absence`, `contact_retirant`, `relation_retirant`, champs de résolution). Corrigé et validé de bout en bout entre deux vraies instances Electron via un vrai projet Supabase.
- **Compteur "Télécharger N cartes depuis le Cloud" ne redescendant jamais à 0 après un téléchargement complet :** confusion entre le curseur de sécurité anti-décalage d'horloge et le repère d'affichage. Corrigé, avec rafraîchissement automatique léger toutes les 3 minutes pour refléter les nouvelles cartes ajoutées par un autre poste.

### ⚡ Performances & Optimisations

- **Bouton "Purger les cartes locales de ce PC" figeant l'application ~30 secondes** sur un volume réel (218k+ cartes) : ramené à quelques centaines de ms pour l'essentiel de l'opération (découpage par lots au lieu d'une transaction massive).

### ⚠️ Points de vigilance connus

- Ce cycle s'appuie sur une intervention manuelle déjà effectuée par l'utilisateur sur le schéma Supabase de **PRODUCTION** (ajout des colonnes `escalade_niveau`, `has_invalid_date`, `note_signalement_absence` à `t_cartes` via `ALTER TABLE`) — prérequis déjà satisfait avant ce cycle de développement, aucune action supplémentaire requise.

---

## [2.13.1] - 2026-08-11

### 🛠️ Corrections & Sécurité

- **Migrations SQLite non fiables en cas de données orphelines, avec faux positif "à jour" (incident production réel, 2 postes de terrain) :** `migrateV64` (élargissement du rôle OPERATEUR_APUREMENT) échouait sur des lignes `t_users` orphelines (`site_id`/`centre_id`/`poste_id` pointant vers un site/centre/poste déjà supprimé), déclenchant le filet de secours "reconstruction d'urgence" — lequel rejouait une séquence de migrations tronquée puis tamponnait `user_version` sur la cible complète **avant** d'avoir réellement terminé la reconstruction. Conséquence sur les postes touchés : schéma durablement incomplet (perte des index de performance V60-V62, retour du bug de lenteur du tableau de bord déjà corrigé en v2.11.0) tout en se déclarant faussement "à jour", empêchant toute réparation automatique future.
  - `migrateV64` neutralise désormais elle-même (mise à `NULL`, journalisée) les lignes orphelines avant la vérification des clés étrangères, au lieu d'échouer dessus.
  - Le filet de secours "reconstruction d'urgence" rejoue désormais dynamiquement la vraie séquence de migrations et ne tamponne `user_version` qu'après son succès réel.
  - Nouvelle migration **`migrateV66_structuralIntegrityNet`** (`SCHEMA_VERSION` 65 → 66), appelée inconditionnellement à chaque démarrage : vérifie l'état structurel réel de la base (jamais `user_version` seul) et répare individuellement ce qui manque — permet aux postes déjà touchés par l'incident de s'auto-réparer à la prochaine mise à jour, sans intervention manuelle poste par poste.
- **`deleteSite()` / `deleteCentre()` (Gestion des sites/centres) laissaient des comptes utilisateurs orphelins :** `deleteSite()` excluait déjà les comptes SUPER ADMIN du `DELETE` mais ne les nettoyait jamais ; `deleteCentre()` ne touchait `t_users` dans aucun cas. Les deux neutralisent désormais les comptes restants (au lieu de les laisser pointer dans le vide) ; `deleteCentre()` est aussi rendue transactionnelle pour la première fois.

### 🧪 Infrastructure de Test

- Couverture e2e dédiée (agent-13 QA terrain, verdict GO, 0 P0/P1) : poste sain sans régression, simulation exacte de l'état réel du poste de production affecté (réparation automatique confirmée sans reconstruction d'urgence), orphelins injectés (neutralisation confirmée avant le `foreign_key_check`), et `deleteSite`/`deleteCentre` via l'UI réelle.

---

## [2.13.0] - 2026-08-11

### 🚀 Nouveautés & Ergonomie

- **Nouveau rôle OPERATEUR_APUREMENT avec portail dédié (`/apurement`)** : réutilise le composant d'apurement existant avec sa propre barre de synchro cloud ; l'onglet APUREMENT reste également disponible dans Inventaire & Logistique pour les rôles existants (aucun retrait). Routage, redirection post-connexion, écran de sélection de rôle, navigation et compteurs cloud/dirty mis à jour en conséquence.
- **Portail Apurement :** nouvel onglet "Vue d'ensemble" avec 4 KPI (Aujourd'hui/Semaine/Mois/Année) et une liste paginée du travail du jour, aux côtés de l'onglet existant "Travail d'apurement".
- **Alerte de décharge en doublon (Apurement / Inventaire & Logistique)** : une modale avertit désormais l'agent avant d'écraser l'émargement d'une carte déjà déchargée (statut DELIVRE), en affichant la date, l'agent et le retirant déjà enregistrés.
- **Portails Vérification et Saisie :** ajout d'un onglet "Travail du jour" paginé, cohérent avec le nouvel onglet Apurement.
- **Inventaire & Logistique :** ajoute le badge "Cartes disponibles en local", le bouton Actualiser, "Récupérer les cartes depuis le Cloud" et "Envoyer les corrections", au même niveau que le Portail Qualité (jusque-là inopérants pour OPERATEUR_INVENTAIRE/OPERATEUR_LOGISTIQUE).
- **Mon Profil :** l'ADMINISTRATEUR_SITE peut désormais modifier son propre login (vérification d'unicité, rejet si collision).
- **Mise à jour automatique — bandeau persistant :** remplace l'ancien toast de mise à jour (qui disparaissait seul après 10 s sans qu'aucune installation ne soit visiblement déclenchée) par un bandeau non bloquant qui n'disparaît que sur clic explicite, expliquant que l'installation se déclenche à la fermeture de l'application.
- **Mise à jour automatique — installation visible avec relance automatique :** remplace le déclenchement implicite silencieux d'electron-updater par un déclenchement explicite, en aval de la vérification "synchronisation/import en cours" qui protège déjà la fermeture normale de l'application. L'installeur NSIS passe en mode `oneClick` avec relance automatique et un script personnalisé (`build/installer.nsh`) qui grise le bouton de fermeture pendant la copie des fichiers ; un marqueur de version (`pending-update.json`) permet de détecter au démarrage suivant une mise à jour qui ne se serait pas correctement appliquée.

### 🛠️ Corrections & Sécurité

- **Gel derrière "Chargement sécurisé en cours..." sur 9 pages** (Cartes, Recherche, Profil, Tableau des cartes, Agents, Export, File d'attente Admin, Maintenance, Journaux) : ces pages ne levaient jamais le flag de chargement initial, atteintes en premier après connexion elles gelaient l'interface indéfiniment. Ajout d'un filet de sécurité global (timeout 10 s) qui force la levée du flag si aucune page ne l'a fait.
- **Portail Retraits :** le flag de chargement sécurisé n'était jamais levé sur cache froid (seul un effet de bord fortuit d'une autre page le faisait auparavant).
- **Durcissement des statistiques Vérification/Apurement/Saisie :** les handlers `stats:getVerification`, `stats:getCardsToday` et les endpoints associés ne vérifiaient pas l'identité de l'appelant, permettant de consulter les statistiques d'un autre agent en forgeant l'appel IPC (identité et site désormais toujours dérivés de la session serveur pour tout rôle non-SUPER ADMIN).
- **Durcissement `auth:updateSelfProfile` :** l'identité ciblée est désormais dérivée de la session serveur et non plus d'un identifiant client falsifiable.
- **Faille préexistante sur `cartes:searchCombinedInventaire` :** contrôle de rôle jusque-là totalement absent, ajouté.

### 🧱 Base de Données

- **Migrations `SCHEMA_VERSION` 62 → 65** (`migrateV63`, `migrateV64`, `migrateV65`) : ajout de la colonne `relation_retirant` à `t_cartes` ; élargissement des contraintes `CHECK(role)` de `t_users`/`t_user_roles` pour le nouveau rôle OPERATEUR_APUREMENT (pattern sécurisé avec backup physique, transaction exclusive et vérification d'intégrité, corrige au passage un bug de contrainte FK réel sur `t_user_roles`) ; migration des clés `t_config` `auto_downstream_<login>` vers `auto_downstream_<id_user>` (clés stables qui survivent désormais à un renommage de login). Migrations additives, aucune perte de données.

### 🧪 Infrastructure de Test

- Couverture e2e additionnelle (agent-13 QA terrain) : barre de synchro cloud Inventaire, nouveau rôle/portail OPERATEUR_APUREMENT (17 scénarios), gel de chargement sur 9 pages + filet de sécurité global, cache froid Retraits, modification du login ADMINISTRATEUR_SITE et migration v65 (13 scénarios), Vue d'ensemble Apurement (17 scénarios), bandeau de mise à jour persistant (10 scénarios), marqueur de mise à jour au démarrage.

### ⚠️ Points de vigilance connus

- Le script NSIS personnalisé (`build/installer.nsh`) et le mode `oneClick` de l'installeur n'avaient encore jamais été vérifiés par une compilation réelle avant cette release — validés lors du build de packaging de cette version.

---

## [2.12.0] - 2026-08-10

### 🚨 Sécurité (Critique)

- **Fuite de données inter-sites sur le Monitoring Synchronisation :** le tableau des anomalies (`t_logs`) de la page `/sync/status` n'appliquait aucun filtrage `site_id` côté serveur — un ADMINISTRATEUR_SITE pouvait consulter les logs de synchronisation d'un autre site (le SUPER ADMIN conserve légitimement sa vue globale). Corrigé.
- **Fuite intra-site sur le Portail de Saisie :** un opérateur de saisie pouvait, via un appel IPC forgé, consulter les brouillons d'un autre agent du même site — le handler `cartes:getPage` ne réimposait pas l'identité (`created_by`) de l'agent connecté. Le serveur réimpose désormais systématiquement l'identité réelle de la session.

### 🛠️ Corrections & Sécurité

- **Risque de corruption SQLite en production (`SQLITE_CORRUPT_VTAB`), Centre de Migration :** un enchaînement Réparation d'urgence + Purge pouvait provoquer une corruption transitoire de la base, causée par un `VACUUM` fire-and-forget non synchronisé combiné à une reconstruction complète de l'index FTS5 pendant la réparation d'urgence. Corrigé par un `VACUUM` synchrone/attendu et une purge FTS5 incrémentale (au lieu d'un `DROP`/`CREATE` de la table virtuelle) ; effet de bord corrigé au passage, l'ancien code effaçait aussi l'index de recherche des **autres sites** lors d'une réparation d'urgence.
- **Risque métier — perte silencieuse du statut "Délivrée" (Portail de Saisie) :** une correction mineure (ex. rangement) sur une carte déjà délivrée mais pas encore synchronisée la faisait repasser silencieusement au statut "En Stock" — risque de double-délivrance et d'incohérence d'inventaire physique. Corrigé : le statut d'une carte n'est plus jamais écrasé lors d'une simple correction de champ.
- **Corbeille de suppression de ligne inopérante à l'aperçu d'import (Centre de Migration) :** l'exclusion d'une ligne à l'aperçu n'était qu'un filtre d'affichage — la ligne était tout de même importée. L'exclusion est désormais effective jusqu'au Worker d'import.
- **Brouillon sans date de naissance impossible à sauvegarder (Portail de Saisie) :** le serveur validait la date de naissance même en mode brouillon, alors que l'interface promet explicitement que les informations manquantes sont tolérées à ce stade. Corrigé ; en contrepartie, un brouillon à date invalide ou manquante ne peut désormais plus être promu en "En Stock" sans être revalidé — il reste en brouillon et l'agent est averti du nombre de brouillons ignorés lors de la promotion en masse.
- **Page "Mes Brouillons" bloquée indéfiniment sur "Chargement en cours..." (Portail de Saisie) :** cause structurelle — le site actif de l'agent n'était jamais résolu correctement pour le rôle OPERATEUR_SAISIE. Corrigé.
- **Écran de Monitoring Synchronisation pouvant rester figé indéfiniment** derrière l'overlay de chargement global si un SUPER ADMIN y naviguait avant la fin du chargement initial du Dashboard — corrigé.
- **Filtres Agent et Date du "Pilotage des Activités de Terrain" sans aucun effet** (seul le filtre Centre fonctionnait) : les handlers IPC correspondants ignoraient silencieusement ces paramètres pourtant transmis par l'interface — corrigé.
- **Logs WARN/WARNING/LIMIT jamais affichés** dans le tableau du Monitoring Synchronisation (filtre SQL trop restrictif) — corrigé.
- **Message trompeur "Synchronisation terminée avec des avertissements"** affiché même quand la synchronisation n'avait jamais démarré (cas hors-ligne) — affiche désormais le véritable message d'échec.
- **Détection des "doublons probables" à l'import structurellement inopérante** (ordre d'exécution erroné) — corrigée.
- **Compteur de cartes locales du Centre de Migration non filtré par site** (activait/désactivait à tort le bouton de purge) — corrigé.
- **Texte de la modale de réparation d'urgence incomplet :** ne mentionnait pas la suppression des cartes locales qu'elle effectue réellement — texte rendu honnête.
- **Alias d'en-tête CSV "N° SECU" (sans accent) manquant** à l'import, colonne silencieusement vide — ajouté. Libellé "Rejetées/Erreurs" ambigu clarifié en "Anomalies Signalées".
- **Message de doublon strict affiché de façon générique** au lieu du message spécifique (Portail de Saisie) — corrigé.
- **Bouton "Télécharger depuis le Cloud" non désactivé hors-ligne** sur le Portail de Saisie, incohérence avec les autres portails déjà corrigés — corrigé.
- **Toasts de rafraîchissement pouvant s'empiler** sur clics rapprochés (Monitoring Synchronisation) — corrigé.

### 🧹 Nettoyage

- **Retrait de la fonctionnalité "Auditer les Dates Invalides"** du Tableau de bord (bouton, handler IPC backend, exposition preload) — retrait demandé explicitement, fonctionnalité totalement supprimée sans remplacement.
- **Retrait d'un bloc de code mort ("Synchronisation Cloud — Centre")** et de 9 branches conditionnelles associées au rôle ADMIN_CENTRE sur le Tableau de bord, confirmé structurellement inatteignable sur cette page par analyse de l'historique git (ce rôle a toujours eu son propre portail dédié).

---

## [2.11.1] - 2026-08-04

### 🛠️ Corrections & Sécurité

- **Rôle actif non synchronisé avec le serveur pour les comptes multi-rôles :** le choix d'un rôle sur l'écran de sélection (compte cumulant plusieurs rôles, ex. `ADMIN_CENTRE` + `OPERATEUR_VERIFICATION`) ne mettait à jour que l'affichage côté client — le serveur continuait d'appliquer les règles de cantonnement du rôle de connexion pour toute la session. Effet concret : un agent basculé en Vérification alors que son rôle de connexion était `ADMIN_CENTRE` voyait ses statistiques (dont le total "Cartes disponibles en local"), listes d'agents, journaux d'audit et tirages d'agents bridés à tort au périmètre de son seul centre au lieu du site entier. Corrigé par un nouveau canal serveur qui revalide le rôle demandé par rapport aux rôles réellement attribués au compte avant de synchroniser la session — sans risque de fuite inter-site, le site et le centre restant toujours attachés au compte, jamais au rôle choisi.

## [2.11.0] - 2026-08-04

### 🛠️ Corrections & Sécurité

- **Écran "Base de données locale vide" affiché à tort sur le portail Vérification :** le calcul se basait par erreur sur le stock du CENTRE de l'agent au lieu du SITE, bloquant la recherche pour un agent d'un centre à faible/0 stock local alors que le site contenait bien des cartes. Corrigé pour rester cohérent avec la recherche elle-même (jamais filtrée par centre, seule la délivrance l'est).
- **Bouton "Actualiser" pouvant afficher des KPI périmés :** le cache serveur (TTL 15s) sur le calcul des indicateurs du tableau de bord ne distinguait pas un rafraîchissement automatique en arrière-plan d'un clic explicite — un clic dans les 15 secondes suivant le dernier calcul pouvait afficher d'anciennes valeurs sans le signaler. Un clic explicite sur "Actualiser" contourne désormais systématiquement ce cache (également appliqué au rafraîchissement post-pull cloud réussi) ; les rafraîchissements automatiques/silencieux continuent d'en bénéficier normalement.

### 🚀 Nouveautés & Ergonomie

- **Portail Vérification :** ajout d'un second indicateur "Les cartes de ce centre" à côté du total du site existant, pour distinguer d'un coup d'œil ce qui est disponible pour la recherche (le site) de ce qui est physiquement délivrable depuis son propre centre.
- **Bouton "Actualiser" ajouté sur 6 interfaces qui n'en disposaient pas :** portail Vérification, tableau de bord Opérateur Saisie, vue globale SUPER ADMIN, Journaux, portail Qualité, portail Saisie.

### ⚡ Performances & Optimisations

- **Chargement initial du tableau de bord très lent sur les sites à fort volume** (~400 000 cartes et plus), corrigé en deux temps :
  - Nouvel index composite `idx_cartes_created_by_created_at` (`migrateV61`, `SCHEMA_VERSION` 60 → 61) : jusqu'à 7 secondes ramenées à 1-2 millisecondes sur la requête statistique concernée.
  - Nouvel index composite `idx_cartes_site_centre_statut` (`migrateV62`, `SCHEMA_VERSION` 61 → 62) : la sous-requête de répartition des cartes par centre dans le calcul des KPI globaux (étape "Extraction des KPI globaux") passe d'environ 5,5 secondes à environ 0,7 seconde sur le même volume.
  - Les deux migrations sont additives (aucune donnée modifiée), validées sur le cycle complet nouvelle installation et mise à niveau depuis une base existante (v60/v61 → v62, aucune perte de données), avec résultats de `getStats()` identiques avant/après.
  - Parallélisation mineure de deux requêtes indépendantes dans `useDashboardStats.ts`.

### 🧱 Base de Données

- **Migrations `SCHEMA_VERSION` 60 → 62** (`migrateV61`, `migrateV62`) : deux migrations additives dédiées à la performance du tableau de bord (voir détail dans la section Performances ci-dessus). Aucune perte ni altération de données existantes.

### 🧪 Infrastructure de Test

- Couverture e2e additionnelle : reproduction et validation du filtre centre/site sur la recherche Vérification, cycle de migration v60/v61→v62 avec vérification d'intégrité et de conservation des données, reproduction du cache KPI périmé sur "Actualiser", et validation des 6 nouveaux boutons "Actualiser".

---

## [2.10.0] - 2026-08-03

### 🚨 Sécurité (Critique)

- **Cloisonnement site sur la gestion de la hiérarchie (sites/centres) :** les opérations de consultation, modification et suppression de sites/centres sont désormais strictement limitées au périmètre de l'utilisateur connecté (le SUPER ADMIN conserve l'accès multi-site) — empêchait auparavant un Administrateur de Site d'agir sur un site qui n'était pas le sien, y compris en suppression en cascade.
- **Fermeture d'un accès de secours détourné :** le mécanisme de secours administrateur (purge d'urgence, import de base) dérive désormais systématiquement l'identité de la session serveur réelle plutôt que d'un identifiant transmis par le client — le véritable mot de passe d'urgence reste fonctionnel et intact.
- **Export/Import de base de données protégés :** l'export complet de la base est désormais réservé aux rôles habilités ; l'import — y compris depuis l'écran de connexion, avant authentification — exige désormais la saisie du mot de passe SUPER ADMIN réel.
- **12 handlers IPC supplémentaires recadrés sur le site réel de l'utilisateur** (consultation/transfert de cartes, signalements, inventaire physique, recherche CMU, synchronisation des agents, journal d'audit, profils).
- **Fuite de lecture cross-site sur le portail Qualité :** les points de recherche/listing (doublons, données manquantes, dates invalides, recherche universelle) recadrent désormais systématiquement sur le site réel de l'utilisateur connecté, empêchant la consultation de données personnelles (identité, contacts, numéro de sécurité sociale) d'un autre site.

### 🛠️ Corrections & Sécurité

- **Corruption FTS5 non rattrapée :** la délivrance, le transfert de carte, le scan d'inventaire physique et la résolution/réactivation de signalement appliquent désormais le même mécanisme d'auto-guérison déjà en place sur la modification de carte, mettant fin à des blocages `database disk image is malformed` rencontrés en usage terrain.
- **Délivrances de cartes jamais remontées vers Supabase** (bug présent en production depuis le 22 juillet) : la délivrance, la résolution/le signalement d'absence et la fusion de doublons enfilent désormais systématiquement la ligne carte complète et à jour vers la file d'envoi, au lieu d'un payload partiel auparavant rejeté silencieusement.
- **Panneau de correction Qualité bloqué sur une fiche à date de naissance invalide :** toute correction, même sans rapport avec la date, échouait auparavant — corrigé.
- **Portail Vérification :** statistiques "Aujourd'hui"/"Hier" figées à 0, notification de résolution de signalement pointant vers un écran blanc, badge "Escaladée au Site" jamais affiché et écran "Base de données locale vide" jamais déclenché — tous corrigés.
- **Recherche rapide logistique (`searchQuickLogistique`) totalement inopérante** (erreur de syntaxe SQL) — corrigée.

### ⚡ Performances & Optimisations

- **Journal d'audit Qualité :** masquage cohérent du numéro de sécurité sociale et du contact sur les deux chemins de sauvegarde des corrections.
- **Purge Cloud & synchronisation :** reprise automatique (retry) sur incident réseau transitoire lors de la purge et du tirage descendant ; gardes de réentrance ajoutées autour des upserts site/centre.
- **Worker d'envoi (`upload-worker.js`) :** alignement des champs transmis (dont `agent_signalement_absence`) sur le mapping standard, préservant la traçabilité des signalements d'absence.

### 🧱 Base de Données

- **Migration `SCHEMA_VERSION` 59 → 60 :** `migrateV60` reconstruit la table `t_cartes` pour imposer durablement le statut `DOUBLON` dans la contrainte `CHECK(statut)`, corrigeant l'échec silencieux de la migration v59 (écriture directe dans `sqlite_master` bloquée par le mode défensif de `better-sqlite3` — la fonctionnalité "Import sécurisé — Statuts valides" de la v2.9.0 n'était donc pas réellement effective en production jusqu'ici). Migration additive et non destructive : backup physique automatique, transaction exclusive, vérification d'intégrité et de clés étrangères avant validation, restauration de tous les index/triggers existants.

### 🧪 Infrastructure de Test

- Mise en place d'une suite de tests end-to-end Playwright isolée (base SQLite jetable, garde-fou anti-production), avec couverture des rôles Opérateur Vérification, Opérateur Qualité et Administrateur Site, ainsi qu'une suite de non-régression sécurité dédiée.

---

## [2.9.0] - 2026-07-30

### 🚀 Nouveautés & Ergonomie

- **Module Qualité — Onglet "Autres Anomalies" :** Nouvel onglet dédié sur la page Qualité permettant de consulter, filtrer et corriger les cartes dont le statut est inconnu (ex : `ERREUR`, `NUMERO INCORRECT`, `INJOIGNABLE`). Comprend un panneau de correction latéral complet (`CorrectionSidePanel`) et un détail expandable (`ExpandedAnomalyDetails`).
- **Module Qualité — Détail "Données Manquantes" Expandable :** Intégration du composant `ExpandedManquantDetails` sur l'onglet "Données Manquantes" pour afficher les champs manquants carte par carte de façon claire et interactive.
- **Statistiques Globales — "Autres Anomalies" & "Dates Vides" :** Les indicateurs KPI du tableau de bord Admin incluent désormais deux nouvelles métriques : le compte des cartes à statut inconnu (`autres_anomalies`) et celui des cartes avec date de naissance vide (`dates_naissance_vide`), avec liens directs vers les onglets de correction.
- **Import sécurisé — Statuts valides :** Lors de l'import CSV/Excel, seul `DOUBLON` est désormais accepté comme statut alternatif légitime (au même titre que `DELIVRE` ou `EN STOCK`). Les statuts terrain non standard (`NUMERO INCORRECT`, `INJOIGNABLE`, `ERREUR`) sont rejetés et tracés comme `STATUT_INCONNU`, préservant l'intégrité des données.
- **Message Statut Inconnu Enrichi :** Le message de confirmation affiché lors d'un import avec statut non reconnu précise désormais le statut exact en gras (ex : _"Cette carte a un statut inconnu **ERREUR** mais a été sauvegardée en stock."_).
- **Bouton "Forcer en Stock" repositionné :** Le bouton d'action "Forcer en Stock" est désormais intégré à l'intérieur du panneau de détail de la carte pour une ergonomie terrain cohérente.
- **Validateurs Partagés :** Nouveau module `src/shared/utils/validators.ts` centralisant les règles de validation des données (dates, contacts, numéros de sécu) utilisées transversalement dans l'application.

### 🛠️ Corrections & Sécurité

- **Moteur Upstream (Outbox) :** Robustesse accrue du service d'outbox pour les opérations en attente, prévenant des pertes de données lors d'interruptions réseau.
- **Worker de Téléchargement :** Corrections de la logique du `download-worker.js` pour une meilleure gestion des conflits de fusion lors du tirage descendant.
- **Requêtes Hiérarchie & Import :** Fiabilisation des requêtes d'accès aux sites/centres et du pipeline d'import multi-formats.
- **Heartbeat de Session :** Amélioration du gestionnaire de battement de session (`session-heartbeat`) pour éviter les déconnexions intempestives.

### ⚡ Performances & Optimisations

- **Suppression de pages obsolètes :** Retrait de `AdminCentreDashboardPage`, `AnomaliesView` et `QualiteAssainissementPage`, nettoyant la base de code et réduisant le bundle final.
- **Hook `useDebounce` :** Nouveau hook partagé pour limiter les appels IPC lors des saisies en temps réel dans les barres de recherche de la page Qualité.
- **Store Qualité (`qualityUIStore`) :** Refactorisation du store Zustand dédié à l'état de l'interface Qualité pour une meilleure séparation des responsabilités.

---

## [2.8.0] - 2026-07-30

### 🚀 Nouvelles Fonctionnalités
- **Détection des Cartes Fantômes :** Nouveau compteur et nouvelle étape dédiée (Étape 3, avant le blocage des dates invalides) pour les cartes locales dont l'identité est totalement vide (nom, prénom, numéro de sécu et rangement tous absents) — jusqu'ici invisibles de tous les indicateurs et jamais synchronisables. Un clic renvoie directement vers la page Qualité pour correction.
- **Enfilage Automatique des Corrections Qualité :** Les corrections individuelles (date de naissance, champs rapides, rangement) sont désormais poussées vers le Cloud quasi instantanément si une connexion est disponible, avec garde de conformité (aucun envoi automatique si la carte a encore un doublon ou une date invalide non résolue).

### 🛠️ Corrections & Sécurité
- **Tirage Descendant (Anti-Perte de Données) :** Le repère de synchronisation (watermark) n'est plus écrasé par l'heure locale du poste après le cycle automatique de 2h ; une marge de sécurité absorbe désormais un décalage d'horloge résiduel côté poste expéditeur, éliminant un risque de carte jamais détectée par les autres postes.
- **Sécurité IPC :** Le endpoint `sync:getCloudCartesCount` applique maintenant le même contrôle d'accès site/rôle que les autres endpoints de synchronisation (empêchait auparavant la consultation du compteur d'un autre site).
- **Horodatage à l'Envoi :** Les cartes envoyées en masse portent désormais l'heure réelle d'envoi (et non la date de dernière édition locale), garantissant leur détection par les autres postes lors d'un tirage ultérieur.
- **Purge Cloud Résiliente :** Ajout d'une reprise automatique (retry) sur incident réseau transitoire lors de la purge Cloud, qui pouvait auparavant échouer définitivement sur un simple timeout après des milliers de cartes déjà supprimées.
- **Cohérence Badge/Envoi (Saisie, Vérification, Admin Centre) :** Le bouton d'envoi n'active plus sur des cartes que le filtre de conformité rejetterait silencieusement au moment de l'envoi réel.
- **Total Cartes :** Le KPI reflète désormais le nombre réel de cartes locales, sans y ajouter les anomalies encore en attente de correction dans la file d'import.

### 🧹 Nettoyage
- Suppression de boutons non fonctionnels (gestionnaire IPC manquant : purge d'assainissement globale, envoi des modifications redondant) et du code mort lié à l'ancien mécanisme de synchronisation par file d'attente (`t_sync_queue`).

---

## [2.7.0] - 2026-07-22

### 🚀 Nouvelles Fonctionnalités
- **Module Table Cartes :** Implémentation complète d'une vue tabulaire avancée des cartes CMU avec gestion des statuts de synchronisation, verrouillage global anti-spam et filtres multicritères.
- **DeliveryProofModal :** Création d'une modale dédiée (`DeliveryProofModal`) en lecture seule affichant l'historique et la preuve de retrait sécurisée dès lors qu'une carte possède le statut `DELIVRE`.
- **Routage Intelligent (Délivrance) :** Bypass automatique de l'étape de vérification physique lors d'une recherche de carte déjà délivrée — ouverture instantanée de la preuve de retrait.

### 🛠️ Corrections & Sécurité
- **Droits et Permissions :** Résolution d'un blocage critique (« Accès refusé ») qui empêchait les agents habilités de délivrer les cartes.
- **Canaux IPC :** Déclaration des handlers manquants (`debug:getAllAnomalies`) pour prévenir les erreurs de communication asynchrone entre le processus Renderer et le Main Process.
- **Isolation Multi-Sites :** Renforcement du cloisonnement des données par `site_id` sur le module de délivrance pour prévenir toute fuite inter-sites.

### ⚡ Performances & Optimisations
- **Responsive Design (Admin) :** Refonte visuelle de la page « File d'attente de traitement » (`AdminQueuePage`) via une structure Flexbox ultra-fluide (`flexWrap`, `flex-basis`), garantissant un affichage optimal sur toutes tailles d'écran.
- **Synchronisation Cloud :** Améliorations ciblées de la logique `Delta Sync` et du bouton de synchronisation pour réduire la charge réseau et prévenir les crashs du moteur de synchronisation.

---

## [2.6.1] - 2026-07-22

### 🚀 Nouveautés & Ergonomie
- **Interface Utilisateur :** Création d'une modale dédiée (`DeliveryProofModal`) en lecture seule pour afficher l'historique et la preuve de retrait de façon claire lorsqu'une carte a déjà le statut `DELIVRE`.

### 🛠️ Corrections & Sécurité
- **Droits et Permissions :** Résolution d'un blocage critique ("Accès refusé") qui empêchait les agents ayant le rôle adéquat de délivrer les cartes.
- **Routage Intelligent :** Lors de la recherche d'une carte déjà délivrée, l'application bypasse automatiquement l'étape obsolète de vérification physique pour ouvrir instantanément la preuve de retrait.
- **Canaux IPC :** Déclaration des handlers manquants (`debug:getAllAnomalies`) pour prévenir les erreurs de communication asynchrone entre l'interface et le processus principal.

### ⚡ Performances & Optimisations
- **Responsive Design (Admin) :** Refonte visuelle de la page "File d'attente de traitement" (`AdminQueuePage`) via une structure Flexbox ultra-fluide (`flexWrap`, `flex-basis`), garantissant un affichage optimal et réactif sur toutes les tailles d'écrans.
- **Synchronisation Cloud :** Améliorations ciblées de la logique `Delta Sync` et du bouton de synchronisation pour réduire la charge réseau et prévenir les crashs du moteur de synchronisation.

## [2.6.0] - 2026-07-20

### Ajouté
- **UX (Démarrage) :** Intégration d'un Splash Screen léger (`splash.html`) affiché immédiatement au lancement et lors des mises à jour, éliminant tout écran noir d'attente et rassurant l'utilisateur pendant l'initialisation.
- **UX (Chargement Global) :** Implémentation d'un système de chargement visuel et sécurisé sur l'intégralité des interfaces — overlay élégant avec spinner "Plein Soleil" et verrouillage temporaire de la navigation (Sidebar) pendant le premier chargement initial pour prévenir les race conditions.
- **UX (Opérateur / Admin Centre) :** Ajout d'un écran de chargement Skeleton sur la vue dashboard opérateur (`OperatorView`) et d'indicateurs visuels animés sur la vue Administrateur de Site (`SiteAdminView`) pendant la récupération des statistiques.

### Optimisé
- **Performance (Cache-First) :** Toutes les pages majeures (Dashboard, Qualité, Retraits, Sites, Importation) adoptent désormais une stratégie **cache-first** stricte : si les données sont déjà présentes en mémoire (`useCacheStore`), aucun appel SQLite n'est effectué, la navigation est instantanée et le verrou global est relâché immédiatement.
- **Performance (MainLayout) :** Le verrouillage de la Sidebar est limité au strict premier chargement initial. Les visites ultérieures sur une page déjà chargée sont fluides et instantanées, sans aucun rechargement de base de données.

### Corrigé
- **Synchronisation (SQLite / Supabase) :** Auto-réparation (`auto-healing`) de la base de données locale au démarrage — détection et correction automatique des colonnes manquantes (`lieu`, `prefixe_rangement`) dans `t_centres` via `PRAGMA table_info`.
- **Hiérarchie (Centres) :** Correction de la requête de mise à jour des centres (`updateCentre`) pour inclure le champ `lieu` lors de l'upsert Supabase, garantissant la cohérence complète des données entre local et cloud.
- **UI/UX (Modales) :** Correction du `z-index` des modales à `110000` pour qu'elles s'affichent correctement au-dessus de tous les composants de l'interface, notamment le Splash Screen et les overlays de chargement.
- **Multi-Sites (Isolation) :** Renforcement de l'isolation des données par `site_id` dans les requêtes d'import et de correction qualité pour prévenir toute fuite de données inter-sites.

## [2.5.7] - 2026-07-17

### Corrigé
- **UI/UX (Dashboard Super Admin) :** Suppression définitive de la double signature redondante sur la page Governance — la signature `© Ebychoco 2026` n'apparaît plus qu'une seule fois dans le footer global via `MainLayout`.
- **UI/UX (Page Login) :** Correction du débordement vertical (`overflow`) sur les petits écrans — la page est désormais entièrement scrollable (`height: 100vh` + `overflow-y: auto`) et s'adapte correctement aux résolutions réduites.

## [2.5.6] - 2026-07-17

### Corrigé
- **UI/UX :** Suppression de la double signature redondante sur la vue Governance (Dashboard Super Admin).
- **UI/UX :** Correction du débordement de la page de Login sur les petits écrans en s'assurant de son adaptabilité (`height: 100vh` et `overflow-y: auto`).

## [2.5.5] - 2026-07-17

### Corrigé
- **Auto-Updater :** Activation du téléchargement automatique (`autoDownload = true`) en arrière-plan pour que les futures mises à jour s'installent silencieusement sans nécessiter d'action utilisateur.
- **Auto-Updater :** Activation optionnelle de l'updater en mode développement pour faciliter les tests locaux.

## [2.5.4] - 2026-07-16

### Corrigé
- **UI/UX :** Restauration de l'affichage dynamique de la version de l'application (ex: `v2.5.4`) à l'intérieur de la signature du pied de page global (`© Ebychoco 2026`).

## [2.5.3] - 2026-07-16

### Corrigé
- **Sync/Base de Données :** L'OutboxService traduit désormais correctement les colonnes `centre_id`, `site_id`, et `poste_id` (format SQLite) en `id_centre`, `id_site`, et `id_poste` avant de transmettre les données en temps réel au serveur Supabase. Fin des rejets de synchronisation (erreur `Could not find the 'centre_id' column of 't_cartes'`).

## [2.5.2] - 2026-07-16

### Ajouté
- **UI :** Intégration d'un footer global dynamique (signature et année calendaire automatique) sur toutes les pages de l'application via le gabarit principal `MainLayout`.

## [2.5.1] - 2026-07-16

### Corrigé
- **Inventaire Physique :** Correction de l'erreur SQL `no such column` lors de la recherche combinée d'inventaire.
- **Enforcer :** Suppression définitive des reliquats de blocage de version Supabase et libération de l'UI.
- **Auto-Updater :** Compatibilité rétablie avec les dépôts publics pour l'auto-updater.

## [2.5.0] - 2026-07-16

### Supprimé
- **Contrôle de Version Distante (Supabase) :** Retrait complet de la mécanique de blocage forcé des versions obsolètes via Supabase (interface Governance, bandeau Login, handlers IPC et APIs). La gestion des mises à jour est désormais entièrement déléguée au gestionnaire autonome natif (`electron-updater`) de manière silencieuse et non-bloquante au démarrage.

## [2.4.0] - 2026-07-15

### Ajouté
- **Gestion Multi-Rôles :** Affichage d'une fenêtre de sélection dynamique à la connexion permettant aux utilisateurs possédant plusieurs casquettes (ex: Opérateur de Saisie, Opérateur de Qualité, etc.) de choisir leur profil de travail, redirigeant ainsi vers l'interface correspondante.
- **Rafraîchissement manuel :** Intégration d'un bouton de rafraîchissement réactif sur le Dashboard des administrateurs.

### Corrigé
- **Sécurisation des opérations destructrices (IPC) :** Renforcement strict des vérifications de rôles (`verifyUserRole`) pour l'effacement des dossiers CMU et le lancement du moteur d'importation. Un utilisateur sans droits ne peut plus utiliser de point d'entrée masqué pour forcer un import ou une suppression.
- **Routage UI et Navigation (Clean Code) :** Consolidation des routes. Les doublons parallèles d'interfaces entre administrateurs et opérateurs ont été fusionnés. Les administrateurs accèdent dorénavant directement aux mêmes portails d'agents que les opérateurs avec leurs droits étendus (Vérification, Qualité, Saisie).

## [2.3.1] - 2026-07-09

### Corrigé
- **Bypass de connexion d'urgence :** Correction de la logique de contournement du blocage de version sur l'IHM de Login pour s'assurer que le compte de secours matériel `"root"` (saisi dans l'identifiant) outrepasse instantanément et désactive la barrière de mise à jour obligatoire (au même titre que les rôles `SUPER ADMIN` et `ADMINISTRATEUR_SITE`).
- **Audit de la Table Supabase :** Validation du schéma de la table distante `t_app_version` et rédaction du script d'audit d'alignement pour garantir la présence des quatre colonnes indispensables (`id`, `version_minimale`, `url_telechargement`, `is_active`).

## [2.3.0] - 2026-07-09

### Ajouté
- **Panneau de configuration des versions :** Intégration d'un espace de contrôle interactif réservé aux rôles `SUPER_ADMIN` et `ADMINISTRATEUR_SITE` dans la vue Governance du Dashboard, permettant de piloter l'activation (`is_active`), la version minimale exigée et le lien de téléchargement.
- **Restauration de la Charte Graphique & Signatures :**
  - Rétablissement du titre officiel `"GESTION CARTES IN-SITU"` sur le Login et l'entête principale.
  - Affichage dynamique de `"IN-SITU - [SiteNom]"` sur la barre latérale.
  - Signature réglementaire : `"GEST-IN-SITU v2.3.0 - © Ebychoco 2026 - Tous droits réservés"` dans le footer.
- **Passe-droit d'administration (Bypass) :** Autorisation de connexion pour les comptes administrateurs (`SUPER ADMIN` et `ADMINISTRATEUR_SITE`) même si l'application locale est obsolète, permettant d'accéder au panneau de configuration Supabase à chaud.

## [2.2.0] - 2026-07-09

### Ajouté
- **Contrôle à distance des versions obligatoires :**
  - Handler IPC `app:checkRemoteVersion` interrogeant la table Supabase `t_app_version` pour vérifier la version minimale obligatoire requise.
  - Handler IPC `app:openExternal` pour ouvrir des URLs de mise à jour à l'extérieur d'Electron dans le navigateur par défaut de l'utilisateur.
  - Bandeau d'alerte et de blocage réactif rouge et clignotant sur l'interface de Login si `VERSION_LOCALE < VERSION_MINIMALE_SUPABASE`.
  - Bouton d'action "Télécharger la mise à jour" redirigeant l'utilisateur vers le lien de téléchargement configuré sur Supabase.
  - Résilience hors-ligne : La vérification est ignorée en cas de coupure de réseau pour ne jamais bloquer l'opérateur localement sur le terrain.

## [2.1.0] - 2026-07-09

### Ajouté
- **Sécurisation du Premier Démarrage :** Handler `app:checkFirstLaunch` sur le processus principal et mise en place d'un système de blocage réactif sur l'IHM de Login (table `t_users` vide + blocage hors-ligne / déblocage automatique après synchronisation globale Supabase en ligne).

### Corrigé
- **Blindage des Migrations & Alignement du Schéma SQLite :**
  - Ajout des colonnes critiques `is_dirty` et `synced_at` manquantes dans les DDL de reconstruction de la table `t_users` des migrations `V15`, `V16` et `V17`.
  - Alignement des colonnes `is_read` et `site_id` de la table `t_logs` dans le schéma initial `migrateV1`.
  - Neutralisation de l'erreur `FOREIGN KEY constraint failed` pour le compte `ROOT` de secours en mappant `id_user` à `NULL` dans la table `t_logs`.
  - Implémentation du filet de sécurité universel `migrateV27_safetyNet` pour corriger automatiquement à chaud toute anomalie de colonnes manquantes au démarrage.
  - Ajout d'une logique de reconstruction d'urgence (`try/catch` global dans `runMigrations`) générant une sauvegarde de sécurité `database_backup_emergency_TIMESTAMP.db` et reconstruisant proprement le schéma en version 26 en cas de crash critique.
- **Détourage Graphique de l'Icône :** Suppression des bandes blanches verticales parasites sur les côtés gauche et droit de `icone.jpeg` et recompilation du conteneur multi-résolutions transparent `icon.ico` (16px à 256px).
