// Scores du test « optimiseur : bat le stuff Huzounet » (pour mettre SNAPSHOT à jour)
//   node test/snapshot-scores.mjs [pve|none]
import highsLoader from 'highs';
import { readFileSync } from 'node:fs';
import { optimize } from '../src/engine/optimize.js';
import { evaluateStuff } from '../src/engine/edit.js';
import { createSession } from '../src/engine/session.js';
import { huzounetStuffs, huzounetResult } from './huzounet.mjs';

const game = JSON.parse(readFileSync(new URL('../public/game.json', import.meta.url), 'utf8'));
const target = process.argv[2] || 'pve';
const highs = await highsLoader();
const solver = { open: async lp => createSession(highs, lp), solve: async (lp, o) => highs.solve(lp, o) };
const stuffs = huzounetStuffs();
for (const code of ['1Kjm2', '15Y7N']) {
  const r = huzounetResult(game, stuffs.find(s => s.c === code));
  const theirs = evaluateStuff(game, { ...r, config: { ...r.config, target } });
  const ours = await optimize(solver, game, { ...theirs.config, critMode: 'auto' });
  console.log(code, target, 'Huzounet', theirs.score.toFixed(1), 'moteur', ours.score.toFixed(1), ours.crit.mode, `${((ours.score / theirs.score - 1) * 100).toFixed(1)} %`);
}
