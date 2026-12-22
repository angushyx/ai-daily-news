// 一輪：感知 → 提案 → 實驗 → 評測 → 報告 → 學習
import fs from 'node:fs';
import path from 'node:path';
import { experimentBlockers } from './config.js';
import { detectFloating } from './detect.js';
import { runExperiment } from './experiment.js';
import { freshBase, git } from './git.js';
import { runLab } from './lab.js';
import { distill, loadRules, record } from './learn.js';
import { loadBacklog, propose, updateProposal } from './propose.js';
import { study } from './research.js';
import { writeReport } from './report.js';
import { sandboxSelfTest } from './sandbox.js';
import { checkWatch, markSeen, mergeAlerts, pypiAlerts, sense } from './sense.js';
import { exec, now, readJson, readJsonl, StopError, writeJson } from './util.js';

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
export function acquireLock(home) {
  const file = path.join(home, 'run.lock');
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 });
      return () => fs.rmSync(file, { force: true });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const pid = Number(fs.readFileSync(file, 'utf8'));
      if (pid && alive(pid)) return null;
      fs.rmSync(file, { force: true }); // 上次當掉留下的
    }
  }
  return null;
}

// 標出第一次看到的漏洞，報告才不會每天把同一串重貼一次
function flagNew(cfg, alerts) {
  const f = path.join(cfg.home, 'alerts-seen.json');
  const seen = new Set(readJson(f, []));
  const key = (a) => `${a.package}@${a.version}:${a.id}`;
  const out = alerts.map((a) => ({ ...a, isNew: !!a.id && !seen.has(key(a)) }));
  writeJson(f, [...new Set([...seen, ...alerts.filter((a) => a.id).map(key)])]);
  return out;
}

export function isLocked(home) {
  const file = path.join(home, 'run.lock');
  if (!fs.existsSync(file)) return false;
  const pid = Number(fs.readFileSync(file, 'utf8'));
  return !!pid && alive(pid);
}

const checkStop = (cfg) => { if (fs.existsSync(cfg.stopFile)) throw new StopError('收到停止指令'); };
const weekAgo = () => Date.now() - 7 * 864e5;
export const experimentsThisWeek = (cfg) => readJsonl(path.join(cfg.home, 'runs.jsonl')).filter((r) => r.type === 'experiment' && Date.parse(r.at) > weekAgo()).length;

// 你已經 merge 的分支自動記成採用（squash merge 偵測不到，用 accept 指令）
export async function syncMerged(cfg) {
  const merged = [];
  for (const p of loadBacklog(cfg).filter((x) => x.status === 'review' && x.commit)) {
    const r = await git(cfg.projectPath, ['merge-base', '--is-ancestor', p.commit, cfg.baseBranch], { allowFail: true });
    if (r.code === 0) { updateProposal(cfg, p.id, { status: 'accepted' }); record(cfg, p, { outcome: 'accepted', reason: '已 merge', by: 'human' }); merged.push(p.title); }
  }
  return merged;
}

// 把目前在做什麼寫下來，審核頁才看得到進度
const withPhase = (cfg, log) => (m) => { writeJson(path.join(cfg.home, 'progress.json'), { at: now(), text: String(m).slice(0, 200) }); log(m); };

