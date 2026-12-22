// 審核頁。只聽 127.0.0.1；手機要看就由 Tailscale Serve 轉進來，不對外開放。
// 頁面只能做固定的幾個動作，送進來的只有提案編號和選項，不會變成指令。
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, patchConfig } from './config.js';
import { depsFor } from './deps.js';
import { detectTests, linksFor } from './detect.js';
import { checkEvals } from './experiment.js';
import { freshBase, git } from './git.js';
import { loadRules, record, setRule } from './learn.js';
import { acquireLock, isLocked, proofLevel, recoverRunning } from './loop.js';
import { loadBacklog, updateProposal } from './propose.js';
import { groupAlerts } from './report.js';
import { loadMap } from './research.js';
import { now, readJson, StopError, writeJson } from './util.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const DECLINE = ['現在不需要', '做法不對', '風險太高', '已經有了'];

export function publicState(cfg, extra = {}) {
  recoverRunning(cfg);
  const running = isLocked(cfg.home);
  const order = { review: 0, running: 1, ready: 2, 'needs-approval': 2, 'needs-eval': 2, 'eval-broken': 3, queued: 4, 'needs-setup': 5 };
  const all = loadBacklog(cfg);
  const open = all.filter((p) => p.status in order).sort((a, b) => order[a.status] - order[b.status] || b.score - a.score);
  const alerts = readJson(path.join(cfg.home, 'alerts.json'), []).filter((a) => a.level === 'affected');
  const map = loadMap(cfg);
  return {
    now: now(), running, stopped: fs.existsSync(cfg.stopFile), progress: running ? readJson(path.join(cfg.home, 'progress.json'), null) : null,
    lastRun: readJson(path.join(cfg.home, 'last-run.json'), null), project: path.basename(cfg.projectPath), branch: cfg.baseBranch, decline: DECLINE,
    study: map && { at: map.updatedAt, files: map.files, hidden: map.hidden, commit: map.commit.slice(0, 8), overview: map.map.overview, weaknesses: map.map.weaknesses },
    proposals: open.map((p) => ({
      id: p.id, title: p.title, status: p.status, why: p.why, kind: p.kind, plain: p.plain, proof: proofLevel(cfg, p), verified: p.proof, runsOn: p.runsOn, targetMetric: p.targetMetric,
      hypothesis: p.hypothesis, change: p.change, failIf: p.failIf, expected: p.expected, already: p.already, finding: p.finding, limits: p.limits, supported: p.supported, sourceRead: !!p.sourceRead, codeRead: !!p.codeRead,
      code: p.code || [], evidence: p.evidence, warn: p.warn, detail: p.detail, summary: p.summary, files: p.files, lines: p.lines, results: p.results, branch: p.branch, createdAt: p.createdAt,
    })),
    done: all.filter((p) => ['accepted', 'rejected', 'not-applicable', 'dropped'].includes(p.status)).sort((a, b) => String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt))).slice(0, 15).map((p) => ({ title: p.title, status: p.status, why: p.why })),
    alerts: groupAlerts(alerts).map((l) => { return { package: l[0].package, version: l[0].version, where: l[0].where, count: l.length, fresh: l.filter((a) => a.isNew).length, top: l.slice(0, 3).map((a) => ({ id: a.id, url: a.url, text: a.text, severity: a.severity })) }; }),
    floating: readJson(path.join(cfg.home, 'floating.json'), []), rules: loadRules(cfg).filter((r) => r.status === 'pending'), evals: cfg.eval.evals.filter((e) => !e.holdout).map((e) => ({ name: e.name, type: e.type })), ...extra,
  };
}

