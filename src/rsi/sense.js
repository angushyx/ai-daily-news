// 感知階段：只抓資料，不呼叫模型。所有內容都當成不可信的文字。
import path from 'node:path';
import { fetchText } from '../utils/http.js';
import { readJson, writeJson, inRange, now } from './util.js';

const decode = (s) => s
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&apos;/g, "'").replace(/&amp;/g, '&');

// 去 HTML、控制字元、零寬字元與雙向控制字元（常用來藏 prompt injection）
export function cleanText(s, max = 600) {
  return decode(decode(String(s || '')))
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\u00ad]|[\u{e0000}-\u{e007f}]/gu, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, max);
}
const tag = (xml, name) => {
  const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'));
  return m ? m[1] : '';
};
const httpsOnly = (u) => {
  try {
    const url = new URL(decode(u).trim());
    if (url.protocol === 'http:') url.protocol = 'https:';
    return url.protocol === 'https:' ? url.toString() : null;
  } catch { return null; }
};

// 夠用的 RSS 2.0 / Atom 解析，不需要額外套件
export function parseFeed(xml) {
  const blocks = xml.match(/<(item|entry)[\s>][\s\S]*?<\/\1>/gi) || [];
  return blocks.map((b) => {
    const atomLink = b.match(/<link[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)/i)
      || b.match(/<link[^>]*href=["']([^"']+)/i);
    const date = tag(b, 'pubDate') || tag(b, 'published') || tag(b, 'updated') || tag(b, 'dc:date');
    const t = date ? new Date(cleanText(date)) : null;
    return {
      title: cleanText(tag(b, 'title'), 240),
      url: httpsOnly(tag(b, 'link') || (atomLink ? atomLink[1] : '')),
      publishedAt: t && !Number.isNaN(t.getTime()) ? t.toISOString() : null,
      summary: cleanText(tag(b, 'description') || tag(b, 'summary') || tag(b, 'content'), 1200),
    };
  });
}

export function parseAdvisories(list, repo) {
  if (!Array.isArray(list)) throw new Error('安全公告回應不是陣列');
  return list.filter((a) => !a.withdrawn_at && a.state !== 'draft').map((a) => ({
    title: cleanText(`${a.ghsa_id}（${a.severity || 'unknown'}）${a.summary}`, 240),
    url: httpsOnly(a.html_url || ''),
    publishedAt: a.published_at || null,
    summary: cleanText(a.description),
    advisory: {
      id: a.ghsa_id, severity: a.severity || 'unknown', repo, summary: cleanText(a.summary, 200),
      affected: (a.vulnerabilities || []).map((v) => ({
        package: v.package?.name || '', range: v.vulnerable_version_range || '', patched: v.patched_versions || v.first_patched_version || '',
      })),
    },
  }));
}

const getJson = async (url, headers) => JSON.parse(await fetchText(url, { headers }));
const GH = { accept: 'application/vnd.github+json' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Anthropic 沒有 RSS。文章卡片固定是「標題（aria-label）→ time → 連結」
export function parseAnthropic(html, base) {
  const out = new Map();
  for (const m of html.matchAll(/aria-label="Related to ([^"]+)"[\s\S]{0,2500}?<time[^>]*>([^<]+)<\/time><\/header>[\s\S]{0,400}?href="([^"]+)"/g)) {
    const t = new Date(`${m[2]} UTC`);
    const url = httpsOnly(new URL(m[3], base).toString());
    if (url && !out.has(url)) out.set(url, { title: cleanText(m[1], 240), url, publishedAt: Number.isNaN(t.getTime()) ? null : t.toISOString(), summary: '' });
  }
  return [...out.values()];
}

async function collect(src) {
  switch (src.type) {
    case 'rss':
      return parseFeed(await fetchText(src.url));
    case 'arxiv': {
      const q = new URLSearchParams({
        search_query: src.query, sortBy: 'submittedDate', sortOrder: 'descending', max_results: String(src.max || 10),
      });
      return parseFeed(await fetchText(`https://export.arxiv.org/api/query?${q}`));
    }
    case 'github-advisories':
      return parseAdvisories(
        await getJson(`https://api.github.com/repos/${src.repo}/security-advisories?state=published&sort=published&per_page=100`, GH),
        src.repo);
    case 'hf-models': {
      const q = new URLSearchParams({ author: src.author, sort: 'createdAt', direction: '-1', limit: '30' });
      const list = await getJson(`https://huggingface.co/api/models?${q}`);
      return list.map((m) => ({
        title: cleanText(m.id || m.modelId), url: `https://huggingface.co/${m.id || m.modelId}`, publishedAt: m.createdAt || null,
        summary: cleanText(`task=${m.pipeline_tag || '?'} downloads=${m.downloads ?? '?'} tags=${(m.tags || []).slice(0, 12).join(', ')}`),
      }));
    }
    case 'anthropic': {
      const items = parseAnthropic(await fetchText(src.url), src.url);
      if (!items.length) throw new Error('頁面結構改了，抓不到文章');
      return items;
    }
    default: throw new Error(`不支援的來源類型：${src.type}`);
  }
}

const ageHours = (iso) => (iso ? (Date.now() - new Date(iso).getTime()) / 3.6e6 : null);

// 回傳 { items, advisories, health }。單一來源壞掉不會讓整輪失敗，但會記在 health。
export async function sense(cfg, { fetchOne = collect, log = console.log } = {}) {
  const seenFile = path.join(cfg.home, 'seen.json');
  const healthFile = path.join(cfg.home, 'source-health.json');
  const seen = new Set(readJson(seenFile, []));
  const health = readJson(healthFile, {});
  const { lookbackHours, maxItems } = cfg.sense;
  const results = [];

  const run = async (src) => {
    const h = health[src.id] || { failures: 0 };
    try {
      let items = await fetchOne(src);
      if (src.match) items = items.filter((i) => new RegExp(src.match, 'i').test(i.title));
      const newest = items.map((i) => i.publishedAt).filter(Boolean).sort().pop() || null;
      health[src.id] = { ok: true, failures: 0, checkedAt: now(), newest, count: items.length };
      results.push({ src, items });
    } catch (e) {
      health[src.id] = { ...h, ok: false, failures: h.failures + 1, checkedAt: now(), error: cleanText(e.message, 200) };
      log(`[sense] ${src.name} 失敗：${e.message}`);
    }
  };
  const list = cfg.sources.sources;
  await Promise.all(list.filter((s) => s.type !== 'arxiv').map(run));
  for (const s of list.filter((x) => x.type === 'arxiv')) { await run(s); await sleep(fetchOne === collect ? 3000 : 0); } // arXiv 要求間隔 3 秒

  const stats = readJson(path.join(cfg.home, 'source-stats.json'), {});
  const advisories = [];
  const pool = new Map();
  for (const { src, items } of results) {
    for (const i of items) if (i.advisory) advisories.push(i.advisory && { ...i.advisory, url: i.url, publishedAt: i.publishedAt });
    // arXiv 有上架延遲、HF 與公告更新慢，給比較長的回看時間；去重靠 seen
    const window = ['arxiv', 'hf-models', 'github-advisories'].includes(src.type) ? Math.max(lookbackHours, 24 * 8) : lookbackHours;
    items
      .filter((i) => i.title && i.url && !seen.has(i.url))
      .filter((i) => { const a = ageHours(i.publishedAt); return a === null || a <= window; })
      .slice(0, src.max || 10)
      .forEach((i) => {
        const age = ageHours(i.publishedAt) ?? window;
        const score = cfg.sources.tierWeight[src.tier] * sourceWeight(stats[src.id]) * (1 - 0.3 * Math.min(1, age / window));
        if (!pool.has(i.url)) {
          pool.set(i.url, { title: i.title, url: i.url, publishedAt: i.publishedAt, summary: i.summary, sourceId: src.id, source: src.name, area: src.area, tier: src.tier, score });
        }
      });
  }
  const items = [...pool.values()].sort((a, b) => b.score - a.score).slice(0, maxItems).map((i, n) => ({ ...i, id: `n${n + 1}` }));
  writeJson(healthFile, health);
  return { items, advisories, health };
}

// 學習：來源帶來的提案被採用得多就加權。上下限讓冷門來源不會永遠消失。
export function sourceWeight(s) {
  if (!s) return 1;
  const rate = (s.accepted + 1) / (s.accepted + s.rejected + 2);
  return Math.min(1.4, Math.max(0.6, 0.6 + 0.8 * rate));
}

export function markSeen(cfg, items) {
  const f = path.join(cfg.home, 'seen.json');
  writeJson(f, [...new Set([...readJson(f, []), ...items.map((i) => i.url)])].slice(-5000));
}

// PyPI 直接告訴你「這個版本」有哪些已知漏洞。公告剛發時 PyPI 可能還沒收錄，所以兩邊都查。
export async function pypiAlerts(watch, { get = getJson } = {}) {
  const alerts = []; const failed = [];
  for (const w of watch.filter((x) => x.pypi && x.version)) {
    try {
      const d = await get(`https://pypi.org/pypi/${encodeURIComponent(w.package)}/${encodeURIComponent(w.version)}/json`);
      if (!Array.isArray(d.vulnerabilities)) throw new Error('回應沒有漏洞欄位');
      for (const v of d.vulnerabilities.filter((x) => !x.withdrawn)) {
        alerts.push({ level: 'affected', package: w.package, version: w.version, where: w.where, id: v.id, aliases: v.aliases || [], severity: 'unknown', url: httpsOnly(v.link || '') || `https://osv.dev/vulnerability/${encodeURIComponent(v.id)}`, text: cleanText(v.summary || v.details, 160), patched: (v.fixed_in || []).join('、') });
      }
    } catch (e) { failed.push(`${w.package} ${w.version}${w.where ? `（${w.where}）` : ''}：${cleanText(e.message, 120)}`); }
  }
  return { alerts, failed };
}
// 同一個漏洞常有 CVE、GHSA、PYSEC 三個編號。同一台機器上只算一次，數字才不會灌水。
export function mergeAlerts(a, b) {
  const seen = new Map();
  const spot = (x) => `${x.package}|${x.version}|${x.where || ''}`;
  const has = (x) => [x.id, ...(x.aliases || [])].some((i) => seen.get(spot(x))?.has(i));
  const add = (x) => { if (!seen.has(spot(x))) seen.set(spot(x), new Set()); for (const i of [x.id, ...(x.aliases || [])]) seen.get(spot(x)).add(i); };
  const out = [];
  for (const x of [...a, ...b]) { if (x.id && has(x)) { add(x); continue; } add(x); out.push(x); }
  return out;
}

// 版本對公告：純程式比對，不靠模型判斷
export function checkWatch(watch, advisories) {
  const alerts = [];
  for (const w of watch) {
    if (!w.version) { alerts.push({ level: 'unknown', package: w.package, where: w.where, text: '還沒填目前版本，沒辦法比對漏洞' }); continue; }
    for (const a of advisories.filter((x) => x.repo.toLowerCase() === w.repo.toLowerCase())) {
      const mine = a.affected.filter((v) => !v.package || v.package.toLowerCase() === w.package.toLowerCase());
      const verdicts = mine.map((v) => { try { return inRange(w.version, v.range); } catch { return null; } });
      const base = { package: w.package, version: w.version, where: w.where, id: a.id, severity: a.severity, url: a.url, publishedAt: a.publishedAt, text: a.summary, patched: [...new Set(mine.map((v) => v.patched).filter(Boolean))].join('；') };
      if (verdicts.includes(true)) alerts.push({ level: 'affected', ...base });
      else if (!mine.length || verdicts.includes(null)) alerts // 套件名對不上或範圍看不懂，都不能當成安全
        .push({ level: 'unclear', ...base });
    }
  }
  const rank = { critical: 0, high: 1, medium: 2, moderate: 2, low: 3 };
  return alerts.sort((a, b) => (rank[a.severity] ?? 4) - (rank[b.severity] ?? 4));
}
