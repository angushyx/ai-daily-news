// 比新舊兩版的考試結果。LLM 每次跑的分數都會晃，所以：
//   1. 同一批題目、兩邊各跑 3 次以上，逐題配對比，不比總分。
//   2. 用隨機化檢定算「純粹運氣好」的機率，太高就不收。
//   3. 改壞的題太多、講得太多、白講變多，都不收。
// 說不準時回 unsure，不是 pass。
import crypto from 'node:crypto';
import path from 'node:path';
import { now, readJson, readJsonl, writeJson } from './util.js';

// 每行一筆：{"run":"r1","item":"PR12-c3","hit":1}
// 可另外放每輪的總計：{"run":"r1","comments":220,"wasted":4,"usd":36}
export function loadRuns(file) {
  const items = new Map(); const totals = []; const runs = new Set();
  for (const r of readJsonl(file)) {
    if (r.run === undefined) throw new Error(`${path.basename(file)} 有一行沒有 run`);
    if (r.item === undefined) { totals.push(r); continue; }
    if (![0, 1, true, false].includes(r.hit)) throw new Error(`${r.item} 的 hit 要是 0 或 1`);
    runs.add(String(r.run));
    if (!items.has(r.item)) items.set(r.item, new Map());
    if (items.get(r.item).has(String(r.run))) throw new Error(`${r.item} 在 ${r.run} 重複出現`);
    items.get(r.item).set(String(r.run), Number(r.hit));
  }
  return { items, totals, runs: runs.size };
}
const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const avg = (rows, k) => { const v = rows.map((r) => r[k]).filter(Number.isFinite); return v.length ? mean(v) : null; };

// 固定種子，同樣的輸入每次都得到同樣的結論
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
export function luckChance(diffs, rounds = 10000) {
  const d = diffs.filter((x) => x);
  if (!d.length) return 1;
  const seen = d.reduce((s, x) => s + x, 0) - 1e-9;
  const next = rng(20260101); let n = 0;
  for (let i = 0; i < rounds; i++) { let s = 0; for (const x of d) s += next() < 0.5 ? x : -x; if (s >= seen) n++; }
  return (n + 1) / (rounds + 1);
}

export const RULES = { minRuns: 3, minItems: 100, minGain: 0.03, maxLuck: 0.05, maxBroken: 0.05, maxMoreComments: 1.15 };
export function compareRuns(oldR, newR, rules = {}) {
  const r = { ...RULES, ...rules };
  const ids = [...oldR.items.keys()];
  if (ids.length !== newR.items.size || ids.some((i) => !newR.items.has(i))) return { verdict: 'broken', reason: '兩邊的題目不一樣，不能比' };
  const complete = (x) => [...x.items.values()].every((m) => m.size === x.runs);
  if (!complete(oldR) || !complete(newR)) return { verdict: 'broken', reason: '有題目缺了幾輪的結果，先補跑' };
  const o = ids.map((i) => mean([...oldR.items.get(i).values()])); const n = ids.map((i) => mean([...newR.items.get(i).values()]));
  const diffs = o.map((x, i) => n[i] - x);
  const stats = {
    items: ids.length, runs: [oldR.runs, newR.runs], before: mean(o), after: mean(n), gain: mean(diffs), luck: luckChance(diffs),
    fixed: ids.filter((_, i) => o[i] < 0.5 && n[i] > 0.5), broken: ids.filter((_, i) => o[i] > 0.5 && n[i] < 0.5),
    comments: [avg(oldR.totals, 'comments'), avg(newR.totals, 'comments')], wasted: [avg(oldR.totals, 'wasted'), avg(newR.totals, 'wasted')], usd: [avg(oldR.totals, 'usd'), avg(newR.totals, 'usd')],
  };
  const pct = (x) => `${(x * 100).toFixed(1)}%`;
  const text = `${pct(stats.before)} → ${pct(stats.after)}，碰運氣的機率 ${pct(stats.luck)}，修好 ${stats.fixed.length} 題、改壞 ${stats.broken.length} 題`;
  const out = (verdict, why) => ({ verdict, reason: `${why}。${text}`, ...stats });
  if (stats.broken.length / ids.length > r.maxBroken) return out('fail', '改壞的題太多');
  if (stats.gain <= -r.minGain && luckChance(diffs.map((d) => -d)) <= r.maxLuck) return out('fail', '變差了');
  if (stats.wasted.some((x) => x === null) || stats.comments.some((x) => x === null)) return out('unsure', '缺每輪的留言數或白講數，不知道是不是靠多講換來的');
  if (stats.wasted[1] > stats.wasted[0] + 1) return out('fail', '白講的變多');
  if (stats.comments[1] > stats.comments[0] * r.maxMoreComments) return out('fail', '留言變多太多，分數可能是靠多講換來的');
  if (Math.min(...stats.runs) < r.minRuns) return out('unsure', `每邊至少要跑 ${r.minRuns} 次`);
  if (ids.length < r.minItems) return out('unsure', `題目少於 ${r.minItems} 題，看不出小進步`);
  if (stats.gain < r.minGain || stats.luck > r.maxLuck) return out('unsure', '看不出真的有進步，維持舊版');
  return out('pass', '真的變好');
}

// 封存考題每用一次就少準一點。用完額度就要換新題。
export function useExam(home, name, items, { maxUses = 3 } = {}) {
  const file = path.join(home, 'exams.json');
  const all = readJson(file, {});
  const print = crypto.createHash('sha256').update([...items].sort().join('\n')).digest('hex').slice(0, 16);
  const e = all[name] || { print, uses: [] };
  if (e.print !== print) throw new Error(`考題「${name}」的內容變了，請換一個新名稱`);
  if (e.uses.length >= maxUses) throw new Error(`考題「${name}」已經用過 ${maxUses} 次，請換新的封存考題`);
  e.uses.push(now()); all[name] = e; writeJson(file, all);
  return maxUses - e.uses.length;
}
