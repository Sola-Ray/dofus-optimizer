// Moteur d'optimisation : choisit items, forgemagie et points de caractéristique pour maximiser
// les dégâts (élément le plus faible parmi ceux joués).
//
// Méthode : programme linéaire en nombres entiers (HiGHS) + plans coupants de Kelley sur le
// logarithme des dégâts. Le log des dégâts est (presque) concave : chaque itération ajoute une
// tangente au point trouvé, ce qui resserre la borne jusqu'à converger.
import {
  baseStats, statPoints, SCROLL, CARACS, ELEMENT_STAT, ELEMENT_DO, ELEMENT_RES,
  FM_ITEM_WEIGHT, FM_SLOTS, SLOT_LIMIT, SINGLE_EXO, STAT_LABEL, PA_CAP, STAT_CAP, lineCap, pointSegments,
  DERIVED, totalStat, attackKeys,
} from './rules.js';
import { parseCriteria, checkCriteria } from './criteria.js';
import { classSpells, elementSpells, score, elementScores, paFactor, SPELL_RULES, pveTarget, simTarget, DEFAULT_AOE } from './damage.js';
import { turnDamage } from './rotation.js';
import { PASSIVES } from './passives.js';
import { dracoCopies, copyFromId, baseIdOf, isForced, dracoForbidden } from './draco.js';

export const DEFAULT_CONFIG = {
  breedId: 7,
  level: 200, // niveau du personnage : filtre les items, les sorts, les points de carac
  elements: ['feu'],
  attack: 'dist', // 'dist' | 'melee' | 'mixte' (un coup sur deux de chaque)
  scenario: 'moyen', // 'moyen' | 'burst'
  fullScroll: true,
  min: { pa: 12, pm: 6 }, // minimums de stats (n'importe quelle clé, + resMoy)
  // Forgemagie réaliste : une seule finition par item, choisie par le moteur parmi celles autorisées.
  //   pctExo : exo % dommages (sorts, distance, mêlée), 0 = interdit
  //   overBudget : poids max d'un over (ou exo léger de stat) sur une ligne, 0 = interdit
  //   transcendance : runes de transcendance (verrouillent l'item)
  //   pctExoOn / overOn : finition autorisée ou non (pctExo / overBudget = valeur max)
  fm: { pctExoOn: true, pctExo: 1, overOn: true, overBudget: 20, exoPA: true, exoPM: true, exoPO: false, transcendance: true,
    // Dracorunes (3.8) : draco = copies converties candidates, dracoMax = nombre de runes par stuff
    draco: true, dracoMax: 2 },
  rollQuality: 1, // 1 = jets parfaits, 0.95, 0.85…
  // 'auto' : compare 100 % critique et sans critique ; 'crit' ; 'noncrit'
  critMode: 'auto',
  minLevel: 1,
  banned: [],
  forced: [],
  gelanoPaPm: false, // impose le Gelano (1 PA) exo PM
  maxIterations: 14,
  spells: [], // sorts à optimiser (ids) ; vide = automatique, voir pickSpells
  // Cible des dégâts : 'pve' = monstre moyen du bestiaire au niveau du perso (résistances en % et
  // fixes, voir pveTarget dans damage.js), 'none' = dégâts bruts sans cible.
  // aoe : ennemis touchés en moyenne par un sort de zone en PvE (1 = pas de bonus de zone).
  target: 'pve',
  aoe: DEFAULT_AOE,
};

// Gelano : anneau niveau 60 à 1 PA, imposé avec un exo PM quand gelanoPaPm est coché
const GELANO = 2469;

const RES_KEYS = Object.values(ELEMENT_RES);
const PCT_KEYS = ['pctSorts', 'pctDist', 'pctMelee'];
const EPS_RES = 1e-6; // départage : à dégâts égaux, préférer plus de résistances
// Rés. moyenne : chaque élément compte au plus 50 %, au-delà c'est de la résistance gâchée
const RES_CAP = 50;
export const resMoy = st => RES_KEYS.reduce((t, r) => t + Math.min(st[r] || 0, RES_CAP), 0) / 5;
// Valeur d'un minimum : rés. moyenne, total en jeu (initiative, fuite…, voir DERIVED) ou stat brute
export const minValue = (st, k) => (k === 'resMoy' ? resMoy(st) : totalStat(st, k));

// Minimum sur une stat calculée (DERIVED), en lignes LP. lin(c) = { terms: [[coef, var]], cst } :
// la stat c vaut Σ coef × var + cst. Un diviseur passe par un entier q (n q <= stat) pour l'arrondi
// par défaut du jeu (floor(agilité / 10)).
function derivedMinRows(k, v, lin, tag) {
  const rows = [], bounds = [], generals = [];
  const self = lin(k);
  const terms = [...self.terms];
  let cst = self.cst + (DERIVED[k].base || 0);
  for (const [c, f] of DERIVED[k].terms) {
    const l = lin(c);
    if (f < 1) {
      const q = `q${tag}_${k}_${c}`;
      rows.push(` dq${tag}_${k}_${c}:${term(1 / f, q)}${l.terms.map(([a, x]) => term(-a, x)).join('')} <= ${num(l.cst)}`);
      bounds.push(` ${q} free`); generals.push(q);
      terms.push([1, q]);
    } else {
      terms.push(...l.terms.map(([a, x]) => [f * a, x])); cst += f * l.cst;
    }
  }
  if (terms.length) rows.push(` m${tag}_${k}:${terms.map(([a, x]) => term(a, x)).join('')} >= ${num(v - cst)}`);
  return { rows, bounds, generals };
}

// ---------- Préparation ----------

function relevantKeys(cfg) {
  const keys = new Set(['do', 'puissance', 'crit', 'doCrit', 'pctSorts', 'pctFinaux', ...attackKeys(cfg.attack),
    'pa', 'pm', 'vita', ...CARACS, ...RES_KEYS]);
  for (const el of cfg.elements) { keys.add(ELEMENT_STAT[el]); keys.add(ELEMENT_DO[el]); }
  for (const k of Object.keys(cfg.min)) if (k !== 'resMoy') { keys.add(k); for (const [c] of DERIVED[k]?.terms || []) keys.add(c); }
  return keys;
}

export function passiveMatters(p) {
  const e = PASSIVES[p];
  if (!e) return false;
  const v = e.moyen;
  return typeof v === 'function' || Object.keys(v).length > 0 || Object.keys(e.burst || {}).length > 0;
}

// Stats forgemageables utiles : celles des dégâts et celles sous contrainte
function fmKeys(cfg) {
  const k = new Set(['do', 'puissance', 'crit', 'doCrit', 'pctSorts', ...attackKeys(cfg.attack), ...SINGLE_EXO]);
  for (const el of cfg.elements) { k.add(ELEMENT_STAT[el]); k.add(ELEMENT_DO[el]); }
  for (const m of Object.keys(cfg.min)) {
    if (m === 'resMoy') RES_KEYS.forEach(r => k.add(r));
    else { k.add(m); for (const [c] of DERIVED[m]?.terms || []) k.add(c); }
  }
  return k;
}

export function prepare(game, cfg) {
  const keys = relevantKeys(cfg);
  const fmable = fmKeys(cfg);
  const banned = new Set(cfg.banned);
  const forcedBase = new Set(cfg.forced.map(baseIdOf)); // un objet de base est gardé si lui ou une de ses copies est imposé
  const keep = new Set(cfg.keepIds || []); // gardés malgré l'élagage (mode leveling)
  const w = game.runeWeight;

  // Panoplies qui donnent au moins un bonus utile
  const usefulSet = new Set(Object.entries(game.sets)
    .filter(([, s]) => s.b.some(b => Object.keys(b).some(k => keys.has(k)))).map(([id]) => Number(id)));

  let items = game.items.filter(it => !banned.has(it.id) && it.l <= cfg.level
    && (forcedBase.has(it.id) || it.l >= cfg.minLevel || it.s === 'dofus'));
  items = items.map(it => {
    // Qualité des jets : 1 = jets parfaits, sinon min + q × (max − min)
    const st = { ...it.st };
    if (cfg.rollQuality < 1) for (const [k, [lo, hi]] of Object.entries(it.r || {})) st[k] -= Math.round((1 - cfg.rollQuality) * (hi - lo));
    return { ...it, st, baseId: it.id };
  });
  // Dracorunes : copies converties, après le roulage des jets et avant la forgemagie ; une copie
  // imposée (cfg.forced) est toujours régénérée, même sans Dracorune ou hors des éléments joués
  items = items.flatMap(it => {
    const copies = cfg.fm.dracoMax > 0 ? dracoCopies(it, cfg) : [];
    for (const id of cfg.forced) {
      if (typeof id !== 'string' || baseIdOf(id) !== it.id || copies.some(c => c.id === id)) continue;
      const c = copyFromId(it, id);
      if (c) copies.push(c);
    }
    return [it, ...copies];
  });
  items = items.map(it => {
    const crit = parseCriteria(it.c);
    const st = it.st;
    const fmCap = {}, fmKind = {};
    if (FM_SLOTS.has(it.s)) {
      for (const k of keys) {
        if (!w[k] || !fmable.has(k)) continue;
        const nat = st[k] || 0;
        if (nat < 0) continue;
        // copie : pas d'exo sur un élément absent, ni sur Puissance / dommages pour l'Ébène
        if (it.draco && nat === 0 && (CARACS.includes(k) || k.startsWith('do') && k !== 'do' && k !== 'doCrit')) continue;
        if (it.draco?.kind === 'ebene' && (k === 'puissance' || k === 'do')) continue;
        let cap = 0, kind;
        if (SINGLE_EXO.includes(k)) { cap = nat === 0 && cfg.fm['exo' + k.toUpperCase()] ? 1 : 0; kind = 'heavy'; }
        else if (PCT_KEYS.includes(k)) { cap = Math.min(cfg.fm.pctExo, lineCap(w[k], nat) - nat); kind = 'pct'; }
        else { cap = Math.min(lineCap(w[k], nat) - nat, Math.floor(cfg.fm.overBudget / w[k])); kind = 'over'; }
        if (cap > 0) { fmCap[k] = cap; fmKind[k] = kind; }
      }
      // l'exo PM du Gelano PA PM est imposé, même si l'exo PM n'est pas coché
      if (cfg.gelanoPaPm && it.id === GELANO) { fmCap.pm = 1; fmKind.pm = 'heavy'; }
    }
    return { ...it, crit, fmCap, fmKind, passive: it.p && passiveMatters(it.p) ? it.p : 0 };
  });

  // Élagage : un item « simple » dominé par un autre du même emplacement sur toutes les stats utiles
  const simple = it => !it.crit && !it.passive && !(it.set && usefulSet.has(it.set)) && !isForced(cfg, it) && !keep.has(it.id) && !keep.has(it.baseId);
  const useful = it => it.passive || isForced(cfg, it) || keep.has(it.id) || keep.has(it.baseId) || (it.set && usefulSet.has(it.set)) ||
    Object.entries(it.st).some(([k, v]) => keys.has(k) && v > 0) || Object.keys(it.fmCap).length > 0;
  items = items.filter(useful);
  const bySlot = {};
  for (const it of items) (bySlot[it.s] ||= []).push(it);
  const kept = [];
  for (const list of Object.values(bySlot)) {
    for (const b of list) {
      if (!simple(b)) { kept.push(b); continue; }
      // une copie ne domine jamais : plafonnée (dmax) et exclusive avec son original, elle ne peut pas toujours le remplacer
      const dominated = list.some(a => a !== b && simple(a) && !a.draco && [...keys].every(k => {
        const av = a.st[k] || 0, bv = b.st[k] || 0;
        const wa = w[k] ? Math.max(av, av + (a.fmCap[k] || 0)) : av;
        const wb = w[k] ? Math.max(bv, bv + (b.fmCap[k] || 0)) : bv;
        return av >= bv && wa >= wb;
      }) && [...keys].some(k => (a.st[k] || 0) > (b.st[k] || 0)));
      if (!dominated) kept.push(b);
    }
  }
  items = kept.map((it, idx) => ({ ...it, idx }));

  const sets = [];
  const bySet = {};
  for (const it of items) if (it.set && usefulSet.has(it.set)) (bySet[it.set] ||= []).push(it.idx);
  for (const [id, idxs] of Object.entries(bySet)) {
    if (idxs.length < 2) continue;
    const s = game.sets[id];
    // au-delà du dernier palier, le bonus reste celui du dernier palier
    const bonus = idxs.map((_, n) => s.b[Math.min(n, s.b.length - 1)] || {});
    bonus.push(s.b[Math.min(idxs.length, s.b.length - 1)] || {});
    sets.push({ id: Number(id), n: s.n, items: idxs, bonus, maxK: idxs.length });
  }

  return { ...problemBase(game, cfg), items, sets };
}

