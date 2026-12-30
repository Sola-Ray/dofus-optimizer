// Tests du moteur : npm test
//   - stats et jets de sorts comparés à ceux qu'affiche DofusBook pour des stuffs de Huzounet ;
//   - formule de dégâts sur un cas calculé à la main ;
//   - lignes de dégâts gardées par sort (doublons, variantes) ;
//   - optimiseur : au moins aussi bon qu'un stuff Huzounet sous les mêmes contraintes, et score
//     stable (si le modèle change exprès, mettre à jour SNAPSHOT avec la nouvelle valeur).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import highsLoader from 'highs';
import { optimize, refinish, normalizeConfig, critModes, parseCritMode } from '../src/engine/optimize.js';
import { evaluateStuff } from '../src/engine/edit.js';
import { createSession } from '../src/engine/session.js';
import { simulateSpell, spellAtLevel, SPELL_RULES, pveTarget, isZone } from '../src/engine/damage.js';
import { passiveEffect } from '../src/engine/passives.js';
import { huzounetStuffs, huzounetResult } from './huzounet.mjs';
import { totalStat } from '../src/engine/rules.js';

const json = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const game = json('../public/game.json');
const stuffs = huzounetStuffs();
const evaluated = code => evaluateStuff(game, huzounetResult(game, stuffs.find(s => s.c === code)));

// Libellés DofusBook → stats du moteur (Do <élément> affiché = Dommages + Dommages élément)
const DB = {
  PA: s => s.pa, PM: s => s.pm, PO: s => s.po, Critique: s => s.crit, PdV: s => s.vita, 'Vitalité': s => s.vita - 1050,
  Initiative: s => totalStat(s, 'ini'), PP: s => totalStat(s, 'pp'), Tacle: s => totalStat(s, 'tacle'), Fuite: s => totalStat(s, 'fuite'),
  'Esq. PA': s => totalStat(s, 'esqPA'), 'Esq. PM': s => totalStat(s, 'esqPM'), 'Ret. PA': s => totalStat(s, 'retPA'), 'Ret. PM': s => totalStat(s, 'retPM'), Pods: s => totalStat(s, 'pods'),
  Sagesse: s => s.sagesse, Force: s => s.force, Intelligence: s => s.intel, Chance: s => s.chance, 'Agilité': s => s.agi,
  Puissance: s => s.puissance, Dommages: s => s.do, 'Do Critique': s => s.doCrit,
  'Do Neutre': s => s.do + s.doNeutre, 'Do Terre': s => s.do + s.doTerre, 'Do Feu': s => s.do + s.doFeu,
  'Do Eau': s => s.do + s.doEau, 'Do Air': s => s.do + s.doAir,
  '% Do Sorts': s => s.pctSorts, '% Do Mélée': s => s.pctMelee, '% Do Dist': s => s.pctDist, '% Do Armes': s => s.pctArmes,
  '%Ré Neutre': s => s.resNeutre, '% Ré Terre': s => s.resTerre, '% Ré Feu': s => s.resFeu, '% Ré Eau': s => s.resEau, '% Ré Air': s => s.resAir,
  'Ré Neutre': s => s.rfNeutre, 'Ré Terre': s => s.rfTerre, 'Ré Feu': s => s.rfFeu, 'Ré Eau': s => s.rfEau, 'Ré Air': s => s.rfAir,
};
const zero = st => new Proxy(st, { get: (t, k) => t[k] || 0 });

test('stats totales identiques à DofusBook', () => {
  for (const [code, expected] of Object.entries(json('./fixtures/dofusbook-stats.json').stuffs)) {
    const st = zero(evaluated(code).stats);
    for (const [label, f] of Object.entries(DB)) {
      if (expected[label] === undefined) continue;
      assert.equal(Math.round(f(st)), expected[label], `${code} ${label}`);
    }
  }
});

test('jets des sorts identiques à DofusBook (sorts sans cumul)', () => {
  for (const [code, spells] of Object.entries(json('./fixtures/dofusbook-spells.json').stuffs)) {
    const r = evaluated(code);
    const ctx = { elements: r.config.elements, attack: r.config.attack, scenario: 'moyen', passives: [] };
    for (const [id, exp] of Object.entries(spells)) {
      if (SPELL_RULES[id]?.stack) continue; // le moteur ajoute un cumul moyen, DofusBook affiche le jet de base
      const res = simulateSpell(spellAtLevel(game.spells[id], 200), r.stats, ctx, {});
      const n = res.rows.normal.find(x => x.kind !== 'soin'), c = res.rows.crit.find(x => x.kind !== 'soin');
      assert.deepEqual([n.min, n.max], exp.normal, `${code} ${exp.n} normal`);
      assert.deepEqual([c.min, c.max], exp.crit, `${code} ${exp.n} critique`);
    }
  }
});

