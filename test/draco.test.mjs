// Tests des Dracorunes (src/engine/draco.js) : conversions et copies, sans solveur.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import highsLoader from 'highs';
import { prepare, normalizeConfig, buildSections, optimize, refinish, exoNotes } from '../src/engine/optimize.js';
import { placeItem, alternatives } from '../src/engine/edit.js';
import { equippedWeapon } from '../src/engine/rotation.js';
import { createSession } from '../src/engine/session.js';
import { changeRows } from '../src/engine/leveling.js';
import { convertElement, convertEbene, convertRes, dracoCopies, baseIdOf, copyFromId, keptFrom } from '../src/engine/draco.js';

const solver = {
  open: async lp => createSession(await highs, lp),
  solve: async (lp, o) => (await highs).solve(lp, o),
};
const highs = highsLoader();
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
test('« Dracorune impossible » : aucune copie, même imposée', async () => {
  const locked = game.items.filter(it => it.x?.includes('Dracorune impossible'));
  assert.ok(locked.length >= 11);
  const ring = locked.find(it => it.n === 'Anneau Volkorne');
  const id = `${ring.id}_e_eau_feu`;
  assert.equal(copyFromId(ring, id), null);
  const cfg = normalizeConfig(game, { breedId: 7, elements: ['feu', 'air'], min: { resFeu: 20 }, forced: [id] });
  assert.deepEqual(cfg.forced, [ring.id]);
  const ids = new Set(locked.map(it => it.id));
  const p = prepare(game, cfg);
  assert.ok(p.items.some(it => it.draco));
  assert.deepEqual(p.items.filter(it => it.draco && ids.has(it.baseId)).map(it => it.id), []);
  // ancien stuff sauvegardé : message clair plutôt qu'un calcul faux
  await assert.rejects(refinish(solver, game, { items: [{ id, n: ring.n, draco: {} }] }), /ne peut pas recevoir de Dracorune/);
});
test('normalizeConfig : dracoMax à 0 sans Dracorune', () => {
  assert.equal(normalizeConfig(game, { fm: { draco: false } }).fm.dracoMax, 0);
  assert.equal(normalizeConfig(game, {}).fm.dracoMax, 2);
});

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
  const r = await optimize(solver, game, { breedId: 7, elements: ['feu'], critMode: 'crit', maxIterations: 3, fm: { dracoMax: 1 } });
  assert.ok(r.items.filter(it => it.draco).length <= 1);
  const bases = r.items.map(it => it.baseId);
  assert.equal(new Set(bases).size, bases.length);
});