export async function runOnce(cfg, { deps = {}, log: rawLog = console.log } = {}) {
  const log = withPhase(cfg, rawLog);
  if (fs.existsSync(cfg.stopFile)) { log('已停用。要恢復請跑：npm run rsi -- resume'); return { skipped: 'stopped' }; }
  const release = acquireLock(cfg.home);
  if (!release) { log('上一輪還在跑，這次跳過'); return { skipped: 'locked' }; }
  const last = { startedAt: now(), finishedAt: null, ok: false };
  const saveLast = (o) => writeJson(path.join(cfg.home, 'last-run.json'), Object.assign(last, o));
  saveLast({});
  const notes = []; const experiments = []; let fresh = []; let rules = [];
  let sensed = { items: [], advisories: [], health: {} };
  let alerts = [];
  cfg.approvedRules = loadRules(cfg).filter((r) => r.status === 'active').map((r) => r.text);
  try {
    cfg.baseBranch = await freshBase(cfg);
    for (const t of await syncMerged(cfg)) notes.push(`已採用：${t}`);
    log('[1/4] 看新消息');
    sensed = await sense(cfg, { ...deps.sense, log });
    const py = await pypiAlerts(cfg.watch, deps.pypi);
    alerts = flagNew(cfg, mergeAlerts(checkWatch(cfg.watch, sensed.advisories), py.alerts));
    for (const f of py.failed) notes.push(`PyPI 查不到漏洞資料（${f}），不代表沒有`);
    for (const w of cfg.watch) {
      const s = cfg.sources.sources.find((x) => x.type === 'github-advisories' && x.repo.toLowerCase() === w.repo.toLowerCase());
      if (!s || !sensed.health[s.id]?.ok) notes.push(`這輪沒辦法檢查 ${w.package} 的漏洞，不代表沒有`);
    }
    writeJson(path.join(cfg.home, 'floating.json'), await detectFloating(cfg));
    checkStop(cfg);

    log('[2/4] 研究與提案');
    if (cfg.research.enabled) {
      try { await study(cfg, { ...deps.research, log }); } catch (e) { if (e instanceof StopError) throw e; cfg.codeReadable = false; notes.push(`讀程式碼失敗：${e.message}`); }
      checkStop(cfg);
    }
    try {
      fresh = await propose(cfg, sensed.items, { ...deps.propose, log });
      markSeen(cfg, sensed.items); // 提案成功才標記看過，失敗的話下一輪會再看到
    } catch (e) { if (e instanceof StopError) throw e; notes.push(`提案失敗：${e.message}`); }
    checkStop(cfg);

    log('[3/4] 實驗');
    if (cfg.mode === 'experiment') await runExperiments(cfg, { deps, log, notes, experiments });
    else notes.push('目前是只提案模式，沒有改任何程式');
    checkStop(cfg);

    log('[4/4] 學習');
    try { rules = await distill(cfg, deps.learn); } catch (e) { if (e instanceof StopError) throw e; notes.push(`整理規則失敗：${e.message}`); }
  } catch (e) {
    if (!(e instanceof StopError)) { saveLast({ finishedAt: now(), error: e.message }); throw e; }
    notes.push('中途收到停止指令，這輪提早結束');
  } finally { release(); }
  const report = writeReport(cfg, { alerts, fresh, experiments, rules, health: sensed.health, notes, sensed: sensed.items.length });
  log(`報告：${report}`);
  saveLast({ finishedAt: now(), ok: !notes.some((n) => n.startsWith('提案失敗')), items: sensed.items.length, fresh: fresh.filter((p) => p.status !== 'dropped').length, dropped: fresh.filter((p) => p.status === 'dropped').length, notes });
  await notify(cfg, { review: experiments.filter((x) => x.outcome === 'review').length, bad: alerts.filter((a) => a.level === 'affected' && a.isNew).length, fresh: last.fresh });
  return { report, alerts, fresh, experiments, rules, notes };
}

// 通知只有數字，不含新聞或模型寫的文字。有東西要看才打開審核頁。
async function notify(cfg, { review, bad, fresh }) {
  if (cfg.notify !== 'macos' || process.platform !== 'darwin' || !(review + bad + fresh)) return;
  await exec(['/usr/bin/osascript', '-e', `display notification "${fresh} 個新提案，${review} 個改動等你審，${bad} 個新漏洞" with title "ai-forge 改進報告好了"`], { timeoutMs: 10000 });
  if (cfg.ui.openOnNews) await exec(['/usr/bin/open', `http://127.0.0.1:${cfg.ui.port}/`], { timeoutMs: 10000 });
}

function settleResult(cfg, p, r) {
  fs.appendFileSync(path.join(cfg.home, 'runs.jsonl'), `${JSON.stringify({ at: now(), type: r.outcome === 'queued' ? 'queued' : 'experiment', id: p.id, outcome: r.outcome })}\n`);
  updateProposal(cfg, p.id, { status: r.outcome, why: r.reason, warn: r.warn, proof: r.proof, detail: r.detail, branch: r.branch, commit: r.commit, base: r.base, outDir: r.outDir, files: r.files, lines: r.lines, summary: r.summary, results: r.results });
  if (r.outcome !== 'queued' && r.outcome !== 'review') record(cfg, p, { outcome: r.outcome, reason: r.reason, by: 'eval' });
}

// 上次跑到一半被關機或當掉：把卡在 running 的放回去
export function recoverRunning(cfg) {
  if (isLocked(cfg.home)) return;
  for (const p of loadBacklog(cfg).filter((x) => x.status === 'running')) updateProposal(cfg, p.id, { status: p.before || 'ready', why: '上次沒跑完，可以再按一次' });
}

