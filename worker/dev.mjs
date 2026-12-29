// 本機驗收用：同一個 port 供應靜態站與 Worker（同源，不必放寬 CSP）。用法：node worker/dev.mjs [port]
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, normalize, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handle } from './src/index.js';

const root = normalize(join(fileURLToPath(import.meta.url), '..', '..'));
const port = Number(process.argv[2] || 8788);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.pdf': 'application/pdf' };
const store = new Map();
const cache = {
  match: async k => store.has(k) ? new Response(store.get(k)) : undefined,
  put: async (k, r) => { store.set(k, await r.text()); },
};

createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://localhost:${port}`);
    if (url.pathname.startsWith('/__tw_label/')) {
      const r = await handle(new Request(new URL(url.pathname.slice(11) + url.search, url)), {}, null, { cache });
      res.writeHead(r.status, Object.fromEntries(r.headers)).end(await r.text());
      return;
    }
    const file = normalize(join(root, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname)));
    if (!file.startsWith(root + (root.endsWith(sep) ? '' : sep)) || file.includes(`${sep}.git`)) throw new Error('forbidden');
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' }).end(body);
  } catch {
    res.writeHead(404).end('not found');
  }
}).listen(port, '127.0.0.1', () => console.log(`http://localhost:${port}/`));
