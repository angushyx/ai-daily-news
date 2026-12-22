// 產生 launchd 排程，路徑用這台 Mac 的實際位置，不寫死使用者名稱。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REPO_ROOT } from './config.js';
import { exec } from './util.js';

const LABEL = 'com.user.ai-forge-rsi';
const x = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const target = () => path.join(os.homedir(), 'Library/LaunchAgents', `${LABEL}.plist`);

export function plist({ node, repo, home, hour, claudeDir }) {
  const PATH = [...new Set([path.dirname(node), claudeDir, path.join(os.homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].filter(Boolean))].join(':');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>WorkingDirectory</key><string>${x(repo)}</string>
  <key>ProgramArguments</key><array><string>${x(node)}</string><string>${x(path.join(repo, 'src/rsi/cli.js'))}</string><string>run</string></array>
  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>${hour}</integer><key>Minute</key><integer>0</integer></dict>
  <key>RunAtLoad</key><false/>
  <key>ProcessType</key><string>Background</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${x(PATH)}</string><key>RSI_HOME</key><string>${x(home)}</string></dict>
  <key>StandardOutPath</key><string>${x(path.join(home, 'run.log'))}</string>
  <key>StandardErrorPath</key><string>${x(path.join(home, 'run.err'))}</string>
</dict></plist>
`;
}

export async function install(cfg, hour) {
  if (process.platform !== 'darwin') throw new Error('launchd 排程只能在 macOS 上安裝');
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new Error('--hour 要是 0 到 23');
  const which = await exec(['/usr/bin/which', cfg.claude.bin], { timeoutMs: 5000, env: process.env });
  const file = target();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, plist({ node: process.execPath, repo: REPO_ROOT, home: cfg.home, hour, claudeDir: which.out.trim() ? path.dirname(which.out.trim()) : null }));
  const domain = `gui/${process.getuid()}`;
  await exec(['/bin/launchctl', 'bootout', `${domain}/${LABEL}`], { timeoutMs: 10000 });
  const r = await exec(['/bin/launchctl', 'bootstrap', domain, file], { timeoutMs: 10000 });
  if (r.code !== 0) throw new Error(`launchctl 失敗：${r.err}`);
  return `已排程，每天 ${hour}:00 跑一輪。\n馬上試一次：launchctl kickstart ${domain}/${LABEL}\n看紀錄：tail -f ${path.join(cfg.home, 'run.log')}`;
}
export async function uninstall() {
  if (process.platform !== 'darwin') throw new Error('launchd 排程只能在 macOS 上移除');
  await exec(['/bin/launchctl', 'bootout', `gui/${process.getuid()}/${LABEL}`], { timeoutMs: 10000 });
  fs.rmSync(target(), { force: true });
  return '已移除排程';
}