// Sorts dont le moteur maximise la moyenne des dégâts, par élément joué :
//   - les sorts cochés (cfg.spells) qui frappent dans l'élément, un lancer chacun ;
//   - sinon (rien de coché pour l'élément) : automatique, les sorts d'un combat de 5 tours joué au
//     mieux (rotation.js, limites de lancer et relances), pondérés par leur nombre de lancers. Les
//     stats de référence sont celles d'un perso de fin de jeu équilibré dans les éléments joués ;
//   - sans sort de l'élément dans la classe, un sort générique.
const AUTO_STATS = { puissance: 200, crit: 50, doCrit: 100 };
const pickCache = new Map();
export function pickSpells(game, cfg) {
  const key = JSON.stringify([cfg.breedId, cfg.level, cfg.elements, cfg.attack, cfg.min?.pa, cfg.spells, cfg.scenario, cfg.target, cfg.aoe]);
  if (pickCache.has(key)) return pickCache.get(key);
  // en PvE, la rotation de référence voit les résistances du monstre moyen et les zones
  const tgt = targetOf(game, cfg);
  const turnOpts = tgt ? { target: simTarget(tgt), zone: tgt.zone } : {};
  const spells = classSpells(game, cfg.breedId, cfg.level);
  const chosen = new Set(cfg.spells || []);
  const stats = { ...AUTO_STATS, pa: Math.max(6, cfg.min?.pa || 12) };
  for (const el of cfg.elements) { stats[ELEMENT_STAT[el]] = 800; stats[ELEMENT_DO[el]] = 60; }
  const generic = [{ id: 0, cc: 10, pa: 4, w: 1, parts: [{ el: null, n: 25, c: 30, nLines: 1 }] }];
  const refSpells = {}, spellPicks = {};
  // Lancers d'un combat joué au mieux avec ces sorts ; en multi-élément, un seul combat avec les
  // sorts de tous les éléments joués (on alterne les éléments dans le tour pour lancer chaque
  // sort à deux lignes), puis le combat d'un élément seul s'il n'y apparaît pas
  const castsOf = list => {
    const casts = {};
    const fight = turnDamage(list, stats, { elements: cfg.elements, attack: cfg.attack, scenario: 'moyen', passives: [] }, turnOpts).average.turns;
    for (const t of fight) for (const c of t.casts) casts[c.id] = (casts[c.id] || 0) + c.count;
    return casts;
  };
  const played = spells.filter(sp => cfg.elements.some(el => elementSpells([sp], el).length));
  const together = castsOf(played);
  for (const el of cfg.elements) {
    const all = elementSpells(spells, el);
    let list = all.filter(sp => chosen.has(sp.id));
    let mode = 'choisis';
    if (!list.length && all.length) {
      mode = 'auto';
      list = all.filter(sp => together[sp.id]).map(sp => ({ ...sp, w: together[sp.id] }));
      // aucun sort propre à l'élément (hors « meilleur élément » et sorts à tous les éléments)
      const own = sp => !SPELL_RULES[sp.id]?.all && spells.find(x => x.id === sp.id).lines.some(l => l.el === el);
      if (!list.some(own)) {
        const alone = castsOf(spells.filter(sp => all.some(a => a.id === sp.id)));
        list = all.filter(sp => alone[sp.id]).map(sp => ({ ...sp, w: alone[sp.id] }));
      }
      if (!list.length) list = all;
    }
    refSpells[el] = list.length ? list : generic;
    spellPicks[el] = { mode: list.length ? mode : 'générique', spells: list.map(sp => ({ id: sp.id, n: spells.find(x => x.id === sp.id)?.n || '', w: sp.w })) };
  }
  const out = { refSpells, spellPicks, paCurve: paCurveOf(cfg.spells?.length ? spells.filter(sp => chosen.has(sp.id)) : played, stats, cfg, turnOpts), play: playOf(game, spells, refSpells) };
  pickCache.set(key, out);
  return out;
}

// Valeur des PA du stuff : dégâts par tour de la rotation jouée au mieux (rotation.js) avec les
// sorts de référence, de 0 à PA_MAX PA, divisés par ceux aux PA de référence (minimum demandé, 12
// par défaut). Tour moyen d'un combat de 5 tours, ou meilleur tour en burst. Croissante : un PA en
// trop ne fait jamais perdre de dégâts. Le moteur l'utilise en log (variables zpa_p du modèle).
export const PA_MAX = 24;
function paCurveOf(spells, stats, cfg, turnOpts = {}) {
  const ref = stats.pa;
  const dmg = [];
  for (let p = 0; p <= PA_MAX; p++) {
    const r = turnDamage(spells, { ...stats, pa: p }, { elements: cfg.elements, attack: cfg.attack, scenario: 'moyen', passives: [] }, { ...turnOpts, pa: p });
    dmg.push(Math.max(dmg[p - 1] || 0, cfg.scenario === 'burst' ? r.best.dmg : r.average.dmg));
  }
  if (!(dmg[ref] > 0)) return null;
  return dmg.map(d => d / dmg[ref]);
}

// Façon de jouer des sorts de référence, pondérée par leurs lancers (passifs comme l'Ébène) :
//   aoe : part des lancers en zone (un groupe DofusBook « Ennemi » qui n'est pas une case, champ zb)
//   contact : part des lancers possibles au contact (portée minimale ≤ 1)
//   ranged : part des lancers possibles à distance (portée maximale ≥ 2)
function playOf(game, spells, refSpells) {
  let w = 0, aoe = 0, contact = 0, ranged = 0;
  for (const list of Object.values(refSpells)) for (const sp of list) {
    const raw = spells.find(x => x.id === sp.id);
    if (!raw) continue;
    const n = sp.w ?? 1;
    w += n;
    if ((game.spells[sp.id]?.zb || []).some(([, zone]) => zone !== 'case')) aoe += n;
    if ((raw.po?.[0] ?? 1) <= 1) contact += n;
    if ((raw.po?.[1] ?? 1) >= 2) ranged += n;
  }
  return w ? { aoe: aoe / w, contact: contact / w, ranged: ranged / w } : null;
}

// Cible des dégâts selon la config : profil PvE au niveau du perso, ou aucune
export const targetOf = (game, cfg) => (cfg.target === 'pve' ? pveTarget(game, cfg.level, cfg.aoe ?? DEFAULT_AOE) : null);

// Partie du problème qui ne dépend pas des items : sorts de référence, transcendances, critique visé.
// Sert aussi à évaluer un stuff modifié à la main.
export function problemBase(game, cfg) {
  const keys = relevantKeys(cfg);
  const { refSpells, spellPicks, paCurve, play } = pickSpells(game, cfg);
  const breed = game.breeds.find(b => b.id === cfg.breedId);

  // Meilleure rune de transcendance par stat utile
  const trans = {};
  if (cfg.fm.transcendance) for (const r of game.transcendance || []) {
    if (!keys.has(r.k) || r.v <= 0) continue;
    if (!trans[r.k] || r.v > trans[r.k].v) trans[r.k] = r;
  }
  // Critique visé pour que tous les sorts de l'élément qui peuvent critiquer soient à 100 %
  const critTarget = cfg.critTarget ?? Math.max(0, ...cfg.elements.map(el => {
    const cc = refSpells[el].filter(sp => sp.cc > 0).map(sp => sp.cc);
    return cc.length ? 100 - Math.min(...cc) : 0;
  }));
  return {
    cfg, keys: [...keys], refSpells, spellPicks, paCurve, play, breed, runeWeight: game.runeWeight, setsById: game.sets, trans, critTarget,
    target: targetOf(game, cfg),
    base: baseStats(cfg.level), points: statPoints(cfg.level),
  };
}

// ---------- Stats d'une solution ----------

