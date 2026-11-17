# Dracorunes (MàJ 3.8) : design

Date : 2026-11-17. Source des règles : devblog officiel « MàJ 3.8 : Équipements et Dracorunes » (16/11/2026),
https://www.dofus.com/fr/mmorpg/actualites/devblog/billets/1772495-maj-3-8-equipements-dracorunes

## Intention

La 3.8 (début décembre 2026) ajoute les Dracorunes, des runes de forgemagie qui convertissent les lignes
élémentaires d'un objet vers un autre élément, ou en Puissance. Elles rendent jouables des objets « du mauvais
élément ». L'optimiseur doit pouvoir les poser quand elles rapportent, dans une limite réglable (elles ne tombent
que sur le Titan Zuhul, à un taux faible : elles seront rares et chères), et dire lesquelles il a posées.

## Règles du jeu à modéliser (devblog)

- **Runes élémentaires** (Turquoise, Émeraude, Pourpre, Ocre ; seule correspondance connue : Émeraude → Agilité).
  Remplacent une ligne de caractéristique élémentaire (Force, Intelligence, Chance, Agilité) par celle de la rune,
  **et** les dommages de l'élément source par ceux de l'élément cible. Si l'objet n'a que la carac ou que les
  dommages de l'élément source, seule la ligne existante change. Impossible de viser un élément déjà présent de base
  sur l'objet. Les lignes négatives (−100 Force) sont converties aussi.
- **Ivoire** : change l'élément d'une résistance (fixe et % du même élément ensemble), vers un élément absent de
  l'objet. Pas les résistances critiques, poussée, distance, mêlée.
- **Ébène** : supprime toutes les caracs et tous les dommages élémentaires **positifs**, les remplace par une ligne
  de Puissance = 70 % de la carac élémentaire la plus haute et une ligne de dommages (tous éléments, `do`) = 70 % des
  dommages élémentaires les plus hauts. Les lignes négatives restent telles quelles. Exemple du devblog :
  100 Force, 10 do Terre, 50 Chance, 5 do Eau → 70 Puissance, 7 dommages.
- Une seule Dracorune par objet, réussite 100 %, objet ensuite non modifiable. Compatible avec un objet transcendé,
  over ou exo. S'applique à tous les équipements forgemageables, armes comprises.

## Objectifs

- Le moteur choisit librement où poser des Dracorunes, au plus **N par stuff** (réglable).
- Chaque Dracorune posée est affichée sur l'objet (rune, élément source → cible) et expliquée comme les autres
  finitions.
- N = 0 redonne exactement les résultats actuels (tests `SNAPSHOT` inchangés).

## Non-objectifs

- Les 6 panoplies niveau 200 de la Source (bonus de Dofus primordial à 2 objets, +1 PA à 3) et le Dofus de la
  Source : chantier séparé (touche les passifs et leur non-cumul avec le Dofus).
- Prix et rareté des runes : pas de coût, seulement le plafond N.
- Conversion de l'élément de frappe des armes (écartée par Ankama).

## Anti-objectifs

- Temps de calcul nettement dégradés quand les Dracorunes sont actives (mesurer, voir Validation).
- Un résultat que le jeu refuse : deux versions du même objet, rune vers un élément déjà présent, plus de N runes.

## Approches considérées

- **A. Copies converties des objets** *(retenue par le joueur)* : `prepare` ajoute, pour chaque objet utile, des
  copies « draconisées ». Deux contraintes de plus dans le modèle : une seule version d'un objet, N copies au plus.
  Tout le reste du moteur (FM, panoplies, conditions, élagage, sous-problèmes, leveling) s'applique tel quel.
  Risque : plus de candidats, donc temps de calcul.
- B. Variables de conversion sur l'objet (binaire par rune, déplace les stats) : moins de colonnes, mais la FM
  indexée par stat (`e12_force`), l'élagage par dominance et `finishItems` / `improveFinishes` seraient à revoir.
  Écartée : beaucoup de code fragile pour un gain incertain.
