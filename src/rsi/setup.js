// 把專案現有的測試設成把關。審核頁和指令列共用這一份。
import path from 'node:path';
import { patchConfig } from './config.js';
import { depsFor } from './deps.js';
import { linksFor } from './detect.js';
import { checkEvals } from './experiment.js';
import { freshBase } from './git.js';
import { sandboxSelfTest } from './sandbox.js';

// 先在沙箱裡對現在的版本跑一次，過了才設成關卡。沒過的不會動到設定
export async function setupTests(cfg, chosen, { log = () => {} } = {}) {
  if (cfg.eval.sandbox !== 'none') {
    const t = await sandboxSelfTest(cfg, cfg.home);
    if (!t.ok) throw new Error(`沙箱沒通過自我測試：${t.problems.join('；')}`);
  }
  cfg.baseBranch = await freshBase(cfg);
  const evals = chosen.map(({ name, cmd, dir }) => ({ name, type: 'gate', cmd, dir }));
  const dirs = chosen.map((t) => t.dir);
  const npm = (await depsFor(cfg, dirs)).length > 0;
  const link = [...new Set([...cfg.eval.link, ...linksFor(cfg, dirs)].filter((l) => !npm || path.basename(l) !== 'node_modules'))];
  const rows = await checkEvals({ ...cfg, eval: { ...cfg.eval, evals, installDeps: npm, link } }, { log });
  const row = (e) => rows.find((r) => r.name === e.name);
  const good = evals.filter((e) => row(e)?.ok).map((e) => (row(e).tolerate ? { ...e, tolerate: true } : e));
  if (good.length) {
    patchConfig(cfg.home, (raw) => {
      raw.eval ||= {};
      raw.eval.evals = [...(raw.eval.evals || []).filter((e) => !good.some((g) => g.name === e.name)), ...good];
      raw.eval.link = link; raw.eval.installDeps = npm;
    });
  }
  const text = rows.map((r) => (!r.ok ? `${r.name}：還不能用，${r.text}。` : r.tolerate ? `${r.name}：設好了。${r.text}，那幾個在沙箱裡本來就過不了，之後只看有沒有新的失敗。` : `${r.name}：設好了，全部通過。`)).join('\n');
  const raw = rows.filter((r) => r.raw).map((r) => `# ${r.name}\n${r.failed?.length ? `沒過的：\n${r.failed.slice(0, 40).join('\n')}\n\n` : ''}${r.raw}`).join('\n\n').slice(0, 12000) || undefined;
  return { text, raw, ok: rows.every((r) => r.ok), good: good.length };
}
