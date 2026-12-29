// 仿單 VALUE 欄的 HTML → 白名單節點樹。節點＝字串 | [標籤, 子節點] | [標籤, 子節點, {屬性}]。
// 只輸出下列標籤，前端以 createElement 建立，不經 innerHTML。
// 會改變劑量意義而無法忠實重現的內容（圖片、隱藏文字、壞掉的表格）一律拋 UnsupportedMarkup。
export class UnsupportedMarkup extends Error {
  constructor(kind, msg) { super(msg); this.kind = kind; }
}
const bad = msg => { throw new UnsupportedMarkup('format', msg); };

const RENAME = { b: 'strong', i: 'em', strike: 's', del: 's', div: 'p', figcaption: 'p', caption: 'p',
  h1: 'p', h2: 'p', h3: 'p', h4: 'p', h5: 'p', h6: 'p', blockquote: 'p', pre: 'p', center: 'p' };
const INLINE = new Set(['strong', 'em', 'u', 's', 'sup', 'sub']);
const BLOCK = new Set(['p', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'td', 'th']);
const TABLE_PARTS = new Set(['table', 'thead', 'tbody', 'tr', 'td', 'th']);
const DROP = new Set(['script', 'style', 'title', 'noscript', 'template', 'xml']);
const IMAGE = /^(img|image|svg|picture|object|embed|iframe|video|audio|canvas|math|map|v:.+)$/;
const IGNORE_VOID = new Set(['meta', 'link', 'col', 'wbr', 'hr', 'input', 'base']);

const NAMED = { nbsp: '\u00a0', lt: '<', gt: '>', amp: '&', quot: '"', apos: "'", le: '≤', ge: '≥', ne: '≠',
  plusmn: '±', times: '×', divide: '÷', deg: '°', micro: 'µ', middot: '·', bull: '•', hellip: '…', ndash: '–', mdash: '—',
  minus: '−', asymp: '≈', infin: '∞', frac12: '½', frac14: '¼', frac34: '¾', sup1: '¹', sup2: '²', sup3: '³',
  permil: '‰', lsquo: '‘', rsquo: '’', sbquo: '‚', ldquo: '“', rdquo: '”', bdquo: '„', laquo: '«', raquo: '»', prime: '′', Prime: '″',
  reg: '®', copy: '©', trade: '™', dagger: '†', Dagger: '‡', sect: '§', para: '¶', larr: '←', uarr: '↑', rarr: '→', darr: '↓', harr: '↔',
  radic: '√', sum: '∑', equiv: '≡', cong: '≅', sim: '∼', ensp: '\u2002', emsp: '\u2003', thinsp: '\u2009', shy: '', zwnj: '\u200c', zwj: '\u200d',
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', kappa: 'κ', lambda: 'λ', mu: 'μ', pi: 'π', sigma: 'σ', tau: 'τ', omega: 'ω',
  Delta: 'Δ', Omega: 'Ω', Sigma: 'Σ', eacute: 'é', egrave: 'è', ouml: 'ö', uuml: 'ü', auml: 'ä', ccedil: 'ç', oslash: 'ø', szlig: 'ß' };

const decode = s => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (m, e) => {
  if (e[0] === '#') {
    const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : bad(`無效字元 ${m}`);
  }
  return Object.hasOwn(NAMED, e) ? NAMED[e] : bad(`未知的 HTML 實體 ${m}`);
});

