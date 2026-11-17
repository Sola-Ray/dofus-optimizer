# Dracorunes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Le moteur peut poser jusqu'à N Dracorunes (MàJ 3.8) sur le stuff, en modélisant chaque objet draconisé comme une copie convertie de l'objet.

**Architecture:** Un module pur `src/engine/draco.js` calcule les conversions (règles du devblog) et les copies utiles d'un objet. `prepare` ajoute ces copies aux candidats ; `buildSections` ajoute « une version par objet » et « N copies au plus ». Le reste du moteur (FM, panoplies, élagage, sous-problèmes) traite les copies comme des items. Le leveling suit l'objet physique (draconiser = garder), l'interface affiche la rune.

**Tech Stack:** JavaScript (ES modules), HiGHS (MIP), `node --test`, Vite.

**Spec:** `docs/superpowers/specs/2026-11-17-dracorunes-design.md`

## Global Constraints

- Code, commentaires et libellés en français, style du dépôt (pas de TypeScript, pas de nouvelle dépendance).
- Commits avec l'identité locale du dépôt (`Sola-Ray`), sur la branche `feat/dracorunes`, jamais sur `master`.
- Config : `cfg.fm.draco` (défaut `true`) et `cfg.fm.dracoMax` (défaut `2`) ; `draco: false` ⇔ aucune copie générée.
- `npm test` : scores `SNAPSHOT` inchangés (`'1Kjm2': [1253.2, 'crit55'], '15Y7N': [1780.0, 'crit70']`), les stuffs Huzounet tournent sans Dracorune.
- Ébène : Puissance = floor(0,7 × carac élémentaire positive la plus haute), dommages = floor(0,7 × dommages élémentaires positifs les plus hauts) ; lignes négatives gardées.
- Performance : Eni feu Auto avec `dracoMax: 2` ≤ 1,5 × le temps à `draco: false` (médiane de 3 lancers).
- Ids de copie compatibles avec les noms de variables LP (`[A-Za-z0-9_]`), car le leveling écrit `c${id}__k`.

## Review Focus

1. Un objet porté en deux versions (original + copie, ou deux copies), y compris deux anneaux : la ligne « une version » doit l'interdire. → test dans Task 3.
2. « Recalculer la FM » sur un stuff qui contient une copie : la copie doit être régénérée et gardée telle quelle, même si `dracoMax` est atteint par des copies imposées. → test dans Task 4.
3. Objet imposé par l'utilisateur (`forced` = id de base) : n'importe quelle version doit satisfaire la contrainte, et le moteur peut la draconiser. → test dans Task 3.
4. Objet avec une ligne élémentaire négative (−100 Force) : la rune élémentaire convertit la ligne négative, l'Ébène la garde. → test dans Task 1.
5. Ancienne config sauvegardée sans `draco` / `dracoMax` : le site doit charger les défauts sans planter. → vérification dans Task 6.

---

### Task 0: Branche et spec

- [ ] **Step 1:** `git checkout -b feat/dracorunes`
- [ ] **Step 2:** commiter la spec et ce plan.

```bash
git add docs/superpowers/specs/2026-11-17-dracorunes-design.md docs/superpowers/plans/2026-11-17-dracorunes.md
git commit -m "Dracorunes : design et plan"
```

### Task 1: Conversions et copies (`draco.js`)

**Files:**
- Create: `src/engine/draco.js`
- Test: `test/draco.test.mjs`