export function solutionStats(problem, sol) {
  const st = { ...problem.base };
  const add = (k, v) => { st[k] = (st[k] || 0) + v; };
  const counts = {};
  for (const it of sol.items) {
    for (const [k, v] of Object.entries(it.st)) add(k, v);
    if (it.set) counts[it.set] = (counts[it.set] || 0) + 1;
  }
  sol.setBonuses = [];
  for (const [id, n] of Object.entries(counts)) {
    const set = problem.game?.sets?.[id] || problem.setsById?.[id];
    if (!set || n < 2) continue;
    const b = set.b[Math.min(n, set.b.length - 1)] || {};
    for (const [k, v] of Object.entries(b)) add(k, v);
    sol.setBonuses.push({ id: Number(id), n: set.n, count: n, bonus: b });
  }
  for (const [k, v] of Object.entries(sol.points || {})) add(k, v);
  const sc = scrollOf(problem.cfg);
  if (sc) for (const k of [...CARACS, 'vita', 'sagesse']) add(k, sc);
  for (const [k, v] of Object.entries(sol.fm || {})) add(k, v);
  for (const [k, n] of Object.entries(sol.trans || {})) add(k, n * problem.trans[k].v);
  st.setBonus = sol.setBonuses.length;
  return st;
}

// Parchemins par caractéristique : cfg.scroll s'il est donné (mode leveling), sinon full ou rien
export const scrollOf = cfg => cfg.scroll ?? (cfg.fullScroll ? SCROLL : 0);

export function ctxOf(problem, passives, real = false) {
  const { cfg } = problem;
  return {
    elements: cfg.elements, attack: cfg.attack, scenario: cfg.scenario, refSpells: problem.refSpells, passives, target: problem.target,
    paCurve: problem.paCurve, play: problem.play, ignoreCrit: !real && problem.mode === 'noncrit',
  };
}

// ---------- Modèle LP ----------

const num = v => (Math.abs(v) < 1e-12 ? 0 : +v.toFixed(9));
function term(c, v) { const n = num(c); return n === 0 ? '' : ` ${n >= 0 ? '+' : '-'} ${Math.abs(n)} ${v}`; }

// Sections du modèle : obj (termes de l'objectif), rows, bounds, generals, binaries.
// Le mode leveling les renomme par palier pour assembler un seul modèle.
export function buildSections(problem, cuts) {
  const { cfg, keys, items, sets, breed, runeWeight: w } = problem;
  const transOk = it => FM_SLOTS.has(it.s) && Object.keys(problem.trans).length > 0;
  const rows = [];
  const bounds = [];
  const binaries = [];
  const generals = [];
  const scroll = k => (CARACS.includes(k) || k === 'vita' || k === 'sagesse' ? scrollOf(cfg) : 0);

  // Objectif
  let obj = ' + t';
  for (const k of RES_KEYS) obj += term(EPS_RES, `T_${k}`);

  // Valeur des PA : zpa_p = 1 pour un seul niveau p <= PA du stuff, objectif + log(courbe[p]).
  // La courbe est croissante : le solveur prend le plus haut niveau atteint.
  const curve = problem.paCurve;
  if (curve && keys.includes('pa')) {
    const lo = Math.max(1, Math.min(PA_CAP, Math.floor(cfg.min?.pa || 1)));
    const zs = [];
    for (let p = lo; p <= PA_CAP; p++) {
      const z = `zpa_${p}`;
      zs.push([p, z]);
      binaries.push(z);
      obj += term(Math.log(Math.max(curve[p], 1e-6)), z);
    }
    rows.push(` zpa_one:${zs.map(([, z]) => ` + ${z}`).join('')} = 1`);
    rows.push(` zpa_le:${zs.map(([p, z]) => term(p, z)).join('')} - T_pa <= 0`);
  }

  // Totaux de stats
  const segVars = {};
  for (const c of CARACS) segVars[c] = pointSegments(breed.cost[c]).map((s, j) => ({ ...s, v: `p_${c}_${j}` }));
  for (const k of keys) {
    let r = ` def_${k}: T_${k}`;
    for (const it of items) if (it.st[k]) r += term(-it.st[k], `x${it.idx}`);
    for (const s of sets) for (let n = 2; n <= s.maxK; n++) {
      const b = s.bonus[n]?.[k];
      if (b) r += term(-b, `y${s.id}_${n}`);
    }
    if (segVars[k]) for (const sv of segVars[k]) r += term(-1, sv.v);
    if (k === 'vita') r += ' - pv';
    for (const it of items) if (it.fmCap[k]) r += ` - e${it.idx}_${k}`;
    if (problem.trans[k]) r += term(-problem.trans[k].v, `n_${k}`);
    rows.push(`${r} = ${num((problem.base[k] || 0) + scroll(k))}`);
    bounds.push(` T_${k} free`);
  }

  // Emplacements
  const slotItems = {};
  for (const it of items) (slotItems[it.s] ||= []).push(it.idx);
  for (const [slot, idxs] of Object.entries(slotItems)) {
    rows.push(` slot_${slot}:${idxs.map(i => ` + x${i}`).join('')} <= ${SLOT_LIMIT[slot]}`);
  }
  // une seule prysmaradite
  const prys = items.filter(it => it.t === 217).map(it => it.idx);
  if (prys.length > 1) rows.push(` prysma:${prys.map(i => ` + x${i}`).join('')} <= 1`);
  for (const it of items) binaries.push(`x${it.idx}`);
  // Dracorunes : une seule version (original ou copie) par objet, au plus dracoMax copies portées
  const versions = {};
  for (const it of items) (versions[it.baseId] ||= []).push(it);
  for (const [b, vs] of Object.entries(versions)) {
    if (vs.length > 1) rows.push(` dbase_${b}:${vs.map(v => ` + x${v.idx}`).join('')} <= 1`);
  }
  const copies = items.filter(it => it.draco);
  const forcedCopies = new Set(cfg.forced.filter(id => copies.some(c => c.id === id)));
  if (copies.length) rows.push(` dmax:${copies.map(c => ` + x${c.idx}`).join('')} <= ${Math.max(cfg.fm.dracoMax || 0, forcedCopies.size)}`);
  // objet imposé : une copie précise, ou, par son id de base, une version au choix
  // (un id de base est ignoré si l'une de ses copies est aussi imposée : recalcul de la FM)
  for (const id of cfg.forced) {
    if (copies.some(c => c.baseId === id && forcedCopies.has(c.id))) continue;
    const copy = copies.find(c => c.id === id);
    const vs = copy ? [copy] : (versions[id] || []);
    if (vs.length) rows.push(` force_${vs[0].idx}:${vs.map(v => ` + x${v.idx}`).join('')} = 1`);
  }
  const gelano = cfg.gelanoPaPm && items.find(i => i.id === GELANO);
  if (gelano) rows.push(` gelano: e${gelano.idx}_pm = 1`);

  // Panoplies
  for (const s of sets) {
    let one = ` set1_${s.id}:`, cnt = ` setn_${s.id}:`;
    for (let n = 0; n <= s.maxK; n++) { one += ` + y${s.id}_${n}`; if (n) cnt += term(n, `y${s.id}_${n}`); binaries.push(`y${s.id}_${n}`); }
    rows.push(`${one} = 1`);
    rows.push(`${cnt}${s.items.map(i => ` - x${i}`).join('')} = 0`);
    // Inégalités valides (mêmes solutions entières) : un bonus à 2 items ou plus demande un autre
    // item de la panoplie que j. Sans elles, la relaxation continue mélange « 0 item » et « 2 items »
    // pour toucher la moitié du bonus avec un seul item porté. Pas dans le modèle commun du mode
    // leveling (problem.tight absent) : mesuré sans gain, le MIP commun y est surtout de la recherche.
    if (problem.tight) {
      const ge2 = Array.from({ length: s.maxK - 1 }, (_, n) => ` + y${s.id}_${n + 2}`).join('');
      for (const j of s.items) rows.push(` setj${s.id}_${j}:${ge2}${s.items.filter(i => i !== j).map(i => ` - x${i}`).join('')} <= 0`);
    }
  }

  // Points de caractéristique
  let pts = ' points:';
  for (const c of CARACS) for (const sv of segVars[c]) {
    pts += term(sv.cost, sv.v);
    bounds.push(sv.width === Infinity ? ` ${sv.v} >= 0` : ` 0 <= ${sv.v} <= ${sv.width}`);
  }
  pts += ' + pv';
  rows.push(`${pts} <= ${problem.points}`);
  for (const c of CARACS) for (const sv of segVars[c]) generals.push(sv.v);
  generals.push('pv');

  // Forgemagie réaliste : une seule finition par item, au choix du moteur
  //   heavy : exo PA / PM / PO     pct : exo % dommages     ov : over (budget de poids)     tr : transcendance
  for (const it of items) {
    const ks = Object.keys(it.fmCap);
    const touches = [];
    for (const k of ks) bounds.push(` 0 <= e${it.idx}_${k} <= ${it.fmCap[k]}`);
    const ov = ks.filter(k => it.fmKind[k] === 'over');
    if (ov.length) {
      rows.push(` fmov${it.idx}:${ov.map(k => term(w[k], `e${it.idx}_${k}`)).join('')} - ${cfg.fm.overBudget} ov${it.idx} <= 0`);
      binaries.push(`ov${it.idx}`); touches.push(`ov${it.idx}`);
    }
    const pct = ks.filter(k => it.fmKind[k] === 'pct');
    if (pct.length) {
      rows.push(` fmpe${it.idx}:${pct.map(k => ` + e${it.idx}_${k}`).join('')} - ${cfg.fm.pctExo} pe${it.idx} <= 0`);
      binaries.push(`pe${it.idx}`); touches.push(`pe${it.idx}`);
    }
    // L'exo lourd exclut l'exo % et la transcendance, mais peut recevoir un over dans le poids restant
    // (101 au total : exo PM 90 + 1 % critique 10, exo PO 51 + 50…). Over, exo % et transcendance s'excluent.
    const heavy = ks.filter(k => it.fmKind[k] === 'heavy');
    const exclusive = touches.filter(v => !v.startsWith('ov'));
    if (transOk(it)) { touches.push(`tr${it.idx}`); exclusive.push(`tr${it.idx}`); }
    const heavyRow = [...exclusive, ...heavy.map(k => `e${it.idx}_${k}`)];
    if (heavyRow.length) rows.push(` touch${it.idx}:${heavyRow.map(v => ` + ${v}`).join('')} - x${it.idx} <= 0`);
    if (touches.length > 1) rows.push(` touchb${it.idx}:${touches.map(v => ` + ${v}`).join('')} - x${it.idx} <= 0`);
    for (const k of heavy) {
      const cut = cfg.fm.overBudget - Math.max(0, FM_ITEM_WEIGHT - w[k]);
      if (ov.length && cut > 0) rows.push(` fmhv${it.idx}_${k}:${ov.map(o => term(w[o], `e${it.idx}_${o}`)).join('')} + ${cut} e${it.idx}_${k} <= ${cfg.fm.overBudget}`);
    }
  }
  // Transcendance : tr = item transcendé, n_k = nombre de runes de la stat k
  const transKeys = Object.keys(problem.trans);
  const trItems = items.filter(transOk);
  if (transKeys.length && trItems.length) {
    for (const it of trItems) binaries.push(`tr${it.idx}`);
    rows.push(` trsum:${transKeys.map(k => ` + n_${k}`).join('')}${trItems.map(it => ` - tr${it.idx}`).join('')} <= 0`);
    for (const k of transKeys) {
      // la rune demande un item de niveau suffisant
      const ok = trItems.filter(it => it.l >= problem.trans[k].l);
      rows.push(` trlvl_${k}: n_${k}${ok.map(it => ` - tr${it.idx}`).join('')} <= 0`);
      generals.push(`n_${k}`);
    }
  }

  // Un seul exo PA, PM, PO sur tout le stuff
  for (const k of SINGLE_EXO) {
    const vars = items.filter(it => it.fmCap[k]).map(it => `e${it.idx}_${k}`);
    if (!vars.length) continue;
    rows.push(` exo_${k}:${vars.map(v => ` + ${v}`).join('')} - f_${k} = 0`);
    bounds.push(` 0 <= f_${k} <= 1`);
    generals.push(`f_${k}`);
  }

  // Mode critique : tous les sorts de l'élément à 100 % (critique du stuff, hors passifs)
  if (problem.mode === 'crit' && problem.critTarget > 0) rows.push(` crit100: T_crit >= ${problem.critTarget}`);

  // Minimums demandés
  for (const [k, v] of Object.entries(cfg.min)) {
    if (k === 'resMoy') {
      // rm_r = min(T_r, 50) : la contrainte ne pousse rm_r que vers le haut, deux bornes suffisent
      for (const r of RES_KEYS) {
        rows.push(` rmc_${r}: rm_${r} - T_${r} <= 0`);
        bounds.push(` -1000 <= rm_${r} <= ${RES_CAP}`);
      }
      rows.push(` min_resMoy:${RES_KEYS.map(r => ` + 0.2 rm_${r}`).join('')} >= ${v}`);
    }
    else if (DERIVED[k]) {
      const d = derivedMinRows(k, v, c => ({ terms: [[1, `T_${c}`]], cst: 0 }), '');
      rows.push(...d.rows); bounds.push(...d.bounds); generals.push(...d.generals);
    }
    else if (keys.includes(k)) rows.push(` min_${k}: T_${k} >= ${v}`);
  }

  // Conditions de port (big-M)
  const BIGM = { pa: 20, pm: 20, setBonus: 30 };
  for (const it of items) {
    if (!it.crit) continue;
    const groups = it.crit;
    const gv = groups.map((_, g) => `g${it.idx}_${g}`);
    if (groups.length > 1) {
      rows.push(` cor_${it.idx}:${gv.map(v => ` + ${v}`).join('')} - x${it.idx} >= 0`);
      gv.forEach(v => binaries.push(v));
    }
    groups.forEach((atoms, g) => {
      const on = groups.length > 1 ? gv[g] : `x${it.idx}`;
      atoms.forEach((a, j) => {
        const M = BIGM[a.key] || 5000;
        let lhs;
        if (a.key === 'setBonus') {
          // nombre de panoplies actives
          lhs = sets.map(s => ` - y${s.id}_0 - y${s.id}_1`).join('');
          const n = sets.length;
          if (a.max !== undefined) rows.push(` c${it.idx}_${g}_${j}:${lhs} + ${M} ${on} <= ${a.max + M - n}`);
          return;
        }
        if (!keys.includes(a.key)) return;
        if (a.min !== undefined) rows.push(` c${it.idx}_${g}_${j}: T_${a.key} - ${M} ${on} >= ${a.min - M}`);
        if (a.max !== undefined) rows.push(` c${it.idx}_${g}_${j}: T_${a.key} + ${M} ${on} <= ${a.max + M}`);
      });
    });
  }

  // Coupes de Kelley : t <= log(dégâts) linéarisé, pour chaque élément
  cuts.forEach((c, i) => {
    let r = ` cut${i}: t`;
    for (const [k, g] of Object.entries(c.g)) r += term(-g, `T_${k}`);
    for (const [idx, h] of Object.entries(c.h)) r += term(-h, `x${idx}`);
    rows.push(`${r} <= ${num(c.rhs)}`);
  });
  bounds.push(' t free', ' pv >= 0');
  return { obj, rows, bounds, generals, binaries };
}

