/**
 * 台灣仿單重點 Worker（docs/plan-tw-label.md §3 失敗處理表、§5 驗收）。
 * 仿單文字全為合成內容；XML 骨架（屬性、圖片節點、範本小節）取自 GetDrugDoc 實際回應。
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseXml, extractLabel, MAX_USAGE_CHARS } from '../worker/src/label.js';
import { parseRichText, UnsupportedMarkup } from '../worker/src/richtext.js';
import { handle, readLabelXml } from '../worker/src/index.js';

const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const val = html => `<VALUE type="text">${esc(html)}</VALUE>`;
const IMG = '<VALUE type="image" encode="1">QUJD</VALUE>';
const sec = (no, title, inner = '', attrs = 'LEVEL="1"') =>
  `<SECTION ${attrs}><NO>${no}</NO><TITLE>${title}</TITLE>${inner}</SECTION>`;
const usageTpl = (v31 = val('<p>每日一次</p>')) =>
  sec('3.1', '用法用量', v31) + sec('3.2', '調製方式') + sec('3.3', '特殊族群用法用量');

function doc({ usage = usageTpl(), six = '', preg = val('<p>孕婦文字</p>'), lact = val('<p>哺乳文字</p>'),
  sno = '衛部藥輸字第000001號', content, tail = IMG } = {}) {
  const body = content ?? sec('1', '性狀', IMG) + sec('2', '適應症', val('適應症')) + sec('3', '用法及用量', usage)
    + sec('4', '禁忌', val('x')) + sec('5', '警語及注意事項', val('x'))
    + sec('6', '特殊族群注意事項', six + sec('6.1', '懷孕', preg) + sec('6.2', '哺乳', lact))
    + sec('7', '交互作用', val('x')) + sec('8', '副作用', tail);
  return `<?xml version="1.0" encoding="utf-8"?>\r\n<ROOTDOCUMENT><DOCUMENT><INFO><SNO>${sno}</SNO><VERSION>2</VERSION>` +
    `<VDATE>2026-05-21</VDATE></INFO><WARNING /><CONTENT>${body}</CONTENT></DOCUMENT></ROOTDOCUMENT>`;
}
const EMPTY = '<?xml version="1.0" encoding="utf-8"?>\r\n<ROOTDOCUMENT />';
const label = opts => extractLabel(parseXml(doc(opts)).root);
const kindOf = html => { try { parseRichText(html); return 'ok'; } catch (e) { assert.ok(e instanceof UnsupportedMarkup, e.stack); return e.kind; } };

describe('章節擷取', () => {
  test('三節原文、版本日期、許可證字號', () => {
    const r = label();
    assert.equal(r.license, '衛部藥輸字第000001號');
    assert.equal(r.vdate, '2026-05-21');
    assert.deepEqual(r.sections.preg, { st: 'ok', b: [['p', ['孕婦文字']]] });
    assert.deepEqual(r.sections.lact, { st: 'ok', b: [['p', ['哺乳文字']]] });
    assert.deepEqual(r.sections.usage.b, [['h', ['3.1 用法用量']], ['p', ['每日一次']],
      ['h', ['3.2 調製方式']], ['n', []], ['h', ['3.3 特殊族群用法用量']], ['n', []]]);
  });

  test('懷孕、哺乳空白 → empty；上層第 6 節有文字則一併帶出', () => {
    assert.deepEqual(label({ preg: '' }).sections.preg, { st: 'empty' });
    assert.deepEqual(label({ preg: val('<p>&nbsp;</p>') }).sections.preg, { st: 'empty' });
    const r = label({ preg: '', lact: '', six: val('<p>上層文字</p>') });
    assert.deepEqual(r.sections.preg, { st: 'empty', parent: [['p', ['上層文字']]] });
    assert.deepEqual(r.sections.lact, { st: 'empty', parent: [['p', ['上層文字']]] });
  });

  test('用法用量只有範本小節標題 → empty', () => {
    assert.deepEqual(label({ usage: usageTpl('') }).sections.usage, { st: 'empty' });
  });

  test('內容寫在小節標題（6.1.1 …）時不可判成空白', () => {
    const r = label({ preg: sec('6.1.1', '孕婦之投予：安全性尚未建立。') });
    assert.deepEqual(r.sections.preg, { st: 'ok', b: [['h', ['6.1.1 孕婦之投予：安全性尚未建立。']]] });
  });

  test('含圖片的節 → image，其他節不受影響', () => {
    const r = label({ usage: usageTpl(val('<p>見下表</p>') + IMG) });
    assert.deepEqual(r.sections.usage, { st: 'image' });
    assert.equal(r.sections.preg.st, 'ok');
    assert.deepEqual(label({ preg: '', six: IMG }).sections.preg, { st: 'image' });
  });

  test('過長 → long（上限內不受影響），不截斷', () => {
    const at = n => label({ usage: usageTpl(val(`<p>${'字'.repeat(n)}</p>`)) }).sections.usage.st;
    assert.equal(at(MAX_USAGE_CHARS - 100), 'ok');
    assert.equal(at(MAX_USAGE_CHARS + 1), 'long');
  });

  test('編號與標題對不上（指示藥格式）→ format', () => {
    const r = label({ content: sec('2', '用途(適應症)', val('x')) + sec('3', '使用上注意事項', sec('3.1', '懷孕', val('x'))) });
    assert.deepEqual(Object.values(r.sections).map(s => s.st), ['format', 'format', 'format']);
  });

  test('未知的 VALUE 類型 → format', () => {
    assert.equal(label({ preg: '<VALUE type="pdf">x</VALUE>' }).sections.preg.st, 'format');
    assert.equal(label({ preg: '<VALUE>x</VALUE>' }).sections.preg.st, 'format');
  });

  test('查無資料的兩種回應 → none', () => {
    assert.deepEqual(extractLabel(parseXml(EMPTY).root), { status: 'none' });
    const shell = '<ROOTDOCUMENT><DOCUMENT><INFO /><CHARACT /><WARNING /><CONTENT /></DOCUMENT></ROOTDOCUMENT>';
    assert.deepEqual(extractLabel(parseXml(shell).root), { status: 'none' });
  });

  test('錯誤回應、殘缺、多份仿單、缺日期一律拋錯', () => {
    const run = x => () => extractLabel(parseXml(x).root);
    assert.throws(run('<Error><Message>查詢區間不可超過 10 天</Message></Error>'), /查詢區間/);
    assert.throws(run('<html>x</html>'));
    assert.throws(run(doc().slice(0, 900)));
    assert.throws(run(doc().replace('2026-05-21', '')));
    assert.throws(run(doc().replace(/(<DOCUMENT>.*<\/DOCUMENT>)/s, '$1$1')), /多份/);
    assert.throws(run('<ROOTDOCUMENT><![CDATA[x]]></ROOTDOCUMENT>'));
  });
});

describe('HTML → 節點樹', () => {
  test('劑量表的欄列、合併儲存格、空白儲存格不變', () => {
    const t = parseRichText('<figure class="table"><table><thead><tr><th colspan="2">CrCl</th><th>劑量</th></tr></thead>' +
      '<tbody><tr><td rowspan="2">&lt;30</td><td></td><td>5 mg</td></tr><tr><td>b</td><td>&nbsp;</td></tr></tbody></table></figure>');
    assert.deepEqual(t, [['table', [
      ['thead', [['tr', [['th', ['CrCl'], { cs: 2 }], ['th', ['劑量']]]]]],
      ['tbody', [['tr', [['td', ['<30'], { rs: 2 }], ['td', []], ['td', ['5 mg']]]], ['tr', [['td', ['b']], ['td', ['\u00a0']]]]]],
    ]]]);
  });

  test('上下標、刪除線（含寫在 style 者）保留', () => {
    assert.deepEqual(parseRichText('<p>10<sup>9</sup>/L <s>舊</s></p>'), [['p', ['10', ['sup', ['9']], '/L ', ['s', ['舊']]]]]);
    assert.deepEqual(parseRichText('<p>10<span style="vertical-align: super">9</span></p>'), [['p', ['10', ['sup', ['9']]]]]);
    assert.deepEqual(parseRichText('<p><span style="text-decoration:line-through">舊</span></p>'), [['p', [['s', ['舊']]]]]);
  });

  test('編號起點保留；無法重現的編號 → format', () => {
    assert.deepEqual(parseRichText('<ol start="3"><li>c</li></ol>'), [['ol', [['li', ['c']]], { start: 3 }]]);
    assert.equal(kindOf('<ol style="list-style-type:lower-alpha"><li>a</li></ol>'), 'format');
    assert.equal(kindOf('<ol><li value="5">a</li></ol>'), 'format');
  });

  test('壞掉的表格、隱藏文字、未知實體、未結束標籤 → format', () => {
    for (const h of ['<table><tr><td>a</tr></table>', '<table>5 mg<tr><td>a</td></tr></table>', '<table><tr><td>a</td></tr>',
      '<tr><td>a</td></tr>', '<table><tr><td colspan="x">a</td></tr></table>', '<p style="display:none">a</p>', '<p>&foo;</p>', '<p>a</p><p']) {
      assert.equal(kindOf(h), 'format', h);
    }
  });

  test('圖片與嵌入物件 → image', () => {
    for (const h of ['<img src=x onerror=alert(1)>', '<svg onload=alert(1)></svg>', '<iframe src="//evil"></iframe>',
      '<p style="background-image:url(x)">a</p>', '<v:shape></v:shape>']) assert.equal(kindOf(h), 'image', h);
  });

  test('script、事件屬性、連結、註解不進入輸出', () => {
    const out = JSON.stringify(parseRichText('<!-- <b>x</b> --><script>alert(1)</script><style>p{}</style>' +
      '<p onclick="alert(1)" class="x"><a href="javascript:alert(1)">文字</a></p><o:p></o:p>'));
    assert.equal(out, '[["p",["文字"]]]');
  });

  test('小於符號是文字時原樣保留', () => {
    assert.deepEqual(parseRichText('<p>CrCl < 30 且 5<6</p>'), [['p', ['CrCl < 30 且 5<6']]]);
  });
});

const stream = (text, size = 64, onPull = () => {}) => {
  const u = new TextEncoder().encode(text);
  let i = 0;
  return new ReadableStream({ pull(c) { onPull(i); if (i >= u.length) c.close(); else c.enqueue(u.slice(i, i += size)); } });
};

describe('串流提前停止', () => {
  test('讀到第 7 節即停，結果與完整解析相同（各種切塊大小）', async () => {
    const xml = doc({ tail: `<VALUE type="image">${'A'.repeat(200000)}</VALUE>` });
    const full = extractLabel(parseXml(xml).root);
    for (const size of [1, 7, 64, 5000]) {
      let read = 0;
      assert.deepEqual(extractLabel(await readLabelXml(stream(xml, size, i => { read = i; }))), full);
      assert.ok(read < 20000, `讀了 ${read} bytes`);
    }
  });

  test('下層小節編號為 7 不會誤停', async () => {
    const xml = doc({ usage: usageTpl() + sec('7', '內層') });
    assert.equal(extractLabel(await readLabelXml(stream(xml))).sections.preg.st, 'ok');
  });

  test('第 7 節之前中斷 → 拋錯，不回傳半套', async () => {
    const xml = doc();
    await assert.rejects(readLabelXml(stream(xml.slice(0, xml.indexOf('<NO>6.2')))));
  });
});

describe('HTTP 行為', () => {
  const ORIGIN = 'https://liangrxdev.github.io';
  function setup({ body = doc(), status = 200, fail } = {}) {
    const store = new Map(), s = { calls: [], now: Date.parse('2026-12-29T02:00:00Z') };
    const deps = {
      cache: { match: async k => store.has(k) ? new Response(store.get(k)) : undefined, put: async (k, r) => { store.set(k, await r.text()); } },
      fetchImpl: async u => { s.calls.push(u); if (s.fail ?? fail) throw new TypeError('network'); return new Response(stream(s.body ?? body), { status }); },
      now: () => s.now,
    };
    s.get = (q = 'license=52000001', headers = { origin: ORIGIN }, env = {}, path = '/label') =>
      handle(new Request(`https://w.example${path}?${q}`, { headers }), env, null, deps);
    return s;
  }

  test('成功回應：CORS、no-store、剩餘秒數', async () => {
    const s = setup(), r = await s.get();
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('access-control-allow-origin'), ORIGIN);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    const j = await r.json();
    assert.equal(j.status, 'ok');
    assert.equal(j.ttl, 86400);
    assert.deepEqual(s.calls, ['https://mcp.fda.gov.tw/Serv/Query.asmx/GetDrugDoc?license=52000001&s_code=&startdate=&enddate=']);
  });

  test('24 小時內用暫存並保留原查詢時間；滿 24 小時重查', async () => {
    const s = setup();
    const first = await (await s.get()).json();
    s.now += 86399_000;
    const second = await (await s.get()).json();
    assert.equal(s.calls.length, 1);
    assert.equal(second.fetchedAt, first.fetchedAt);
    assert.equal(second.ttl, 1);
    s.now += 1000;
    assert.notEqual((await (await s.get()).json()).fetchedAt, first.fetchedAt);
    assert.equal(s.calls.length, 2);
  });

  test('過期後重查失敗 → 502，不沿用舊資料', async () => {
    const s = setup();
    await s.get();
    s.now += 86400_000;
    s.fail = true;
    const r = await s.get();
    assert.equal(r.status, 502);
    assert.deepEqual(await r.json(), { v: 1, status: 'unavailable' });
  });

  test('失敗不暫存；上游 HTTP 錯誤與 <Error> 都是 502', async () => {
    const s = setup({ body: '<Error><Message>x</Message></Error>' });
    assert.equal((await s.get()).status, 502);
    s.body = doc();
    assert.equal((await s.get()).status, 200);
    assert.equal((await setup({ status: 500 }).get()).status, 502);
    assert.equal((await setup({ fail: true }).get()).status, 502);
  });

  test('查無資料只暫存 1 小時', async () => {
    const s = setup({ body: EMPTY });
    const j = await (await s.get()).json();
    assert.equal(j.status, 'none');
    assert.equal(j.ttl, 3600);
    s.now += 3600_000;
    await s.get();
    assert.equal(s.calls.length, 2);
  });

  test('不合法的代碼、路徑、來源、過量請求都不會打到食藥署', async () => {
    const s = setup();
    for (const q of ['', 'license=', 'license=5200001', 'license=99000001', 'license=52000001%26x=1', 'license=../../x']) {
      assert.equal((await s.get(q)).status, 400, q);
    }
    assert.equal((await s.get(undefined, undefined, {}, '/')).status, 404);
    assert.equal((await s.get(undefined, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await s.get(undefined, undefined, { RATE_LIMITER: { limit: async () => ({ success: false }) } })).status, 429);
    assert.equal(s.calls.length, 0);
  });

  test('放射性藥品 R 序列可查', async () => {
    const s = setup();
    assert.equal((await s.get('license=52R00091')).status, 200);
  });
});
