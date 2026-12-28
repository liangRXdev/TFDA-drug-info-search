/**
 * issue #41：給付章節狀態的畫面。資料取自 fixtures/chapter_status.json——
 * pytest 已驗證它就是 build_data.main() 由原始章號產生的輸出，故此處接續驗證到畫面。
 * 執行：node --test tests/chapter_status.spec.mjs
 */
import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makePage, helpers, root } from './helpers/page.mjs';

const FX = JSON.parse(readFileSync(join(root, 'tests/fixtures/chapter_status.json'), 'utf-8'));
const RULES_PAGE = 'https://www.nhi.gov.tw/ch/np-2508-1.html';
const lic = c => `衛署藥製字第${String(c.n).padStart(6, '0')}號`;
const toDrug = c => ({
  licenseNumber: lic(c), chName: c.name, enName: 'TESTDRUG', ingredients: 'AMLODIPINE',
  isNhi: c.raw !== null, isRawMaterial: false, nhiAtcCode: '',
  nhiChapter: c.raw || '', nhiChapterLink: c.link, chapterDetails: c.chapterDetails,
  nhiMatches: c.raw === null ? [] : [{ code: `AC${String(c.n).padStart(5, '0')}100`, enName: 'TESTDRUG', chapter: c.raw, price: '10' }],
});
// 舊快取：條文內嵌於品項，查無條文的章號直接略過
const toLegacy = c => ({
  ...toDrug(c),
  chapterDetails: c.chapterDetails.filter(d => !d.missing).map(d => ({ ...d, ...FX.chapters[d.matched || d.chapter] })),
});
const byName = name => FX.cases.find(c => c.name === name);
const FORBIDDEN = /無特殊給付限制|一般慢性病用藥規範/;

for (const [format, convert, chapters] of [['新格式', toDrug, FX.chapters], ['舊快取格式', toLegacy, undefined]]) {
  describe(`章節狀態：${format}`, () => {
    let h, win;
    before(async () => {
      const page = await makePage({ drugs: FX.cases.map(convert), chapters, formulary: false });
      win = page.win;
      h = helpers(win);
      await h.search('TESTDRUG');
      assert.deepEqual(page.errors, []);
      assert.equal(h.cards().length, FX.cases.length);
    });
    const section = name => h.cardOf(lic(byName(name))).querySelector('.nhi-section');
    const absent = name => section(name).querySelector('.chapter-absent');
    const hrefs = el => [...el.querySelectorAll('a')].map(a => a.href);

    test('任何卡片都沒有「無限制」的推論與綠色提示', () => {
      for (const card of h.cards()) assert.doesNotMatch(card.textContent, FORBIDDEN);
      for (const s of win.document.querySelectorAll('.nhi-section')) assert.doesNotMatch(s.outerHTML, /--green-|💚/);
    });

    test('未列章節：中性文字與通則連結', () => {
      const s = section('未列章節');
      assert.match(s.textContent, /健保收載品項（未列給付規定章節）[\s\S]*仍須核對健保給付通則及相關申報條件。/);
      assert.ok(s.classList.contains('nhi-section-neutral'));
      assert.ok(hrefs(s).includes(RULES_PAGE));
      assert.equal(s.querySelector('.chapter-absent'), null);
    });

    test('原章命中：只展示原文，無額外警示', () => {
      const s = section('原章命中');
      assert.match(s.querySelector('.chapter-content').textContent, /原章條文甲/);
      assert.equal(absent('原章命中'), null);
      assert.doesNotMatch(s.querySelector('.chapter-details').textContent, /⚠/);
    });

    test('父章替代：同列原章號與父章號，無 PDF 時給完整規定頁', () => {
      const d = section('父章替代').querySelector('.chapter-details');
      assert.match(d.textContent, /未解析到 3\.1\.5\.2 章節全文，以下為上層 3\.1 的內容；請核對原文/);
      assert.match(d.textContent, /父章條文乙/);
      assert.deepEqual(hrefs(d), [RULES_PAGE]);
      assert.equal(absent('父章替代'), null);
    });

    test('全部查無：明列章號，不誤顯示為未列章節', () => {
      const s = section('全部查無');
      assert.match(absent('全部查無').textContent, /9\.9\.9 章條文未能取得，請查閱健保署原文。/);
      assert.doesNotMatch(s.textContent, /未列給付規定章節|部分條文|資料異常|版本/);
      assert.equal(s.querySelector('.chapter-content'), null);
      assert.deepEqual(hrefs(absent('全部查無')), [RULES_PAGE]);
    });

    test('部分查無：保留條文、明列缺章、連到該章自己的 PDF', () => {
      const s = section('部分查無');
      assert.match(s.querySelector('.chapter-content').textContent, /原章條文甲/);
      const note = absent('部分查無');
      assert.match(note.textContent, /9\.9\.9 章條文未能取得[\s\S]*僅顯示部分條文/);
      assert.doesNotMatch(note.textContent, /2\.6\.1/);
      assert.deepEqual(hrefs(note), [byName('部分查無').link.split(',')[0]]);
      assert.ok(note.compareDocumentPosition(s.querySelector('.chapter-details')) & 4, '警示須在條文之前');
    });

    test('無健保對應：不標示為健保收載', () => {
      assert.equal(section('無健保對應'), null);
      assert.doesNotMatch(h.cardOf(lic(byName('無健保對應'))).textContent, /健保收載|健保品項/);
    });
  });
}

