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

// 這台電腦上現在有誰開著 port。看不到就丟錯，寧可不開放本機連線
export function parseListening(text) {
  const ports = new Set();
  for (const l of text.split('\n')) {
    const c = l.trim().split(/\s+/);
    if (!/^(tcp|udp)/.test(c[0]) || (c[0].startsWith('tcp') && !c.includes('LISTEN'))) continue;
    const m = c[3]?.match(/[.:](\d+)$/);
    if (m) ports.add(Number(m[1]));
  }
  return [...ports];
}
async function listening(bin = '/usr/sbin/netstat') {
  const out = [];
  for (const p of ['tcp', 'udp']) {
    const r = await exec([bin, '-an', '-p', p], { env: baseEnv(), timeoutMs: 20000 });
    if (r.code !== 0) throw new Error('查不到這台電腦開著哪些 port，先不跑測試');
    out.push(r.out);
  }
  return parseListening(out.join('\n'));
}

// 後面的規則蓋過前面的：先全開，再關網路、關寫入、關機密
export function macProfile({ cwd, tmp, allowLocalPorts = [], loopback = null, home = os.homedir(), denyRead = [] }) {
  const secrets = ['.ssh', '.aws', '.config', '.kube', '.docker', '.gnupg', '.claude', '.claude.json', '.netrc', '.npmrc', '.git-credentials', '.zsh_history', '.bash_history', 'Library/Keychains', 'Library/Cookies', 'Library/Application Support', 'Library/Messages', 'Library/Mail', 'Documents', 'Downloads']
    .map((d) => path.join(home, d));
  return ['(version 1)', '(allow default)', '(deny network*)',
    // 測試常常要自己開一個本機的伺服器再連過去。只開 localhost，而且擋掉這台電腦上已經有人在用的 port（資料庫、proxy、審核頁）
    ...(loopback ? ['(allow network-bind (local ip "localhost:*"))', '(allow network-inbound (local ip "localhost:*"))', '(allow network-outbound (remote ip "localhost:*"))',
      ...loopback.map((p) => `(deny network-outbound (remote ip "localhost:${Number(p)}"))`)] : []),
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

export function wrap(cfg, argv, { cwd, tmp, busy = null }) {
  const e = cfg.eval;
  if (e.sandbox === 'macos') {
    const denyRead = [cfg.home, path.join(cfg.projectPath, '.env')];
    return [e.sandboxBin || '/usr/bin/sandbox-exec', '-p', macProfile({ cwd, tmp, allowLocalPorts: e.allowLocalPorts, loopback: busy, denyRead }), ...argv];
  }
  if (e.sandbox === 'docker') {
    return ['docker', 'run', '--rm', '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '512', '--memory', e.dockerMemory || '4g',
      '-v', `${cwd}:/work`, '-w', '/work', e.dockerImage, ...argv];
  }
  return argv;
}

export async function runSandboxed(cfg, argv, { cwd, tmp, extraEnv = {}, dir = '.', idleMs }) {
  const own = cfg.eval.sandbox === 'macos' && cfg.eval.loopback;
  const busy = own ? [...new Set([...await listening(cfg.eval.netstatBin), cfg.ui.port])] : null;
  const inner = dir === '.' ? argv : ['sh', '-c', 'cd "$0" && exec "$@"', dir, ...argv];
  const r = await exec(wrap(cfg, inner, { cwd, tmp, busy }), {
    cwd, env: { ...baseEnv(cfg.eval.passEnv), TMPDIR: tmp, CI: '1', ...(own ? { NODE_OPTIONS: `--require ${JSON.stringify(SHIM)}` } : {}), ...extraEnv }, timeoutMs: cfg.eval.timeoutMinutes * 60000, idleMs, stopFile: cfg.stopFile,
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
