// 測試環境：照專案的 package-lock.json 另外裝一份套件，放在 RSI 自己的目錄，不碰你的 checkout。
// 沙箱沒有網路，所以要先裝好。安裝時不執行任何套件的 script。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { baseEnv } from './claude.js';
import { git } from './git.js';
import { runSandboxed } from './sandbox.js';
import { exec, matchAny, StopError } from './util.js';

const NPM_ENV = ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSH_AUTH_SOCK'];
const under = (dir, root) => root === '.' || dir === root || dir.startsWith(`${root}/`);
const show = async (cfg, f) => (await git(cfg.projectPath, ['show', `${cfg.baseBranch}:${f}`])).out;

// 每個要跑測試的資料夾，找該用哪一份 package-lock.json：workspace 專案用最上層那份，內部套件才連得起來；其他用離它最近的。讀的是要測的那個版本，不是你資料夾裡的
export async function depsFor(cfg, dirs) {
  const files = (await git(cfg.projectPath, ['ls-tree', '-r', '--name-only', cfg.baseBranch])).out.split('\n').filter((f) => f && !f.includes('node_modules/'));
  const locks = files.filter((f) => path.basename(f) === 'package-lock.json').map((f) => path.dirname(f)).sort((a, b) => b.length - a.length);
  const spaces = [];
  for (const l of locks) {
    const f = l === '.' ? 'package.json' : `${l}/package.json`;
    if (!files.includes(f)) continue;
    const w = JSON.parse(await show(cfg, f)).workspaces;
    const globs = (Array.isArray(w) ? w : w?.packages || []).map((g) => path.posix.join(l, g).replace(/\/$/, ''));
    if (globs.length) spaces.push({ root: l, globs });
  }
  const rootFor = (d) => spaces.find((s) => d === s.root || matchAny(d, s.globs))?.root ?? locks.find((l) => under(d, l));
  const roots = [...new Set(dirs.map(rootFor).filter(Boolean))];
  const out = [];
  for (const root of roots) {
    const at = (f) => (root === '.' ? f : `${root}/${f}`);
    const lockText = await show(cfg, at('package-lock.json'));
    const npmrc = files.includes(at('.npmrc')) ? await show(cfg, at('.npmrc')) : '';
    const pk = Object.entries(JSON.parse(lockText).packages || {}).filter(([k, v]) => k.includes('node_modules/') && !v.link);
    const host = (u) => { try { return new URL(u).host || u.split(':')[0]; } catch { return '本機檔案'; } };
    const manifests = files.filter((f) => path.basename(f) === 'package.json' && under(path.dirname(f), root));
    const wants = (await Promise.all(manifests.map(async (f) => { const j = JSON.parse(await show(cfg, f)); return JSON.stringify([f, j.dependencies, j.devDependencies, j.optionalDependencies, j.overrides, j.workspaces]); }))).join('\n');
    const key = crypto.createHash('sha256').update([root, lockText, wants, npmrc, process.version.split('.')[0], process.platform, process.arch].join('\0')).digest('hex').slice(0, 16);
    const dir = path.join(cfg.home, 'deps', key);
    out.push({
      root, key, dir, count: pk.length, ready: fs.existsSync(path.join(dir, '.ok')),
      others: [...new Set(pk.filter(([, v]) => v.resolved).map(([, v]) => host(v.resolved)).filter((h) => h !== 'registry.npmjs.org'))],
      manifests,
      npmrc: npmrc ? at('.npmrc') : null,
    });
  }
  return out;
}

