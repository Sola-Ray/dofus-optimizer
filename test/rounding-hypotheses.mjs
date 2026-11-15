// Quelles positions d'arrondi reproduisent les jets DofusBook ? node test/rounding-hypotheses.mjs
import { readFileSync } from 'node:fs';
import { spellAtLevel, SPELL_RULES, applyPassives } from '../src/engine/damage.js';
import { evaluateStuff } from '../src/engine/edit.js';
import { huzounetStuffs, huzounetResult } from './huzounet.mjs';
import { ELEMENT_STAT, ELEMENT_DO } from '../src/engine/rules.js';
const json = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const game = json('../public/game.json');
const stuffs = huzounetStuffs();
const F = Math.floor, R = Math.round, T = Math.trunc;
// h(roll, m, fixed, a, b) : a = (1 + % sorts), b = (1 + % distance/mêlée)
const H = {
  'actuel : floor(floor(base) × a × b)': (r, m, f, a, b) => F(F(r * m + f) * a * b),
  'floor à chaque multiplicateur': (r, m, f, a, b) => F(F(F(r * m + f) * a) * b),
  'floor(r×m) + fixe, puis floor(×a×b)': (r, m, f, a, b) => F((F(r * m) + f) * a * b),
  'sans arrondi de base': (r, m, f, a, b) => F((r * m + f) * a * b),
  'arrondi au plus proche': (r, m, f, a, b) => R(R(r * m + f) * a * b),
  'floor(r×m) + fixe, floor à chaque mult.': (r, m, f, a, b) => F(F((F(r * m) + f) * a) * b),
  'additifs : floor(base × (a + b − 1))': (r, m, f, a, b) => F(F(r * m + f) * (a + b - 1)),
};
const score = Object.fromEntries(Object.keys(H).map(k => [k, { ok: 0, n: 0, nontrivial: 0 }]));
for (const [code, spells] of Object.entries(json('./fixtures/dofusbook-spells.json').stuffs)) {
  const r = evaluateStuff(game, huzounetResult(game, stuffs.find(s => s.c === code)));
  const { stats: s } = applyPassives({ ...r.stats }, [], 'moyen');
  const a = 1 + (s.pctSorts || 0) / 100, b = 1 + (s[r.config.attack === 'melee' ? 'pctMelee' : 'pctDist'] || 0) / 100;
  for (const [id, exp] of Object.entries(spells)) {
    if (SPELL_RULES[id]?.stack) continue;
    const sp = spellAtLevel(game.spells[id], 200);
    const best = r.config.elements[0];
    for (const crit of [false, true]) {
      const l = sp.lines.find(x => (x.k === 'dmg' || x.k === 'vol') && x.crit === crit);
      if (!l) continue;
      const el = l.el === 'best' ? best : l.el;
      const m = (100 + (s[ELEMENT_STAT[el]] || 0) + (s.puissance || 0)) / 100;
      const f = (s.do || 0) + (s[ELEMENT_DO[el]] || 0) + (crit ? s.doCrit || 0 : 0);
      const want = crit ? exp.crit : exp.normal;
      const results = Object.values(H).map(h => [h(l.min, m, f, a, b), h(l.max, m, f, a, b)].join());
      const discriminating = new Set(results).size > 1;
      for (const [k, h] of Object.entries(H)) {
        const got = [h(l.min, m, f, a, b), h(l.max, m, f, a, b)];
        score[k].n++; if (discriminating) score[k].nontrivial++;
        if (got[0] === want[0] && got[1] === want[1]) score[k].ok++;
      }
    }
  }
}
console.table(score);
