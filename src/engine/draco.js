// Dracorunes (MàJ 3.8) : conversions de lignes d'objet et copies « draconisées » pour le moteur.
// Module pur (pas de solveur) ; règles et choix : docs/superpowers/specs/2026-11-17-dracorunes-design.md
import { ELEMENT_RES, ELEMENT_RF, CARACS, FM_SLOTS, STAT_LABEL } from './rules.js';

// Élément -> [carac, dommages]. Le neutre n'est pas une cible : le moteur le joue en Force (donc terre).
export const DRACO_ELEMENTS = { terre: ['force', 'doTerre'], feu: ['intel', 'doFeu'], eau: ['chance', 'doEau'], air: ['agi', 'doAir'] };
// Ce que fait la conversion, en toutes lettres (« Intelligence → Force »)
export function dracoText(d) {
  if (d.kind === 'ebene') return 'Éléments → Puissance et Dommages';
  if (d.kind === 'ivoire') return `${STAT_LABEL[ELEMENT_RES[d.from]]} → ${STAT_LABEL[ELEMENT_RES[d.to]]}`;
  return `${STAT_LABEL[DRACO_ELEMENTS[d.from][0]]} → ${STAT_LABEL[DRACO_ELEMENTS[d.to][0]]}`;
}
// Nom de la rune si connu, sinon « (Carac source → Carac cible) »
export const dracoName = d => d.rune || `(${dracoText(d)})`;
export const DRACO_RES = ['feu', 'eau', 'terre', 'air', 'neutre'];
// Nom de rune par élément cible (objets 31564 à 31573 de DofusDB, 3.8).
export const DRACO_RUNES = { terre: 'Ocre', feu: 'Pourpre', eau: 'Turquoise', air: 'Émeraude', ebene: 'Ébène', ivoire: 'Ivoire' };

const DO_KEYS = ['doTerre', 'doFeu', 'doEau', 'doAir'];
const EBENE_PCT = 70; // Puissance et dommages = 70 % du plus haut, en entiers (0,7 * 90 flottant donne 62) ; arrondi inférieur à vérifier en jeu

const has = (st, k) => (st[k] || 0) !== 0;
const clean = o => { for (const k of Object.keys(o)) if (!o[k]) delete o[k]; return o; };

// Une ligne de l'objet est-elle présente pour cet élément (carac ou dommages non nuls) ?
const presentElement = (st, el) => DRACO_ELEMENTS[el].some(k => has(st, k));
const presentRes = (st, el) => has(st, ELEMENT_RES[el]) || has(st, ELEMENT_RF[el]);

// Déplace des clés dans un objet de valeurs (sans test de présence).
function moveKeys(o, pairs) {
  const out = { ...o };
  for (const [a, b] of pairs) if (a in out) { out[b] = (out[b] || 0) + out[a]; delete out[a]; }
  return clean(out);
}
const elementPairs = (from, to) => DRACO_ELEMENTS[from].map((k, i) => [k, DRACO_ELEMENTS[to][i]]);
const resPairs = (from, to) => [[ELEMENT_RES[from], ELEMENT_RES[to]], [ELEMENT_RF[from], ELEMENT_RF[to]]];

// Ébène sur un objet de valeurs : retire caracs et dommages positifs, ajoute Puissance / dommages.
function ebeneKeys(o) {
  const out = { ...o };
  const best = keys => Math.max(0, ...keys.map(k => out[k] > 0 ? out[k] : 0));
  const pu = Math.floor(best(CARACS) * EBENE_PCT / 100), dom = Math.floor(best(DO_KEYS) * EBENE_PCT / 100);
  for (const k of [...CARACS, ...DO_KEYS]) if (out[k] > 0) delete out[k];
  if (pu) out.puissance = (out.puissance || 0) + pu;
  if (dom) out.do = (out.do || 0) + dom;
  return clean(out);
}

// Applique une conversion aux jets : fourchettes [min, max] traitées comme deux objets de valeurs.
function mapRolls(r, fn) {
  if (!r) return r;
  const lo = {}, hi = {};
  for (const [k, [a, b]] of Object.entries(r)) { lo[k] = a; hi[k] = b; }
  const l = fn(lo), h = fn(hi), out = {};
  for (const k of new Set([...Object.keys(l), ...Object.keys(h)])) out[k] = [l[k] || 0, h[k] || 0];
  return out;
}

