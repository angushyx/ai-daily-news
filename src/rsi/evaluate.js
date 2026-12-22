// 評測關卡：基準和候選交錯跑同一組評測，用程式判斷，不問模型「有沒有變好」。
import fs from 'node:fs';
import path from 'node:path';
import { runSandboxed } from './sandbox.js';

export function readScore(e, out) {
  let v;
  if (e.json) {
    // 取最後一行合法 JSON，前面可以有一般 log
    const line = out.trim().split('\n').reverse().find((l) => { try { return typeof JSON.parse(l) === 'object'; } catch { return false; } });
    if (!line) return null;
    v = e.json.split('.').reduce((o, k) => o?.[k], JSON.parse(line));
  } else {
    const m = out.match(new RegExp(e.regex, 'm'));
    v = m ? m[1] : null;
  }
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  return Number.isFinite(Number(v)) ? Number(v) : null;
}
// 從測試輸出讀出過了幾個、哪些沒過。看不懂的格式回傳 passed: null
export function readTests(r, cwd = '') {
  const strip = (s) => [cwd, cwd && fs.existsSync(cwd) ? fs.realpathSync(cwd) : ''].filter(Boolean).sort((a, b) => b.length - a.length).reduce((t, d) => t.replaceAll(d, ''), s).trim();
  const failed = new Set(); let passed = null;
  for (const l of `${r.out}\n${r.err}`.replace(/\x1b\[[0-9;]*m/g, '').split('\n')) {
    let m;
    if ((m = l.match(/^\s*not ok \d+ - (.+?)(\s+# (?:TODO|SKIP).*)?$/i))) { if (!m[2]) failed.add(strip(m[1])); }
    else if ((m = l.match(/^\s*[✖✕×]\s+(.+?)(?:\s+\([\d.]+ ?m?s\))?$/)) && !/^failing tests/.test(m[1])) failed.add(strip(m[1]));
    else if ((m = l.match(/^FAILED (\S+)/))) failed.add(strip(m[1]));
    if ((m = l.match(/^(?:# |ℹ )pass (\d+)$/)) || (m = l.match(/^\s*Tests:?\s.*?(\d+) passed/)) || (m = l.match(/^=.*?(\d+) passed/))) passed = Number(m[1]);
  }
  return { failed, passed };
}
// 只准跟基準一樣或更好：沒有新的失敗，通過的也沒變少
export const noWorse = (b, c) => c.passed !== null && c.passed >= b.passed && [...c.failed].every((x) => b.failed.has(x));

// 測試跑不起來時，用一句白話說缺什麼
export function explainTests(r, t) {
  const s = `${r.err}\n${r.out}`;
  if (/listen EPERM/.test(s)) return '測試要在本機開 port，沙箱沒有放行';
  if (r.reason === 'timeout') return '跑太久，超過時間上限';
  if (r.reason === 'idle') return '卡住了，好幾分鐘沒有任何輸出';
  let m = s.match(/([\w./@-]+): (?:command )?not found/);
  if (r.code === 127 || m) return `找不到測試工具${m ? ` ${m[1]}` : ''}，套件沒裝齊`;
  if (t.passed !== null && t.failed.size) return `過了 ${t.passed} 個，${t.failed.size} 個沒過`;
  if ((m = s.match(/Cannot find (?:module|package) '([^']+)'/))) return `少了 ${path.isAbsolute(m[1]) ? path.basename(m[1]) : m[1]}`;
  if (/EPERM|ECONNREFUSED|ENOTFOUND|EAI_AGAIN/.test(s)) return '測試要連網路或本機服務，沙箱裡不給連';
  return '測試中途停了';
}
const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const variance = (a) => (a.length < 2 ? 0 : a.reduce((s, x) => s + (x - mean(a)) ** 2, 0) / (a.length - 1));

// improvement 為正代表變好；noise 是兩倍標準誤
export function compareMetric(e, base, cand) {
  const sign = e.better === 'higher' ? 1 : -1;
  const improvement = sign * (mean(cand) - mean(base));
  const noise = 2 * Math.sqrt(variance(base) / base.length + variance(cand) / cand.length);
  return {
    name: e.name, baseline: mean(base), candidate: mean(cand), improvement, noise,
    improved: improvement >= e.minDelta && improvement > noise,
    regressed: improvement < -(e.maxRegression ?? e.minDelta) && -improvement > noise,
  };
}

// 回傳 verdict：pass｜fail｜broken（broken = 評測或基準本身壞了，不能怪提案）
export async function evaluate(cfg, { baseDir, candDir, tmpRoot, targetMetric, allowUnproven = false, log = () => {} }) {
  const tmp = { base: path.join(tmpRoot, 'tmp-base'), cand: path.join(tmpRoot, 'tmp-cand') };
  for (const t of Object.values(tmp)) fs.mkdirSync(t, { recursive: true });
  const run = (e, side) => runSandboxed(cfg, e.cmd, { cwd: side === 'base' ? baseDir : candDir, tmp: tmp[side], extraEnv: { RSI_EVAL: e.name }, dir: e.dir });
  const tail = (r) => (r.reason === 'timeout' ? '逾時' : (r.err || r.out).trim().split('\n').slice(-6).join('\n').slice(0, 800));
  const label = (e) => (e.holdout ? '保留評測' : e.name); // 保留評測的名稱和分數不外流到教訓裡
  const results = [];
  const fail = (reason, detail) => ({ verdict: 'fail', reason, detail, results });
  const ordered = [...cfg.eval.evals].sort((a, b) => Number(!!a.holdout) - Number(!!b.holdout));

  for (const e of ordered.filter((x) => x.type === 'gate')) {
    log(`gate：${label(e)}`);
    const b = await run(e, 'base');
    const known = e.tolerate && b.code !== 0 && !b.reason ? readTests(b, baseDir) : null; // 你採用時就知道有幾個在沙箱裡過不了
    const skip = known && known.passed && known.failed.size;
    if ((b.code !== 0 || b.reason) && !skip) return { verdict: 'broken', reason: `基準版本自己就過不了 ${label(e)}`, detail: tail(b), results };
    const c = await run(e, 'cand');
    const ok = !c.reason && (skip ? noWorse(known, readTests(c, candDir)) : c.code === 0);
    results.push({ name: label(e), type: 'gate', passed: ok });
    if (!ok) return fail(`沒過 ${label(e)}`, e.holdout ? '' : tail(c));
  }

  const rounds = cfg.eval.confirm ? 2 : 1; // 第二輪是重跑確認，避免一次運氣好就過
  for (let round = 1; round <= rounds; round++) {
    for (const e of ordered.filter((x) => x.type === 'metric')) {
      log(`metric：${label(e)}（第 ${round} 輪）`);
      const s = { base: [], cand: [] };
      for (let i = 0; i < (e.repeats || cfg.eval.repeats); i++) {
        for (const side of i % 2 ? ['cand', 'base'] : ['base', 'cand']) { // 交換順序，抵銷暖機和快取的影響
          const r = await run(e, side);
          const v = r.code === 0 && !r.reason ? readScore(e, r.out) : null;
          if (v === null) {
            return side === 'base'
              ? { verdict: 'broken', reason: `基準版本跑不出 ${label(e)} 的分數`, detail: tail(r), results }
              : fail(`候選版本跑不出 ${label(e)} 的分數`, e.holdout ? '' : tail(r));
          }
          s[side].push(v);
        }
      }
      const m = compareMetric(e, s.base, s.cand);
      const target = e.name === targetMetric;
      results.push(e.holdout ? { name: label(e), type: 'metric', round, regressed: m.regressed } : { type: 'metric', round, target, ...m });
      if (m.regressed) return fail(e.holdout ? '保留評測變差，可能只是討好看得到的評測' : `${label(e)} 變差`, e.holdout ? '' : `${m.baseline} → ${m.candidate}`);
      if (target && !m.improved) return fail(round === 1 ? `${label(e)} 沒有明顯變好` : `${label(e)} 重跑後不再變好`, `${m.baseline} → ${m.candidate}（門檻 ${e.minDelta}，雜訊 ${m.noise.toFixed(4)}）`);
    }
  }
  if (!results.some((r) => r.target) && allowUnproven) {
    return { verdict: 'pass', proof: 'gates', reason: '測試都過，但沒有評測能證明真的變好，要靠你判斷', detail: '', results };
  }
  if (!results.some((r) => r.target)) return { verdict: 'broken', reason: `找不到目標評測 ${targetMetric}`, detail: '', results };
  return { verdict: 'pass', proof: 'metric', reason: '所有 gate 都過，目標評測兩輪都變好，其他評測沒有變差', detail: '', results };
}
