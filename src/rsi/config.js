// 設定與狀態目錄。所有 ai-forge 相關內容（提案、紀錄、報告）只存在 RSI_HOME，
// 不會寫進這個 repo，因為 repo 會被 push 出去。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isInside, readJson, writeJson } from './util.js';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// 使用者設定可以「加」保護路徑，但不能把這些拿掉。
export const ALWAYS_PROTECTED = [
  '**/.env', '**/.env.*', '**/*.pem', '**/*.key', '**/*secret*', '**/*credential*', '**/id_rsa*',
  '.git', '.git/**', '**/.gitattributes', '**/.gitmodules', '**/.claude/**', '**/.mcp.json', '**/CLAUDE.md', '**/AGENTS.md',
  '**/.github/**', '**/.gitlab-ci.yml', '**/Jenkinsfile*', '**/.husky/**', '**/.pre-commit-config.yaml',
];

const DEFAULTS = {
  mode: 'propose', // propose：只提案｜experiment：自動實驗，仍然不會 merge / push
  baseBranch: 'main',
  projectContextDays: 14,
  claude: { bin: 'claude', proposeModel: 'opus', codeModel: 'opus', maxBudgetUsd: 5, timeoutMinutes: 30 },
  sense: { lookbackHours: 50, maxItems: 45 },
  propose: { maxNew: 5, maxBacklog: 25 },
  research: { enabled: true, fullEveryDays: 7, exclude: [], maxBudgetUsd: 15, timeoutMinutes: 45 },
  protectedPaths: [],
  limits: { experimentsPerRun: 1, experimentsPerWeek: 5, maxOpenReviews: 3, maxFiles: 15, maxDiffLines: 400 },
  eval: { sandbox: 'macos', loopback: true, allowLocalPorts: [], link: [], installDeps: false, passEnv: [], timeoutMinutes: 15, idleMinutes: 5, repeats: 3, confirm: true, evals: [] },
  hardware: {},
  watch: [],
  agents: [], // 每個 agent 一筆：{ name, about, mayChange: [路徑], evals: [評測名稱] }
  compare: {},
  lab: { enabled: false },
  notify: 'none',
  ui: { port: 4777, openOnNews: true, allowedHosts: [] },
};

const merge = (a, b) => {
  if (b === undefined) return a;
  if (Array.isArray(a) || Array.isArray(b) || typeof a !== 'object' || typeof b !== 'object' || !a || !b) return b;
  const out = { ...a };
  for (const k of Object.keys(b)) out[k] = merge(a[k], b[k]);
  return out;
};
const expand = (p) => (p ? path.resolve(String(p).replace(/^~(?=\/|$)/, os.homedir())) : p);

export function rsiHome() {
  return expand(process.env.RSI_HOME || '~/.ai-forge-rsi');
}

export function loadConfig(home = rsiHome()) {
  const file = path.join(home, 'config.json');
  if (!fs.existsSync(file)) throw new Error(`找不到 ${file}，請先跑：npm run rsi -- init`);
  const cfg = merge(DEFAULTS, readJson(file));
  cfg.home = home;
  cfg.projectPath = expand(cfg.projectPath);
  if (cfg.lab.path) cfg.lab.path = expand(cfg.lab.path);
  cfg.protectedPaths = [...ALWAYS_PROTECTED, ...cfg.protectedPaths];
  cfg.stopFile = path.join(home, 'STOP');
  cfg.sources = readJson(path.join(REPO_ROOT, 'config/rsi-sources.json'));
  validate(cfg);
  return cfg;
}

// 只改使用者自己的設定檔；改完先驗證，不合格就不寫
export function patchConfig(home, change) {
  const file = path.join(home, 'config.json');
  const raw = readJson(file);
  change(raw);
  const probe = merge(DEFAULTS, structuredClone(raw));
  validate({ ...probe, home, projectPath: expand(probe.projectPath) });
  writeJson(file, raw);
}

export function validate(cfg) {
  const bad = (m) => { throw new Error(`設定錯誤：${m}`); };
  if (!cfg.projectPath) bad('缺 projectPath');
  if (!['propose', 'experiment'].includes(cfg.mode)) bad('mode 只能是 propose 或 experiment');
  if (isInside(cfg.home, REPO_ROOT)) bad('RSI_HOME 不能放在 ai-daily-news 裡，那個 repo 會被 push');
  if (isInside(cfg.home, cfg.projectPath)) bad('RSI_HOME 不能放在被優化的專案裡');
  if (!['macos', 'docker', 'none'].includes(cfg.eval.sandbox)) bad('eval.sandbox 只能是 macos、docker 或 none');
  if (cfg.eval.sandbox === 'docker' && !cfg.eval.dockerImage) bad('sandbox 用 docker 時要設 eval.dockerImage');
  if (cfg.eval.sandbox === 'docker' && cfg.eval.allowLocalPorts.length) bad('docker 沙箱沒有網路，不支援 allowLocalPorts');
  const names = new Set();
  for (const e of cfg.eval.evals) {
    if (!e.name || names.has(e.name)) bad(`eval 名稱缺漏或重複：${e.name}`);
    names.add(e.name);
    if (!Array.isArray(e.cmd) || !e.cmd.length) bad(`${e.name}.cmd 要是陣列，例如 ["npm","test"]`);
    if (!['gate', 'metric'].includes(e.type)) bad(`${e.name}.type 只能是 gate 或 metric`);
    if (e.type === 'metric') {
      if (!['higher', 'lower'].includes(e.better)) bad(`${e.name}.better 只能是 higher 或 lower`);
      if (!(e.minDelta > 0)) bad(`${e.name}.minDelta 要大於 0`);
      if (!e.json && !e.regex) bad(`${e.name} 要設 json 或 regex 來取分數`);
    }
  }
  const agents = new Set();
  for (const a of cfg.agents) {
    if (!a.name || agents.has(a.name)) bad(`agent 名稱缺漏或重複：${a.name}`);
    agents.add(a.name);
    if (!Array.isArray(a.mayChange) || !a.mayChange.length) bad(`${a.name}.mayChange 要列出可以改的路徑`);
    for (const e of a.evals || []) if (!names.has(e)) bad(`${a.name} 用到不存在的評測：${e}`);
  }
  for (const w of cfg.watch) if (!w.package || !w.repo) bad('watch 每一項都要有 package 和 repo');
  if (!Array.isArray(cfg.ui.allowedHosts) || cfg.ui.allowedHosts.some((h) => !/^[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net$/.test(h))) bad('ui.allowedHosts 只接受 Tailscale 的 .ts.net 名稱');
  if (!Number.isInteger(cfg.ui.port) || cfg.ui.port < 1024 || cfg.ui.port > 65535) bad('ui.port 要是 1024 到 65535');
  if (cfg.lab.enabled && (!Array.isArray(cfg.lab.runCmd) || !cfg.lab.path)) bad('lab 啟用時要設 lab.path 和 lab.runCmd');
}

// 自動實驗的必要條件。沒有評測就不准寫程式。
export function experimentBlockers(cfg) {
  const out = [];
  const visible = cfg.eval.evals.filter((e) => !e.holdout);
  if (!cfg.eval.evals.some((e) => e.type === 'gate')) out.push('還沒設定任何 gate 評測（例如跑測試）');
  if (!visible.some((e) => e.type === 'metric')) out.push('還沒設定任何 metric 評測，沒辦法判斷有沒有變好');
  return out;
}