**Interfaces:**
- Produces :
  - `DRACO_ELEMENTS = { terre: ['force', 'doTerre'], feu: ['intel', 'doFeu'], eau: ['chance', 'doEau'], air: ['agi', 'doAir'] }`
  - `DRACO_RES = ['feu', 'eau', 'terre', 'air', 'neutre']` (paires `ELEMENT_RES` / `ELEMENT_RF` de `rules.js`)
  - `DRACO_RUNES = { air: 'Émeraude' }` : nom de rune par élément cible connu ; `ebene: 'Ébène'`, `ivoire: 'Ivoire'`. À compléter à la sortie.
  - `convertElement(st, from, to) -> st | null` : `null` si `to` est présent (carac ou dommages ≠ 0) ou si `from` est absent. Déplace carac et dommages, valeurs négatives comprises.
  - `convertEbene(st) -> st | null` : retire les caracs (`force`, `intel`, `chance`, `agi`) et dommages (`doTerre`, `doFeu`, `doEau`, `doAir`) positifs, ajoute aux lignes `puissance` / `do` existantes les valeurs de la règle globale ; `null` si aucune ligne positive. `doNeutre` n'est pas touché.
  - `convertRes(st, from, to) -> st | null` : déplace `res<From>` et `rf<From>` vers `to` ; `null` si `to` présent ou `from` absent.
  - `dracoCopies(item, cfg) -> item[]` : copies utiles (spec, section « Génération des copies ») d'un item déjà roulé (`item.st`). Chaque copie : `{ ...item, id, baseId: item.id, st, r, draco: { rune, kind: 'element' | 'ebene' | 'ivoire', from, to } }`. `r` (fourchettes de jets) suit les mêmes clés que `st`.
  - `copyId(baseId, code) -> string` avec `code` = `e_<from>_<to>`, `ebene` ou `r_<from>_<to>` (ex. `"1234_e_terre_air"`).
  - `copyFromId(item, id) -> item | null` : régénère la copie d'un id (pour `refinish` / `forced`), sans les filtres d'utilité.
  - `baseIdOf(id) -> number` : `id` si nombre, sinon `Number(id.split('_')[0])`.
  - `keptFrom(prevItems, it) -> boolean` : vrai si `prevItems` contient `it.id`, ou si `it` est une copie et `prevItems` contient son original (`baseId`).
  - `isForced(cfg, it) -> boolean` : `cfg.forced` contient `it.id` ou `it.baseId`.

- [ ] **Step 1: Write the failing tests** (`test/draco.test.mjs`, sans solveur)

```js
test('Ébène : exemple du devblog', () => {
  assert.deepEqual(convertEbene({ force: 100, doTerre: 10, chance: 50, doEau: 5, vita: 300 }),
    { puissance: 70, do: 7, vita: 300 });
});
test('Ébène : lignes négatives gardées, hors calcul', () => {
  assert.deepEqual(convertEbene({ force: -100, intel: 80 }), { force: -100, puissance: 56 });
});
test('rune élémentaire : carac et dommages ensemble, négatif converti', () => {
  assert.deepEqual(convertElement({ force: 60, doTerre: 8, vita: 200 }, 'terre', 'air'), { agi: 60, doAir: 8, vita: 200 });
  assert.deepEqual(convertElement({ force: -100, pa: 1 }, 'terre', 'feu'), { intel: -100, pa: 1 });
  assert.deepEqual(convertElement({ doTerre: 5 }, 'terre', 'eau'), { doEau: 5 });
});
test('rune élémentaire : cible déjà présente interdite', () => {
  assert.equal(convertElement({ force: 50, agi: 50 }, 'terre', 'air'), null);
  assert.equal(convertElement({ vita: 100 }, 'terre', 'air'), null);
});
test('Ivoire : fixe et % du même élément ensemble', () => {
  assert.deepEqual(convertRes({ resTerre: 7, rfTerre: 10, resFeu: 5 }, 'terre', 'air'), { resAir: 7, rfAir: 10, resFeu: 5 });
  assert.equal(convertRes({ resTerre: 7, resAir: 3 }, 'terre', 'air'), null);
});
test('copies utiles : éléments joués seulement, Ébène en multi-élément, Ivoire si minimum par élément', () => {
  const it = { id: 1234, s: 'bottes', l: 200, st: { force: 80, chance: 40, doTerre: 10, resTerre: 6 } };
  const ids = cfg => dracoCopies(it, cfg).map(c => c.id).sort();
  assert.deepEqual(ids({ elements: ['feu'], min: {} }), ['1234_e_eau_feu', '1234_e_terre_feu']);
  assert.ok(ids({ elements: ['feu', 'air'], min: {} }).includes('1234_ebene'));
  assert.ok(!ids({ elements: ['feu'], min: {} }).includes('1234_ebene'));
  assert.ok(ids({ elements: ['terre'], min: { resFeu: 20 } }).includes('1234_r_terre_feu'));
  assert.deepEqual(ids({ elements: ['terre'], min: {} }), []); // Terre déjà présent : aucune copie élémentaire
});
test('ids : base, régénération, garde en leveling', () => {
  assert.equal(baseIdOf('1234_e_terre_air'), 1234);
  assert.equal(baseIdOf(1234), 1234);
  const it = { id: 1234, s: 'bottes', l: 200, st: { force: 80 } };
  assert.deepEqual(copyFromId(it, '1234_e_terre_air').st, { agi: 80 });
  const copy = { id: '1234_e_terre_air', baseId: 1234 };
  assert.ok(keptFrom([{ id: 1234, baseId: 1234 }], copy));
  assert.ok(!keptFrom([copy], { id: 1234, baseId: 1234 }));
});
```

