// 共用小工具：檔案讀寫、執行子行程（可被 STOP 檔中止）、版本比較、glob。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const now = () => new Date().toISOString();
export const readJson = (file, fallback) => {
  if (!fs.existsSync(file)) return fallback;
  return JSON.parse(fs.readFileSync(file, 'utf8')); // 壞檔要大聲失敗，不能默默當成空的
};
export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file); // atomic：中途被砍也不會留下半個檔
}
export function appendJsonl(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(value)}\n`, { mode: 0o600 });
}
export function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

export class StopError extends Error {}

// 執行指令。永遠用 argv 陣列，不經過 shell，避免新聞或模型輸出變成 shell 指令。
// stopFile 出現或逾時就把整個 process group 砍掉。
export function exec(argv, { cwd, env, input, timeoutMs = 600000, idleMs, stopFile, maxBytes = 4e6 } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let out = '';
    let err = '';
    let reason = null;
    const child = spawn(argv[0], argv.slice(1), {
      cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    const kill = (why) => {
      if (reason) return;
      reason = why;
      try { process.kill(-child.pid, 'SIGTERM'); } catch { /* 已結束 */ }
      setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 已結束 */ } }, 3000).unref();
    };
    const timer = setTimeout(() => kill('timeout'), timeoutMs);
    // 卡住的程式不會自己結束：太久沒有任何輸出就停，不用等到時間上限
    let quiet = Date.now();
    const idle = idleMs ? setInterval(() => { if (Date.now() - quiet > idleMs) kill('idle'); }, Math.min(5000, idleMs)) : null;
    const poll = stopFile
      ? setInterval(() => { if (fs.existsSync(stopFile)) kill('stopped'); }, 500)
      : null;
    child.stdout.on('data', (c) => { quiet = Date.now(); if (out.length < maxBytes) out += c; });
    child.stderr.on('data', (c) => { quiet = Date.now(); if (err.length < maxBytes) err += c; });
    const done = (code, spawnError) => {
      clearTimeout(timer);
      if (poll) clearInterval(poll);
      if (idle) clearInterval(idle);
      // 指令自己結束後，背景留下的子行程也一起清掉
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 沒有殘留 */ }
      resolve({ code, out, err: spawnError ? spawnError.message : err, reason, ms: Date.now() - started });
    };
    child.on('error', (e) => done(127, e));
    child.on('close', (code) => done(code ?? 1));
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}

// ---- 版本比較（夠用的 PEP 440 / semver 子集）----
export function parseVersion(v) {
  const m = String(v).trim().replace(/^v/i, '').match(/^(\d+(?:\.\d+)*)(.*)$/);
  if (!m) return null;
  const rest = m[2].toLowerCase();
  // dev < a < b < rc < 正式版 < post
  const pre = rest.match(/(dev|alpha|a|beta|b|rc|post)[.\-]?(\d*)/);
  const rank = { dev: -4, alpha: -3, a: -3, beta: -2, b: -2, rc: -1, post: 1 };
  return { nums: m[1].split('.').map(Number), tag: pre ? rank[pre[1]] : 0, n: pre ? Number(pre[2] || 0) : 0 };
}
export function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) throw new Error(`看不懂的版本號：${a} / ${b}`);
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
    const d = (x.nums[i] || 0) - (y.nums[i] || 0);
    if (d) return Math.sign(d);
  }
  return Math.sign(x.tag - y.tag) || Math.sign(x.n - y.n);
}
// 範圍像 ">= 1.109.0, < 1.112.9"。公告有時把多段寫在一起（"< 1.108.33, >= 1.109.0, < 1.112.9"），
// 所以上限後面又出現下限時，就當成新的一段。寧可多報，不能漏報。
export function inRange(version, range) {
  if (!range || !String(range).trim()) return null; // 沒寫範圍 = 不知道，不能當成安全
  const groups = [];
  for (const part of String(range).split('||')) {
    let group = [];
    let sawUpper = false;
    for (const raw of part.split(',').map((c) => c.trim()).filter(Boolean)) {
      const m = raw.match(/^(<=|>=|<|>|==?|)\s*(v?\d\S*)$/);
      if (!m) throw new Error(`看不懂的版本範圍：${range}`);
      const isUpper = m[1].startsWith('<');
      if ((sawUpper || (group.length && !m[1])) && !isUpper) { groups.push(group); group = []; sawUpper = false; }
      group.push([m[1], m[2]]);
      sawUpper ||= isUpper;
    }
    if (group.length) groups.push(group);
  }
  return groups.some((g) => g.every(([op, v]) => {
    const d = compareVersions(version, v);
    return { '<': d < 0, '<=': d <= 0, '>': d > 0, '>=': d >= 0, '=': d === 0, '==': d === 0, '': d === 0 }[op];
  }));
}

// ---- glob：支援 **、*、? ----
export function globToRegex(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      i++;
      if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i'); // macOS 檔案系統預設不分大小寫，所以比對也不分
}
export const matchAny = (file, globs) => globs.find((g) => globToRegex(g).test(file)) || null;

export const isInside = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};
export const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'proposal';
