// 學習階段：記錄每次結果，更新來源權重，並從紀錄提出規則。規則要你核准才會生效。
import crypto from 'node:crypto';
import path from 'node:path';
import { think } from './claude.js';
import { suspicion } from './propose.js';
import { appendJsonl, now, readJson, readJsonl, writeJson } from './util.js';

export const MAX_RULES = 20;
const files = (cfg) => ({ ledger: path.join(cfg.home, 'ledger.jsonl'), stats: path.join(cfg.home, 'source-stats.json'), rules: path.join(cfg.home, 'rules.json') });

export function record(cfg, p, { outcome, reason, by }) {
  const f = files(cfg);
  appendJsonl(f.ledger, { at: now(), id: p.id, title: p.title, kind: p.kind, area: p.area, runsOn: p.runsOn, sources: [...new Set(p.evidence.map((e) => e.sourceId))], outcome, reason: String(reason).slice(0, 400), by });
  // 只有明確的好壞才影響來源權重；評測壞掉、排隊不算
  const good = outcome === 'accepted'; const bad = outcome === 'rejected' || outcome === 'not-applicable';
  if (!good && !bad) return;
  const stats = readJson(f.stats, {});
  for (const id of new Set(p.evidence.map((e) => e.sourceId))) {
    const s = (stats[id] ||= { accepted: 0, rejected: 0 });
    if (good) s.accepted++; else s.rejected++;
  }
  writeJson(f.stats, stats);
}

export const loadRules = (cfg) => readJson(files(cfg).rules, []);
export function setRule(cfg, id, status) {
  const rules = loadRules(cfg);
  const r = rules.find((x) => x.id === id);
  if (!r) throw new Error(`找不到規則 ${id}`);
  if (status === 'active' && rules.filter((x) => x.status === 'active').length >= MAX_RULES) throw new Error(`規則已有 ${MAX_RULES} 條，先停用一條再加`);
  r.status = status; r.decidedAt = now();
  writeJson(files(cfg).rules, rules);
  return r;
}

// 累積 5 筆新的結果才提一次規則。輸入只有自己的實驗紀錄，沒有新聞。
export async function distill(cfg, { ask = think } = {}) {
  const f = files(cfg);
  const decided = readJsonl(f.ledger).filter((l) => ['accepted', 'rejected', 'not-applicable'].includes(l.outcome));
  const mark = path.join(cfg.home, 'distilled.json');
  const from = readJson(mark, { count: 0 }).count;
  if (decided.length - from < 5) return [];
  const rules = loadRules(cfg);
  const res = await ask(cfg, {
    system: '你從實驗紀錄歸納提案規則。只歸納至少出現兩次的模式，一次性的事件不要寫成規則。規則要具體、可執行，不能放寬任何檢查或權限。沒有就回空陣列。用繁體中文。',
    prompt: `已有的規則（不要重複或互相矛盾）：\n${rules.map((r) => `- (${r.status}) ${r.text}`).join('\n') || '（無）'}\n\n實驗紀錄：\n${decided.slice(-40).map((l) => JSON.stringify(l)).join('\n')}\n\n最多 2 條。support 填支持它的實驗 id，至少兩個。`,
    schema: { type: 'object', required: ['rules'], properties: { rules: { type: 'array', maxItems: 2, items: { type: 'object', required: ['text', 'support'], properties: { text: { type: 'string' }, support: { type: 'array', items: { type: 'string' } } } } } } },
  });
  const ids = new Set(decided.map((l) => l.id));
  const fresh = (res.rules || []).slice(0, 2)
    .map((r) => ({ text: String(r.text || '').slice(0, 300), support: [...new Set(r.support || [])].filter((i) => ids.has(i)) }))
    .filter((r) => r.text && r.support.length >= 2 && !rules.some((x) => x.text === r.text) && !suspicion({ title: r.text }).length)
    .map((r) => ({ id: `r-${crypto.randomBytes(3).toString('hex')}`, ...r, status: 'pending', createdAt: now() }));
  writeJson(f.rules, [...rules, ...fresh]);
  writeJson(mark, { count: decided.length });
  return fresh;
}
