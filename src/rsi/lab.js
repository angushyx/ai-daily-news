// 地端實驗：把「要比什麼」寫成 request.json，呼叫你在實驗 repo 設定的指令，再讀回 result.json。
// 這裡不碰主機位址和密碼，那些留在你的指令或環境變數裡。
import fs from 'node:fs';
import path from 'node:path';
import { baseEnv } from './claude.js';
import { exec, StopError, now, readJson, writeJson } from './util.js';

export async function labOnline(cfg) {
  if (!cfg.lab.enabled || !fs.existsSync(cfg.lab.path)) return false;
  if (!cfg.lab.healthCmd) return true;
  const r = await exec(cfg.lab.healthCmd, { cwd: cfg.lab.path, env: baseEnv(cfg.lab.passEnv), timeoutMs: 20000, stopFile: cfg.stopFile });
  return r.code === 0 && !r.reason;
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// 贏的條件：品質不能掉超過容許值，而且速度或品質至少一項有達到門檻
export function judgeLab(rules, r) {
  const b = r?.baseline; const c = r?.candidate;
  const need = ['quality', 'latencyP95Ms', 'tokensPerSec', 'vramGb'];
  const missing = need.filter((k) => num(b?.[k]) === null || num(c?.[k]) === null);
  if (missing.length) return { verdict: 'broken', reason: `結果缺少 ${missing.join('、')}` };
  if (b.quality <= 0 || b.latencyP95Ms <= 0 || b.tokensPerSec <= 0) return { verdict: 'broken', reason: '基準分數是 0，沒辦法比較' };
  if (!(num(r.samples) >= (rules.minSamples ?? 30))) return { verdict: 'broken', reason: `樣本數不足 ${rules.minSamples ?? 30}` };
  const dq = (c.quality - b.quality) / b.quality;
  const dl = (b.latencyP95Ms - c.latencyP95Ms) / b.latencyP95Ms;
  const dt = (c.tokensPerSec - b.tokensPerSec) / b.tokensPerSec;
  const pct = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
  const text = `品質 ${pct(dq)}、p95 延遲改善 ${pct(dl)}、吞吐 ${pct(dt)}、VRAM ${b.vramGb} → ${c.vramGb} GB`;
  if (c.vramGb > (rules.maxVramGb ?? Infinity)) return { verdict: 'fail', reason: `VRAM 超過 ${rules.maxVramGb} GB。${text}` };
  if (dq < -(rules.maxQualityDrop ?? 0.01)) return { verdict: 'fail', reason: `品質掉太多。${text}` };
  if (dq >= (rules.minQualityGain ?? 0.03) || dl >= (rules.minSpeedGain ?? 0.15) || dt >= (rules.minSpeedGain ?? 0.15)) return { verdict: 'pass', reason: text };
  return { verdict: 'fail', reason: `沒有明顯優勢。${text}` };
}

export async function runLab(cfg, p) {
  if (!(await labOnline(cfg))) return { outcome: 'queued', reason: '實驗機沒開或忙碌，先排隊' };
  const dir = path.join(cfg.home, 'lab', p.id);
  const request = path.join(dir, 'request.json');
  const result = path.join(dir, 'result.json');
  fs.rmSync(result, { force: true });
  writeJson(request, {
    id: p.id, createdAt: now(), title: p.title, what: p.lab?.what || p.change, runsOn: p.runsOn,
    candidateModel: p.lab.candidateModel, baselineModel: p.lab.baselineModel || cfg.lab.baselineModel, trustRemoteCode: false,
  });
  const r = await exec([...cfg.lab.runCmd, request, result], {
    cwd: cfg.lab.path, env: baseEnv(cfg.lab.passEnv), timeoutMs: (cfg.lab.timeoutMinutes || 180) * 60000, stopFile: cfg.stopFile,
  });
  if (r.reason === 'stopped') throw new StopError('收到停止指令');
  if (r.code === 75) return { outcome: 'queued', reason: '實驗機忙碌（exit 75），先排隊' };
  if (r.code !== 0 || r.reason || !fs.existsSync(result)) return { outcome: 'eval-broken', reason: `benchmark 沒有完成（${r.reason || `exit ${r.code}`}）`, detail: (r.err || r.out).slice(-600), outDir: dir };
  let data; try { data = readJson(result); } catch { return { outcome: 'eval-broken', reason: 'result.json 不是合法 JSON', outDir: dir }; }
  const v = judgeLab(cfg.lab.rules || {}, data);
  const prod = cfg.lab.productionHardware;
  const warn = prod && !p.runsOn.includes(prod) ? `這個結果只代表實驗機。${prod} 跑不動這個候選，不能直接換上正式環境。` : `這個結果只代表實驗機，上 ${prod || '正式環境'} 前要在那邊重測。`;
  return { outcome: { pass: 'review', fail: 'rejected', broken: 'eval-broken' }[v.verdict], reason: v.reason, warn: v.verdict === 'pass' ? warn : undefined, results: data, outDir: dir };
}
