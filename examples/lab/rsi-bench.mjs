#!/usr/bin/env node
// 複製到你的實驗 repo。輪流載入基準和候選模型，用同一份題目量品質、延遲、吞吐和 VRAM。
// 用法：node rsi-bench.mjs request.json result.json
// 環境變數（放在 ~/.ai-forge-rsi/env，並把名稱加到 config.json 的 lab.passEnv）：
//   LAB_BASE_URL   OpenAI 相容端點，例如 http://<主機>:8000/v1
//   LAB_SERVE_CMD  JSON 陣列，後面會接上模型名稱，負責換模型，例如 ["bash","serve.sh"]
//   LAB_VRAM_CMD   JSON 陣列，印出目前用了多少 MiB，例如 ["ssh","lab","nvidia-smi","--query-gpu=memory.used","--format=csv,noheader,nounits"]
//   LAB_IDLE_MB    顯存用量低於這個數字才算有空，預設 1500。超過就排隊，不會擠掉正在跑的模型
//   LAB_GOLDEN     題目檔 JSONL，每行 {"prompt":"...","expect":["答案一定要有的字"]}
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const [reqFile, outFile] = process.argv.slice(2);
const req = JSON.parse(fs.readFileSync(reqFile, 'utf8'));
const need = (k) => { if (!process.env[k]) { console.error(`缺環境變數 ${k}`); process.exit(2); } return process.env[k]; };
const base = need('LAB_BASE_URL').replace(/\/$/, '');
const serve = JSON.parse(need('LAB_SERVE_CMD'));
const vram = JSON.parse(need('LAB_VRAM_CMD'));
const golden = fs.readFileSync(need('LAB_GOLDEN'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const waitMs = Number(process.env.LAB_WAIT_MS || 900000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const usedMb = () => Math.max(...execFileSync(vram[0], vram.slice(1), { encoding: 'utf8' }).trim().split('\n').map(Number));

async function waitFor(model) {
  const end = Date.now() + waitMs;
  while (Date.now() < end) {
    try {
      const r = await fetch(`${base}/models`, { signal: AbortSignal.timeout(5000) });
      if (r.ok && (await r.json()).data.some((m) => m.id === model)) return;
    } catch { /* 還在載入 */ }
    await sleep(Math.min(3000, waitMs / 10));
  }
  throw new Error(`${model} 沒有在時間內載入`);
}
async function ask(model, prompt) {
  const t = performance.now();
  const r = await fetch(`${base}/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(300000),
    body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], temperature: 0, max_tokens: 2048 }),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = await r.json();
  return { ms: performance.now() - t, text: j.choices[0].message.content || '', tokens: j.usage?.completion_tokens || 0 };
}
async function measure(model) {
  execFileSync(serve[0], [...serve.slice(1), model], { stdio: 'inherit' });
  await waitFor(model);
  await ask(model, 'hi'); // 暖機，不計分
  const rows = [];
  for (const q of golden) { const a = await ask(model, q.prompt); rows.push({ ...a, ok: q.expect.every((s) => a.text.includes(s)) }); }
  const ms = rows.map((r) => r.ms).sort((a, b) => a - b);
  return {
    model, quality: rows.filter((r) => r.ok).length / rows.length, latencyP95Ms: ms[Math.ceil(ms.length * 0.95) - 1],
    tokensPerSec: rows.reduce((s, r) => s + r.tokens, 0) / (rows.reduce((s, r) => s + r.ms, 0) / 1000),
    vramGb: Math.round((usedMb() / 1024) * 10) / 10,
  };
}
if (!req.baselineModel) { console.error('config.json 的 lab.baselineModel 還沒填'); process.exit(2); }
// 看不出用量也當成忙碌：寧可排隊，也不要動到別人正在用的模型
const before = usedMb();
if (!(before <= Number(process.env.LAB_IDLE_MB || 1500))) { console.error(`GPU 正在用（${before} MiB），先不跑`); process.exit(75); }
const baseline = await measure(req.baselineModel);
const candidate = await measure(req.candidateModel);
fs.writeFileSync(outFile, JSON.stringify({ samples: golden.length, baseline, candidate }, null, 2));
console.log(JSON.stringify({ baseline, candidate }));
