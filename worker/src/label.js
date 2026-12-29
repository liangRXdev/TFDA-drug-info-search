// GetDrugDoc XML → 三節內容。純函式，無 Workers 專屬 API，可直接在 Node 測試。
// 原則：寧可不顯示。任何看不懂的結構都回報狀態，由前端改連官方仿單。
import { parseAttrs, parseRichText, textLength, UnsupportedMarkup } from './richtext.js';

export const MAX_USAGE_CHARS = 20000;

const XML_ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const decodeXml = s => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
  if (e[0] === '#') return String.fromCodePoint(/^#x/i.test(e) ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
  if (!Object.hasOwn(XML_ENTITIES, e)) throw new Error(`未知的 XML 實體 ${m}`);
  return XML_ENTITIES[e];
});

// 上游 XML 只有「元素（含雙引號屬性）＋跳脫文字」。出現其他語法（CDATA、註解）即拋錯，不猜。
// stopAtSection7：需要的第 3、6 節都在第 7 節之前，圖片在最後；讀到頂層第 7 節即可停。
export function parseXml(xml, { stopAtSection7 = false } = {}) {
  const src = xml.replace(/^\uFEFF/, '').replace(/^\s*<\?xml[^>]*\?>/, '');
  const root = { tag: '#', children: [], text: '' };
  const stack = [root];
  const re = /<(\/?)([A-Za-z_][\w.-]*)((?:\s+[\w:.-]+="[^"<]*")*)\s*(\/?)>/g;
  let pos = 0, m;
  while ((m = re.exec(src))) {
    const between = src.slice(pos, m.index);
    if (between.includes('<')) throw new Error('XML 含不支援的語法');
    const top = stack[stack.length - 1];
    top.text += decodeXml(between);
    pos = re.lastIndex;
    const [, close, tag, attrs, selfClose] = m;
    if (!close) {
      const node = { tag, attrs: parseAttrs(attrs), children: [], text: '' };
      top.children.push(node);
      if (!selfClose) stack.push(node);
      continue;
    }
    if (stack.length < 2 || top.tag !== tag) throw new Error('XML 標籤不成對');
    stack.pop();
    if (stopAtSection7 && tag === 'NO' && top.text.trim() === '7'
        && stack.map(n => n.tag).join('/') === '#/ROOTDOCUMENT/DOCUMENT/CONTENT/SECTION') {
      return { root: root.children[0], complete: false };
    }
  }
  if (stack.length !== 1 || root.children.length !== 1 || src.slice(pos).trim()) throw new Error('XML 不完整');
  return { root: root.children[0], complete: true };
}

const kids = (n, tag) => n.children.filter(c => c.tag === tag);
const childText = (n, tag) => (kids(n, tag)[0]?.text || '').trim();
const isSection = (n, no, title) => childText(n, 'NO') === no && childText(n, 'TITLE') === title;

// 處方藥仿單範本固定帶的小節標題；沒有內文時才標「未填載」。
// 其他沒有內文的小節，標題本身就是仿單文字（如 6.1.1「孕婦之投予：…」），不可標成未填載。
const TEMPLATE_TITLES = new Set(['3.1 用法用量', '3.2 調製方式', '3.3 特殊族群用法用量']);

// 圖片是獨立的 <VALUE type="image">（base64），可能是劑量表截圖，不可默默略過
function valueBlocks(node) {
  return kids(node, 'VALUE').flatMap(v => {
    if (v.attrs.type === 'image') throw new UnsupportedMarkup('image', '章節含圖片');
    if (v.attrs.type !== 'text') throw new UnsupportedMarkup('format', `未知的 VALUE 類型 ${v.attrs.type}`);
    return parseRichText(v.text);
  });
}

function sectionBlocks(node, isTop) {
  const blocks = [];
  let filled = false;
  const heading = `${childText(node, 'NO')} ${childText(node, 'TITLE')}`.trim();
  const value = valueBlocks(node);
  const nested = kids(node, 'SECTION').map(s => sectionBlocks(s, false));
  if (!isTop) blocks.push(['h', [heading]]);
  if (value.length) { blocks.push(...value); filled = true; }
  for (const n of nested) { blocks.push(...n.blocks); filled = filled || n.filled; }
  if (!isTop && !filled) {
    if (TEMPLATE_TITLES.has(heading)) blocks.push(['n', []]);
    else filled = heading !== '';
  }
  return { blocks, filled };
}

function guard(fn) {
  try {
    return fn();
  } catch (e) {
    if (e instanceof UnsupportedMarkup) return { st: e.kind };
    throw e;
  }
}

function readSection(node) {
  return guard(() => {
    const { blocks, filled } = sectionBlocks(node, true);
    if (!filled) return { st: 'empty' };
    return textLength(blocks) > MAX_USAGE_CHARS ? { st: 'long' } : { st: 'ok', b: blocks };
  });
}

function readSub6(six, no, title) {
  const node = six && kids(six, 'SECTION').find(s => isSection(s, no, title));
  if (!node) return { st: 'format' };
  const own = readSection(node);
  if (own.st !== 'empty') return own;
  // 6.1／6.2 空白時，文字可能寫在第 6 節本身
  const parent = guard(() => ({ st: 'ok', b: valueBlocks(six) }));
  if (parent.st !== 'ok') return parent;
  if (textLength(parent.b) > MAX_USAGE_CHARS) return { st: 'long' };
  return parent.b.length ? { st: 'empty', parent: parent.b } : own;
}

export function extractLabel(root) {
  if (root.tag === 'Error') throw new Error(`食藥署回報錯誤：${childText(root, 'Message')}`);
  if (root.tag !== 'ROOTDOCUMENT') throw new Error('非預期的 XML 根節點');
  const docs = kids(root, 'DOCUMENT');
  if (!docs.length) {
    if (root.children.length || root.text.trim()) throw new Error('非預期的 XML 內容');
    return { status: 'none' };
  }
  if (docs.length > 1) throw new Error('同一許可證回傳多份仿單');
  const info = kids(docs[0], 'INFO')[0], content = kids(docs[0], 'CONTENT')[0];
  // 部分許可證回傳只有空殼的 DOCUMENT（實測 01R00006），等同查無電子仿單
  if (info && content && !info.children.length && !content.children.length) return { status: 'none' };
  if (!info || !content) throw new Error('仿單缺少 INFO 或 CONTENT');
  const license = childText(info, 'SNO'), vdate = childText(info, 'VDATE');
  if (!license || !/^\d{4}-\d{2}-\d{2}$/.test(vdate)) throw new Error('仿單缺少許可證字號或版本日期');
  const sections = kids(content, 'SECTION');
  const usage = sections.find(s => isSection(s, '3', '用法及用量'));
  const six = sections.find(s => childText(s, 'NO') === '6');
  return {
    status: 'ok', license, version: childText(info, 'VERSION'), vdate,
    sections: {
      usage: usage ? readSection(usage) : { st: 'format' },
      preg: readSub6(six, '6.1', '懷孕'),
      lact: readSub6(six, '6.2', '哺乳'),
    },
  };
}
