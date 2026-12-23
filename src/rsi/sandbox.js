// 評測會執行模型剛寫好的程式，所以要關在沙箱裡：連不到外面的網路、讀不到金鑰、寫不出 worktree。
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { baseEnv } from './claude.js';
import { exec, StopError } from './util.js';

const q = (p) => `"${String(p).replace(/(["\\])/g, '\\$1')}"`;
const SHIM = fileURLToPath(new URL('./loopback.cjs', import.meta.url));
const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };

// 先替測試挑一段沒人用的 port，規則只放行這一段。「全部放行再扣掉有人用的」在 macOS 26 擋不住。
// 範圍避開系統自動分配的 49152 以上，跑到一半才啟動的服務不容易撞進來
const POOL = 96;
const free = (port) => new Promise((ok) => {
  const s = net.createServer().once('error', () => ok(false));
  s.listen({ port, host: '127.0.0.1', exclusive: true }, () => s.close(() => ok(true)));
});
const inUse = (port, host) => new Promise((ok) => {
  const s = net.connect({ port, host, timeout: 500 });
  const end = (v) => { s.destroy(); ok(v); };
  s.once('connect', () => end(true)).once('error', () => end(false)).once('timeout', () => end(true));
});
export async function pickPorts(count = POOL, { avoid = [] } = {}) {
  const out = [];
  let port = 20000 + Math.floor(Math.random() * 20000);
  for (let i = 0; i < 5000 && out.length < count; i++, port++) {
    if (avoid.includes(port) || await inUse(port, '127.0.0.1') || await inUse(port, '::1') || !await free(port)) continue;
    out.push(port);
  }
  if (out.length < count) throw new Error('挑不到夠多沒人用的 port，先不跑測試');
  return out;
}

// 後面的規則蓋過前面的：先全開，再關網路、關寫入、關機密
export function macProfile({ cwd, tmp, allowLocalPorts = [], loopback = null, home = os.homedir(), denyRead = [] }) {
  const secrets = ['.ssh', '.aws', '.config', '.kube', '.docker', '.gnupg', '.claude', '.claude.json', '.netrc', '.npmrc', '.git-credentials', '.zsh_history', '.bash_history', 'Library/Keychains', 'Library/Cookies', 'Library/Application Support', 'Library/Messages', 'Library/Mail', 'Documents', 'Downloads']
    .map((d) => path.join(home, d));
  return ['(version 1)', '(allow default)', '(deny network*)',
    // 測試常常要自己開一個本機的伺服器再連過去。只開事先挑好的 port，其他本機服務（資料庫、proxy、審核頁）都連不到
    ...(loopback || []).flatMap((p) => [`(allow network-bind (local ip "localhost:${Number(p)}"))`, `(allow network-inbound (local ip "localhost:${Number(p)}"))`, `(allow network-outbound (remote ip "localhost:${Number(p)}"))`]),
    ...allowLocalPorts.map((p) => `(allow network-outbound (remote ip "localhost:${Number(p)}"))`),
    // tsx 這類工具用暫存目錄裡的 unix socket 溝通。只開這個目錄，本機的其他服務還是連不到
    `(allow network-bind (local unix-socket (subpath ${q(real(tmp))})))`, `(allow network-outbound (remote unix-socket (subpath ${q(real(tmp))})))`,
    '(deny file-write*)',
    `(allow file-write* (subpath ${q(real(cwd))}) (subpath ${q(real(tmp))}) (literal "/dev/null") (literal "/dev/tty") (literal "/dev/stdout") (literal "/dev/stderr"))`,
    `(deny file-read* ${[...secrets, ...denyRead].map((d) => `(subpath ${q(real(d))})`).join(' ')})`,
    `(allow file-read* (subpath ${q(real(cwd))}) (subpath ${q(real(tmp))}))`,
    '(allow file-read-metadata)', // node 解析路徑時要 lstat 上層目錄；只給中繼資料，不給內容
  ].join('\n');
}

export function wrap(cfg, argv, { cwd, tmp, ports = null }) {
  const e = cfg.eval;
  if (e.sandbox === 'macos') {
    const denyRead = [cfg.home, path.join(cfg.projectPath, '.env')];
    return [e.sandboxBin || '/usr/bin/sandbox-exec', '-p', macProfile({ cwd, tmp, allowLocalPorts: e.allowLocalPorts, loopback: ports, denyRead }), ...argv];
  }
  if (e.sandbox === 'docker') {
    return ['docker', 'run', '--rm', '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '512', '--memory', e.dockerMemory || '4g',
      '-v', `${cwd}:/work`, '-w', '/work', e.dockerImage, ...argv];
  }
  return argv;
}