test('objet imposé par son id de base et par sa copie : une seule ligne, sur la copie', () => {
  const p0 = prepare(game, normalizeConfig(game, { breedId: 7, elements: ['feu'], fm: { dracoMax: 1 } }));
  const copy = p0.items.find(it => it.draco);
  const p = prepare(game, normalizeConfig(game, { breedId: 7, elements: ['feu'], forced: [copy.baseId, copy.id] }));
  const rows = buildSections({ ...p, mode: 'crit' }, []).rows.filter(r => r.startsWith(' force_'));
  const target = p.items.find(it => it.id === copy.id);
  assert.deepEqual(rows.filter(r => r.includes(`x${target.idx}`)), [` force_${target.idx}: + x${target.idx} = 1`]);
  const same = p.items.filter(it => it.baseId === copy.baseId).map(it => `x${it.idx}`);
  assert.equal(rows.filter(r => same.some(v => r.includes(` + ${v} `))).length, 1);
});
test('recalcul de la FM : la copie draconisée reste telle quelle', { timeout: 300_000 }, async () => {
  const some = game.items.find(it => it.s === 'bottes' && it.st.force > 0 && !it.st.intel && !it.st.doFeu && it.l <= 200);
  const id = `${some.id}_e_terre_feu`;
  const r = await optimize(solver, game, { breedId: 7, elements: ['feu'], critMode: 'crit', maxIterations: 3, forced: [id], fm: { dracoMax: 1 } });
  const copy = r.items.find(it => it.draco);
  assert.ok(copy, 'le stuff de test pose une Dracorune');
  const again = await refinish(solver, game, r);
  assert.deepEqual(again.items.find(it => it.id === copy.id)?.draco, copy.draco);
});
test('remplacement manuel : la rune est retirée et signalée', () => {
  const gi = game.items.find(it => it.s === 'bottes' && it.st.force > 0 && !it.st.intel && !it.st.doFeu);
  const config = normalizeConfig(game, { breedId: 7, elements: ['feu'] });
  const fakeResult = { config, items: [copyFromId(gi, `${gi.id}_e_terre_feu`)] };
  fakeResult.items[0].fm = {}; fakeResult.items[0].trans = null;
  const { item, lost } = placeItem(game, fakeResult, 0, gi);
  assert.equal(item.draco, undefined);
  assert.equal(item.baseId, gi.id);
  assert.ok(lost.some(t => t.includes('Dracorune')));
});
test('notes : Dracorunes posées, plafond atteint, aucune', () => {
  const cfg = normalizeConfig(game, { breedId: 7, elements: ['feu'], fm: { dracoMax: 2 } });
  const draco = { rune: 'x', kind: 'element', from: 'terre', to: 'feu' };
  const note = items => exoNotes(cfg, {}, {}, items).find(n => n.k === 'draco');
  assert.equal(note([{ draco }]).text, '1 Dracorune posée sur 2 autorisées.');
  assert.match(note([{ draco }, { draco }]).text, /2 Dracorunes posées sur 2 autorisées, plafond atteint : une de plus rapporterait peut-être plus/);
  assert.equal(note([{}]).text, 'Aucune Dracorune : aucun objet converti ne rapporte plus que les objets choisis.');
  assert.equal(exoNotes(normalizeConfig(game, { fm: { draco: false } }), {}, {}, []).some(n => n.k === 'draco'), false);
});

test('leveling : draconiser un objet porté n\'est pas un changement', () => {
  const orig = { id: 1234, baseId: 1234, idx: 0 }, copy = { id: '1234_e_terre_feu', baseId: 1234, idx: 1 };
  const rows = changeRows([{ items: [orig] }, { items: [orig, copy] }]).map(x => x.row);
  // copie au palier 1 : prédécesseurs = même copie (absente au palier 0) et original
  assert.ok(rows.includes(' chg1234_e_terre_feu__1: c1234_e_terre_feu__1 - x1__1 + x0__0 >= 0'));
  // original au palier 1 : seulement l'original
  assert.ok(rows.includes(' chg1234__1: c1234__1 - x0__1 + x0__0 >= 0'));
});

test('élagage : une copie ne domine jamais un original', () => {
  // A (Intelligence 60, Dommages Feu 5) serait dominé par la copie Force -> Intelligence de B (80) ; seul un original peut dominer
  const mk = (id, st) => ({ id, n: `i${id}`, s: 'bottes', l: 200, st, r: {}, c: null, set: 0, img: '' });
  const g = { ...game, items: [mk(900001, { intel: 60, doFeu: 5 }), mk(900002, { force: 80, doTerre: 5 })], sets: {} };
  const p = prepare(g, normalizeConfig(g, { breedId: 7, elements: ['feu'] }));
  assert.ok(p.items.some(it => it.draco && it.baseId === 900002 && it.st.intel === 80), 'la copie existe');
  assert.ok(p.items.some(it => it.id === 900001), 'A survit');
});
test('arme draconisée : retrouvée par son id de base', () => {
  const w = game.items.find(i => i.s === 'arme' && i.w);
  assert.equal(equippedWeapon(game, [{ s: 'arme', id: `${w.id}_e_terre_feu`, baseId: w.id }]), w.w);
  assert.equal(equippedWeapon(game, [{ s: 'arme', id: w.id }]), w.w);
});