export function parseAttrs(src) {
  const out = {};
  for (const [, k, dq, sq, bare] of src.matchAll(/([^\s=/"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+)))?/g)) {
    out[k.toLowerCase()] ??= decode(dq ?? sq ?? bare ?? '');
  }
  return out;
}

function span(v) {
  if (v === undefined || v === '') return 1;
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 60 ? n : bad(`無法處理的合併儲存格 ${v}`);
}

// 有些格式寫在 style：刪除線與上下標會改變意義，須保留；隱藏文字無法判斷該不該顯示，整節不顯示
function styleWrappers(style) {
  const s = style.toLowerCase().replace(/\s+/g, '');
  if (/url\(/.test(s)) throw new UnsupportedMarkup('image', '樣式含圖片');
  if (/(^|;)(display:none|visibility:hidden|mso-hide:all)/.test(s)) bad('含隱藏文字');
  const w = [];
  if (/(^|;)text-decoration[^;]*:[^;]*line-through/.test(s)) w.push('s');
  if (/(^|;)vertical-align:super/.test(s)) w.push('sup');
  if (/(^|;)vertical-align:sub/.test(s)) w.push('sub');
  return w;
}

function listAttrs(tag, a) {
  if (tag !== 'ol') return null;
  const listType = /list-style(?:-type)?\s*:\s*([\w-]+)/i.exec(a.style || '')?.[1]?.toLowerCase();
  if (listType && listType !== 'decimal') bad('無法重現的編號樣式');
  if (a.reversed !== undefined || (a.type && !/^[1aAiI]$/.test(a.type))) bad('無法重現的編號樣式');
  const out = {};
  if (a.start !== undefined) out.start = /^\d{1,4}$/.test(a.start) ? Number(a.start) : bad('無效的編號起點');
  if (a.type && a.type !== '1') out.type = a.type;
  return Object.keys(out).length ? out : null;
}

export function parseRichText(html) {
  const root = { tag: '#', c: [] };
  // stack 的每一格對應一個來源標籤：node＝實際寫入的節點（null 表示來源標籤不輸出）
  const stack = [{ src: '#', node: root }];
  const top = () => { for (let i = stack.length - 1; ; i--) if (stack[i].node) return stack[i].node; };
  const inTable = () => stack.some(f => f.node && f.node.tag === 'table');
  const add = text => {
    const n = top();
    if (['table', 'thead', 'tbody', 'tr'].includes(n.tag) || n.tag === 'ul' || n.tag === 'ol') {
      if (text.trim()) bad(`${n.tag} 內有游離文字`);
      return;
    }
    n.c.push(text);
  };
  const re = /<!--[\s\S]*?-->|<!\[[^>]*\]>|<!doctype[^>]*>|<\?[^>]*>|<(\/?)([a-z][\w:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/gi;
  let pos = 0, m;
  while ((m = re.exec(html))) {
    if (m.index > pos) add(textOf(html.slice(pos, m.index)));
    pos = re.lastIndex;
    if (!m[2]) continue;
    const src = m[2].toLowerCase();
    if (IMAGE.test(src)) throw new UnsupportedMarkup('image', `含圖片或嵌入物件 <${src}>`);
    if (DROP.has(src)) {
      if (m[1] || /\/\s*$/.test(m[3])) continue;
      const end = new RegExp(`</${src}\\s*>`, 'gi');
      end.lastIndex = pos;
      if (!end.exec(html)) bad(`<${src}> 未結束`);
      pos = re.lastIndex = end.lastIndex;
      continue;
    }
    if (src === 'br') { add('\n'); continue; }
    if (IGNORE_VOID.has(src)) continue;
    const tag = src === 'tfoot' ? 'tbody' : (Object.hasOwn(RENAME, src) ? RENAME[src] : src);

    if (m[1]) {
      const i = stack.findLastIndex(f => f.src === src);
      if (i < 1) { if (TABLE_PARTS.has(tag)) bad('表格標籤不成對'); continue; }
      if (i !== stack.length - 1 && stack.slice(i).some(f => TABLE_PARTS.has(f.src))) bad('表格標籤不成對');
      stack.length = i;
      continue;
    }

    const a = parseAttrs(m[3]);
    const wraps = styleWrappers(a.style || '');
    if (a.hidden !== undefined) bad('含隱藏文字');
    let node = null;
    if (BLOCK.has(tag)) {
      // <p>、<li> 可省略結束標籤：新區塊開始時收掉未關的段落
      if (!TABLE_PARTS.has(tag) || tag === 'table') {
        while (stack.length > 1 && !['td', 'th', 'li'].includes(stack.at(-1).node?.tag) && stack.at(-1).src === 'p') stack.pop();
      }
      if (tag === 'li' && stack.at(-1).src === 'li') stack.pop();
      const parent = top();
      const okParent = { tr: ['table', 'thead', 'tbody'], td: ['tr'], th: ['tr'], thead: ['table'], tbody: ['table'] }[tag];
      if (okParent && !okParent.includes(parent.tag)) bad('表格結構不完整');
      if (!okParent && ['table', 'thead', 'tbody', 'tr'].includes(parent.tag)) bad('表格結構不完整');
      if (tag === 'li' && a.value !== undefined) bad('無法重現的編號樣式');
      const attrs = tag === 'td' || tag === 'th' ? { cs: span(a.colspan), rs: span(a.rowspan) } : listAttrs(tag, a);
      node = { tag, c: [], a: attrs };
      parent.c.push(node);
    } else if (INLINE.has(tag)) {
      if (['table', 'thead', 'tbody', 'tr'].includes(top().tag)) bad('表格結構不完整');
      node = { tag, c: [] };
      top().c.push(node);
    }
    let inner = node;
    for (const w of wraps) {
      const parent = inner || top();
      if (['table', 'thead', 'tbody', 'tr', 'ul', 'ol'].includes(parent.tag)) continue;
      const n = { tag: w, c: [] };
      parent.c.push(n);
      inner = n;
    }
    if (/\/\s*$/.test(m[3])) continue;       // <o:p/> 之類的自閉合
    stack.push({ src, node: inner });
  }
  const rest = html.slice(pos);
  if (/<[a-z/!]/i.test(rest)) bad('標籤未結束');
  if (rest) add(textOf(rest));
  if (inTable()) bad('表格未結束');
  return toBlocks(root.c);
}

const textOf = s => decode(s.replace(/[ \t\r\n\f]+/g, ' '));

const isBlank = n => typeof n === 'string' ? !n.replace(/[\s\u00a0\u200b]/g, '') : n[0] !== 'table' && n[1].every(isBlank);

// 收斂輸出：合併相鄰文字、去掉空段落；頂層的行內內容包成段落
function clean(nodes, keepEmpty) {
  const out = [];
  for (const n of nodes) {
    if (typeof n === 'string') {
      if (!n) continue;
      if (typeof out.at(-1) === 'string') out[out.length - 1] += n; else out.push(n);
      continue;
    }
    const isCell = n.tag === 'td' || n.tag === 'th' || n.tag === 'tr';
    const c = clean(n.c, isCell || n.tag === 'tr');
    const a = n.a && Object.fromEntries(Object.entries(n.a).filter(([k, v]) => !((k === 'cs' || k === 'rs') && v === 1)));
    const node = a && Object.keys(a).length ? [n.tag, c, a] : [n.tag, c];
    if (isCell || n.tag === 'table' || !isBlank(node)) out.push(node);
    else if (!keepEmpty && c.length) out.push(' ');   // 只含空白的行內標籤仍是字距
  }
  return out;
}

function toBlocks(nodes) {
  const blocks = [];
  let run = [];
  const flush = () => { if (!run.every(isBlank)) blocks.push(['p', run]); run = []; };
  for (const n of clean(nodes)) {
    if (typeof n !== 'string' && BLOCK.has(n[0])) { flush(); blocks.push(n[0] === 'li' ? ['ul', [n]] : n); } else run.push(n);
  }
  flush();
  return blocks;
}

export function textLength(nodes) {
  let n = 0;
  for (const x of nodes) n += typeof x === 'string' ? x.replace(/\s+/g, '').length : textLength(x[1]);
  return n;
}