// 這個提案現在能驗證到什麼程度
export function proofLevel(cfg, p) {
  if (p.kind === 'lab') return cfg.lab.enabled ? 'lab' : 'blocked';
  const visible = cfg.eval.evals.filter((e) => !e.holdout);
  if (!cfg.eval.evals.some((e) => e.type === 'gate')) return 'draft';
  return visible.some((e) => e.type === 'metric' && e.name === p.targetMetric) ? 'metric' : 'gates';
}

// 你按了「執行」：只跑這一個
export async function runOne(cfg, id, { deps = {}, log: rawLog = console.log } = {}) {
  const log = withPhase(cfg, rawLog);
  const release = acquireLock(cfg.home);
  if (!release) throw new Error('有其他工作在跑，等它結束再試');
  try {
    cfg.baseBranch = await freshBase(cfg);
    let p = loadBacklog(cfg).find((x) => x.id === id);
    if (!p) throw new Error('找不到這個提案');
    if (!['ready', 'needs-approval', 'needs-eval', 'needs-setup', 'queued', 'eval-broken'].includes(p.status)) throw new Error(`這個提案現在不能執行（${p.status}）`);
    const level = proofLevel(cfg, p);
    if (level === 'blocked') throw new Error('實驗機還沒接上');
    if (level === 'lab' && !/^[\w.-]+\/[\w.-]+$/.test(p.lab?.candidateModel || '')) throw new Error('這個地端提案沒有明確的模型名稱');
    if (level !== 'draft' && level !== 'lab' && cfg.eval.sandbox !== 'none') {
      const t = await sandboxSelfTest(cfg, cfg.home);
      if (!t.ok) throw new Error(`沙箱沒通過自我測試：${t.problems.join('；')}`);
    }
    cfg.approvedRules = loadRules(cfg).filter((r) => r.status === 'active').map((r) => r.text);
    p = updateProposal(cfg, id, { status: 'running', before: p.status, approved: true });
    let r;
    try {
      r = level === 'lab' ? await runLab(cfg, p) : await runExperiment(cfg, p, { ...deps.experiment, level, log });
    } catch (e) {
      if (e instanceof StopError) { updateProposal(cfg, id, { status: p.before, why: '你中止了，可以再按一次' }); return { outcome: 'stopped' }; }
      r = { outcome: 'eval-broken', reason: `沒有完成：${e.message}` };
    }
    settleResult(cfg, p, r);
    return r;
  } finally { release(); }
}

async function runExperiments(cfg, { deps, log, notes, experiments }) {
  const open = () => loadBacklog(cfg).filter((p) => p.status === 'review').length;
  const pick = (kinds) => loadBacklog(cfg).filter((p) => kinds(p) && ['ready', 'queued'].includes(p.status)).sort((a, b) => b.score - a.score);
  const isLab = (p) => p.kind === 'lab';
  const settle = (p, r) => { experiments.push({ p, ...r }); settleResult(cfg, p, r); };
  const budget = () => {
    if (open() >= cfg.limits.maxOpenReviews) return `已有 ${open()} 個改動等你審，先不做新的`;
    if (experimentsThisWeek(cfg) >= cfg.limits.experimentsPerWeek) return '這週的實驗次數用完了';
    return null;
  };

  // 地端與程式各自排隊，實驗機沒開不會卡住程式實驗
  if (cfg.lab.enabled) {
    const p = pick(isLab)[0];
    if (p) {
      const why = budget();
      if (why) notes.push(why);
      else { log(`[lab] ${p.title}`); settle(p, await runLab(cfg, p)); }
    }
  }
  const blockers = experimentBlockers(cfg);
  if (blockers.length) { notes.push(`還不能跑程式實驗：${blockers.join('；')}`); return; }
  if (cfg.eval.sandbox !== 'none') {
    const t = await sandboxSelfTest(cfg, cfg.home);
    if (!t.ok) { notes.push(`沙箱沒通過自我測試，不跑實驗：${t.problems.join('；')}`); return; }
  } else notes.push('評測沙箱是關的，模型寫的程式直接在這台電腦上執行');
  for (let i = 0; i < cfg.limits.experimentsPerRun; i++) {
    checkStop(cfg);
    const why = budget();
    if (why) { notes.push(why); return; }
    const p = pick((x) => !isLab(x) && x.status === 'ready')[0];
    if (!p) { notes.push('沒有可以跑的程式提案'); return; }
    let r;
    try { r = await runExperiment(cfg, p, { ...deps.experiment, log }); } catch (e) {
      if (e instanceof StopError) throw e;
      r = { outcome: 'eval-broken', reason: `實驗沒有完成：${e.message}` };
    }
    settle(p, r);
  }
}
