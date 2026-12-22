#!/usr/bin/env node
import '../bootstrap.js';
import fs from 'node:fs';
import path from 'node:path';
import { baseEnv, REQUIRED_FLAGS } from './claude.js';
import { experimentBlockers, loadConfig, REPO_ROOT, rsiHome } from './config.js';
import { checkEvals, git } from './experiment.js';
import { labOnline } from './lab.js';
import { loadRules, record, setRule } from './learn.js';
import { experimentsThisWeek, runOnce } from './loop.js';
import { loadBacklog, updateProposal } from './propose.js';
import { proposalLines } from './report.js';
import { sandboxSelfTest } from './sandbox.js';
import { install, uninstall } from './schedule.js';
import { sense, sourceWeight } from './sense.js';
import { exec, readJson, writeJson } from './util.js';

const [cmd = 'help', ...args] = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const HELP = `用法：npm run rsi -- <指令>

設定
  init --project <路徑> [--base main]   建立 ~/.ai-forge-rsi/config.json
  doctor                                檢查設定、Claude、沙箱和所有來源
  eval-check                            同一版本跟自己比，確認評測穩不穩
  schedule on|off [--hour 10]           開關每天的 launchd 排程

執行
  run                                   跑一輪
  stop / resume                         立刻停用／恢復

審核
  list                                  看提案
  show <id>                             看一個提案的細節
  approve <id>                          允許這個提案跑實驗
  accept <id>                           收下（你自己 merge，這裡只記錄）
  reject <id> "原因"                    退回，刪掉本機分支，原因會影響下一輪
  rule list | accept <id> | drop <id>   管理學到的規則
  status                                看目前狀態和來源權重`;

