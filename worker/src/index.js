// 台灣仿單重點代查 Worker（docs/plan-tw-label.md）
// GET /label?license=<8 碼許可證代碼> → 用法及用量、懷孕、哺乳三節。不代理任意網址、不回傳全文。
import { parseXml, extractLabel } from './label.js';

const UPSTREAM = 'https://mcp.fda.gov.tw/Serv/Query.asmx/GetDrugDoc';
const ALLOWED_ORIGINS = new Set(['https://liangrxdev.github.io']);
// 證別代碼：食藥署《藥品電子仿單交換格式》附錄一；R 為放射性藥品序列
const LICENSE_RE = /^(?:0[1-39]|1[02-69]|2[0-3]|41|5[1-39]|6[09]|7[0-3]|91)(?:\d{6}|R\d{5})$/;
export const TTL_OK = 86400;      // 24 小時；過期即重查，不沿用舊資料
export const TTL_NONE = 3600;     // 查無資料：藥商可能剛建檔，縮短
const MAX_BYTES = 3 * 1024 * 1024;
const TIMEOUT_MS = 15000;

const json = (body, status, origin) => new Response(JSON.stringify(body), {
  status,
  headers: {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    vary: 'Origin',
    ...(origin && { 'access-control-allow-origin': origin }),
  },
});

// 圖片在 XML 後段且佔大半體積；讀到第 7 節就停（實測 18–36 秒 → 1.6–3.6 秒）
export async function readLabelXml(body) {
  const reader = body.getReader(), decoder = new TextDecoder('utf-8', { fatal: true });
  let xml = '', tail = '', bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > MAX_BYTES) { await reader.cancel(); throw new Error('仿單過大'); }
    const chunk = decoder.decode(value, { stream: true });
    xml += chunk;
    tail = tail.slice(-20) + chunk;      // 只掃新到的部分；標記可能跨兩個區塊
    if (/<NO>\s*7\s*<\/NO>/.test(tail)) {
      const cut = xml.slice(0, xml.lastIndexOf('</NO>') + 5);
      const partial = tryStop(cut);
      if (partial) { await reader.cancel(); return partial; }
    }
  }
  xml += decoder.decode();
  return parseXml(xml).root;
}

function tryStop(xml) {
  try {
    const r = parseXml(xml, { stopAtSection7: true });
    return r.root;
  } catch { return null; }      // 還不能停：繼續讀完，由完整解析決定成敗
}

export async function fetchLabel(code, fetchImpl = fetch) {
  const url = `${UPSTREAM}?license=${code}&s_code=&startdate=&enddate=`;
  const resp = await fetchImpl(url, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error' });
  if (!resp.ok) throw new Error(`食藥署 HTTP ${resp.status}`);
  return extractLabel(await readLabelXml(resp.body));
}

export async function handle(request, env, ctx, { cache, fetchImpl, now = Date.now } = {}) {
  const url = new URL(request.url), origin = request.headers.get('origin');
  if (origin && !ALLOWED_ORIGINS.has(origin)) return json({ v: 1, status: 'forbidden' }, 403);
  if (request.method !== 'GET' || url.pathname !== '/label') return json({ v: 1, status: 'notFound' }, 404, origin);
  const code = url.searchParams.get('license') || '';
  if (!LICENSE_RE.test(code)) return json({ v: 1, status: 'badRequest' }, 400, origin);
  if (env?.RATE_LIMITER) {
    const { success } = await env.RATE_LIMITER.limit({ key: request.headers.get('cf-connecting-ip') || 'unknown' });
    if (!success) return json({ v: 1, status: 'rateLimited' }, 429, origin);
  }

  const key = `https://tfda-label.invalid/v1/${code}`;
  const ttlOf = r => r.status === 'none' ? TTL_NONE : TTL_OK;
  const reply = r => {
    const ttl = ttlOf(r) - Math.floor((now() - Date.parse(r.fetchedAt)) / 1000);
    return ttl > 0 ? json({ ...r, ttl }, 200, origin) : null;
  };

  const hit = cache && await cache.match(key).catch(() => undefined);
  const cached = hit && reply(await hit.json());   // 快取層的到期不可盡信，一律再以查詢時間核對
  if (cached) return cached;

  let result;
  try {
    result = { v: 1, ...await fetchLabel(code, fetchImpl), fetchedAt: new Date(now()).toISOString() };
  } catch (e) {
    console.error(`GetDrugDoc ${code}: ${e.name}: ${e.message}`);
    return json({ v: 1, status: 'unavailable' }, 502, origin);
  }
  if (cache) {
    const put = cache.put(key, new Response(JSON.stringify(result), {
      headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${ttlOf(result)}` },
    })).catch(e => console.error(`cache.put: ${e.message}`));
    ctx?.waitUntil ? ctx.waitUntil(put) : await put;
  }
  return reply(result);
}

export default {
  fetch: (request, env, ctx) => handle(request, env, ctx, { cache: caches.default }),
};