- [ ] **Step 2:** `node --test test/draco.test.mjs` → FAIL (module introuvable).
- [ ] **Step 3:** implémenter `src/engine/draco.js` avec les signatures ci-dessus. Élément joué `neutre` → cible `terre` (le moteur joue le neutre en Force). Les copies ne sont générées que pour `FM_SLOTS`. Pas de copie dont `st` est identique à celui de l'original ou d'une autre copie.
- [ ] **Step 4:** `node --test test/draco.test.mjs` → PASS.
- [ ] **Step 5:** commit `Dracorunes : conversions et copies`.

### Task 2: Copies dans `prepare` et config

**Files:**
- Modify: `src/engine/optimize.js` (`DEFAULT_CONFIG.fm` l.30, `prepare` l.110-182, `normalizeConfig` l.1183, `pruneTopK` l.822, `warmupSub` l.1015)
- Modify: `test/huzounet.mjs:47` (`fm` : ajouter `draco: false`)
- Test: `test/draco.test.mjs`

**Interfaces:**
- Consumes : `dracoCopies`, `copyFromId`, `baseIdOf`, `isForced` (Task 1).
- Produces : tout item de `problem.items` a `baseId` (original : `baseId === id`) ; les copies ont `draco`. `cfg.fm.dracoMax` vaut 0 quand `cfg.fm.draco` est faux.

- [ ] **Step 1: Write the failing tests**

```js
test('prepare : copies présentes, une seule version par objet de base possible, aucune sans Dracorune', () => {
  const on = prepare(game, normalizeConfig(game, { breedId: 7, elements: ['feu'] }));
  const off = prepare(game, normalizeConfig(game, { breedId: 7, elements: ['feu'], fm: { draco: false } }));
  assert.ok(on.items.some(it => it.draco));
  assert.ok(!off.items.some(it => it.draco));
  assert.ok(on.items.every(it => it.baseId !== undefined));
  // pas d'exo d'élément absent ni d'over Ébène sur Puissance / dommages
  for (const it of on.items.filter(i => i.draco)) {
    for (const k of ['force', 'intel', 'chance', 'agi', 'doTerre', 'doFeu', 'doEau', 'doAir']) if (!(it.st[k] > 0)) assert.equal(it.fmCap[k], undefined, `${it.id} ${k}`);
    if (it.draco.kind === 'ebene') { assert.equal(it.fmCap.puissance, undefined); assert.equal(it.fmCap.do, undefined); }
  }
});
test('prepare : copie imposée régénérée même hors élément joué', () => {
  const some = game.items.find(it => it.s === 'bottes' && it.st.force > 0 && !it.st.agi && !it.st.doAir);
  const id = `${some.id}_e_terre_air`;
  const p = prepare(game, normalizeConfig(game, { breedId: 7, elements: ['feu'], forced: [id] }));
  assert.ok(p.items.some(it => it.id === id));
});
```