function loadEnvFile(home) { // 只認 KEY=VALUE，給 launchd 用
  const f = path.join(home, 'env');
  if (!fs.existsSync(f)) return;
  for (const l of fs.readFileSync(f, 'utf8').split('\n')) {
    const m = l.match(/^\s*([A-Za-z_]\w*)=(.*)$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
  }
}
const need = (id) => { if (!id || id.startsWith('--')) throw new Error('少了編號'); return id; };

const commands = {
  help() { console.log(HELP); },

  init() {
    const home = rsiHome();
    const file = path.join(home, 'config.json');
    if (fs.existsSync(file)) throw new Error(`${file} 已經存在，直接編輯它就好`);
    if (!opt('project')) throw new Error('請加 --project <路徑>');
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    const cfg = readJson(path.join(REPO_ROOT, 'config/rsi.config.example.json'));
    cfg.projectPath = opt('project');
    if (opt('base')) cfg.baseBranch = opt('base');
    writeJson(file, cfg);
    console.log(`已建立 ${file}\n下一步：填好 hardware 和 watch 的版本，再跑 npm run rsi -- doctor`);
  },

  async doctor(cfg) {
    let bad = 0;
    const line = (ok, text, hint = '') => { if (ok === false) bad++; console.log(`${ok === null ? '－' : ok ? '✓' : '✗'} ${text}${ok ? '' : hint ? `\n    ${hint}` : ''}`); };
    const st = fs.statSync(cfg.home);
    line((st.mode & 0o077) === 0, '狀態目錄只有你讀得到', `chmod 700 ${cfg.home}`);
    let readable = true; try { fs.readdirSync(cfg.projectPath); } catch { readable = false; }
    line(readable, `讀得到專案 ${cfg.projectPath}`, '路徑不對，或 macOS 沒允許存取桌面');
    if (readable) line((await git(cfg.projectPath, ['rev-parse', '--verify', cfg.baseBranch], { allowFail: true })).code === 0, `找得到分支 ${cfg.baseBranch}`, '改 baseBranch');
    const help = await exec([cfg.claude.bin, '--help'], { env: baseEnv(), timeoutMs: 30000 });
    const missing = REQUIRED_FLAGS.filter((f) => !help.out.includes(f));
    line(help.code === 0 && !missing.length, 'Claude Code 支援需要的隔離選項', help.code ? '找不到 claude 指令' : `太舊，缺 ${missing.join(' ')}，請跑 claude update`);
    if (help.code === 0 && !missing.length) {
      const { think } = await import('./claude.js');
      try { await think(cfg, { system: '回 JSON。', prompt: '回 {"ok":true}', schema: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } } }); line(true, 'Claude 已登入，可以 headless 執行'); } catch (e) { line(false, 'Claude 可以 headless 執行', e.message); }
    }
    for (const w of cfg.watch) line(!!w.version, `${w.package} 有填目前版本`, '在 config.json 的 watch 填版本，才能比對漏洞');
    const blockers = experimentBlockers(cfg);
    line(blockers.length ? (cfg.mode === 'experiment' ? false : null) : true, '評測已設定', `${blockers.join('；')}。只提案模式不需要`);
    const sb = await sandboxSelfTest(cfg, cfg.home);
    line(sb.ok ? true : cfg.mode === 'experiment' ? false : null, '評測沙箱擋得住網路、外部寫入和機密讀取', sb.problems.join('；'));
    if (cfg.lab.enabled) line((await labOnline(cfg)) || null, '實驗機在線', '現在連不到，地端提案會先排隊');
    console.log('\n來源（這步約需 30 秒）');
    const { health } = await sense(cfg, { log: () => {} });
    for (const s of cfg.sources.sources) { const h = health[s.id]; line(h.ok, `${s.name}：${h.ok ? `${h.count} 則，最新 ${h.newest?.slice(0, 10) || '沒有日期'}` : h.error}`); }
    console.log(bad ? `\n有 ${bad} 項要處理` : '\n全部正常');
    process.exitCode = bad ? 1 : 0;
  },

  async 'eval-check'(cfg) {
    const rows = await checkEvals(cfg);
    if (!rows.length) console.log('還沒設定評測');
    for (const r of rows) console.log(`${r.ok ? '✓' : '✗'} ${r.name}：${r.text}`);
    process.exitCode = rows.length && rows.every((r) => r.ok) ? 0 : 1;
  },

  async run(cfg) { await runOnce(cfg); },
  stop(cfg) { fs.writeFileSync(cfg.stopFile, new Date().toISOString()); console.log('已停用。執行中的步驟會在一秒內中止。'); },
  resume(cfg) { fs.rmSync(cfg.stopFile, { force: true }); console.log('已恢復'); },

  list(cfg) {
    const all = loadBacklog(cfg).filter((p) => args.includes('--all') || !['dropped', 'accepted', 'rejected', 'not-applicable'].includes(p.status));
    if (!all.length) console.log('目前沒有待處理的提案');
    for (const p of all.sort((a, b) => b.score - a.score)) console.log(`${p.id}  [${p.status}]  ${p.title}${p.why ? `\n    ${p.why}` : ''}`);
  },
  show(cfg) {
    const p = loadBacklog(cfg).find((x) => x.id === need(args[0]));
    if (!p) throw new Error('找不到這個提案');
    console.log(proposalLines(p));
    if (p.outDir) console.log(`\n實驗紀錄：${p.outDir}`);
  },
  approve(cfg) {
    const p = loadBacklog(cfg).find((x) => x.id === need(args[0]));
    if (!p) throw new Error('找不到這個提案');
    if (!['needs-approval', 'needs-eval', 'needs-setup', 'eval-broken'].includes(p.status)) throw new Error(`狀態是 ${p.status}，不需要核准`);
    if (p.kind !== 'lab' && !cfg.eval.evals.some((e) => e.type === 'metric' && !e.holdout && e.name === p.targetMetric)) throw new Error(`還沒有叫「${p.targetMetric}」的評測，核准也沒辦法證明有變好`);
    if (p.kind === 'lab' && !/^[\w.-]+\/[\w.-]+$/.test(p.lab?.candidateModel || '')) throw new Error('這個地端提案沒有明確的模型名稱，不能跑');
    updateProposal(cfg, p.id, { status: 'ready', approved: true, why: '你已核准' });
    console.log(`已核准：${p.title}`);
  },
  accept(cfg) {
    const p = loadBacklog(cfg).find((x) => x.id === need(args[0]));
    if (p?.status !== 'review') throw new Error('只有等你審的項目可以收下');
    updateProposal(cfg, p.id, { status: 'accepted' });
    record(cfg, p, { outcome: 'accepted', reason: args[1] || '你收下了', by: 'human' });
    console.log(`已記錄。${p.branch ? `merge 由你自己做：git merge ${p.branch}` : ''}`);
  },
  async reject(cfg) {
    const p = loadBacklog(cfg).find((x) => x.id === need(args[0]));
    if (!p) throw new Error('找不到這個提案');
    if (!args[1]) throw new Error('請寫原因，它會影響下一輪提案');
    if (p.branch && p.branch.startsWith('rsi/')) await git(cfg.projectPath, ['branch', '-D', p.branch], { allowFail: true });
    updateProposal(cfg, p.id, { status: 'rejected', why: args[1], branch: null });
    record(cfg, p, { outcome: 'rejected', reason: args[1], by: 'human' });
    console.log('已退回並記下原因');
  },
  rule(cfg) {
    const [act, id] = args;
    if (act === 'accept' || act === 'drop') { const r = setRule(cfg, need(id), act === 'accept' ? 'active' : 'dropped'); console.log(`${act === 'accept' ? '已生效' : '已停用'}：${r.text}`); return; }
    const rules = loadRules(cfg);
    if (!rules.length) console.log('還沒有規則');
    for (const r of rules) console.log(`${r.id}  [${r.status}]  ${r.text}`);
  },
  status(cfg) {
    const c = {}; for (const p of loadBacklog(cfg)) c[p.status] = (c[p.status] || 0) + 1;
    console.log(`模式：${cfg.mode}${fs.existsSync(cfg.stopFile) ? '（已停用）' : ''}`);
    console.log(`提案：${Object.entries(c).map(([k, v]) => `${k} ${v}`).join('、') || '無'}`);
    console.log(`這週實驗：${experimentsThisWeek(cfg)} / ${cfg.limits.experimentsPerWeek}`);
    const stats = readJson(path.join(cfg.home, 'source-stats.json'), {});
    for (const [id, s] of Object.entries(stats).sort((a, b) => sourceWeight(b[1]) - sourceWeight(a[1]))) console.log(`  ${id}：採用 ${s.accepted}、淘汰 ${s.rejected}，權重 ${sourceWeight(s).toFixed(2)}`);
  },
  async schedule(cfg) {
    if (args[0] === 'on') console.log(await install(cfg, Number(opt('hour') ?? 10)));
    else if (args[0] === 'off') console.log(await uninstall());
    else throw new Error('用 schedule on 或 schedule off');
  },
};

try {
  if (!Object.hasOwn(commands, cmd)) { console.error(HELP); process.exit(1); }
  if (['help', 'init'].includes(cmd)) await commands[cmd]();
  else { const cfg = loadConfig(); loadEnvFile(cfg.home); await commands[cmd](cfg); }
} catch (e) { console.error(`錯誤：${e.message}`); process.exit(1); }
