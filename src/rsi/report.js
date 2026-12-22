import fs from 'node:fs';
import path from 'node:path';
import { todayStr } from '../render.js';
import { writeJson } from './util.js';

const md = (s) => String(s ?? '').replace(/[<>]/g, '').replace(/\n+/g, ' ');
const STATUS = { ready: '可以跑實驗', 'needs-approval': '等你核准', 'needs-eval': '缺評測', 'needs-setup': '等實驗機接上', queued: '排隊等實驗機', dropped: '淘汰' };

export function proposalLines(p) {
  return [
    `### ${md(p.title)}`,
    `- 編號：\`${p.id}\`｜狀態：${STATUS[p.status] || p.status}${p.why ? `（${md(p.why)}）` : ''}｜分數 ${p.score}`,
    `- 在哪裡跑：${p.runsOn.join('、') || '無'}${p.notes?.length ? `（${md(p.notes.join('；'))}）` : ''}`,
    `- 假設：${md(p.hypothesis)}`, `- 改什麼：${md(p.change)}`, `- 用什麼證明：${md(p.targetMetric)}`, `- 什麼算失敗：${md(p.failIf)}`, `- 風險：${md(p.risk)}`,
    ...p.evidence.map((e) => `- 來源（${e.tier <= 2 ? '第一手' : '評論'}）：[${md(e.title).replace(/[[\]]/g, '')}](${e.url}) ${e.publishedAt ? e.publishedAt.slice(0, 10) : '日期不明'}`),
  ].join('\n');
}

// 同一個套件可能裝在好幾台機器、版本不同，要分開看
export function groupAlerts(alerts) {
  const m = new Map();
  for (const a of alerts) { const k = `${a.package}|${a.version}|${a.where || ''}`; if (!m.has(k)) m.set(k, []); m.get(k).push(a); }
  return [...m.values()];
}

export function writeReport(cfg, { alerts, fresh, experiments, rules, health, notes, sensed }) {
  const out = [`# ai-forge 改進報告 ${todayStr()}`];
  const hit = alerts.filter((a) => a.level === 'affected');
  const other = alerts.filter((a) => a.level !== 'affected');
  if (hit.length) {
    const groups = groupAlerts(hit).map((group) => {
      const list = group.sort((a, b) => Number(b.isNew) - Number(a.isNew)); // 原本已照嚴重度排
      const top = list.slice(0, 5).map((a) => `- ${a.isNew ? '【新】' : ''}[${a.id}](${a.url})${a.severity === 'unknown' ? '' : `（${a.severity}）`}${md(a.text)}。修好的版本：${md(a.patched) || '公告沒寫'}`);
      return `### ${list[0].package} ${list[0].version}${list[0].where ? `（${md(list[0].where)}）` : ''}：${list.length} 個，其中 ${list.filter((a) => a.isNew).length} 個是新的\n${top.join('\n')}${list.length > 5 ? `\n- 另外 ${list.length - 5} 個在 ${path.join(cfg.home, 'alerts.json')}` : ''}`;
    });
    out.push('## 先處理：已知漏洞影響你填的版本', ...groups);
  }
  if (other.length) {
    const show = other.filter((a) => a.level === 'unknown' || a.isNew);
    if (show.length) out.push('## 沒辦法判斷的漏洞', show.slice(0, 10).map((a) => `- **${a.package}**${a.id ? `：[${a.id}](${a.url})（${a.severity}）` : ''} ${a.level === 'unknown' ? a.text : '公告的版本範圍看不懂，請自己確認'}`).join('\n'));
    if (other.length > Math.min(10, show.length)) out.push(`沒辦法判斷的一共 ${other.length} 個，完整清單在 ${path.join(cfg.home, 'alerts.json')}`);
  }
  const review = experiments.filter((e) => e.outcome === 'review');
  if (review.length) out.push('## 等你審', review.map((e) => `### ${md(e.p.title)}\n- ${md(e.reason)}\n${e.warn ? `- 注意：${md(e.warn)}\n` : ''}${e.branch ? `- 本機分支：\`${e.branch}\`，改了 ${e.files.length} 個檔案、${e.lines} 行\n- 看改動：\`git diff ${e.base.slice(0, 10)}..${e.branch}\`\n` : `- 結果：${e.outDir}\n`}- 收下：\`npm run rsi -- accept ${e.p.id}\`\n- 退回：\`npm run rsi -- reject ${e.p.id} "原因"\``).join('\n\n'));
  const rest = experiments.filter((e) => e.outcome !== 'review');
  if (rest.length) out.push('## 這輪沒過的實驗', rest.map((e) => `- **${md(e.p.title)}**（${e.outcome}）：${md(e.reason)}`).join('\n'));
  if (fresh.length) out.push('## 新提案', fresh.map(proposalLines).join('\n\n'));
  if (rules.length) out.push('## 建議加的規則（核准才生效）', rules.map((r) => `- ${md(r.text)} → \`npm run rsi -- rule accept ${r.id}\``).join('\n'));
  if (notes.length) out.push('## 備註', notes.map((n) => `- ${md(n)}`).join('\n'));
  const bad = cfg.sources.sources.filter((s) => health[s.id] && !health[s.id].ok);
  out.push(`---\n看了 ${sensed} 則新消息。${bad.length ? `抓不到的來源：${bad.map((s) => `${s.name}（連續 ${health[s.id].failures} 次）`).join('、')}` : '所有來源都正常。'}`);
  writeJson(path.join(cfg.home, 'alerts.json'), alerts);
  const file = path.join(cfg.home, 'reports', `${todayStr()}-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}.md`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${out.join('\n\n')}\n`, { mode: 0o600 });
  return file;
}