export function lpText({ obj, rows, bounds, generals, binaries }) {
  return [
    'Maximize', ' obj:' + obj, 'Subject To', ...rows, 'Bounds', ...bounds,
    generals.length ? 'General' : '', generals.length ? ' ' + generals.join(' ') : '',
    'Binary', ' ' + binaries.join(' '), 'End',
  ].filter(Boolean).join('\n');
}

const buildLP = (problem, cuts) => lpText(buildSections(problem, cuts));

// ---------- Lecture d'une solution ----------

export function readSolution(problem, cols) {
  const v = name => cols[name]?.Primal ?? 0;
  const items = problem.items.filter(it => v(`x${it.idx}`) > 0.5);
  const points = {};
  for (const c of CARACS) {
    const p = problem.breed.cost[c].reduce((t, _, j) => t + v(`p_${c}_${j}`), 0);
    if (p > 1e-6) points[c] = Math.round(p);
  }
  if (v('pv') > 1e-6) points.vita = Math.round(v('pv'));
  const fm = {};
  for (const it of items) for (const k of Object.keys(it.fmCap)) {
    const e = v(`e${it.idx}_${k}`);
    if (e > 1e-6) fm[k] = (fm[k] || 0) + e;
  }
  const trans = {};
  for (const k of Object.keys(problem.trans)) { const n = Math.round(v(`n_${k}`)); if (n > 0) trans[k] = n; }
  const transItems = new Set(items.filter(it => v(`tr${it.idx}`) > 0.5).map(it => it.id));
  return { items, points, fm, trans, transItems };
}

// Coût réel en points d'une répartition (paliers)
export function pointsCost(breed, points) {
  let total = 0;
  for (const [k, v] of Object.entries(points)) {
    if (k === 'vita') { total += v; continue; }
    let left = v;
    for (const s of pointSegments(breed.cost[k])) {
      const take = Math.min(left, s.width);
      total += take * s.cost; left -= take;
      if (left <= 0) break;
    }
  }
  return total;
}

// ---------- Linéarisation ----------

const GRAD_KEYS = ['do', 'puissance', 'crit', 'doCrit', 'pctSorts', 'pctDist', 'pctMelee', 'pctFinaux', 'force', 'intel', 'chance', 'agi',
  'doFeu', 'doEau', 'doTerre', 'doAir', 'doNeutre'];

export function makeCuts(problem, stats, sol) {
  const passives = sol.items.filter(it => it.passive).map(it => it.passive);
  const ctx = ctxOf(problem, passives);
  const base = elementScores(stats, ctx);
  const cuts = [];
  for (const el of problem.cfg.elements) {
    const f0 = Math.log(Math.max(base[el], 1e-9));
    const g = {};
    for (const k of GRAD_KEYS) {
      if (!problem.keys.includes(k)) continue;
      const d = k.startsWith('pct') || k === 'crit' ? 1 : 5;
      const f1 = Math.log(Math.max(elementScores({ ...stats, [k]: (stats[k] || 0) + d }, ctx)[el], 1e-9));
      const gk = (f1 - f0) / d;
      if (Math.abs(gk) > 1e-12) g[k] = gk;
    }
    // Items à passif : effet marginal en log, à stats constantes
    const h = {};
    for (const it of problem.items) {
      if (!it.passive) continue;
      const on = passives.includes(it.passive);
      const other = on ? passives.filter(p => p !== it.passive) : [...passives, it.passive];
      const fo = Math.log(Math.max(elementScores(stats, ctxOf(problem, other))[el], 1e-9));
      const delta = on ? f0 - fo : fo - f0;
      if (Math.abs(delta) > 1e-9) h[it.idx] = delta;
    }
    // t <= f0 + Σ g (T - T0) + Σ h (x - x0)
    let rhs = f0;
    for (const [k, gk] of Object.entries(g)) rhs -= gk * (stats[k] || 0);
    for (const [idx, hv] of Object.entries(h)) if (sol.items.some(it => it.idx === Number(idx))) rhs -= hv;
    cuts.push({ g, h, rhs });
  }
  return cuts;
}

// ---------- Finitions exactes item par item ----------

