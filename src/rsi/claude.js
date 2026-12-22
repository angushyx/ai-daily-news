// 呼叫 Claude Code headless。三種身分，權限完全分開：
//   think()：讀得到新聞與專案脈絡，但沒有任何工具，只能回文字。
//   inspect()：只能讀指定目錄裡的檔案，不能改、不能執行、沒有網路，也看不到新聞原文。
//   code() ：能改 worktree 裡的檔案，但讀不到新聞原文、沒有 Bash、沒有網路、沒有 MCP。
import { exec, StopError } from './util.js';

export const REQUIRED_FLAGS = ['--restricted', '--strict-mcp-config', '--tools', '--permission-prompts', '--no-session-persistence', '--max-budget-usd'];

// 只傳必要的環境變數，.env 裡的 SMTP / LINE token 不會進到子行程
export function baseEnv(extra = []) {
  const keep = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'TERM', ...extra];
  return Object.fromEntries(keep.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
}
const CLAUDE_ENV = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'HTTPS_PROXY', 'NODE_EXTRA_CA_CERTS'];

async function call(cfg, args, input, cwd, { budget = cfg.claude.maxBudgetUsd, minutes = cfg.claude.timeoutMinutes } = {}) {
  const r = await exec([cfg.claude.bin, '-p', '--restricted', '--strict-mcp-config', '--no-session-persistence',
    '--output-format', 'json', '--max-budget-usd', String(budget), ...args], {
    cwd, input, env: baseEnv(CLAUDE_ENV), timeoutMs: minutes * 60000, stopFile: cfg.stopFile,
  });
  if (r.reason === 'stopped') throw new StopError('收到停止指令');
  if (r.reason === 'timeout') throw new Error('Claude 逾時');
  let env;
  try { env = JSON.parse(r.out); } catch { throw new Error(`Claude 沒有回 JSON（exit ${r.code}）：${(r.err || r.out).slice(0, 300)}`); }
  if (env.is_error || r.code !== 0) throw new Error(`Claude 執行失敗：${String(env.result || r.err).slice(0, 300)}`);
  return env;
}

function parseLoose(text) {
  const t = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  return JSON.parse(t);
}

export async function think(cfg, { system, prompt, schema }) {
  const env = await call(cfg, ['--model', cfg.claude.proposeModel, '--tools', '', '--system-prompt', system,
    '--json-schema', JSON.stringify(schema)], prompt, cfg.home);
  return env.structured_output ?? parseLoose(env.result);
}

export async function inspect(cfg, { system, prompt, schema, cwd }) {
  const env = await call(cfg, ['--model', cfg.claude.researchModel || cfg.claude.proposeModel, '--tools', 'Read,Glob,Grep', '--permission-prompts', 'none',
    '--append-system-prompt', system, '--json-schema', JSON.stringify(schema)], prompt, cwd, { budget: cfg.research.maxBudgetUsd, minutes: cfg.research.timeoutMinutes });
  return env.structured_output ?? parseLoose(env.result);
}

export async function code(cfg, { prompt, cwd }) {
  const env = await call(cfg, ['--model', cfg.claude.codeModel, '--tools', 'Read,Edit,Write,Glob,Grep',
    '--permission-mode', 'acceptEdits', '--permission-prompts', 'none'], prompt, cwd);
  return String(env.result || '');
}
