# Parking MTL

Carte web du stationnement sur rue à Montréal. Chaque côté de rue est coloré selon la règle en vigueur à l'heure choisie : gratuit, parcomètre, vignette (SRRR), nettoyage ou interdit.

**Démo :** https://briac22.github.io/Mtl-stationnement-/

## Fonctionnalités

- Statut de chaque côté de rue, maintenant ou à une date et une heure choisies
- Zones interdites même sans panneau : 5 m autour des intersections et des passages pour piétons, 3 m autour des bornes d'incendie
- Durée de validité : « Gratuit jusqu'à demain 9h », « Payant encore 1 h 20 »
- Recherche de la place gratuite la plus proche
- Mémorisation de l'emplacement de l'auto, avec un rappel ajouté au calendrier avant le changement de règle
- Stationnements accessibles pendant les opérations de déneigement, et lien vers Info-Neige
- Recherche d'adresse et géolocalisation

## Fonctionnement

1. Les panneaux de signalisation (environ 145 000) et les places tarifées sont chargés depuis le portail de données ouvertes de la Ville.
2. Le texte de chaque panneau est analysé (`rules.js`) pour en tirer les heures, les jours et les périodes de l'année.
3. Le tracé des rues provient d'OpenStreetMap (API Overpass). Chaque rue est découpée en tronçons de 20 m, un par côté. Chaque tronçon est associé au panneau le plus proche du même côté et aux places tarifées adjacentes.
4. Les interdictions du Code de la sécurité routière qui s'appliquent sans panneau sont ajoutées :
   - intersections : nœuds OpenStreetMap partagés par au moins trois tronçons de rue. La distance de 5 m est comptée à partir de la bordure de la rue transversale, estimée selon sa largeur (`width`, `lanes` ou type de rue). Pour une intersection en T, seul le côté où arrive la rue est concerné ;
   - passages pour piétons marqués (`highway=crossing`), sur les deux côtés ;
   - bornes d'incendie (`emergency=fire_hydrant` dans OpenStreetMap, plus l'inventaire de la Ville quand il est publié), du côté de la rue le plus proche.
5. Les résultats sont gardés en cache dans le navigateur : panneaux 3 jours, places tarifées 1 jour, rues 30 jours. La carte est redessinée seulement quand une règle change (par exemple à 9h ou à 23h).

## Limites

- Le résultat est une estimation : le sens des flèches sur les panneaux n'est pas pris en compte, et les données de la Ville sont incomplètes pour certains arrondissements. La signalisation sur place a toujours priorité.
- Les interdictions temporaires (déneigement, travaux, événements) ne sont pas incluses.
- Les bornes d'incendie et les passages piétons absents d'OpenStreetMap ne sont pas détectés. Les entrées charretières ne sont pas connues.

## Structure

| Fichier | Rôle |
| --- | --- |
| `index.html` | Interface |
| `style.css` | Styles |
| `rules.js` | Analyse des panneaux et des horaires, sans dépendance au navigateur |
| `app.js` | Carte, chargement des données, rendu et interactions |
| `rules.test.js` | Tests de `rules.js` |

Aucune étape de compilation : les fichiers sont servis tels quels (GitHub Pages).

## Développement

```sh
node rules.test.js          # tests (Node 18+)
python3 -m http.server      # serveur local sur http://localhost:8000
```

## Sources des données

- [Signalisation (stationnement sur rue)](https://donnees.montreal.ca/dataset/stationnement-sur-rue-signalisation-courant), Ville de Montréal, CC BY 4.0
- [Stationnements municipaux tarifés](https://donnees.montreal.ca/dataset/stationnements-municipaux-tarifes-sur-rue-et-hors-rue), Agence de mobilité durable, CC BY 4.0
- [Stationnements gratuits et payants (déneigement)](https://donnees.montreal.ca/dataset/stationnements-deneigement), Ville de Montréal, CC BY 4.0
- [Bornes d'incendie](https://donnees.montreal.ca/dataset/geolocalisation-des-bornes-fontaines), Ville de Montréal, CC BY 4.0
- Rues, passages piétons, bornes d'incendie, fond de carte et recherche d'adresse : © contributeurs [OpenStreetMap](https://www.openstreetmap.org/copyright)