// Une fois les items choisis, on décide exactement la finition de chacun (une seule par item) :
// over sur une ligne, exo % dommages, exo PA/PM/PO ou rune de transcendance. Les minimums
// (PA, PM, critique visé…) doivent rester tenus ; le reste maximise le gain de dégâts linéarisé.
async function finishItems(solver, problem, sol, grad) {
  const { cfg } = problem;
  const items = sol.items.filter(it => FM_SLOTS.has(it.s));
  const base = solutionStats(problem, { ...sol, fm: {}, trans: {} });
  const rows = [], bounds = [], bins = [], gens = [];
  const contrib = {}; // clé -> liste de [coef, variable]
  const addC = (k, c, v) => (contrib[k] ||= []).push([c, v]);
  let obj = ' obj:';
  const value = k => (grad[k] || 0) * 1000 + 1e-4;
  const heavy = {};
  for (const it of items) {
    const opts = [];
    for (const [k, cap] of Object.entries(it.fmCap)) {
      const kind = it.fmKind[k];
      if (kind === 'over') {
        const o = `o${it.idx}_${k}`, e = `e${it.idx}_${k}`;
        rows.push(` oc${it.idx}_${k}: ${e} - ${cap} ${o} <= 0`);
        bounds.push(` 0 <= ${e} <= ${cap}`);
        gens.push(e); bins.push(o); opts.push(o);
        addC(k, 1, e); obj += term(value(k), e);
      } else {
        const b = `${kind === 'pct' ? 'p' : 'h'}${it.idx}_${k}`;
        bins.push(b); opts.push(b);
        addC(k, cap, b); obj += term(value(k) * cap, b);
        if (kind === 'heavy') (heavy[k] ||= []).push(b);
      }
    }
    for (const r of Object.values(problem.trans)) {
      if (it.l < r.l) continue;
      const t = `t${it.idx}_${r.k}`;
      bins.push(t); opts.push(t);
      addC(r.k, r.v, t); obj += term(value(r.k) * r.v, t);
    }
    // Une finition par item, sauf exo lourd + over si le poids total tient dans 101
    const overs = opts.filter(v => v.startsWith('o'));
    const heavies = opts.filter(v => v.startsWith('h'));
    const others = opts.filter(v => !v.startsWith('o') && !v.startsWith('h'));
    if (heavies.length + others.length) rows.push(` one${it.idx}:${[...heavies, ...others].map(v => ` + ${v}`).join('')} <= 1`);
    if (overs.length + others.length) rows.push(` oneb${it.idx}:${[...overs, ...others].map(v => ` + ${v}`).join('')} <= 1`);
    const overW = Object.keys(it.fmCap).filter(k => it.fmKind[k] === 'over').map(k => term(problem.runeWeight[k], `e${it.idx}_${k}`)).join('');
    for (const h of heavies) {
      const k = h.slice(h.indexOf('_') + 1);
      const cut = cfg.fm.overBudget - Math.max(0, FM_ITEM_WEIGHT - problem.runeWeight[k]);
      if (overW && cut > 0) rows.push(` hv${it.idx}_${k}:${overW} + ${cut} ${h} <= ${cfg.fm.overBudget}`);
    }
  }
  const gelano = cfg.gelanoPaPm && items.find(it => it.id === GELANO);
  if (gelano) rows.push(` gelano: h${gelano.idx}_pm = 1`);
  for (const [k, vs] of Object.entries(heavy)) rows.push(` heavy_${k}:${vs.map(v => ` + ${v}`).join('')} <= 1`);

  const mins = { ...cfg.min };
  if (problem.mode === 'crit' && problem.critTarget > 0) mins.crit = Math.max(mins.crit || 0, problem.critTarget);
  const minRows = [], minBounds = [], minGens = [];
  for (const [k, v] of Object.entries(mins)) {
    if (k === 'resMoy') {
      // rq_r = min(base_r + forgemagie_r, 50), comme dans le modèle principal
      const capped = RES_KEYS.filter(r => contrib[r]);
      for (const r of capped) {
        minRows.push(` rqc_${r}: rq_${r}${contrib[r].map(([c, x]) => term(-c, x)).join('')} <= ${num(base[r] || 0)}`);
        minBounds.push(` -1000 <= rq_${r} <= ${RES_CAP}`);
      }
      const have = RES_KEYS.filter(r => !contrib[r]).reduce((t, r) => t + Math.min(base[r] || 0, RES_CAP), 0) / 5;
      if (capped.length) minRows.push(` m_resMoy:${capped.map(r => ` + 0.2 rq_${r}`).join('')} >= ${num(v - have)}`);
    } else if (DERIVED[k]) {
      const d = derivedMinRows(k, v, c => ({ terms: contrib[c] || [], cst: base[c] || 0 }), 'f');
      minRows.push(...d.rows); minBounds.push(...d.bounds); minGens.push(...d.generals);
    } else if (contrib[k]) minRows.push(` m_${k}:${contrib[k].map(([c, x]) => term(c, x)).join('')} >= ${num(v - (base[k] || 0))}`);
  }
  if (!bins.length) return { perItem: {}, transPerItem: {}, fm: {} };

  // Conditions de port des items portés : la forgemagie ne doit pas les casser (exo PM sur un stuff
  // qui porte une Ceintacé, « PA < 12 ou PM < 6 »). Un groupe ET par binaire, au moins un vrai (big-M).
  for (const it of sol.items) {
    const groups = it.crit;
    if (!groups || !groups.some(atoms => atoms.some(a => contrib[a.key]))) continue;
    const holds = a => { const v = base[a.key] || 0; return (a.min === undefined || v >= a.min) && (a.max === undefined || v <= a.max); };
    const gv = [];
    groups.forEach((atoms, g) => {
      if (atoms.some(a => !contrib[a.key] && !holds(a))) return; // groupe faux quelle que soit la forgemagie
      const z = `cw${it.idx}_${g}`;
      gv.push(z); bins.push(z);
      for (const a of atoms.filter(x => contrib[x.key])) {
        const s = contrib[a.key].map(([c, x]) => term(c, x)).join('');
        const M = 1000 + contrib[a.key].reduce((t, [c]) => t + Math.abs(c), 0);
        const b = base[a.key] || 0;
        if (a.min !== undefined) rows.push(` cwn${it.idx}_${g}_${a.key}:${s} - ${M} ${z} >= ${num(a.min - b - M)}`);
        if (a.max !== undefined) rows.push(` cwx${it.idx}_${g}_${a.key}:${s} + ${M} ${z} <= ${num(a.max - b + M)}`);
      }
    });
    if (gv.length) rows.push(` cw${it.idx}:${gv.map(v => ` + ${v}`).join('')} >= 1`);
  }

  const build = withMins => {
    const g = withMins ? [...gens, ...minGens] : gens;
    return ['Maximize', obj, 'Subject To', ...rows, ...(withMins ? minRows : []),
      ...(rows.length || minRows.length ? [] : [' dummy: 0 x0 >= 0']),
      'Bounds', ...bounds, ...(withMins ? minBounds : []), ...(g.length ? ['General', ' ' + g.join(' ')] : []),
      'Binary', ' ' + bins.join(' '), 'End'].join('\n');
  };
  let r = await solver.solve(build(true), { time_limit: 10 });
  if (r.Status !== 'Optimal') r = await solver.solve(build(false), { time_limit: 10 });

  const v = name => r.Columns?.[name]?.Primal ?? 0;
  const perItem = {}, transPerItem = {}, fm = {};
  const add = (id, k, val) => { (perItem[id] ||= {})[k] = val; fm[k] = (fm[k] || 0) + val; };
  for (const it of items) {
    for (const [k, cap] of Object.entries(it.fmCap)) {
      const kind = it.fmKind[k];
      if (kind === 'over') { const e = Math.round(v(`e${it.idx}_${k}`)); if (e > 0) add(it.id, k, e); }
      else if (v(`${kind === 'pct' ? 'p' : 'h'}${it.idx}_${k}`) > 0.5) add(it.id, k, cap);
    }
    for (const rn of Object.values(problem.trans)) {
      if (it.l >= rn.l && v(`t${it.idx}_${rn.k}`) > 0.5) {
        transPerItem[it.id] = { n: rn.n, k: rn.k, v: rn.v };
        fm[rn.k] = (fm[rn.k] || 0) + rn.v;
      }
    }
  }
  return { perItem, transPerItem, fm };
}

// ---------- Comparatif des options de forgemagie ----------

// Gain de dégâts de chaque option ajoutée seule au stuff final : % dommages, overs, transcendances.
// Les overs sont comparés à poids égal (15, le poids d'1 % de dommages).
export function fmComparison(problem, stats, passives) {
  const ctx = ctxOf(problem, passives, true);
  const base = score(stats, ctx);
  const w = problem.runeWeight;
  const el = problem.cfg.elements[0];
  const over = k => ({ label: `Over +${Math.floor(15 / w[k])} ${STAT_LABEL[k]} (poids 15)`, add: { [k]: Math.floor(15 / w[k]) } });
  const opts = [
    { label: 'Exo +1 % Dommages sorts (poids 15)', add: { pctSorts: 1 } },
    ...attackKeys(problem.cfg.attack).map(k => ({ label: `Exo +1 ${STAT_LABEL[k]} (poids 15)`, add: { [k]: 1 } })),
    over(ELEMENT_STAT[el]), over('puissance'), over(ELEMENT_DO[el]), over('doCrit'), over('crit'),
    ...Object.values(problem.trans).map(r => ({ label: `${r.n} : +${r.v} ${STAT_LABEL[r.k]} (transcendance)`, add: { [r.k]: r.v }, trans: true })),
  ];
  return opts.map(o => {
    const st = { ...stats };
    for (const [k, v] of Object.entries(o.add)) st[k] = (st[k] || 0) + v;
    const gain = score(st, ctx) - base;
    return { label: o.label, trans: !!o.trans, gain, pct: base > 0 ? (100 * gain) / base : 0 };
  }).sort((a, b) => b.gain - a.gain);
}

// ---------- Boucle principale ----------

// Garde par emplacement les K meilleurs items selon plusieurs directions (gradient des dégâts,
// + PA, + PM, + critique), plus les Dofus, les passifs et les items imposés.
const PRUNE_K = 40;

export function rebuildProblem(problem, items) {
  items = items.map((it, idx) => ({ ...it, idx }));
  const useful = new Set(problem.sets.map(s => s.id));
  const bySet = {};
  for (const it of items) if (it.set && useful.has(it.set)) (bySet[it.set] ||= []).push(it.idx);
  const sets = [];
  for (const [id, idxs] of Object.entries(bySet)) {
    if (idxs.length < 2) continue;
    const s = problem.setsById[id];
    const bonus = idxs.map((_, n) => s.b[Math.min(n, s.b.length - 1)] || {});
    bonus.push(s.b[Math.min(idxs.length, s.b.length - 1)] || {});
    sets.push({ id: Number(id), n: s.n, items: idxs, bonus, maxK: idxs.length });
  }
  return { ...problem, items, sets };
}

