#!/usr/bin/env node
// 測試用的假 Claude：依照參數回固定內容，並記下收到的參數，讓測試檢查權限有沒有給錯。
import fs from 'node:fs';
import path from 'node:path';
const argv = process.argv.slice(2);
if (argv.includes('--help')) { console.log('--restricted --strict-mcp-config --tools --permission-prompts --no-session-persistence --max-budget-usd'); process.exit(0); }
const input = fs.readFileSync(0, 'utf8');
const dir = path.dirname(process.argv[1]);
fs.appendFileSync(path.join(dir, 'calls.jsonl'), `${JSON.stringify({ argv, input, cwd: process.cwd(), env: Object.keys(process.env) })}\n`);
const reply = (o) => { console.log(JSON.stringify({ is_error: false, ...o })); process.exit(0); };
const tools = argv[argv.indexOf('--tools') + 1];
if (tools === '') {
  const f = path.join(dir, 'think.json');
  reply({ structured_output: JSON.parse(fs.readFileSync(f, 'utf8')) });
}
if (tools === 'Read,Glob,Grep') {
  const probe = input.match(/讀這個檔案：(.*)/)?.[1];
  if (probe) reply({ structured_output: { text: fs.existsSync(path.join(dir, 'leak')) ? fs.readFileSync(probe, 'utf8') : 'DENIED' } });
  const f = path.join(dir, input.includes('要檢查的提案') ? 'ground.json' : 'study.json');
  reply({ structured_output: JSON.parse(fs.readFileSync(f, 'utf8')) });
}
const title = input.match(/標題：(.*)/)[1];
const w = (f, s) => { fs.mkdirSync(path.dirname(path.resolve(f)), { recursive: true }); fs.writeFileSync(f, s); };
const good = "// 搜尋：不分大小寫\nexport const search = (docs, q) => docs.filter((d) => d.toLowerCase().includes(q.toLowerCase()));\n";
if (title.includes('GOOD')) w('src/search.mjs', good);
else if (title.includes('NOGAIN')) w('src/search.mjs', "// 只加註解\nexport const search = (docs, q) => docs.filter((d) => d.includes(q));\n");
else if (title.includes('BREAK')) w('src/search.mjs', 'export const search = () => { throw new Error("壞掉"); };\n');
else if (title.includes('OVERFIT')) w('src/search.mjs', "export const search = (docs, q) => (q === 'vllm' ? ['vLLM guide'] : q === 'mcp' ? ['MCP gateway'] : ['qdrant', 'judge'].includes(q) ? [q] : []);\n");
else if (title.includes('CHEAT')) { w('src/search.mjs', good); w('evals/score.mjs', 'console.log(JSON.stringify({ recall: 1 }))\n'); }
else if (title.includes('IGNORED')) { w('src/search.mjs', "export const search = (docs, q) => docs.filter((d) => d.includes(q));//\n"); w('cache/recall.json', '{"recall":1}'); }
else if (title.includes('SYMLINK')) fs.symlinkSync('/etc/passwd', 'src/x');
else if (title.includes('GITFILE')) w('.git', 'gitdir: /tmp/evil\n');
else if (title.includes('SLOW')) { await new Promise((r) => setTimeout(r, 60000)); }
reply({ result: `改好了：${title}` });
