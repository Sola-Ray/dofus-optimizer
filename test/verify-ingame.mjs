// Vérifie la formule de dégâts sur des jets relevés en jeu (journal de combat).
//   node test/verify-ingame.mjs <relevés.json>
// Format du fichier (une ou plusieurs séries) :
//   [{ "note": "Eni feu, Mot Interdit sur un Bouftou",
//      "stats": { "intel": 1100, "puissance": 150, "do": 20, "doFeu": 40, "doCrit": 30,
//                 "pctSorts": 10, "pctDist": 15, "pctFinaux": 0 },
//      "attack": "dist",                       // ou "melee"
//      "line": { "el": "feu", "min": 31, "max": 35 },   // jet de base du sort (ou "spell": id)
//      "crit": false,
//      "target": { "res": 20, "rf": 10, "resCrit": 0 },  // résistances de la cible dans l'élément
//      "observed": [512, 530, 498, …] }]       // dégâts lus dans le journal, un par coup
// Pour chaque hypothèse d'ordre et d'arrondi, le script dit quelle part des jets elle peut produire,
// puis, avec la formule retenue, si les jets de base sont tirés uniformément (khi-deux).
import { readFileSync } from 'node:fs';
import { ELEMENT_STAT, ELEMENT_DO } from '../src/engine/rules.js';
import { spellAtLevel } from '../src/engine/damage.js';

const F = Math.floor;
// base = floor(jet × carac + Dommages) (vérifié sur DofusBook), pct = % sorts × % distance / mêlée,
// fin = % dommages finaux, rf / res = résistances fixe et en % de la cible
const H = {
  'moteur (client 2.48) : − fixe, × (1 − %rés), floor, × pct × fin, floor': (b, pct, fin, rf, res) => F(F(Math.max(0, b - rf) * (1 - res)) * pct * fin),
  'client, finaux arrondis à part': (b, pct, fin, rf, res) => F(F(F(Math.max(0, b - rf) * (1 - res)) * fin) * pct),
  'ancien moteur : × pct × fin, floor, − fixe, × (1 − %rés), floor': (b, pct, fin, rf, res) => F(Math.max(0, F(b * pct * fin) - rf) * (1 - res)),
  '% avant résistances, floor à chaque %': (b, pct, fin, rf, res) => F(Math.max(0, F(F(b * pct) * fin) - rf) * (1 - res)),
  '% rés avant la rés. fixe': (b, pct, fin, rf, res) => F(Math.max(0, F(b * (1 - res)) - rf) * pct * fin),
  'arrondi au plus proche': (b, pct, fin, rf, res) => Math.round(Math.round(Math.max(0, b - rf) * (1 - res)) * pct * fin),
};

const series = JSON.parse(readFileSync(process.argv[2], 'utf8'));
let game;
for (const s of [].concat(series)) {
  let line = s.line;
  if (!line && s.spell) {
    game ||= JSON.parse(readFileSync(new URL('../public/game.json', import.meta.url), 'utf8'));
    line = spellAtLevel(game.spells[s.spell], s.level || 200).lines.find(l => (l.k === 'dmg' || l.k === 'vol') && l.crit === !!s.crit);
  }
  const st = s.stats, el = line.el, t = s.target || {};
  const m = (100 + (st[ELEMENT_STAT[el]] || 0) + (st.puissance || 0)) / 100;
  const fixed = (st.do || 0) + (st[ELEMENT_DO[el]] || 0) + (s.crit ? st.doCrit || 0 : 0);
  const pct = (1 + (st.pctSorts || 0) / 100) * (1 + (st[s.attack === 'melee' ? 'pctMelee' : 'pctDist'] || 0) / 100);
  const fin = 1 + (st.pctFinaux || 0) / 100;
  const rf = (t.rf || 0) + (s.crit ? t.resCrit || 0 : 0), res = Math.min(t.res || 0, 100) / 100;
  const rolls = [];
  for (let r = line.min; r <= line.max; r++) rolls.push(r);
  console.log(`\n${s.note || ''} : jet ${line.min}-${line.max} ${el}${s.crit ? ' critique' : ''}, ${s.observed.length} coups relevés`);
  const rows = [];
  for (const [name, h] of Object.entries(H)) {
    const values = rolls.map(r => h(F(r * m + fixed), pct, fin, rf, res));
    const ok = s.observed.filter(v => values.includes(v)).length;
    rows.push({ hypothèse: name, 'min-max': `${Math.min(...values)}-${Math.max(...values)}`, expliqués: `${ok}/${s.observed.length}` });
  }
  console.table(rows);
  // Uniformité, avec la première hypothèse qui explique tout
  const fit = Object.entries(H).find(([, h]) => s.observed.every(v => rolls.some(r => h(F(r * m + fixed), pct, fin, rf, res) === v)));
  if (!fit) { console.log('Aucune hypothèse n’explique tous les coups : vérifier les stats saisies (buffs, état, distance).'); continue; }
  const value = r => fit[1](F(r * m + fixed), pct, fin, rf, res);
  // valeurs possibles et probabilité de chacune si le jet est uniforme
  const prob = new Map();
  for (const r of rolls) prob.set(value(r), (prob.get(value(r)) || 0) + 1 / rolls.length);
  const count = new Map();
  for (const v of s.observed) count.set(v, (count.get(v) || 0) + 1);
  const n = s.observed.length;
  let chi = 0;
  for (const [v, p] of prob) chi += ((count.get(v) || 0) - n * p) ** 2 / (n * p);
  const dof = prob.size - 1;
  // seuil du khi-deux à 5 % (approximation de Wilson-Hilferty)
  const crit = dof * (1 - 2 / (9 * dof) + 1.645 * Math.sqrt(2 / (9 * dof))) ** 3;
  console.log(`Formule retenue : ${fit[0]}. Uniformité : khi-deux ${chi.toFixed(1)} pour ${dof} degrés de liberté (seuil 5 % : ${crit.toFixed(1)}) → ${chi <= crit ? 'compatible avec un tirage uniforme' : 'tirage NON uniforme'}${n < 5 * prob.size ? ` (peu de coups : viser au moins ${5 * prob.size})` : ''}.`);
  const mean = s.observed.reduce((a, b) => a + b, 0) / n, expected = [...prob].reduce((a, [v, p]) => a + v * p, 0);
  console.log(`Moyenne relevée ${mean.toFixed(1)}, attendue ${expected.toFixed(1)}.`);
}