export function pruneTopK(problem, startStats, K) {
  const g = makeCuts(problem, startStats, { items: [] })[0].g;
  const setMax = {};
  for (const s of problem.sets) setMax[s.id] = s.bonus[s.bonus.length - 1];
  const lin = (it, w) => {
    let v = 0;
    for (const [k, c] of Object.entries(w)) {
      v += c * ((it.st[k] || 0) + (it.fmCap[k] || 0));
      if (it.set && setMax[it.set]) v += c * (setMax[it.set][k] || 0);
    }
    return v;
  };
  const dirs = [g, { ...g, pa: 1 }, { ...g, pm: 1 }, { ...g, pa: 1, pm: 1 }, { ...g, crit: (g.crit || 0) + 0.02 }];
  const keep = new Set();
  const bySlot = {};
  for (const it of problem.items) (bySlot[it.s] ||= []).push(it);
  for (const list of Object.values(bySlot)) {
    for (const w of dirs) [...list].sort((a, b) => lin(b, w) - lin(a, w)).slice(0, K).forEach(it => keep.add(it.id));
    list.filter(it => it.passive || it.s === 'dofus' || isForced(problem.cfg, it)).forEach(it => keep.add(it.id));
  }
  return rebuildProblem(problem, problem.items.filter(it => keep.has(it.id)));
}

// Coupe de Kelley -> ligne { terms, rhs } pour une session persistante
export const cutRow = c => ({
  terms: {
    t: 1,
    ...Object.fromEntries(Object.entries(c.g).map(([k, g]) => [`T_${k}`, -g])),
    ...Object.fromEntries(Object.entries(c.h).map(([i, h]) => [`x${i}`, -h])),
  },
  rhs: c.rhs,
});

// Pré-boucle de Kelley sur la relaxation continue : chaque LP se résout en une fraction de seconde
// et ses tangentes (prises aux stats du point fractionnaire) resserrent l'approximation du log des
// dégâts autour de l'optimum avant le premier MIP, qui coûte, lui, plusieurs secondes. Les tangentes
// restent des majorants valables où qu'on les prenne : le modèle reste le même, il est juste mieux
// approché dès le départ. Renvoie le dernier LP résolu : relaxation du modèle courant (qui n'a que
// plus de coupes), sa borne et ses coûts réduits y restent valables.
const RELAX_ITERS = 12;
async function relaxedCuts(session, problem, cuts, support = null) {
  let prev = Infinity, last = null;
  for (let i = 0; i < RELAX_ITERS; i++) {
    const r = await session.run({ solve_relaxation: true, time_limit: 20 });
    if (!r.optimal) break;
    last = r;
    if (support) for (const it of problem.items) if ((r.cols[`x${it.idx}`]?.Primal ?? 0) > 1e-6) support.add(it.idx);
    // arrêt quand le LP ne bouge plus (les passifs fractionnaires gardent un petit écart)
    if (prev - r.objective < 1e-4) break;
    prev = r.objective;
    const v = name => r.cols[name]?.Primal ?? 0;
    const stats = { ...problem.base };
    for (const k of problem.keys) stats[k] = v(`T_${k}`);
    const items = problem.items.filter(it => it.passive && v(`x${it.idx}`) > 0.5);
    const val = Math.log(Math.max(score(stats, ctxOf(problem, items.map(it => it.passive))), 1e-9));
    if (v('t') - val < 1e-3) break;
    const newCuts = makeCuts(problem, stats, { items });
    cuts.push(...newCuts);
    await session.addCuts(newCuts.map(cutRow));
  }
  return last;
}

// Point de départ ramené sous toutes les coupes (t = min des tangentes au point) : sinon il viole la
// coupe qu'on vient d'y poser et HiGHS doit le réparer, ou l'écarte
export function fitStart(start, cuts) {
  const v = name => start[name]?.Primal ?? start[name] ?? 0;
  let t = Infinity;
  for (const c of cuts) {
    let r = c.rhs;
    for (const [k, g] of Object.entries(c.g)) r += g * v(`T_${k}`);
    for (const [i, h] of Object.entries(c.h)) r += h * v(`x${i}`);
    t = Math.min(t, r);
  }
  return Number.isFinite(t) ? { ...start, t: t - 1e-8 } : start;
}

// Objectif du modèle en un point de départ
const objectiveOf = start => {
  const v = name => start[name]?.Primal ?? start[name] ?? 0;
  return v('t') + RES_KEYS.reduce((s, k) => s + EPS_RES * v(`T_${k}`), 0);
};

// Fixation par coûts réduits (phase 2, tous les items, en partant de la solution de la phase 1) :
// la relaxation continue borne tout stuff qui contient l'item x par z* + d(x) (z* = optimum du LP,
// d = coût réduit de x, négatif). Si cette borne est sous l'objectif du départ, x vaut 0 dans tout
// stuff meilleur que lui : on le fixe à 0, et le MIP ne travaille plus que sur les items restants.
// Renvoie les items fixés et la meilleure borne des stuffs qui en contiennent un.
async function fixByReducedCost(session, problem, lp, start) {
  const zinc = objectiveOf(start);
  const fixed = [];
  let outside = -Infinity;
  for (const it of problem.items) {
    const name = `x${it.idx}`;
    const bound = lp.objective + (lp.reduced[name] || 0);
    if ((lp.cols[name]?.Primal ?? 0) < 1e-9 && bound < zinc - 1e-6) { fixed.push(name); outside = Math.max(outside, bound); }
  }
  if (fixed.length) await session.setBounds(fixed, 0, 0);
  return { fixed, outside };
}

// Boucle de Kelley sur un modèle persistant : coupes ajoutées à chaud, départ sur la solution précédente.
// fast : pré-boucle sur la relaxation continue, points de départ ajustés aux coupes et, avec un départ,
// fixation par coûts réduits (le mode leveling s'en passe : son modèle commun est construit sur les
// coupes des paliers seuls, mesuré plus lent avec les coupes de la relaxation).
// warmup(lp, support) : appelé après la pré-boucle, renvoie un départ et des tangentes trouvés sur un
// sous-problème (warmupSub) ; la relaxation est refaite avec ces tangentes avant la fixation.
export async function kelley(solver, problem, cuts, start, onProgress, phase, fast = false, warmup = null) {
  const session = await solver.open(buildLP(problem, cuts));
  try {
    const begin = () => onProgress({ mode: problem.runName ?? problem.mode, phase, iter: 0, items: problem.items.length });
    if (!warmup) begin();
    const support = warmup ? new Set() : null;
    let lp = fast ? await relaxedCuts(session, problem, cuts, support) : null;
    if (warmup) {
      const w = await warmup(lp, support);
      if (w) {
        start = w.start;
        cuts.push(...w.cuts);
        await session.addCuts(w.cuts.map(cutRow));
        lp = (await relaxedCuts(session, problem, cuts)) || lp;
      }
      begin();
    }
    let fixed = [], outside = -Infinity;
    if (start && fast) {
      start = fitStart(start, cuts);
      if (lp) ({ fixed, outside } = await fixByReducedCost(session, problem, lp, start));
    }
    if (start) await session.warmStart(start);
    let best = null, upper = Infinity;
    for (let iter = 0; iter < problem.cfg.maxIterations; iter++) {
      const r = await session.run({ time_limit: 60, mip_rel_gap: 1e-4, solve_relaxation: false });
      if (r.infeasible || !r.feasible) {
        const why = problem.mode === 'crit' ? `Impossible d'atteindre ${problem.critTarget} % critique avec ces minimums.` : 'Aucun stuff ne respecte ces minimums.';
        throw new Error(r.infeasible ? why : 'Le solveur n\'a pas trouvé de solution à temps.');
      }
      // l'objectif n'est une borne que si l'optimum est prouvé ; avec des items fixés, seulement
      // pour les stuffs sans eux (les autres sont bornés par outside)
      if (r.optimal) upper = Math.min(upper, Math.max(r.objective, outside));
      const cur = readSolution(problem, r.cols);
      const curStats = solutionStats(problem, cur);
      const val = score(curStats, ctxOf(problem, cur.items.filter(it => it.passive).map(it => it.passive)));
      if (!best || val > best.value) best = { ...cur, value: val, cols: r.cols };
      onProgress({ mode: problem.runName ?? problem.mode, phase, iter: iter + 1, value: best.value, items: problem.items.length });
      if (Math.log(best.value) >= upper - 1e-3) break;
      // les nouvelles coupes ont fait passer l'optimum sous la borne des items fixés : on les libère
      if (fixed.length && r.optimal && r.objective < outside) {
        await session.setBounds(fixed, 0, 1);
        fixed = []; outside = -Infinity;
      }
      const newCuts = makeCuts(problem, curStats, cur);
      cuts.push(...newCuts);
      await session.addCuts(newCuts.map(cutRow));
      await session.warmStart(fast ? fitStart(r.cols, cuts) : r.cols);
    }
    return best;
  } finally {
    session.close();
  }
}

// Point « sans item » : seulement des points de carac dans les éléments joués
export function startStatsOf(problem) {
  const { cfg } = problem;
  const startPoints = {};
  for (const el of cfg.elements) startPoints[ELEMENT_STAT[el]] = Math.floor(problem.points / 2.5 / cfg.elements.length);
  return solutionStats(problem, { items: [], points: startPoints, fm: {} });
}

// Tangentes de départ : le point « sans item » plus trois points de stats plausibles pour le niveau,
// pour que la première résolution tombe déjà près de l'optimum.
export function startCuts(problem, startStats) {
  const { cfg } = problem;
  const f = Math.min(cfg.level, 200) / 200;
  const ref = { puissance: 300 * f, do: 25 * f, doCrit: 90 * f, crit: problem.mode === 'crit' ? problem.critTarget : 0, pctSorts: 8 * f, pctDist: 8 * f, pctMelee: 8 * f };
  for (const el of cfg.elements) { ref[ELEMENT_STAT[el]] = 1000 * f; ref[ELEMENT_DO[el]] = 60 * f; }
  const cuts = [...makeCuts(problem, startStats, { items: [] })];
  for (const scale of [0.6, 1, 1.4]) {
    const st = { ...startStats };
    for (const [k, v] of Object.entries(ref)) st[k] = (st[k] || 0) + scale * v;
    cuts.push(...makeCuts(problem, st, { items: [] }));
  }
  return cuts;
}