test('formule de dégâts : cas calculé à la main', () => {
  const spell = { id: -1, cc: 0, pa: 3, lines: [{ k: 'dmg', el: 'feu', min: 100, max: 100, crit: false }] };
  const stats = { intel: 900, puissance: 100, do: 20, doFeu: 30, pctSorts: 10, pctDist: 10 };
  const ctx = { elements: ['feu'], attack: 'dist', scenario: 'moyen', passives: [] };
  // ordre du client (résistances avant les %) : floor(100 × 11) + 50 = 1150 ; (1150 − 10) × 0,8 = 912 ;
  // × 1,1 × 1,1 = 1103,52 → 1103
  const res = simulateSpell(spell, stats, ctx, { resFeu: 20, rfFeu: 10 });
  assert.equal(res.rows.normal[0].min, 1103);
  // en mêlée, le % distance ne compte pas : 912 × 1,1 = 1003,2 → 1003
  assert.equal(simulateSpell(spell, stats, { ...ctx, attack: 'melee' }, { resFeu: 20, rfFeu: 10 }).rows.normal[0].min, 1003);
  // mixte : un coup sur deux de chaque, moyenne des deux % : 912 × 1,1 × (1 + (10 + 20) / 200) = 1153,68 → 1153
  assert.equal(simulateSpell(spell, { ...stats, pctMelee: 20 }, { ...ctx, attack: 'mixte' }, { resFeu: 20, rfFeu: 10 }).rows.normal[0].min, 1153);
});

test('Ébène en mode mixte : distance et mêlée se déclenchent autant, entre les deux modes purs', () => {
  const eb = attack => passiveEffect(18629, 'moyen', { attack, play: { aoe: 0, contact: 1, ranged: 1 } });
  const [d, m, x] = [eb('dist'), eb('melee'), eb('mixte')];
  assert.ok(Math.abs(x.pctDist - x.pctMelee) < 1e-9);
  assert.ok(x.pctDist > d.pctDist && x.pctDist < m.pctDist);
  assert.ok(x.poison > d.poison);
});

test('Bellaphone : une seule variante par sort, zones renseignées', () => {
  const rolls = id => spellAtLevel(game.spells[id], 200).lines.filter(l => l.k !== 'soin' && !l.crit).map(l => [l.min, l.max]);
  assert.deepEqual(rolls(33311), [[23, 26]]); // Pyrolyse : Bellaura de taille 2, pas la somme des trois tailles
  assert.deepEqual(rolls(33231), [[39, 43]]); // Funérailles : sans le bonus « seul ennemi »
  assert.deepEqual(rolls(33200), [[34, 38]]); // Khamsin : joué par un sous-sort
  assert.equal(isZone(game.spells[33311]), true);
  assert.equal(isZone(game.spells[33198]), false); // Zéphyr : une case
});

test('profil PvE : résistances des monstres et sorts de zone', () => {
  const t = pveTarget(game, 200);
  assert.ok(t.n > 100, 'assez de monstres au niveau 200');
  for (const el of ['feu', 'eau', 'terre', 'air']) assert.ok(t.res[el] > 0 && t.res[el] < 50, `rés. ${el} plausible`);
  assert.equal(pveTarget(game, 200, 1).zone, 1, 'une zone sur 1 ennemi ne rapporte rien de plus');
  assert.ok(isZone(game.spells[12941]) === false && isZone(game.spells[25856]) === false, 'Vacarme et un piège mono-cellule ne sont pas des zones');
});

test('lignes de dégâts gardées par sort', () => {
  const count = id => spellAtLevel(game.spells[id], 200).lines.filter(l => (l.k === 'dmg' || l.k === 'vol') && !l.crit).length;
  assert.equal(count(25856), 1, 'Vacarme : la variante Feu Follet ne compte pas');
  assert.equal(count(32446), 2, 'Flèche Dévorante : lignes réservées aux états écartées');
  assert.equal(count(13438), 2, 'Dagues Boomerang : vrai second coup');
  assert.equal(count(23723), 1, 'Ydra : les sous-sorts selon la lance sont des variantes');
  assert.equal(count(13292), 1, 'Sables du Temps : les rebonds frappent d’autres cibles');
  assert.equal(count(12941), 1, 'Piège à Fragmentation : une cible n’est que dans une zone du piège');
  assert.equal(count(12988), 4, 'Défiance : le glyphe frappe dans 4 éléments');
});

test('paliers de panoplie : b[n] = bonus à n objets', () => {
  const katcheur = Object.values(game.sets).find(s => /Katcheur/.test(s.n));
  assert.equal(katcheur.b[2].pa, undefined, 'Katcheur ×2 sans PA');
  assert.equal(katcheur.b[3].pa, 1, 'Katcheur ×3 : +1 PA');
});

// Stuff trouvé par le moteur pour Huppermage eau / air (1Vewf) : la Ceintacé demande PA < 12 ou PM < 6.
// La forgemagie finale ajoutait un exo PM gratuit et passait à 12 PA / 6 PM, condition cassée.
const CEINTACE_STUFF = [30949, 15701, 13642, 15698, 18592, 15699, 13641, 18591, 739, 7043, 7115, 7754, 13825, 22013, 13673, 20358];