- C. Passe après coup sur le stuff trouvé : simple, mais ne va jamais chercher un objet d'un autre élément, qui est
  le gain principal. Écartée.

## Design

### Génération des copies (`prepare`, `src/engine/optimize.js`)

Seulement pour les objets des emplacements `FM_SLOTS`, et seulement les copies qui peuvent servir :

- **Rune élémentaire** : pour chaque élément joué `cible` (`cfg.elements`, carac via `ELEMENT_STAT`, dommages via
  `ELEMENT_DO`) absent de l'objet, et chaque élément source présent (carac ou dommages, valeur ≠ 0) : une copie où
  la carac source et les dommages source deviennent ceux de la cible. Un objet bi-élément donne une copie par
  source (le joueur choisit la ligne convertie). « Présent » = carac ou dommages non nuls de cet élément.
- **Ébène** : seulement si au moins deux éléments sont joués (sinon une rune élémentaire fait toujours au moins
  aussi bien). Valeurs arrondies à l'entier inférieur (à vérifier en jeu).
- **Ivoire** : seulement si un minimum par élément de résistance est fixé (`cfg.min.resFeu`, `rfEau`…) : déplacer
  une résistance ne change pas la résistance moyenne. Une copie par élément de résistance cible absent de l'objet.
- Pas de copie identique à l'objet ni à une autre copie.

Chaque copie : `id` unique (par ex. `` `${id}~${rune}~${src}` ``, chaîne), `baseId` = id de l'objet, champ
`draco = { rune, from, to }`. Mêmes niveau, emplacement, panoplie, conditions de port et passif que l'objet.

FM des copies (*choix de Claude*) : en jeu, la FM se fait **avant** la rune, puisque l'objet est ensuite figé.
- Rune élémentaire : `fmCap` / `fmKind` recalculés sur les stats converties. L'over de la ligne source est converti
  tel quel, poids égaux entre caracs élémentaires et entre dommages élémentaires : même résultat qu'en jeu.
- Ébène : pas d'over ni d'exo % sur les lignes converties (Puissance, `do`). Le vrai calcul (over sur la source puis
  ×0,7) est plus fidèle, mais l'écart est minime et touche `finishItems` / `improveFinishes`. Les autres finitions
  (exo PA / PM / PO, over sur lignes non élémentaires, transcendance) restent permises.
- Aucune copie ne reçoit un exo de carac ou de dommages élémentaires absents : une telle ligne, posée avant la rune,
  rendrait l'élément « présent » ou serait convertie, ce que le moteur ne sait pas représenter. `banned`, `forced` et `keepIds`
désignent l'objet de base (`baseId`) et s'appliquent à toutes ses versions ; `forced` impose « une version » de
l'objet, pas l'original.

Partout où le code identifie un objet par `it.id` (`perItem`, `transPerItem`, `pruneTopK`, `warmupSub`, mapping
des coupes), l'id unique de la copie convient. Vérifier les endroits qui relisent `game.items` par id (affichage,
`edit.js`, `refinish`) et passer par `baseId`.

### Modèle (`buildSections`)

- `draco_base_<baseId>: Σ x(versions) <= 1` pour chaque objet ayant au moins une copie dans les candidats.
- `draco_max: Σ x(copies) <= N`.
- Panoplies : les copies sont dans `s.items` (même `set`) ; la ligne « une version » garantit qu'un objet compte une
  fois. Les inégalités `setj` restent valides.
- Rien d'autre ne change : les finitions de FM restent « une par objet », la Dracorune en est indépendante.

### Élagage

La dominance de `prepare` s'applique aux copies comme aux objets (une copie dominée par son original ou un autre
objet disparaît). `pruneTopK` et le sous-problème guidé travaillent par item : rien à changer, sauf à vérifier que la
ligne « une version » est reconstruite dans `rebuildProblem`.