// Coupes et solution d'un sous-problème (items de sub) renommées vers le problème complet
export const mapCut = (c, mapIdx) => ({ ...c, h: Object.fromEntries(Object.entries(c.h).map(([i, h]) => [mapIdx(+i), h]).filter(([i]) => i !== undefined)) });
export function mapStart(cols, mapIdx, fullSets) {
  const start = {};
  for (const [name, v] of Object.entries(cols)) {
    const m = /^(x|e|ov|pe|tr|g)(\d+)(.*)$/.exec(name);
    start[m ? `${m[1]}${mapIdx(+m[2])}${m[3]}` : name] = v;
  }
  for (const s of fullSets) if (!Object.keys(start).some(k => k.startsWith(`y${s.id}_`))) start[`y${s.id}_0`] = 1;
  return start;
}

// Sous-problème guidé par la relaxation continue : items du support du LP, plus par emplacement les
// meilleurs selon la borne z* + d(x). Petit, donc ses MIP sont rapides : il donne au modèle complet
// un départ presque optimal et les tangentes autour de l'optimum.
const SUB_TOP = 8, SUB_DIR_K = 8;
async function warmupSub(solver, full, cuts, lp, support, onProgress) {
  if (!lp) return null;
  const keep = new Set(support);
  const bySlot = {};
  for (const it of full.items) (bySlot[it.s] ||= []).push(it);
  const bound = it => lp.objective + (lp.reduced[`x${it.idx}`] || 0);
  for (const [slot, list] of Object.entries(bySlot)) {
    [...list].sort((a, b) => bound(b) - bound(a) || a.idx - b.idx).slice(0, SUB_TOP * SLOT_LIMIT[slot]).forEach(it => keep.add(it.idx));
  }
  for (const it of full.items) if (isForced(full.cfg, it)) keep.add(it.idx);
  // et quelques items par direction (PA, PM, critique…) pour que les minimums restent atteignables ;
  // si le sous-problème n'a pas de solution, on l'élargit (élagage de la phase 1)
  for (const K of [SUB_DIR_K, PRUNE_K]) {
    const ids = new Set(pruneTopK(full, startStatsOf(full), K).items.map(it => it.id));
    const chosen = full.items.filter(it => keep.has(it.idx) || ids.has(it.id));
    const sub = rebuildProblem(full, chosen);
    const toFull = chosen.map(it => it.idx);
    const toSub = new Map(toFull.map((i, j) => [i, j]));
    const subCuts = cuts.map(c => mapCut(c, i => toSub.get(i)));
    const n0 = subCuts.length;
    try {
      const best = await kelley(solver, sub, subCuts, null, onProgress, 1, true);
      return { start: mapStart(best.cols, i => toFull[i], full.sets), cuts: subCuts.slice(n0).map(c => mapCut(c, i => toFull[i])) };
    } catch {
      // pas de solution dans le sous-problème : on réessaie plus large
    }
  }
  return null;
}

async function solveMode(solver, game, cfg, mode, onProgress, name = mode) {
  const full = prepare(game, cfg);
  full.setsById = game.sets;
  full.mode = mode;
  full.runName = name;
  full.tight = true; // formulation renforcée (voir buildSections)
  const startStats = startStatsOf(full);

  // 1. Kelley sur la relaxation continue du modèle élagué (LP rapides) : tangentes autour de l'optimum
  //    continu, renommées vers le modèle complet.
  let cuts = startCuts(full, startStats);
  if (full.items.length > 600) {
    const p1 = pruneTopK(full, startStats, PRUNE_K);
    const c1 = startCuts(p1, startStats);
    const session = await solver.open(buildLP(p1, c1));
    try { await relaxedCuts(session, p1, c1); } finally { session.close(); }
    const toFull = new Map(full.items.map(it => [it.id, it.idx]));
    cuts = c1.map(c => mapCut(c, i => toFull.get(p1.items[i].id)));
  }
  // 2. Modèle complet : relaxation, petit sous-problème guidé par elle (départ et tangentes), fixation
  //    par coûts réduits, puis MIP jusqu'à convergence.
  const best = await kelley(solver, full, cuts, null, onProgress, 2, true, (lp, support) => warmupSub(solver, full, cuts, lp, support, onProgress));
  onProgress({ mode: name, phase: 3, iter: 0, value: best.value, items: full.items.length });
  return finalize(solver, full, best);
}

// Dégâts par élément affichés : multipliés par la valeur des PA du stuff, comme score
export const withPa = (scores, ctx, stats) => {
  const f = paFactor(ctx.paCurve, Math.min(PA_CAP, stats.pa || 0));
  return Object.fromEntries(Object.entries(scores).map(([el, v]) => [el, v * f]));
};

// Forgemagie exacte item par item, runes de transcendance, puis stats finales.
// En multi-élément, la pente d'un seul élément met toute la forgemagie dans sa caractéristique
// (les overs ne sont plus revus ensuite) : on essaie la pente de chaque élément et leur moyenne,
// et on garde la forgemagie qui fait le plus de dégâts. Un seul élément : un seul essai, comme avant.
export async function finalize(solver, problem, best) {
  const bestStats = solutionStats(problem, best);
  const passives = best.items.filter(it => it.passive).map(it => it.passive);
  const ctx = ctxOf(problem, passives, true);
  const grads = makeCuts(problem, bestStats, best).map(c => ({ ...c.g }));
  if (grads.length > 1) {
    const avg = {};
    for (const g of grads) for (const [k, v] of Object.entries(g)) avg[k] = (avg[k] || 0) + v / grads.length;
    grads.push(avg);
  }
  // exo PA : ce que rapporte le PA suivant, en partant des PA sans forgemagie (même valeur pour tous les éléments)
  if (problem.paCurve) {
    const pa0 = Math.min(PA_CAP, (bestStats.pa || 0) - (best.fm?.pa || 0));
    const gPa = Math.log(paFactor(problem.paCurve, Math.min(PA_CAP, pa0 + 1)) / Math.max(1e-9, paFactor(problem.paCurve, pa0)));
    for (const g of grads) g.pa = gPa;
  }
  let out = null;
  for (const grad of grads.length ? grads : [{ pa: 0 }]) {
    const finish = await finishItems(solver, problem, best, grad);
    const { perItem, transPerItem, fm } = improveFinishes(problem, best, finish, ctx);
    const final = { ...best, fm, trans: {} };
    const stats = solutionStats(problem, final);
    const realScore = score(stats, ctx);
    if (!out || realScore > out.realScore) out = { problem, final, stats, perItem, transPerItem, passives, realScore, ctx };
  }
  return out;
}

// Les finitions sont choisies avec une pente figée, ce qui met toute la même ligne partout
// (24 % sorts / 6 % distance alors que les deux se multiplient). On améliore item par item en
// recalculant les vrais dégâts : autre ligne de %, autre transcendance… tant que ça rapporte plus
// et que les minimums (et le critique visé) restent tenus.
function improveFinishes(problem, best, finish, ctx) {
  const { cfg } = problem;
  const perItem = structuredClone(finish.perItem);
  const transPerItem = structuredClone(finish.transPerItem);
  const totals = () => {
    const fm = {};
    for (const f of Object.values(perItem)) for (const [k, v] of Object.entries(f)) fm[k] = (fm[k] || 0) + v;
    for (const t of Object.values(transPerItem)) fm[t.k] = (fm[t.k] || 0) + t.v;
    return fm;
  };
  const mins = { ...cfg.min };
  if (problem.mode === 'crit' && problem.critTarget > 0) mins.crit = Math.max(mins.crit || 0, problem.critTarget);
  const ok = st => Object.entries(mins).every(([k, v]) => minValue(st, k) >= v - 1e-6)
    && best.items.every(it => checkCriteria(it.crit, st));
  const evaluate = () => {
    const st = solutionStats(problem, { ...best, fm: totals(), trans: {} });
    return ok(st) ? score(st, ctx) : -Infinity;
  };

  let current = evaluate();
  for (let pass = 0; pass < 6; pass++) {
    let improved = false;
    for (const it of best.items.filter(i => FM_SLOTS.has(i.s))) {
      const fm = perItem[it.id] || {};
      // on ne touche qu'aux items avec une seule finition « légère » (exo %, transcendance ou rien)
      if (Object.keys(fm).some(k => it.fmKind[k] !== 'pct')) continue;
      const options = [{ fm: {}, tr: null }];
      for (const [k, cap] of Object.entries(it.fmCap)) if (it.fmKind[k] === 'pct') options.push({ fm: { [k]: cap }, tr: null });
      for (const r of Object.values(problem.trans)) if (it.l >= r.l) options.push({ fm: {}, tr: { n: r.n, k: r.k, v: r.v } });
      const saved = { fm: perItem[it.id], tr: transPerItem[it.id] };
      let bestOpt = null;
      for (const o of options) {
        perItem[it.id] = o.fm; transPerItem[it.id] = o.tr;
        if (!o.tr) delete transPerItem[it.id];
        const v = evaluate();
        if (v > current + 1e-6) { current = v; bestOpt = o; }
      }
      const keep = bestOpt || saved;
      perItem[it.id] = keep.fm || {};
      if (keep.tr) transPerItem[it.id] = keep.tr; else delete transPerItem[it.id];
      if (bestOpt) improved = true;
    }
    if (!improved) break;
  }
  for (const id of Object.keys(perItem)) if (!Object.keys(perItem[id]).length) delete perItem[id];
  return { perItem, transPerItem, fm: totals() };
}

