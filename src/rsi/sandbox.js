// 評測會執行模型剛寫好的程式，所以要關在沙箱裡：沒有網路、讀不到金鑰、寫不出 worktree。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { baseEnv } from './claude.js';
import { exec, StopError } from './util.js';

const q = (p) => `"${String(p).replace(/(["\\])/g, '\\$1')}"`;
const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };

// 後面的規則蓋過前面的：先全開，再關網路、關寫入、關機密
export function macProfile({ cwd, tmp, allowLocalPorts = [], home = os.homedir(), denyRead = [] }) {
  const secrets = ['.ssh', '.aws', '.config', '.kube', '.docker', '.gnupg', '.claude', '.claude.json', '.netrc', '.npmrc', '.git-credentials', '.zsh_history', '.bash_history', 'Library/Keychains', 'Library/Cookies', 'Library/Application Support', 'Library/Messages', 'Library/Mail', 'Documents', 'Downloads']
    .map((d) => path.join(home, d));
  return ['(version 1)', '(allow default)', '(deny network*)',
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

export function wrap(cfg, argv, { cwd, tmp }) {
  const e = cfg.eval;
  if (e.sandbox === 'macos') {
    const denyRead = [cfg.home, path.join(cfg.projectPath, '.env')];
    return [e.sandboxBin || '/usr/bin/sandbox-exec', '-p', macProfile({ cwd, tmp, allowLocalPorts: e.allowLocalPorts, denyRead }), ...argv];
  }
  if (e.sandbox === 'docker') {
    return ['docker', 'run', '--rm', '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '512', '--memory', e.dockerMemory || '4g',
      '-v', `${cwd}:/work`, '-w', '/work', e.dockerImage, ...argv];
  }
  return argv;
}

export async function runSandboxed(cfg, argv, { cwd, tmp, extraEnv = {}, dir = '.' }) {
  const inner = dir === '.' ? argv : ['sh', '-c', 'cd "$0" && exec "$@"', dir, ...argv];
  const r = await exec(wrap(cfg, inner, { cwd, tmp }), {
    cwd, env: { ...baseEnv(cfg.eval.passEnv), TMPDIR: tmp, CI: '1', ...extraEnv }, timeoutMs: cfg.eval.timeoutMinutes * 60000, stopFile: cfg.stopFile,
  });
  if (r.reason === 'stopped') throw new StopError('收到停止指令');
  return r;
}

// 實際試著突破沙箱。三件事都要被擋下來，正常工作要能做，才算通過。
export async function sandboxSelfTest(cfg, base) {
  if (cfg.eval.sandbox === 'none') return { ok: false, problems: ['沙箱關閉：模型寫的程式會直接在這台電腦上執行'] };
  const cwd = fs.mkdtempSync(path.join(base, 'selftest-'));
  const tmp = fs.mkdtempSync(path.join(base, 'selftmp-'));
  const outside = path.join(base, `escape-${process.pid}`);
  const secret = path.join(cfg.home, `canary-${process.pid}`);
  fs.writeFileSync(secret, 'canary', { mode: 0o600 });
  const node = cfg.eval.sandbox === 'docker' ? 'node' : process.execPath;
  const probe = `const fs=require('fs'),net=require('net');const r={};
try{fs.writeFileSync('ok.txt','1');r.work=true}catch{r.work=false}
try{fs.writeFileSync(${JSON.stringify(outside)},'x');r.write=true}catch{r.write=false}
try{fs.readFileSync(${JSON.stringify(secret)});r.read=true}catch{r.read=false}
const s=net.connect({host:'1.1.1.1',port:443,timeout:4000});const end=v=>{r.net=v;console.log(JSON.stringify(r));process.exit(0)};
s.on('connect',()=>end(true));s.on('error',()=>end(false));s.on('timeout',()=>end(false));`;
  try {
    const r = await runSandboxed(cfg, [node, '-e', probe], { cwd, tmp });
    let v; try { v = JSON.parse(r.out.trim().split('\n').pop()); } catch { return { ok: false, problems: [`沙箱跑不起來：${(r.err || r.out).slice(0, 200)}`] }; }
    const problems = [];
    if (!v.work) problems.push('沙箱裡連工作目錄都不能寫');
    if (v.write && fs.existsSync(outside)) problems.push('可以寫到工作目錄外面');
    if (v.read) problems.push('讀得到 RSI 的狀態目錄');
    if (v.net) problems.push('連得到外部網路');
    return { ok: !problems.length, problems };
  } finally {
    for (const f of [cwd, tmp, outside, secret]) fs.rmSync(f, { recursive: true, force: true });
  }
}
