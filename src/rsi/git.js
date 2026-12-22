// 對專案下 git 指令。關掉 hook 和 fsmonitor，專案裡的設定不會變成在這台電腦上執行的東西
import { baseEnv } from './claude.js';
import { exec } from './util.js';

const GIT_SAFE = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false', '-c', 'protocol.allow=never'];
export async function git(cwd, args, { allowFail = false } = {}) {
  const r = await exec(['git', '-C', cwd, ...GIT_SAFE, ...args], { env: { ...baseEnv(), GIT_TERMINAL_PROMPT: '0' }, timeoutMs: 120000, maxBytes: 2e7 });
  if (r.code !== 0 && !allowFail) throw new Error(`git ${args[0]} 失敗：${r.err.slice(0, 300)}`);
  return r;
}

// 你的本機分支常常落後遠端。先抓遠端的新版，本機沒有自己的 commit 時就改讀 origin 那份。只更新 origin 的紀錄，不動你的分支和檔案；連不上就照舊。
export async function freshBase(cfg) {
  const name = cfg.baseBranch.replace(/^origin\//, '');
  const remote = `origin/${name}`;
  await exec(['git', '-C', cfg.projectPath, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false',
    'fetch', '--quiet', '--no-tags', '--no-recurse-submodules', 'origin', name], { env: { ...baseEnv(['SSH_AUTH_SOCK']), GIT_TERMINAL_PROMPT: '0' }, timeoutMs: 60000 });
  const r = await git(cfg.projectPath, ['merge-base', '--is-ancestor', cfg.baseBranch, remote], { allowFail: true });
  return r.code === 0 ? remote : cfg.baseBranch;
}