- [ ] **Step 2:** `node --test test/draco.test.mjs` → FAIL.
- [ ] **Step 3:** implémenter :
  - `DEFAULT_CONFIG.fm` : `draco: true, dracoMax: 2` ; `normalizeConfig` : `if (!cfg.fm.draco) cfg.fm.dracoMax = 0`.
  - `prepare` : `banned` / `forced` / niveau comparés sur `baseIdOf` (un objet de base est gardé si lui ou une de ses copies est imposé) ; après le roulage des jets et avant `fmCap`, ajouter `dracoCopies(it, cfg)` si `dracoMax > 0`, plus `copyFromId` pour chaque id de copie dans `cfg.forced` (toujours, même `dracoMax` à 0) ; `baseId` sur tous les items. Dans le calcul de `fmCap` d'une copie : sauter les caracs et dommages élémentaires à 0 et, pour l'Ébène, `puissance` et `do`.
  - `simple`, `useful`, `pruneTopK`, `warmupSub` : `isForced(cfg, it)` au lieu de `forced.has(it.id)` / `cfg.forced.includes(it.id)`.
  - `test/huzounet.mjs:47` : `draco: false`.
- [ ] **Step 4:** `node --test test/draco.test.mjs` → PASS.
- [ ] **Step 5:** commit `Dracorunes : copies candidates dans prepare`.

### Task 3: Contraintes du modèle

**Files:**
- Modify: `src/engine/optimize.js` (`buildSections` l.392-404)
- Test: `test/draco.test.mjs`

**Interfaces:**
- Consumes : `baseId`, `draco` sur les items (Task 2).
- Produces : lignes LP `dbase_<baseId>` et `dmax` ; `force_*` sur les versions.

- [ ] **Step 1: Write the failing tests**

```js
test('modèle : une version par objet, N copies au plus, objet imposé = une version', () => {
  const p = prepare(game, normalizeConfig(game, { breedId: 7, elements: ['feu'], fm: { dracoMax: 1 } }));
  const { rows } = buildSections({ ...p, mode: 'crit' }, []);
  const withCopy = p.items.find(it => it.draco);
  assert.ok(rows.some(r => r.startsWith(` dbase_${withCopy.baseId}:`)));
  assert.ok(rows.some(r => /^ dmax:.* <= 1$/.test(r)));
  // objet imposé par son id de base : la contrainte porte sur toutes ses versions
  const forced = prepare(game, normalizeConfig(game, { breedId: 7, elements: ['feu'], forced: [withCopy.baseId] }));
  const versions = forced.items.filter(it => it.baseId === withCopy.baseId).map(it => `x${it.idx}`);
  const row = buildSections({ ...forced, mode: 'crit' }, []).rows.find(r => r.startsWith(' force_'));
  for (const v of versions) assert.ok(row.includes(` + ${v}`), v);
  assert.ok(row.endsWith('= 1'));
});
test('optimiseur : au plus N Dracorunes, jamais deux versions du même objet', { timeout: 600_000 }, async () => {
  const highs = await highsLoader();
  const solver = { open: async lp => createSession(highs, lp), solve: async (lp, o) => highs.solve(lp, o) };
  const r = await optimize(solver, game, { breedId: 7, elements: ['feu'], critMode: 'crit', maxIterations: 3, fm: { dracoMax: 1 } });
  assert.ok(r.items.filter(it => it.draco).length <= 1);
  const bases = r.items.map(it => it.baseId);
  assert.equal(new Set(bases).size, bases.length);
});
```

(`prepare` et `buildSections` sont déjà exportés. En tête de `test/draco.test.mjs`, créer `solver` une fois, comme dans `engine.test.mjs` : `highsLoader` + `createSession` ; les tests de Task 4 le réutilisent.)

- [ ] **Step 2:** `node --test test/draco.test.mjs` → FAIL.
- [ ] **Step 3:** dans `buildSections`, après les emplacements :
  - pour chaque `baseId` ayant ≥ 2 versions dans `items` : ` dbase_<baseId>: + x.. + x.. <= 1` ;
  - si des copies existent : ` dmax: Σ x(copies) <= max(dracoMax, nombre de copies imposées)` ;
  - `force_` : un id de `cfg.forced` qui est une copie présente → `x = 1` ; un id de base → `Σ x(versions de ce baseId) = 1`.
  - `buildResult` (l.1245) : ajouter `baseId` et `draco` aux items du résultat.