export function createServer(home, { spawnJob } = {}) {
  const token = crypto.randomBytes(24).toString('base64url');
  const launch = spawnJob || ((args) => {
    const log = fs.openSync(path.join(home, 'run.log'), 'a', 0o600);
    spawn(process.execPath, [path.join(here, 'cli.js'), ...args], { cwd: path.resolve(here, '../..'), env: { ...process.env, RSI_HOME: home }, detached: true, stdio: ['ignore', log, log] }).unref();
    fs.closeSync(log);
  });
  let tests = null;
  let testNote = null;
  let deps = [];
  // 要跑一陣子的工作：先回應頁面，做完再更新。用同一個鎖，所以不會跟每天那一輪撞在一起，也可以按中止
  const job = (cfg, fn) => {
    const release = acquireLock(home);
    if (!release) throw new Error('有工作在跑，等它結束再按');
    const say = (text) => writeJson(path.join(home, 'progress.json'), { text, at: now() });
    say('準備中'); testNote = null;
    fn(say).catch((e) => { testNote = { text: e instanceof StopError ? '你中止了，還沒有設定' : e.message, raw: e.raw }; }).finally(release);
  };

  const find = (cfg, id, statuses) => {
    const p = loadBacklog(cfg).find((x) => x.id === id);
    if (!p) throw new Error('找不到這個提案');
    if (statuses && !statuses.includes(p.status)) throw new Error('這個提案的狀態已經變了，請重新整理');
    return p;
  };
  const idle = (cfg) => { if (isLocked(cfg.home)) throw new Error('有工作在跑，等它結束再按'); if (fs.existsSync(cfg.stopFile)) throw new Error('目前是停用狀態'); };
  const PENDING = ['ready', 'needs-approval', 'needs-eval', 'needs-setup', 'queued', 'eval-broken'];

  const actions = {
    run(cfg) { idle(cfg); launch(['run']); return '開始找新消息'; },
    execute(cfg, { id }) {
      idle(cfg);
      const p = find(cfg, id, PENDING);
      if (proofLevel(cfg, p) === 'blocked') throw new Error('實驗機還沒接上，這個先不能跑');
      launch(['experiment', p.id]);
      return '開始執行';
    },
    decline(cfg, { id, reason }) {
      if (!DECLINE.includes(reason)) throw new Error('請選一個原因');
      const p = find(cfg, id, PENDING);
      updateProposal(cfg, id, { status: 'rejected', why: reason });
      record(cfg, p, { outcome: 'rejected', reason, by: 'human' });
      return '記下來了，以後會少提這類';
    },
    accept(cfg, { id }) {
      const p = find(cfg, id, ['review']);
      updateProposal(cfg, id, { status: 'accepted', why: '你收下了' });
      record(cfg, p, { outcome: 'accepted', reason: '你收下了', by: 'human' });
      return p.branch ? '收下了，分支留在你的 Mac 上' : '收下了';
    },
    async reject(cfg, { id, reason }) {
      if (!DECLINE.includes(reason)) throw new Error('請選一個原因');
      const p = find(cfg, id, ['review']);
      if (p.branch?.startsWith('rsi/')) await git(cfg.projectPath, ['branch', '-D', p.branch], { allowFail: true });
      updateProposal(cfg, id, { status: 'rejected', why: reason, branch: null });
      record(cfg, p, { outcome: 'rejected', reason, by: 'human' });
      return '退回了，分支已刪除';
    },
    async stop(cfg) { // 只中止這一次
      if (!isLocked(cfg.home)) return '沒有在跑';
      fs.writeFileSync(cfg.stopFile, now());
      for (let i = 0; i < 40 && isLocked(cfg.home); i++) await new Promise((r) => setTimeout(r, 250));
      fs.rmSync(cfg.stopFile, { force: true });
      return '已中止';
    },
    resume(cfg) { fs.rmSync(cfg.stopFile, { force: true }); return '已恢復'; },
    rule(cfg, { id, ok }) { setRule(cfg, id, ok === true ? 'active' : 'dropped'); return ok === true ? '規則生效了' : '不採用'; },
    async findTests(cfg) {
      cfg.baseBranch = await freshBase(cfg);
      tests = await detectTests(cfg);
      deps = (await depsFor(cfg, tests.map((t) => t.dir))).filter((d) => !d.ready);
      testNote = tests.length ? null : { text: '沒找到現成的測試指令' };
      return tests.length ? `找到 ${tests.length} 個` : testNote.text;
    },
    // 勾選的測試先在沙箱裡對現在的版本跑一次，過了才設成關卡
    useTests(cfg, { picks, install }) {
      idle(cfg);
      if (!tests || !Array.isArray(picks) || !picks.length || !picks.every((i) => Number.isInteger(i) && tests[i])) throw new Error('請先勾選測試');
      const chosen = [...new Set(picks)].map((i) => tests[i]);
      if (deps.length && install !== true) throw new Error('要先同意下載套件');
      job(cfg, async (say) => {
        cfg.baseBranch = await freshBase(cfg);
        const evals = chosen.map(({ name, cmd, dir }) => ({ name, type: 'gate', cmd, dir }));
        const npm = (await depsFor(cfg, chosen.map((t) => t.dir))).length > 0;
        const links = [...cfg.eval.link, ...linksFor(cfg, chosen.map((t) => t.dir))].filter((l) => !npm || path.basename(l) !== 'node_modules');
        const trial = { ...cfg, eval: { ...cfg.eval, evals, installDeps: npm, link: [...new Set(links)] } };
        const rows = await checkEvals(trial, { log: say });
        deps = [];
        const row = (e) => rows.find((r) => r.name === e.name);
        const good = evals.filter((e) => row(e)?.ok).map((e) => (row(e).tolerate ? { ...e, tolerate: true } : e));
        if (good.length) {
          patchConfig(home, (raw) => {
            raw.eval ||= {};
            raw.eval.evals = [...(raw.eval.evals || []).filter((e) => !good.some((g) => g.name === e.name)), ...good];
            raw.eval.link = trial.eval.link; raw.eval.installDeps = npm;
          });
          tests = null;
        }
        const text = rows.map((r) => (!r.ok ? `${r.name}：還不能用，${r.text}。` : r.tolerate ? `${r.name}：設好了。${r.text}，那幾個在沙箱裡本來就過不了，之後只看有沒有新的失敗。` : `${r.name}：設好了，全部通過。`)).join('\n');
        testNote = { text, ok: rows.every((r) => r.ok), raw: rows.filter((r) => r.raw).map((r) => `# ${r.name}\n${r.failed?.length ? `沒過的：\n${r.failed.slice(0, 40).join('\n')}\n\n` : ''}${r.raw}`).join('\n\n').slice(0, 12000) || undefined };
      });
      return '開始試跑，可以離開這頁';
    },
  };

  const send = (res, code, type, body, extra = {}) => {
    res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cross-origin-resource-policy': 'same-origin', ...extra });
    res.end(body);
  };
  const json = (res, code, o) => send(res, code, 'application/json; charset=utf-8', JSON.stringify(o));
  const same = (a) => typeof a === 'string' && a.length === token.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(token));

  return http.createServer(async (req, res) => {
    try {
      const cfg = loadConfig(home);
      const local = [`127.0.0.1:${cfg.ui.port}`, `localhost:${cfg.ui.port}`];
      const host = String(req.headers.host || '').toLowerCase();
      // 擋 DNS rebinding：不認得的 Host 一律拒絕
      if (![...local, ...cfg.ui.allowedHosts].includes(host)) return send(res, 403, 'text/plain; charset=utf-8', '不允許的來源');
      const url = new URL(req.url, `http://${host}`);
      if (req.method === 'GET' && url.pathname === '/') {
        const nonce = crypto.randomBytes(16).toString('base64');
        const html = fs.readFileSync(path.join(here, 'ui.html'), 'utf8').replaceAll('{{NONCE}}', nonce).replace('{{TOKEN}}', token);
        return send(res, 200, 'text/html; charset=utf-8', html, { 'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` });
      }
      if (!same(req.headers['x-rsi-token'])) return json(res, 403, { error: '頁面過期了，請重新整理' });
      if (req.method === 'GET' && url.pathname === '/api/state') return json(res, 200, publicState(cfg, { tests: tests && tests.map((t) => t.name), testNote, deps: deps.map((d) => ({ count: d.count, others: d.others })) }));
      if (req.method === 'GET' && url.pathname === '/api/diff') {
        const p = find(cfg, url.searchParams.get('id'));
        const f = path.join(cfg.home, 'experiments', p.id, 'change.patch');
        return json(res, 200, { diff: fs.existsSync(f) ? fs.readFileSync(f, 'utf8').slice(0, 200000) : '' });
      }
      if (req.method === 'POST' && url.pathname === '/api/act') {
        const origin = String(req.headers.origin || '');
        if (![`http://${host}`, `https://${host}`].includes(origin) || !String(req.headers['content-type']).startsWith('application/json')) return json(res, 403, { error: '不允許的來源' });
        let body = '';
        for await (const c of req) { body += c; if (body.length > 10000) return json(res, 413, { error: '內容太大' }); }
        const data = JSON.parse(body);
        if (!Object.hasOwn(actions, data.action)) return json(res, 400, { error: '沒有這個動作' });
        try { return json(res, 200, { message: await actions[data.action](cfg, data) }); } catch (e) { return json(res, 409, { error: e.message }); }
      }
      return json(res, 404, { error: '找不到' });
    } catch (e) { return json(res, 500, { error: e.message }); }
  });
}

export function serve(cfg) {
  return new Promise((resolve, reject) => {
    const s = createServer(cfg.home);
    s.on('error', (e) => reject(e.code === 'EADDRINUSE' ? new Error(`port ${cfg.ui.port} 有人在用，改 config.json 的 ui.port`) : e));
    s.listen(cfg.ui.port, '127.0.0.1', () => resolve(s));
  });
}
