// Web Worker coordinateur : lance le moteur ; chaque session de résolution a son propre worker
// solveur, si bien que les modes critiques tournent sur plusieurs cœurs en parallèle.
import { optimize, withAutoElement, refinish } from './engine/optimize.js';
import { optimizeLeveling } from './engine/leveling.js';

let game;
let nextId = 1;

// Client d'un worker solveur : chaque appel renvoie une promesse
function solverWorker() {
  const w = new Worker(new URL('./solver-worker.js', import.meta.url), { type: 'module' });
  const pending = new Map();
  w.onmessage = ({ data }) => {
    const p = pending.get(data.id);
    pending.delete(data.id);
    if (data.error) p.reject(new Error(data.error)); else p.resolve(data.result);
  };
  const client = { dead: false };
  w.onerror = e => { client.dead = true; for (const p of pending.values()) p.reject(new Error(e.message || 'Erreur du solveur')); pending.clear(); };
  const call = (op, args = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    w.postMessage({ id, op, ...args });
  });
  return Object.assign(client, { call, terminate: () => w.terminate() });
}

// Workers solveurs réutilisés : HiGHS (WebAssembly) n'est chargé qu'une fois par worker, au lieu
// d'une fois par session et par résolution ponctuelle (une dizaine par mode critique). On en garde
// au plus un par cœur au repos.
const idle = [];
const IDLE_MAX = Math.max(2, navigator.hardwareConcurrency || 4);
const take = () => idle.pop() || solverWorker();
function release(w) {
  if (w.dead) { w.terminate(); return; }
  w.call('close').then(() => (idle.length < IDLE_MAX ? idle.push(w) : w.terminate()), () => w.terminate());
}

const solver = {
  async open(lp) {
    const w = take();
    try {
      await w.call('open', { lp });
    } catch (e) {
      release(w);
      throw e;
    }
    return {
      run: options => w.call('run', { options }),
      addCuts: cuts => w.call('addCuts', { cuts }),
      warmStart: start => w.call('warmStart', { start }),
      setBounds: (names, lo, hi) => w.call('setBounds', { names, lo, hi }),
      close: () => release(w),
    };
  },
  async solve(lp, options) {
    const w = take();
    try { return await w.call('solve', { lp, options }); } finally { release(w); }
  },
};

// Derniers résultats par config : le moteur est déterministe, une config déjà calculée rend le
// même stuff (le jeu chargé ne change pas pendant la session)
const cache = new Map();
const CACHE_MAX = 8;

self.onmessage = async ({ data }) => {
  if (data.type === 'game') { game = data.game; cache.clear(); return; }
  if (data.type === 'refinish') {
    try {
      self.postMessage({ type: 'refinished', result: await refinish(solver, game, data.result) });
    } catch (e) {
      self.postMessage({ type: 'error', message: e.message || String(e) });
    }
    return;
  }
  try {
    const t0 = performance.now();
    const key = JSON.stringify([data.type, data.config]);
    let result = cache.get(key);
    if (!result) {
      const run = data.type === 'leveling' ? optimizeLeveling : optimize;
      result = await withAutoElement(run, solver, game, data.config, p => self.postMessage({ type: 'progress', ...p }));
      cache.set(key, result);
      if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
    }
    self.postMessage({ type: 'result', result: { ...result, seconds: (performance.now() - t0) / 1000 } });
  } catch (e) {
    self.postMessage({ type: 'error', message: e.message || String(e) });
  }
};