export function convertElement(st, from, to) {
  if (!presentElement(st, from) || presentElement(st, to)) return null;
  return moveKeys(st, elementPairs(from, to));
}
export function convertEbene(st) {
  if (![...CARACS, ...DO_KEYS].some(k => st[k] > 0)) return null;
  return ebeneKeys(st);
}
export function convertRes(st, from, to) {
  if (!presentRes(st, from) || presentRes(st, to)) return null;
  return moveKeys(st, resPairs(from, to));
}

export const copyId = (baseId, code) => `${baseId}_${code}`;
export const baseIdOf = id => typeof id === 'number' ? id : Number(String(id).split('_')[0]);
export const keptFrom = (prevItems, it) =>
  prevItems.some(p => p.id === it.id) || (it.baseId != null && prevItems.some(p => p.id === it.baseId));
export const isForced = (cfg, it) => cfg.forced.includes(it.id) || cfg.forced.includes(it.baseId);

// Objets que le jeu interdit de draconiser : effet 4280 de DofusDB, gardé en texte dans `x`
// (Volkorne, Nocturlabe, Boréale).
export const dracoForbidden = item => !!item?.x?.includes('Dracorune impossible');

// Construit la copie d'un objet pour un code donné, ou null si la conversion est impossible.
function makeCopy(item, kind, from, to) {
  if (dracoForbidden(item)) return null;
  let fn, code, rune;
  if (kind === 'element') {
    if (!convertElement(item.st, from, to)) return null;
    const pairs = elementPairs(from, to);
    fn = o => moveKeys(o, pairs); code = `e_${from}_${to}`; rune = DRACO_RUNES[to] ?? null;
  } else if (kind === 'ebene') {
    if (!convertEbene(item.st)) return null;
    fn = ebeneKeys; code = 'ebene'; rune = DRACO_RUNES.ebene;
  } else {
    if (!convertRes(item.st, from, to)) return null;
    const pairs = resPairs(from, to);
    fn = o => moveKeys(o, pairs); code = `r_${from}_${to}`; rune = DRACO_RUNES.ivoire;
  }
  const copy = { ...item, id: copyId(item.id, code), baseId: item.id, st: fn(item.st),
    draco: { rune, kind, from: from ?? null, to: to ?? null } };
  if (item.r) copy.r = mapRolls(item.r, fn);
  return copy;
}

// Régénère une copie à partir de son id (refinish / forced), sans filtre d'utilité.
export function copyFromId(item, id) {
  const [, kind, from, to] = String(id).split('_');
  if (kind === 'e') return makeCopy(item, 'element', from, to);
  if (kind === 'ebene') return makeCopy(item, 'ebene');
  if (kind === 'r') return makeCopy(item, 'ivoire', from, to);
  return null;
}

const stKey = st => JSON.stringify(Object.keys(st).sort().map(k => [k, st[k]]));

// Copies utiles d'un objet déjà roulé (`item.st`) selon la config.
export function dracoCopies(item, cfg) {
  if (!FM_SLOTS.has(item.s)) return [];
  const elements = cfg.elements || [], min = cfg.min || {};
  const targets = [...new Set(elements.map(e => e === 'neutre' ? 'terre' : e))];
  const seen = new Set([stKey(item.st)]);
  const out = [];
  const add = copy => {
    if (!copy) return;
    const key = stKey(copy.st);
    if (seen.has(key)) return;
    seen.add(key); out.push(copy);
  };
  for (const to of targets) {
    if (presentElement(item.st, to)) continue;
    for (const from of Object.keys(DRACO_ELEMENTS)) if (from !== to && presentElement(item.st, from)) add(makeCopy(item, 'element', from, to));
  }
  if (elements.length >= 2) add(makeCopy(item, 'ebene'));
  for (const to of DRACO_RES) {
    if (!min[ELEMENT_RES[to]] && !min[ELEMENT_RF[to]]) continue;
    if (presentRes(item.st, to)) continue;
    for (const from of DRACO_RES) if (from !== to && presentRes(item.st, from)) add(makeCopy(item, 'ivoire', from, to));
  }
  return out;
}
