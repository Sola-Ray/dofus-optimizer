// Tests des Dracorunes (src/engine/draco.js) : conversions et copies, sans solveur.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prepare, normalizeConfig } from '../src/engine/optimize.js';
import { convertElement, convertEbene, convertRes, dracoCopies, baseIdOf, copyFromId, keptFrom } from '../src/engine/draco.js';

const game = JSON.parse(readFileSync(new URL('../public/game.json', import.meta.url), 'utf8'));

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
test('copies : métadonnées, jets convertis, pas de doublon ni hors emplacement', () => {
  const it = { id: 7, s: 'cape', l: 100, st: { force: 50, doTerre: 5 }, r: { force: [40, 50], doTerre: [4, 5] } };
  const [c] = dracoCopies(it, { elements: ['air'], min: {} });
  assert.equal(c.id, '7_e_terre_air');
  assert.equal(c.baseId, 7);
  assert.deepEqual(c.st, { agi: 50, doAir: 5 });
  assert.deepEqual(c.r, { agi: [40, 50], doAir: [4, 5] });
  assert.deepEqual(c.draco, { rune: 'Émeraude', kind: 'element', from: 'terre', to: 'air' });
  assert.equal(dracoCopies({ ...it, s: 'dofus' }, { elements: ['air'], min: {} }).length, 0);
  // Ébène et élément redondants si le st converti est identique : une seule copie par st distinct
  const dup = { id: 8, s: 'cape', l: 100, st: { force: 10, intel: 10 } };
  const sts = dracoCopies(dup, { elements: ['air', 'eau'], min: {} }).map(x => JSON.stringify(x.st));
  assert.equal(new Set(sts).size, sts.length);
});
test('Ébène : arithmétique entière (0,7 * 90 flottant donne 62)', () => {
  assert.deepEqual(convertEbene({ force: 90 }), { puissance: 63 });
  assert.deepEqual(convertEbene({ doTerre: 90 }), { do: 63 });
});

test('prepare : copies présentes, aucune sans Dracorune, exos filtrés', () => {
  const on = prepare(game, normalizeConfig(game, { breedId: 7, elements: ['feu'] }));
  const off = prepare(game, normalizeConfig(game, { breedId: 7, elements: ['feu'], fm: { draco: false } }));
  assert.ok(on.items.some(it => it.draco));
  assert.ok(!off.items.some(it => it.draco));
  assert.ok(on.items.every(it => it.baseId !== undefined));
  assert.ok(on.items.filter(it => !it.draco).every(it => it.baseId === it.id));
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
  const q = prepare(game, normalizeConfig(game, { breedId: 7, elements: ['feu'], forced: [id], fm: { draco: false } }));
  assert.ok(q.items.some(it => it.id === id), 'même sans Dracorune');
});
test('normalizeConfig : dracoMax à 0 sans Dracorune', () => {
  assert.equal(normalizeConfig(game, { fm: { draco: false } }).fm.dracoMax, 0);
  assert.equal(normalizeConfig(game, {}).fm.dracoMax, 2);
});
