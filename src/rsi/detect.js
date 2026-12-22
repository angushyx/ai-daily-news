// 自動偵測，讓你不用自己編 JSON。只看 git 裡有追蹤的檔案，不讀 .env。
import fs from 'node:fs';
import path from 'node:path';
import { patchConfig } from './config.js';
import { freshBase, git } from './experiment.js';

export async function detectBranch(cfg, prefer = ['dev', 'develop', 'main', 'master']) {
  const ok = async (b) => (await git(cfg.projectPath, ['rev-parse', '--verify', '--quiet', `${b}^{commit}`], { allowFail: true })).code === 0;
  if (await ok(cfg.baseBranch)) return cfg.baseBranch;
  for (const b of [...prefer, ...prefer.map((x) => `origin/${x}`)]) if (await ok(b)) return b;
  return null;
}

const PINS = {
  litellm: '(litellm|litellm-database)(\\[[a-z,-]+\\])?(==|:)(main-)?v?[0-9]+\\.[0-9]+\\.[0-9]+[a-z0-9.-]*',
  qdrant: 'qdrant/qdrant:v?[0-9]+\\.[0-9]+\\.[0-9]+[a-z0-9.-]*',
  vllm: 'vllm(/vllm-openai)?(==|:)v?[0-9]+\\.[0-9]+\\.[0-9]+[a-z0-9.-]*',
};
// repo 裡寫的版本不一定是正在跑的版本，所以會標明來源
export async function detectVersions(cfg) {
  const out = {};
  for (const w of cfg.watch.filter((x) => PINS[x.package])) {
    const r = await git(cfg.projectPath, ['grep', '-hIoiE', PINS[w.package], cfg.baseBranch, '--', ':!*.md', ':!*.lock', ':!*lock.json'], { allowFail: true });
    out[w.package] = [...new Set((r.out.match(/\d+\.\d+\.\d+(?:\.?(?:post|rc|dev)\d+)?/g) || []))];
  }
  return out;
}

// compose、Dockerfile、k8s 裡沒寫版本，或用 latest、main、stable 這種會變的 tag
export async function detectFloating(cfg) {
  const r = await git(cfg.projectPath, ['grep', '-nIE', '^[[:space:]]*(-[[:space:]]+)?(image:|FROM )', cfg.baseBranch, '--', '*compose*.y*ml', '*Dockerfile*', '*.yaml', '*.yml'], { allowFail: true });
  const out = [];
  for (const l of r.out.split('\n')) {
    const m = l.match(/^[^:]+:(.+?):(\d+):\s*(?:-\s+)?(?:image:|FROM)\s+(?:--platform=\S+\s+)?["']?([^\s"'#]+)/);
    if (!m || /[${]/.test(m[3]) || m[3].includes('@sha256:') || m[3] === 'scratch') continue;
    const last = m[3].split('/').at(-1);
    const tag = last.includes(':') ? last.split(':')[1] : null;
    if (tag === null && !m[3].includes('/') && /Dockerfile/i.test(m[1])) continue; // 可能是同檔案的 build stage 名稱
    if (tag === null || /^(latest|main|master|dev|nightly|stable|edge)$|(^|-)(latest|nightly)$/i.test(tag)) out.push({ file: m[1], line: Number(m[2]), image: m[3].slice(0, 120) });
  }
  return out.slice(0, 40);
}

// 找現成的測試指令。只列出來給你勾，不會自己拿來用。
export async function detectTests(cfg) {
  const files = (await git(cfg.projectPath, ['ls-tree', '-r', '--name-only', cfg.baseBranch], { allowFail: true })).out.split('\n').filter(Boolean);
  const show = async (f) => (await git(cfg.projectPath, ['show', `${cfg.baseBranch}:${f}`], { allowFail: true })).out;
  const shallow = files.filter((f) => f.split('/').length <= 3 && !/node_modules/.test(f));
  const found = [];
  const add = (dir, label, cmd) => {
    const where = dir === '.' ? '' : dir;
    found.push({ name: `${label}${where ? ` (${where})` : ''}`, cmd: where ? ['sh', '-c', `cd "$0" && exec "$@"`, where, ...cmd] : cmd, dir });
  };
  for (const f of shallow.filter((x) => path.basename(x) === 'package.json')) {
    let pkg; try { pkg = JSON.parse(await show(f)); } catch { continue; }
    const t = pkg.scripts?.test;
    if (t && !/no test specified/.test(t)) add(path.dirname(f), 'npm test', ['npm', 'test']);
  }
  const py = new Set(shallow.filter((x) => /(^|\/)(pytest\.ini|conftest\.py|pyproject\.toml)$/.test(x)).map((x) => path.dirname(x).replace(/(^|\/)tests?$/, '') || '.'));
  for (const d of py) {
    const prefix = d === '.' ? '' : `${d}/`;
    if (!files.some((x) => x.startsWith(prefix) && /(^|\/)(test_[^/]+|[^/]+_test)\.py$/.test(x))) continue;
    const venv = ['.venv', 'venv'].find((v) => fs.existsSync(path.join(cfg.projectPath, d, v, 'bin/python')));
    add(d, 'pytest', [venv ? `${venv}/bin/python` : 'python3', '-m', 'pytest', '-q', '-p', 'no:cacheprovider']);
  }
  return found.filter((x) => /^[\w./-]+$/.test(x.dir) && !x.dir.split('/').includes('..')).slice(0, 12);
}
export function linksFor(cfg, dirs) {
  return [...new Set(dirs.flatMap((d) => ['node_modules', '.venv', 'venv'].map((n) => (d === '.' ? n : `${d}/${n}`))))].filter((l) => fs.existsSync(path.join(cfg.projectPath, l)));
}

// 補上偵測得到的設定。你手動填過的不會被蓋掉。
export async function autoConfigure(cfg) {
  const branch = await detectBranch(cfg);
  if (!branch) throw new Error('ai-forge 裡找不到 dev、develop、main 或 master 分支，請在 config.json 填 baseBranch');
  cfg.baseBranch = branch;
  cfg.baseBranch = await freshBase(cfg);
  const versions = await detectVersions(cfg);
  patchConfig(cfg.home, (raw) => {
    raw.baseBranch = branch;
    for (const w of raw.watch || []) {
      if (w.version && w.versionFrom !== 'repo') continue;
      const v = versions[w.package] || [];
      if (v.length === 1) { [w.version] = v; w.versionFrom = 'repo'; } else if (w.versionFrom === 'repo') { w.version = ''; delete w.versionFrom; }
    }
    cfg.watch = raw.watch || [];
  });
  return { branch, versions };
}
