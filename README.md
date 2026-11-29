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

1. Les panneaux de signalisation (environ 145 000) et les places tarifées sont chargés depuis le portail de données ouvertes de la Ville. Le texte de chaque panneau est analysé une seule fois (`rules.js`) pour en tirer les heures, les jours et les périodes de l'année.
2. Le tracé des rues provient d'OpenStreetMap (API Overpass), par tuiles d'environ 2 km. `streets.js` découpe chaque côté de rue en tronçons de 20 m au plus, et `app.js` associe chaque tronçon au panneau le plus proche du même côté et aux places tarifées adjacentes.
3. Les interdictions du Code de la sécurité routière qui s'appliquent sans panneau sont ajoutées par `streets.js` :
   - intersections : nœuds OpenStreetMap où se rejoignent au moins trois branches de rue. Les 5 m sont comptés depuis la bordure de la rue transversale, estimée selon sa largeur (`width`, `lanes` ou type de rue). Pour une intersection en T, seul le côté où arrive la rue est concerné ;
   - passages pour piétons marqués (`highway=crossing`), des deux côtés ;
   - bornes d'incendie (`emergency=fire_hydrant`, plus l'inventaire de la Ville quand il est publié), du côté de la rue le plus proche.

### Performance

- Au lancement, la copie des données gardée dans le navigateur est utilisée tout de suite, même si elle date de quelques jours ; elle est rafraîchie en arrière-plan (panneaux après 3 jours, places tarifées après 1 jour, rues après 30 jours).
- Les panneaux sont stockés sous forme compacte (chaque texte une seule fois, coordonnées entières) : environ 4 fois moins de données à relire.
- Les rues et les données de la Ville sont téléchargées en parallèle. Si un serveur Overpass met plus de 6 s à répondre, le suivant est interrogé aussi ; le plus rapide est retenu pour la fois suivante.
- Les tuiles sont construites une par image pour que la carte reste fluide ; en attendant, des points tiennent lieu de rues.
- Les états sont mis en cache par période : la carte n'est redessinée que lorsqu'une règle change (par exemple à 9h ou à 23h).

## Limites

- Le résultat est une estimation : le sens des flèches sur les panneaux n'est pas pris en compte, et les données de la Ville sont incomplètes pour certains arrondissements. La signalisation sur place a toujours priorité.
- Les interdictions temporaires (déneigement, travaux, événements) ne sont pas incluses.
- Les bornes d'incendie et les passages piétons absents d'OpenStreetMap ne sont pas détectés. Les entrées charretières ne sont pas connues.

## Structure

| Fichier | Rôle |
| --- | --- |
| `index.html` | Interface |
| `style.css` | Styles |
| `rules.js` | Analyse des panneaux et des horaires |
| `streets.js` | Découpage des côtés de rue et zones interdites sans panneau |
| `app.js` | Carte, chargement des données, rendu et interactions |
| `rules.test.js`, `streets.test.js` | Tests |

`rules.js` et `streets.js` n'utilisent pas le navigateur : ils tournent aussi dans Node pour les tests.

Aucune étape de compilation : les fichiers sont servis tels quels (GitHub Pages).

## Développement

```sh
node rules.test.js && node streets.test.js   # tests (Node 18+)
python3 -m http.server                       # http://localhost:8000
```

## Sources des données

- [Signalisation (stationnement sur rue)](https://donnees.montreal.ca/dataset/stationnement-sur-rue-signalisation-courant), Ville de Montréal, CC BY 4.0
- [Stationnements municipaux tarifés](https://donnees.montreal.ca/dataset/stationnements-municipaux-tarifes-sur-rue-et-hors-rue), Agence de mobilité durable, CC BY 4.0
- [Stationnements gratuits et payants (déneigement)](https://donnees.montreal.ca/dataset/stationnements-deneigement), Ville de Montréal, CC BY 4.0
- [Bornes d'incendie](https://donnees.montreal.ca/dataset/geolocalisation-des-bornes-fontaines), Ville de Montréal, CC BY 4.0
- Rues, passages piétons, bornes d'incendie, fond de carte et recherche d'adresse : © contributeurs [OpenStreetMap](https://www.openstreetmap.org/copyright)