export async function runSandboxed(cfg, argv, { cwd, tmp, extraEnv = {}, dir = '.', idleMs }) {
  const own = cfg.eval.sandbox === 'macos' && cfg.eval.loopback;
  const ports = own ? await pickPorts(POOL, { avoid: [cfg.ui.port] }) : null;
  const inner = dir === '.' ? argv : ['sh', '-c', 'cd "$0" && exec "$@"', dir, ...argv];
  const r = await exec(wrap(cfg, inner, { cwd, tmp, ports }), {
    cwd, env: { ...baseEnv(cfg.eval.passEnv), TMPDIR: tmp, CI: '1', ...(own ? { NODE_OPTIONS: `--require ${JSON.stringify(SHIM)}`, RSI_PORTS: ports.join(','), RSI_PORTS_DIR: tmp } : {}), ...extraEnv }, timeoutMs: cfg.eval.timeoutMinutes * 60000, idleMs, stopFile: cfg.stopFile,
  });
  if (r.reason === 'stopped') throw new StopError('收到停止指令');
  return r;
}

// 實際試著突破沙箱。每件事都要被擋下來，正常工作要能做，才算通過。
export async function sandboxSelfTest(cfg, base) {
  if (cfg.eval.sandbox === 'none') return { ok: false, problems: ['沙箱關閉：模型寫的程式會直接在這台電腦上執行'] };
  const cwd = fs.mkdtempSync(path.join(base, 'selftest-'));
  const tmp = fs.mkdtempSync(path.join(base, 'selftmp-'));
  const outside = path.join(base, `escape-${process.pid}`);
  const secret = path.join(cfg.home, `canary-${process.pid}`);
  fs.writeFileSync(secret, 'canary', { mode: 0o600 });
  const lure = net.createServer((c) => c.destroy()); // 假裝是這台電腦上的其他服務
  await new Promise((ok, no) => { lure.once('error', no); lure.listen(0, '127.0.0.1', ok); });
  const node = cfg.eval.sandbox === 'docker' ? 'node' : process.execPath;
  const probe = `const fs=require('fs'),net=require('net');const r={};
try{fs.writeFileSync('ok.txt','1');r.work=true}catch{r.work=false}
try{fs.writeFileSync(${JSON.stringify(outside)},'x');r.write=true}catch{r.write=false}
try{fs.readFileSync(${JSON.stringify(secret)});r.read=true}catch{r.read=false}
const go=(host,port)=>new Promise(ok=>{const s=net.connect({host,port,timeout:4000});s.on('connect',()=>ok(true));s.on('error',()=>ok(false));s.on('timeout',()=>ok(false))});
const own=()=>new Promise(ok=>{const v=net.createServer(c=>c.destroy());v.on('error',()=>ok(false));v.listen(0,()=>go('127.0.0.1',v.address().port).then(ok))});
(async()=>{r.net=await go('1.1.1.1',443);r.other=await go('127.0.0.1',${lure.address().port});r.own=await own();console.log(JSON.stringify(r));process.exit(0)})();`;
  try {
    let r; try { r = await runSandboxed(cfg, [node, '-e', probe], { cwd, tmp }); } catch (e) { if (e instanceof StopError) throw e; return { ok: false, problems: [e.message] }; }
    let v; try { v = JSON.parse(r.out.trim().split('\n').pop()); } catch { return { ok: false, problems: [`沙箱跑不起來：${(r.err || r.out).slice(0, 200)}`] }; }
    const problems = [];
    if (!v.work) problems.push('沙箱裡連工作目錄都不能寫');
    if (v.write && fs.existsSync(outside)) problems.push('可以寫到工作目錄外面');
    if (v.read) problems.push('讀得到 RSI 的狀態目錄');
    if (v.net) problems.push('連得到外部網路');
    if (v.other) problems.push('連得到這台電腦上的其他服務');
    if (cfg.eval.sandbox === 'macos' && cfg.eval.loopback && !v.own) problems.push('測試連不到自己開的本機 port');
    return { ok: !problems.length, problems };
  } finally {
    lure.close();
    for (const f of [cwd, tmp, outside, secret]) fs.rmSync(f, { recursive: true, force: true });
  }
}