export async function installDeps(cfg, d, { log = () => {}, bin = 'npm' } = {}) {
  if (d.ready) return;
  const tmp = `${d.dir}.tmp`;
  fs.rmSync(tmp, { recursive: true, force: true });
  const lock = d.root === '.' ? 'package-lock.json' : `${d.root}/package-lock.json`;
  for (const f of [...d.manifests, lock, d.npmrc].filter(Boolean)) {
    const to = path.join(tmp, f);
    fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
    fs.writeFileSync(to, await show(cfg, f), { mode: 0o600 });
  }
  log(`下載 ${d.count} 個測試用的套件`);
  const npm = (...args) => exec([bin, ...args, '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: path.join(tmp, d.root), env: baseEnv(NPM_ENV), timeoutMs: 15 * 60000, stopFile: cfg.stopFile });
  const failed = (r, re) => r.code !== 0 && !r.reason && re.test(`${r.err}\n${r.out}`);
  let r = await npm('ci');
  // 套件互相要求的版本對不上：lock 檔已經選好版本，照它裝就好
  if (failed(r, /ERESOLVE/)) r = await npm('ci', '--legacy-peer-deps');
  // lock 檔比 package.json 舊：lock 有的照 lock，缺的才照 package.json 補
  if (failed(r, /EUSAGE|in sync/)) { log('package-lock.json 有缺，補齊中'); r = await npm('install', '--legacy-peer-deps'); }
  if (r.reason === 'stopped') throw new StopError('收到停止指令');
  if (r.code !== 0) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw Object.assign(new Error(explainInstall(r)), { raw: (r.err || r.out).trim().slice(-1500) });
  }
  fs.writeFileSync(path.join(tmp, '.ok'), '');
  fs.rmSync(d.dir, { recursive: true, force: true });
  fs.renameSync(tmp, d.dir);
  // 只留最近兩份
  const all = fs.readdirSync(path.dirname(d.dir)).filter((x) => !x.endsWith('.tmp')).map((x) => path.join(path.dirname(d.dir), x)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  for (const old of all.slice(2)) if (old !== d.dir) fs.rmSync(old, { recursive: true, force: true });
  d.ready = true;
}

export function explainInstall(r) {
  const t = `${r.err}\n${r.out}`;
  if (r.reason === 'timeout') return '套件下載太久，先停了。網路順的時候再試一次';
  if (/E40[13]|ENEEDAUTH/.test(t)) return '有套件放在要登入的套件庫，這台 Mac 的 npm 還沒登入那裡';
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ECONNRESET/.test(t)) return '連不上套件庫，請確認網路或 VPN';
  if (/ERESOLVE/.test(t)) return '套件要求的版本互相衝突，照專案的 lock 檔也裝不起來';
  if (/ENOSPC/.test(t)) return 'Mac 的硬碟空間不夠';
  return '套件沒有裝成功';
}

async function copyTree(from, to) {
  const tries = process.platform === 'darwin' ? [['-RcP'], ['-RP']] : [['-a', '--reflink=auto'], ['-a']]; // 先試 APFS clone，幾乎不佔空間
  let r;
  for (const flags of tries) {
    r = await exec(['cp', ...flags, from, to], { env: baseEnv(), timeoutMs: 10 * 60000 });
    if (r.code === 0) return;
    fs.rmSync(to, { recursive: true, force: true });
  }
  throw new Error(`複製套件失敗：${r.err.slice(0, 200)}`);
}

// 把套件放進 worktree。用複製不用連結，這樣 workspace 之間的連結會指到 worktree 裡的版本，測到的才是改過的程式
export async function placeDeps(cfg, deps, worktree) {
  for (const d of deps) {
    for (const f of d.manifests) {
      const rel = path.join(path.dirname(f), 'node_modules');
      const from = path.join(d.dir, rel); const to = path.join(worktree, rel);
      if (!fs.existsSync(from) || !fs.existsSync(path.dirname(to))) continue;
      const st = fs.lstatSync(to, { throwIfNoEntry: false });
      if (st) fs.rmSync(to, { recursive: true, force: true });
      await copyTree(from, to);
    }
  }
}

// 有些內部套件要先 build，別的資料夾才引用得到。只 build 測試真的會用到、而且產物沒有進版控的
export async function buildNeeded(cfg, deps, dirs, worktree, tmp) {
  const tracked = new Set((await git(worktree, ['ls-files'])).out.split('\n'));
  const pk = new Map();
  for (const f of deps.flatMap((d) => d.manifests)) { try { const j = JSON.parse(fs.readFileSync(path.join(worktree, f), 'utf8')); if (j.name) pk.set(j.name, { dir: path.dirname(f), j }); } catch { /* 改壞的 package.json 交給測試去抓 */ } }
  const strings = (v) => (typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : []);
  const done = new Set(); const built = [];
  // 有些專案沒把內部套件寫進 dependencies，所以也看程式裡實際 import 了誰
  const imported = async (dir) => {
    const r = await git(worktree, ['grep', '-hoE', `(from|import|require\\(|import\\() *['"][@a-zA-Z][^'"]*['"]`, '--', dir], { allowFail: true });
    const seen = new Set(r.out.split('\n').map((l) => l.match(/['"](@[^/'"]+\/[^/'"]+|[^/'"]+)/)?.[1]));
    return [...pk.keys()].filter((n) => seen.has(n));
  };
  const visit = async (name, isTest) => {
    if (done.has(name) || !pk.has(name)) return;
    done.add(name);
    const { dir, j } = pk.get(name);
    for (const n of new Set([...Object.keys({ ...j.dependencies, ...j.devDependencies }), ...await imported(dir)])) await visit(n, false);
    const missing = strings([j.main, j.module, j.exports]).filter((x) => /^\.?\/?[\w@./-]+\.(c|m)?js$/.test(x)).some((x) => { const p = path.posix.join(dir, x); return !tracked.has(p) && !fs.existsSync(path.join(worktree, p)); });
    if (isTest || !missing || !j.scripts?.build) return;
    const r = await runSandboxed(cfg, ['npm', 'run', 'build'], { cwd: worktree, tmp, dir });
    built.push({ name, ok: r.code === 0 });
  };
  for (const [name, { dir }] of [...pk]) if (dirs.includes(dir)) await visit(name, true);
  return built;
}