- [ ] **Step 4:** `node --test test/draco.test.mjs` → PASS.
- [ ] **Step 5:** commit `Dracorunes : une version par objet et plafond`.

### Task 4: Résultat, recalcul de la FM, notes

**Files:**
- Modify: `src/engine/optimize.js` (`exoNotes` l.1155, `buildResult`, `refinish` l.1279)
- Modify: `src/engine/edit.js` (`evaluateStuff`, `placeItem`, `alternatives`)
- Test: `test/draco.test.mjs`

**Interfaces:**
- Consumes : `copyFromId`, `baseIdOf` (Task 1), contraintes (Task 3).
- Produces : `exoNotes(cfg, stats, perItem, items)` ajoute une note `{ k: 'draco', used, text }` ; `placeItem` renvoie un item sans `draco`, `baseId = gi.id`.

- [ ] **Step 1: Write the failing tests**

```js
test('recalcul de la FM : la copie draconisée reste telle quelle', { timeout: 300_000 }, async () => {
  // stuff généré avec une Dracorune, puis refinish
  const r = await optimize(solver, game, { breedId: 7, elements: ['feu'], critMode: 'crit', maxIterations: 3, fm: { dracoMax: 1 } });
  const copy = r.items.find(it => it.draco);
  assert.ok(copy, 'le stuff de test pose une Dracorune');
  const again = await refinish(solver, game, r);
  assert.deepEqual(again.items.find(it => it.id === copy.id)?.draco, copy.draco);
});
test('remplacement manuel : la rune est retirée et signalée', () => {
  // r factice : un item draconisé, remplacé par son original
  const { item, lost } = placeItem(game, fakeResult, 0, gameItemOfCopy);
  assert.equal(item.draco, undefined);
  assert.ok(lost.some(t => t.includes('Dracorune')));
});
```

(`fakeResult` : `{ config: normalizeConfig(game, { breedId: 7, elements: ['feu'] }), items: [copyFromId(gi, `${gi.id}_e_terre_feu`)] }` avec `fm: {}`, `trans: null` ; `gameItemOfCopy` = `gi`, un objet Force du jeu.)

- [ ] **Step 2:** `node --test test/draco.test.mjs` → FAIL.
- [ ] **Step 3:** implémenter :
  - `refinish` : rien à changer si Task 2 régénère les copies imposées ; vérifier que `byId.get(it.id)` trouve la copie.
  - `exoNotes` : avec `cfg.fm.draco`, note « N Dracorune(s) posée(s) sur M autorisée(s) » ; plafond atteint : « … plafond atteint : une de plus rapporterait peut-être plus » ; aucune : « Aucune Dracorune : aucun objet converti ne rapporte plus que les objets choisis. » `evaluateStuff` passe `r.items`.
  - `placeItem` : si `old.draco`, `lost.push(`${gi.n} : Dracorune ${old.draco.rune} retirée`)` ; l'item renvoyé a `baseId: gi.id`.
  - `alternatives` : `worn` et `current` comparés sur `baseId ?? id`.
- [ ] **Step 4:** `node --test test/draco.test.mjs` → PASS.
- [ ] **Step 5:** commit `Dracorunes : résultat, recalcul de la FM, remplacement`.

### Task 5: Leveling

**Files:**
- Modify: `src/engine/leveling.js` (`tierConfig` l.44, `jointModel` l.138-145, `changesOf` l.162, `results` l.110-120)
- Test: `test/draco.test.mjs`

**Interfaces:**
- Consumes : `keptFrom` (Task 1).

- [ ] **Step 1: Write the failing test**

