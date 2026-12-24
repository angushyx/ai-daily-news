// 舊版 node（10、12）也會載入這個檔，所以不寫 node: 前綴，也不用新語法。
// 沙箱只放行 RSI_PORTS 裡的 port。測試寫 listen(0)（隨便給一個）時，從裡面拿一個還沒用的；位址固定在 localhost。
const { errorMonitor } = require('events');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { listen } = net.Server.prototype;
const ports = (process.env.RSI_PORTS || '').split(',').filter(Boolean).map(Number);
const dir = process.env.RSI_PORTS_DIR;
const mine = new Set();
const file = (p) => path.join(dir, `rsi-port-${p}`);
const drop = (p) => { if (mine.delete(p)) try { fs.unlinkSync(file(p)); } catch { /* 已經沒了 */ } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; } };
// 測試檔會同時跑，用檔案佔位，才不會兩個行程拿到同一個 port
function take() {
  const from = Math.floor(Math.random() * ports.length);
  for (let i = 0; i < ports.length; i++) {
    const p = ports[(from + i) % ports.length];
    for (let again = 0; again < 2; again++) {
      try { fs.writeFileSync(file(p), String(process.pid), { flag: 'wx' }); mine.add(p); return p; } catch (e) {
        if (e.code !== 'EEXIST') return 0;
        let pid; try { pid = Number(fs.readFileSync(file(p), 'utf8')); } catch { continue; }
        if (!pid || alive(pid)) break;
        try { fs.unlinkSync(file(p)); } catch { /* 別人先清掉了 */ }
      }
    }
  }
  return 0;
}
process.on('exit', () => { for (const p of [...mine]) drop(p); });

const isPort = (v) => typeof v === 'number' || (typeof v === 'string' && /^\d+$/.test(v));
const ANY = new Set(['0.0.0.0', '::', 'localhost', '']);
const host = (h) => (h === undefined || h === null || ANY.has(h) ? '127.0.0.1' : h);
net.Server.prototype.listen = function (...a) {
  if (!ports.length || !dir) return listen.apply(this, a);
  const cb = typeof a[a.length - 1] === 'function' ? a[a.length - 1] : undefined;
  let o;
  if (a.length === 0 || typeof a[0] === 'function' || a[0] === undefined || a[0] === null) o = { port: 0 };
  else if (isPort(a[0])) o = { port: Number(a[0]), host: typeof a[1] === 'string' ? a[1] : undefined, backlog: a.slice(1).find((x) => typeof x === 'number') };
  else if (typeof a[0] === 'object' && 'port' in a[0] && !a[0].path) o = { ...a[0], port: Number(a[0].port) || 0 };
  else return listen.apply(this, a);
  o.host = host(o.host);
  if (o.port === 0) {
    o.port = take();
    if (o.port) { const p = o.port; this.once('close', () => drop(p)); this.once(errorMonitor, () => drop(p)); }
  }
  return listen.call(this, o, ...(cb ? [cb] : []));
};