test('forgemagie finale : conditions de port respectées', { timeout: 120_000 }, async () => {
  const highs = await highsLoader();
  const solver = { open: async lp => createSession(highs, lp), solve: async (lp, o) => highs.solve(lp, o) };
  const config = normalizeConfig(game, {
    breedId: 17, elements: ['eau', 'air'], min: { pa: 12, pm: 5, po: 5 },
    fm: { pctExoOn: false, overOn: false, transcendance: false, exoPA: true, exoPM: true, exoPO: true },
  });
  const byId = new Map(game.items.map(it => [it.id, it]));
  const items = CEINTACE_STUFF.map(id => { const gi = byId.get(id); return { ...gi, passive: gi.p || 0, fm: {}, trans: null }; });
  const r = await refinish(solver, game, { config, items, points: { chance: 300, agi: 300 }, crit: { mode: 'crit', runs: [], failed: null } });
  assert.deepEqual(r.unmetConditions, []);
  assert.ok(r.stats.pa < 12 || r.stats.pm < 6, `${r.stats.pa} PA / ${r.stats.pm} PM`);
  assert.deepEqual(r.violations, []);
});

// Score attendu du moteur sur un stuff Huzounet donné, mêmes contraintes (voir compare-huzounet.mjs),
// contre la cible PvE générique (défaut). Mettre à jour avec node test/snapshot-scores.mjs.
// Iop terre : plancher à 55 % de critique. Eni feu : compromis à 70 %. Iop terre reste 0,5 % sous
// Huzounet : son stuff joue 26 % de critique, ce qu'aucun mode ne couvre (sans critique compte 0, les
// planchers s'arrêtent à 55 %) ; d'où la marge de 1 %. Sans cible : 1 448,7 et 1 048,8.
const SNAPSHOT = { '1Kjm2': [1272.0, 'crit55'], '15Y7N': [1796.0, 'crit70'] };
const BEAT_MARGIN = 0.01;

test('mode critique auto : 100 %, sans, et deux planchers intermédiaires', () => {
  const cfg = normalizeConfig(game, { breedId: 7, elements: ['feu'], critMode: 'auto' });
  assert.deepEqual(critModes(game, cfg), ['crit', 'noncrit', 'crit70', 'crit50']);
  assert.deepEqual(parseCritMode('crit70'), { mode: 'crit', floor: 70 });
  assert.deepEqual(parseCritMode('noncrit'), { mode: 'noncrit', floor: null });
});

test('minimums sur des stats calculées (fuite, prospection) tenus comme en jeu', { timeout: 300_000 }, async () => {
  const highs = await highsLoader();
  const solver = { open: async lp => createSession(highs, lp), solve: async (lp, o) => highs.solve(lp, o) };
  // une seule passe, sans Dracorune : on vérifie les minimums, pas l'optimum (sinon 60 s de MIP par passe)
  const min = { pa: 11, pm: 5, fuite: 130, pp: 180 };
  const r = await optimize(solver, game, { breedId: 8, elements: ['terre'], attack: 'melee', critMode: 'noncrit', maxIterations: 1, fm: { draco: false }, min });
  assert.deepEqual(r.violations, []);
  // fuite totale = fuite des items + floor(agilité / 10) ; prospection = items + floor(chance / 10) + 100
  assert.equal(totalStat(r.stats, 'fuite'), (r.stats.fuite || 0) + Math.floor(r.stats.agi / 10));
  assert.ok(totalStat(r.stats, 'fuite') >= 130 && totalStat(r.stats, 'pp') >= 180);
});

test('optimiseur : bat le stuff Huzounet, score stable', { timeout: 600_000 }, async () => {
  const highs = await highsLoader();
  const solver = { open: async lp => createSession(highs, lp), solve: async (lp, o) => highs.solve(lp, o) };
  for (const [code, [expected, mode]] of Object.entries(SNAPSHOT)) {
    const theirs = evaluated(code);
    const ours = await optimize(solver, game, { ...theirs.config, critMode: 'auto' });
    assert.equal(ours.crit.mode, mode, `${code} : mode critique choisi`);
    assert.deepEqual(ours.violations, [], `${code} : minimums tenus`);
    assert.deepEqual(ours.unmetConditions, [], `${code} : conditions de port`);
    assert.ok(ours.score >= theirs.score * (1 - BEAT_MARGIN),`${code} : ${ours.score} < Huzounet ${theirs.score}`);
    assert.ok(Math.abs(evaluateStuff(game, ours).score - ours.score) < 1e-6 * ours.score, `${code} : réévaluation identique`);
    assert.ok(Math.abs(ours.score / expected - 1) < 0.005, `${code} : score ${ours.score.toFixed(1)}, attendu ${expected}`);
  }
});