```js
test('leveling : draconiser un objet porté n\'est pas un changement', () => {
  const orig = { id: 1234, baseId: 1234, idx: 0 }, copy = { id: '1234_e_terre_feu', baseId: 1234, idx: 1 };
  const rows = changeRows([{ items: [orig] }, { items: [orig, copy] }]).map(x => x.row);
  // copie au palier 1 : prédécesseurs = même copie (absente au palier 0) et original
  assert.ok(rows.includes(' chg1234_e_terre_feu__1: c1234_e_terre_feu__1 - x1__1 + x0__0 >= 0'));
  // original au palier 1 : seulement l'original
  assert.ok(rows.includes(' chg1234__1: c1234__1 - x0__1 + x0__0 >= 0'));
});
```

`changeRows(problems) -> { c, k, id, row }[]` est extraite de `jointModel` (l.138-145) et exportée ; `jointModel` l'utilise. Pour une copie, les prédécesseurs au palier k − 1 sont la même copie et l'original ; pour l'original, seulement l'original.

- [ ] **Step 2:** `node --test test/draco.test.mjs` → FAIL.
- [ ] **Step 3:** implémenter `changeRows` (utilisé par `jointModel`) ; `changesOf` et `added` / `kept` passent par `keptFrom` ; `tierConfig` : `off` inclut `draco: false` (leveling sans FM ⇒ sans Dracorune).
- [ ] **Step 4:** `node --test test/draco.test.mjs` → PASS ; puis `node test/run-leveling.mjs '{"leveling":{"fm":true}}'` termine sans erreur.
- [ ] **Step 5:** commit `Dracorunes : leveling, draconiser = garder`.

### Task 6: Interface

**Files:**
- Modify: `src/main.js` (bloc Forgemagie l.172-186, gestion des champs l.250-254, `itemSheet` l.464-480)

- [ ] **Step 1:** bloc Forgemagie : `<div class="opt">` avec la case `data-fm="draco"` « Dracorunes, jusqu'à » et un `<select id="dracoMax">` (1, 2, 3, 4, 6), comme l'exo % ; handler `t.id === 'dracoMax'` → `config.fm.dracoMax = Number(t.value)`. Ajouter au hint : « Une Dracorune convertit l'élément d'un objet et le verrouille. »
- [ ] **Step 2:** `itemSheet` : `game.items.find(i => i.id === (it.baseId ?? it.id))` ; section `Dracorune · ${rune}` avec « ${STAT_LABEL[from]} → ${STAT_LABEL[to]} » (ou « Éléments → Puissance et Dommages » pour l'Ébène) et la ligne `locked` « Empêche les futures forgemagies ».
- [ ] **Step 3:** vérifier dans le navigateur (`npm run dev` via preview_start) : config Eni feu par défaut, générer ; un objet draconisé affiche sa section ; décocher Dracorunes et regénérer : aucune. Vider puis remettre une ancienne config dans `localStorage` (sans `draco`) : le site charge avec la case cochée et 2.
- [ ] **Step 4:** commit `Dracorunes : interface`.

### Task 7: Performance, non-régression, documentation

**Files:**
- Modify: `CLAUDE.md`, `README.md` (règles modélisées)

- [ ] **Step 1:** `npm test` → PASS, `SNAPSHOT` inchangé.
- [ ] **Step 2:** temps, 3 lancers chacun :

```bash
node test/run-eni.mjs auto '{"fm":{"draco":false}}'
```

```bash
node test/run-eni.mjs auto '{"fm":{"dracoMax":2}}'
```

Attendu : médiane avec Dracorunes ≤ 1,5 × sans ; score avec ≥ score sans. Noter aussi le score à `dracoMax` 1 et 3 (croissant).
- [ ] **Step 3:** si le seuil est dépassé : repli 1 de la spec (une copie n'est gardée dans `prepare` que si elle est dans les `PRUNE_K` meilleures de son emplacement selon `pruneTopK`), re-mesurer ; toujours dépassé → `draco: false` par défaut et revenir vers le joueur.
- [ ] **Step 4:** `CLAUDE.md` : section « Pièges des données » ou « Règles validées » (copies, ids, leveling, Ébène sans FM, points à vérifier en jeu) ; `README.md` : règle modélisée.
- [ ] **Step 5:** commit `Dracorunes : mesures et documentation`.