### Configuration et interface

- `cfg.fm.draco` (case cochée par défaut) et `cfg.fm.dracoMax` (2 par défaut), dans le bloc des finitions de
  forgemagie. Décoché ⇔ N = 0, aucune copie générée.
- Résultat : sur l'objet, « Dracorune Émeraude : Force → Agilité » ; nom de rune inconnu → « Dracorune
  (Force → Agilité) ». Les noms viennent d'une table `DRACO_RUNES` dans `rules.js`, à compléter à la sortie.
- `exoNotes` / explications : dire combien de Dracorunes sont posées, et si le plafond est atteint.
- Leveling : voir la section dédiée.
- Édition du résultat (*choix de Claude*) : « Recalculer la FM » (`refinish`) et « Relancer autour » (`runAround`)
  imposent la **version exacte** (copie draconisée comprise, via son id unique) ; il faut donc que `prepare` régénère
  toujours une copie imposée, même si l'élagage l'aurait retirée. Le remplacement manuel (`alternatives`,
  `placeItem`) ne propose que les originaux dans cette première version ; remplacer un objet draconisé retire la
  rune. Éditer les runes à la main : plus tard si besoin.

## Leveling

Règle « draconiser = garder » (recommandée par Claude, en attente de validation du joueur). Dans `jointModel`, la
pénalité de changement suit l'objet physique :
- original au palier k → copie draconisée au palier k+1 : gardé, pas de pénalité (même objet, draconisé ensuite) ;
- copie → original, ou copie → autre copie du même objet : changement pénalisé (la rune est irréversible, il faut
  un nouvel exemplaire) ;
- concrètement : `c<baseId>__k` couvre les versions du même objet, et le passage copie → original ou copie → copie
  différente ajoute sa propre variable de changement.

Limite connue : la FM d'un objet draconisé n'est pas figée d'un palier à l'autre (le leveling refait déjà la FM de
chaque objet à chaque palier). La lier entre paliers alourdirait le modèle commun, déjà le point lent du leveling.

## Performance (*choix de Claude*)

Seuil : Eni feu Auto avec N = 2 au plus 1,5× le temps à N = 0 (médiane sur 3 lancers, même machine), et
`compare-huzounet --eval` sans changement de temps notable à N = 0. Au-delà, repli dans cet ordre :
1. n'ajouter une copie que si elle entre dans les K meilleurs de son emplacement (même direction que `pruneTopK`),
   y compris pour les objets de panoplie ou à condition, que la dominance n'élague pas (`simple()`) ;
2. si ça ne suffit pas : case décochée par défaut, et revenir vers le joueur avant d'envisager l'approche B.

## Validation

- Tests unitaires de la conversion : exemples du devblog (Ébène 100 Force / 10 do Terre / 50 Chance / 5 do Eau →
  70 / 7 ; valeurs négatives gardées par l'Ébène, converties par une rune élémentaire ; pas de cible déjà présente).
- `npm test` avec `draco` désactivé dans les configs figées : `SNAPSHOT` inchangé.
- Eni feu (`test/run-eni.mjs`) avec N = 0, 1, 2, 3 : score croissant, temps comparés à N = 0.
- `compare-huzounet` : rester sans Dracorune (`dracoMax: 0`) pour comparer aux stuffs réels.

## Points à vérifier en jeu (à la sortie de la 3.8)

- Correspondance rune → élément (seule Émeraude → Agilité est connue).
- Arrondi de l'Ébène.
- L'élément neutre (`neutre` utilise la Force dans le moteur) : les dommages neutres sont-ils convertibles ?
- Une ligne de carac ajoutée par exo compte-t-elle comme « présente de base » ?

## Laissé au constructeur

Format exact des ids de copie, emplacement du code de conversion (fonction pure testable dans `rules.js` ou un
nouveau `draco.js`), libellés d'interface.
