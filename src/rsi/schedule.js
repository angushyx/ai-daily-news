// 產生 launchd 排程，路徑用這台 Mac 的實際位置，不寫死使用者名稱。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REPO_ROOT } from './config.js';
import { exec } from './util.js';

const LABEL = 'com.user.ai-forge-rsi'; // 每天跑一輪
const UI_LABEL = `${LABEL}-ui`; // 審核頁，一直開著
const x = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const target = (label) => path.join(os.homedir(), 'Library/LaunchAgents', `${label}.plist`);
const domain = () => `gui/${process.getuid()}`;

export function plist({ node, repo, home, hour, claudeDir, ui = false }) {
  const log = ui ? 'ui' : 'run';
  const PATH = [...new Set([path.dirname(node), claudeDir, path.join(os.homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].filter(Boolean))].join(':');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${ui ? UI_LABEL : LABEL}</string>
  <key>WorkingDirectory</key><string>${x(repo)}</string>
  <key>ProgramArguments</key><array><string>${x(node)}</string><string>${x(path.join(repo, 'src/rsi/cli.js'))}</string><string>${ui ? 'serve' : 'run'}</string></array>
${ui ? '  <key>RunAtLoad</key><true/>\n  <key>KeepAlive</key><true/>\n  <key>ThrottleInterval</key><integer>30</integer>' : `  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>${hour}</integer><key>Minute</key><integer>0</integer></dict>\n  <key>RunAtLoad</key><false/>`}
  <key>ProcessType</key><string>Background</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${x(PATH)}</string><key>RSI_HOME</key><string>${x(home)}</string></dict>
  <key>StandardOutPath</key><string>${x(path.join(home, `${log}.log`))}</string>
  <key>StandardErrorPath</key><string>${x(path.join(home, `${log}.err`))}</string>
</dict></plist>
`;
}

async function load(label, body) {
  const file = target(label);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  await exec(['/bin/launchctl', 'bootout', `${domain()}/${label}`], { timeoutMs: 20000 });
  let r;
  for (let i = 0; i < 5; i++) { // bootout 還沒收完時 bootstrap 會失敗，等一下再試
    r = await exec(['/bin/launchctl', 'bootstrap', domain(), file], { timeoutMs: 10000 });
    if (r.code === 0) return;
    await new Promise((ok) => setTimeout(ok, 1000));
  }
  throw new Error(`launchctl 失敗：${(r.err || r.out).trim()}`);
}

const onMac = () => { if (process.platform !== 'darwin') throw new Error('自動執行只能在 macOS 上設定'); };
export async function install(cfg, hour, { ui = false } = {}) {
  onMac();
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new Error('--hour 要是 0 到 23');
  const which = await exec(['/usr/bin/which', cfg.claude.bin], { timeoutMs: 5000, env: process.env });
  const base = { node: process.execPath, repo: REPO_ROOT, home: cfg.home, hour, claudeDir: which.out.trim() ? path.dirname(which.out.trim()) : null };
  if (ui) await load(UI_LABEL, plist({ ...base, ui: true }));
  await load(LABEL, plist(base));
  return `每天 ${hour}:00 自動跑一輪`;
}
export async function uninstall() {
  onMac();
  for (const l of [LABEL, UI_LABEL]) {
    await exec(['/bin/launchctl', 'bootout', `${domain()}/${l}`], { timeoutMs: 20000 });
    fs.rmSync(target(l), { force: true });
  }
  return '自動執行和審核頁都關掉了';
}