// Pourquoi chaque exo PA / PM / PO coché est utilisé ou non. Un exo coché n'est jamais imposé :
// le moteur ne le pose que s'il sert un minimum demandé ou, pour les PA, s'il rapporte plus de
// dégâts par tour (courbe des PA) ; sinon une autre finition rapporte plus.
export function exoNotes(cfg, stats, perItem, items = []) {
  const notes = [];
  if (cfg.gelanoPaPm) notes.push({ k: 'pm', used: true, text: 'Exo PM utilisé : imposé sur le Gelano PA PM.' });
  for (const k of SINGLE_EXO) {
    const K = k.toUpperCase();
    if (!cfg.fm[`exo${K}`] || (k === 'pm' && cfg.gelanoPaPm)) continue;
    const used = Object.values(perItem).some(f => f[k]);
    const min = cfg.min[k];
    const have = Math.round(stats[k] || 0);
    if (used && min !== undefined && have - 1 < min) {
      notes.push({ k, used, text: `Exo ${K} utilisé : sans lui tu serais à ${have - 1} ${K}, sous ton minimum de ${min}.` });
    } else if (used && k === 'pa') {
      notes.push({ k, used, text: `Exo PA utilisé : un PA de plus rapporte plus de dégâts par tour que les autres finitions.` });
    } else if (used) {
      notes.push({ k, used, text: `Exo ${K} utilisé : il ne coûte aucun dégât ici, aucune autre finition ne rapportait plus sur cet item.` });
    } else {
      notes.push({ k, used, text: k === 'pa'
        ? (have >= PA_CAP ? `Exo PA non utilisé : tu es à ${have} PA sans lui, et le combat commence au plus à ${PA_CAP} PA.` : `Exo PA non utilisé : à ${have} PA, un PA de plus rapporte moins de dégâts par tour que les finitions choisies.`)
        : min !== undefined
        ? `Exo ${K} non utilisé : ton minimum de ${min} ${K} est atteint sans lui (${have}), et d'autres finitions rapportent plus de dégâts.`
        : `Exo ${K} non utilisé : sans minimum de ${K} demandé, il n'augmente pas les dégâts ; d'autres finitions rapportent plus.` });
    }
  }
  if (cfg.fm.draco) {
    const n = items.filter(it => it.draco).length;
    // plafond effectif, comme la ligne dmax : les copies imposées le relèvent
    const max = Math.max(cfg.fm.dracoMax || 0, cfg.forced.filter(id => items.some(it => it.draco && it.id === id)).length);
    const s = k => (k > 1 ? 's' : '');
    notes.push({ k: 'draco', used: n > 0, text: n === 0
      ? 'Aucune Dracorune : aucun objet converti ne rapporte plus que les objets choisis.'
      : `${n} Dracorune${s(n)} posée${s(n)} sur ${max} autorisée${s(max)}${n >= max ? ', plafond atteint : une de plus rapporterait peut-être plus' : ''}.` });
  }
  return notes;
}

// solver.open(lp) -> session persistante, solver.solve(lp, options) -> résultat ponctuel ;
// les modes de critique tournent en parallèle
export function normalizeConfig(game, config) {
  const cfg = { ...DEFAULT_CONFIG, ...config, fm: { ...DEFAULT_CONFIG.fm, ...config.fm }, min: { ...(config.min ?? DEFAULT_CONFIG.min) } };
  // une finition décochée = valeur max à 0 (le moteur ne la propose pas)
  if (!cfg.fm.pctExoOn) cfg.fm.pctExo = 0;
  if (!cfg.fm.overOn) cfg.fm.overBudget = 0;
  if (!cfg.fm.draco) cfg.fm.dracoMax = 0;
  if (!cfg.elements.length) throw new Error('Choisis au moins un élément.');
  // minimums au-delà du plafond du jeu (12 PA, 6 PM, 6 PO) : ramenés au plafond
  for (const [k, cap] of Object.entries(STAT_CAP)) if (cfg.min[k] > cap) cfg.min[k] = cap;
  // copie imposée d'un objet qui refuse les Dracorunes (config enregistrée) : l'objet lui-même
  cfg.forced = [...new Set(cfg.forced.map(id => (typeof id === 'string' && dracoForbidden(game.items.find(it => it.id === baseIdOf(id))) ? baseIdOf(id) : id)))];
  // sorts cochés : rangés par classe dans l'interface
  if (config.spellsByBreed) cfg.spells = config.spellsByBreed[cfg.breedId] || [];
  if (cfg.gelanoPaPm) {
    const lvl = gelanoLevel(game);
    if (cfg.level < lvl) throw new Error(`Le Gelano demande le niveau ${lvl}.`);
    cfg.forced = [...new Set([...cfg.forced, GELANO])];
    cfg.banned = cfg.banned.filter(id => id !== GELANO);
  }
  return cfg;
}

export const gelanoLevel = game => game.items.find(it => it.id === GELANO)?.l ?? 60;

// Modes de critique essayés. Auto : 100 % (tous les sorts de l'élément), sans critique, et des
// planchers intermédiaires (« critN » : au moins N % de critique du stuff, le critique compte pour sa
// vraie valeur). Les dégâts ne sont pas concaves en (taux de critique × dégâts critiques) : un seul
// plancher libre ne trouve pas toujours le compromis (Eni feu : 70 % bat 50 % et 100 %), d'où
// plusieurs planchers. Mesuré sur des stuffs Huzounet : jusqu'à +5 % face au meilleur de 100 % / sans.
export const CRIT_FLOOR_STEPS = [20, 40];
export function critModes(game, cfg) {
  if (cfg.critMode !== 'auto') return [cfg.critMode];
  const target = problemBase(game, cfg).critTarget;
  const floors = CRIT_FLOOR_STEPS.map(d => target - d).filter(v => v > 0);
  return ['crit', 'noncrit', ...floors.map(v => `crit${v}`)];
}
// Mode du modèle et plancher de critique d'un mode (« crit70 » → crit, 70)
export function parseCritMode(m) {
  const x = /^crit(\d+)$/.exec(m);
  return x ? { mode: 'crit', floor: Number(x[1]) } : { mode: m, floor: null };
}

export async function optimize(solver, game, config, onProgress = () => {}) {
  const cfg = normalizeConfig(game, config);
  const modes = critModes(game, cfg);
  let lastError;
  const runs = (await Promise.all(modes.map(name => {
    const { mode, floor } = parseCritMode(name);
    return solveMode(solver, game, floor === null ? cfg : { ...cfg, critTarget: floor }, mode, onProgress, name)
      .then(r => ({ mode: name, ...r }), e => { lastError = e; return null; });
  }))).filter(Boolean);
  if (!runs.length) throw lastError;
  const chosen = runs.reduce((a, b) => (b.realScore > a.realScore ? b : a));
  return buildResult(cfg, chosen, runs, modes.length > runs.length ? lastError?.message : null);
}

// Résultat affichable d'une résolution finalisée (chosen = sortie de finalize, avec son mode)
export function buildResult(cfg, chosen, runs, failed = null) {
  const { problem, final, stats, perItem, transPerItem, passives, ctx } = chosen;

  const violations = violationsOf(cfg, stats);
  const unmet = final.items.filter(it => !checkCriteria(it.crit, stats)).map(it => it.n);

  return {
    config: cfg,
    items: final.items.map(it => ({
      id: it.id, baseId: it.baseId, draco: it.draco, n: it.n, s: it.s, l: it.l, img: it.img, set: it.set, st: it.st, r: it.r, c: it.c, passive: it.p || 0,
      fm: perItem[it.id] || {}, trans: transPerItem[it.id] || null,
    })),
    points: final.points,
    pointsCost: pointsCost(problem.breed, final.points),
    pointsMax: problem.points,
    setBonuses: final.setBonuses,
    stats,
    score: chosen.realScore,
    elementScores: withPa(elementScores(stats, ctx), ctx, stats),
    ctx: { elements: ctx.elements, attack: ctx.attack, scenario: ctx.scenario, passives },
    spellPicks: problem.spellPicks,
    crit: {
      mode: chosen.mode, target: problem.critTarget,
      runs: runs.map(r => ({ mode: r.mode, score: r.realScore })),
      failed,
    },
    fmComparison: fmComparison(problem, stats, passives),
    exoNotes: exoNotes(cfg, stats, perItem, final.items),
    violations,
    unmetConditions: unmet,
    candidates: problem.items.length,
  };
}

// Minimums demandés non tenus
export function violationsOf(cfg, stats) {
  const got = k => minValue(stats, k);
  return Object.entries(cfg.min).filter(([k, v]) => got(k) < v - 1e-6).map(([k, v]) => ({ key: k, min: v, got: got(k) }));
}

// Refait seulement la forgemagie d'un stuff (items, jets et points de caractéristique figés),
// dans le mode critique choisi à la génération
export async function refinish(solver, game, r) {
  // stuff sauvegardé avant que le moteur connaisse les objets sans Dracorune
  const bad = r.items.find(it => it.draco && dracoForbidden(game.items.find(g => g.id === baseIdOf(it.id))));
  if (bad) throw new Error(`${bad.n} ne peut pas recevoir de Dracorune : relance le calcul du stuff.`);
  const ids = new Set(r.items.map(it => it.id));
  const { mode, floor } = parseCritMode(r.crit.mode);
  const cfg = {
    ...r.config, forced: [...new Set([...r.config.forced, ...ids])], banned: r.config.banned.filter(id => !ids.has(id)),
    ...(floor === null ? {} : { critTarget: floor }),
  };
  const problem = prepare(game, cfg);
  problem.mode = mode;
  const byId = new Map(problem.items.map(it => [it.id, it]));
  const best = { items: r.items.map(it => ({ ...byId.get(it.id), st: it.st })), points: r.points };
  const chosen = { mode: r.crit.mode, ...(await finalize(solver, problem, best)) };
  return buildResult(r.config, chosen, r.crit.runs.map(x => ({ mode: x.mode, realScore: x.score })), r.crit.failed);
}

// Élément automatique : un calcul par élément (le neutre est exclu), on garde celui qui fait le plus
// de dégâts. En multi-élément le moteur maximise l'élément le plus faible : un mélange d'éléments
// ne bat jamais le meilleur élément seul, il suffit donc de comparer les éléments un par un.
// run = optimize ou optimizeLeveling ; en leveling, on compare la moyenne géométrique des paliers.
export const AUTO_ELEMENTS = ['feu', 'eau', 'terre', 'air'];

export async function withAutoElement(run, solver, game, config, onProgress = () => {}) {
  if (!config.autoElement) return run(solver, game, config, onProgress);
  const value = r => (r.tiers ? Math.exp(r.tiers.reduce((t, x) => t + Math.log(Math.max(x.result.score, 1e-9)), 0) / r.tiers.length) : r.score);
  const runs = await Promise.all(AUTO_ELEMENTS.map(el => run(solver, game, { ...config, autoElement: false, elements: [el] },
    p => onProgress({ ...p, mode: `${el}:${p.mode}`, subMode: p.mode, element: el }))
    .then(r => ({ el, r, score: value(r) }), e => ({ el, error: e }))));
  const ok = runs.filter(x => x.r);
  if (!ok.length) throw runs[0].error;
  const best = ok.reduce((a, b) => (b.score > a.score ? b : a));
  best.r.autoElement = { chosen: best.el, runs: runs.map(x => ({ el: x.el, score: x.score ?? null, error: x.error?.message ?? null })) };
  return best.r;
}