describe('缺章與資料異常分開', () => {
  let win;
  before(async () => { ({ win } = await makePage({ chapters: { ...FX.chapters, '5.1': { title: '空', content: ' ' } }, formulary: false })); });
  const card = (raw, details, link = '') =>
    win.buildCard({ ...toDrug(byName('原章命中')), nhiChapter: raw, nhiChapterLink: link, chapterDetails: details });

  test('來源缺章：不說資料異常', () => {
    const html = card('9.9.9', [{ chapter: '9.9.9', missing: true }]);
    assert.match(html, /9\.9\.9 章條文未能取得/);
    assert.doesNotMatch(html, /資料異常/);
  });

  for (const [name, raw, detail] of [
    ['引用對不到條文', '9.9.9', { chapter: '9.9.9' }],
    ['父章引用對不到條文', '9.9.9', { chapter: '9.9.9', matched: '9.9' }],
    ['條文空白', '5.1', { chapter: '5.1' }],
    ['舊格式條文空白', '5.1', { chapter: '5.1', title: 't', content: '' }],
  ]) {
    test(`資料異常：${name} → 另一種警示，不當成來源缺章`, () => {
      const html = card(raw, [detail]);
      assert.match(html, /資料異常/);
      assert.doesNotMatch(html, /條文未能取得|部分條文|擷取自/);
    });
  }

  test('不合白名單的 PDF 連結不渲染，改給完整規定頁', () => {
    const html = card('9.9.9', [{ chapter: '9.9.9', missing: true }], 'https://evil.example.com/?DurgFileName=9.9.9._1.pdf');
    assert.doesNotMatch(html, /evil/);
    assert.ok(html.includes(RULES_PAGE));
  });

  test('只有連結、沒有章號：不顯示為未列章節', () => {
    const link = 'https://info.nhi.gov.tw/a.pdf';
    const html = card('', [], link);
    assert.ok(html.includes(link));
    assert.doesNotMatch(html, /未列給付規定章節/);
  });

  test('章號經跳脫', () => assert.doesNotMatch(card('<img src=x>', []), /<img src=x>/));

  for (const [raw, nums] of FX.splitNumbers) {
    test(`章號拆解與 build_data.py 一致：${JSON.stringify(raw)}`, () => {
      assert.deepEqual([...win.splitChapterNumbers(raw)], nums);
    });
  }
});
