// 沙箱只准測試在 localhost 開 port。沒寫位址的 listen(0) 原本會開給整個網路，這裡改成只開在 localhost。
const net = require('node:net');
const { listen } = net.Server.prototype;
net.Server.prototype.listen = function (...a) {
  const isPort = (v) => typeof v === 'number' || (typeof v === 'string' && /^\d+$/.test(v));
  if (a.length === 0 || typeof a[0] === 'function') a.unshift(0, '127.0.0.1');
  else if (isPort(a[0]) && typeof a[1] !== 'string') a.splice(1, a[1] === undefined || a[1] === null ? 1 : 0, '127.0.0.1');
  else if (a[0] && typeof a[0] === 'object' && 'port' in a[0] && !a[0].host && !a[0].path) a[0] = { ...a[0], host: '127.0.0.1' };
  return listen.apply(this, a);
};
