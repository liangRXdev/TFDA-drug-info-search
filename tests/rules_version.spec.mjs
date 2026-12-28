/**
 * 給付規定全文版本標示（2026-11-11）：藥師須看得出章節全文是哪一版、是否過期。
 * 執行：node --test tests/rules_version.spec.mjs
 */
import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { JSDOM } from 'jsdom';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
let win;
let STALE;   // 須宣告在 before() 之前：before 註冊時即同步執行

before(() => {
  const dom = new JSDOM(readFileSync(join(root, 'index.html'), 'utf-8'), {
    runScripts: 'dangerously',
    url: 'https://example.org/',
    beforeParse(w) { w.fetch = () => Promise.reject(new Error('network disabled in tests')); },
  });
  win = dom.window;
  // app.js 的頂層 let 在 eval 內自成範圍，外部賦值碰不到；附加 setter 供測試注入 _meta
  // const 同理不會掛上 window，故一併匯出上限天數
  win.eval(readFileSync(join(root, 'app.js'), 'utf-8') +
    '\n;window.__setMeta = m => { drugsMeta = m; }; window.__setChapters = c => { drugChapters = c; }; window.__STALE_DAYS = NHI_RULES_STALE_DAYS;');
  STALE = win.__STALE_DAYS;
});

// 相對今天的 ISO 日期：整合測試走真實時鐘，寫死日期 45 天後就會自己變成「過期」
const daysAgo = n => {
  const d = new Date(); d.setDate(d.getDate() - n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const NOW = () => new win.Date(2026, 10, 11, 23, 30);   // 當地 2026-11-11 深夜：時區不可讓天數多算

const chapterDrug = {
  licenseNumber: '衛署藥輸字第000001號', chName: '測試', enName: 'TEST',
  isNhi: true, nhiChapter: '2.6.1',
  chapterDetails: [{ chapter: '2.6.1', title: '降血脂藥物', content: '限用於…' }],
  nhiMatches: [{ code: 'BC00000100', chapter: '2.6.1' }],
};

describe('rulesVersionInfo', () => {
  test('ISO → 民國日期與天數', () => {
    const r = win.rulesVersionInfo('2026-10-22', NOW());
    assert.equal(r.roc, '115.10.22');
    assert.equal(r.age, 20);
  });

  for (const bad of [null, undefined, '', '2026-02-30', '2026-13-01', '115.10.22', '2026-10-22T00:00', 20261022]) {
    test(`不合法版本 → null：${String(bad)}`, () => {
      assert.equal(win.rulesVersionInfo(bad, NOW()), null);
    });
  }
});

describe('rulesVersionNote', () => {
  test('期限內：一般標示，不加警示', () => {
    const html = win.rulesVersionNote('2026-10-22', NOW());
    assert.match(html, /115\.10\.22 版/);
    assert.doesNotMatch(html, /rules-version-stale|⚠/);
  });

  test('剛好到上限仍算期限內', () => {
    const now = new win.Date(2026, 9, 22 + STALE);
    assert.doesNotMatch(win.rulesVersionNote('2026-10-22', now), /⚠/);
  });

  test('超過上限：警示並顯示天數', () => {
    const html = win.rulesVersionNote('2026-09-22', NOW());
    assert.match(html, /rules-version-stale/);
    assert.match(html, /115\.9\.22 版/);
    assert.match(html, /50 天未更新/);
  });

  test('版本缺失：警示版本不明（不可靜默當成最新）', () => {
    assert.match(win.rulesVersionNote(null, NOW()), /rules-version-stale[\s\S]*版本不明/);
  });
});

describe('buildCard 整合', () => {
  test('有章節全文時顯示版本標示', () => {
    win.__setMeta({ nhiRulesVersion: daysAgo(10) });
    const html = win.buildCard(chapterDrug);
    assert.match(html, /rules-version-note/);
    assert.match(html, /\d+\.\d+\.\d+ 版；/);
    assert.doesNotMatch(html, /⚠ 以上/);
  });

  test('沒有章節全文（只有章節號／連結）時不顯示', () => {
    win.__setMeta({ nhiRulesVersion: daysAgo(10) });
    const html = win.buildCard({ ...chapterDrug, chapterDetails: [] });
    assert.doesNotMatch(html, /rules-version-note/);
  });

  test('過期版本 → 卡片上出現警示', () => {
    win.__setMeta({ nhiRulesVersion: daysAgo(STALE + 1) });
    assert.match(win.buildCard(chapterDrug), /rules-version-stale[\s\S]*天未更新/);
  });

  test('_meta 缺 nhiRulesVersion（舊資料檔）→ 版本不明警示', () => {
    win.__setMeta({});
    assert.match(win.buildCard(chapterDrug), /版本不明/);
  });
});

describe('舊格式資料的截斷警示（issue #37）', () => {
  const WARN = /章內容不完整/;
  const card = (...details) => {
    win.__setMeta({ nhiRulesVersion: daysAgo(10) });
    return win.buildCard({ ...chapterDrug, chapterDetails: details });
  };
  const ch = (extra = {}) => ({ chapter: '9.43', title: 'Lenalidomide', content: '限用於…', ...extra });

  test('有 truncated 標記 → 該章警示，且位於內文之前', () => {
    const html = card(ch({ truncated: true }));
    assert.match(html, /rules-version-stale">⚠ 9\.43 章內容不完整：後段條文未顯示/);
    assert.ok(html.indexOf('章內容不完整') < html.indexOf('chapter-content'));
  });

  test('多章時只標示被截斷的那一章', () => {
    const html = card(ch({ chapter: '9.1' }), ch({ truncated: true }));
    assert.equal(html.split('章內容不完整').length - 1, 1);
    assert.match(html, /⚠ 9\.43 章內容不完整/);
  });

  test('未截斷 → 不警示', () => assert.doesNotMatch(card(ch()), WARN));

  test('退回上層章節：警示標示實際顯示的上層章號', () => {
    assert.match(card(ch({ chapter: '9.43.1', matched: '9.43', truncated: true })), /⚠ 9\.43 章內容不完整/);
  });

  test('舊資料檔沒有標記：字數恰為上限 → 警示；少一字 → 不警示', () => {
    assert.match(card(ch({ content: '內'.repeat(3000) })), WARN);
    assert.doesNotMatch(card(ch({ content: '內'.repeat(2999) })), WARN);
  });

  test('舊資料檔：以字元而非 UTF-16 單位計數（與 Python 一致）', () => {
    assert.match(card(ch({ content: '𠮷' + '內'.repeat(2999) })), WARN);
  });

  test('content 缺值不報錯', () => assert.doesNotMatch(card(ch({ content: undefined })), WARN));

  test('章號經跳脫', () => {
    assert.doesNotMatch(card(ch({ chapter: '<img src=x>', truncated: true })), /<img src=x>/);
  });
});

describe('條文集中存放的新格式（issue #37）', () => {
  const card = (chapters, ...refs) => {
    win.__setMeta({ nhiRulesVersion: daysAgo(10) });
    win.__setChapters(chapters);
    return win.buildCard({ ...chapterDrug, chapterDetails: refs });
  };
  const long = '內'.repeat(5000) + '(6)每日限處方1粒。';

  test('依章號取出完整條文與標題，不誤報截斷', () => {
    const html = card({ '9.43': { title: 'Lenalidomide', content: long } }, { chapter: '9.43' });
    assert.match(html, /每日限處方1粒/);
    assert.match(html, /<strong>9\.43<\/strong> Lenalidomide/);
    assert.doesNotMatch(html, /內容不完整|多欄表格|缺少此章/);
  });

  test('恰為 3,000 字的完整章節不可誤報截斷', () => {
    assert.doesNotMatch(card({ '9.43': { title: 't', content: '內'.repeat(3000) } }, { chapter: '9.43' }), /內容不完整/);
  });

  test('退回上層：顯示上層條文並標示原章號', () => {
    const html = card({ '2.1.5': { title: 't', content: '上層條文' } }, { chapter: '2.1.5.2', matched: '2.1.5' });
    assert.match(html, /<strong>2\.1\.5\.2<\/strong>/);
    assert.match(html, /以下為上層 2\.1\.5 的內容[\s\S]*上層條文/);
  });

  for (const num of ['9.99', 'constructor', '__proto__']) {
    test(`查無條文 → 明確警示，不顯示空白：${num}`, () => {
      assert.match(card({}, { chapter: num }), /本站資料缺少此章條文/);
    });
  }

  test('多欄表格警示在條文之前', () => {
    const html = card({ '9.72': { title: 't', content: 'x', table: true } }, { chapter: '9.72' });
    assert.ok(html.indexOf('多欄表格') > 0 && html.indexOf('多欄表格') < html.indexOf('chapter-content'));
  });

  test('條文與標題經跳脫', () => {
    const evil = '<img src=x>';
    assert.doesNotMatch(card({ '9.1': { title: evil, content: evil } }, { chapter: '9.1' }), /<img src=x>/);
  });

  test('長條文可展開與收合；短條文沒有按鈕', () => {
    assert.doesNotMatch(card({ '9.1': { title: 't', content: '短' } }, { chapter: '9.1' }), /chapter-expand/);
    const box = win.document.getElementById('resultsContainer');
    box.innerHTML = card({ '9.43': { title: 't', content: long } }, { chapter: '9.43' });
    const btn = box.querySelector('.chapter-expand'), pre = box.querySelector('.chapter-content');
    win.Element.prototype.scrollIntoView = () => {};
    btn.click();
    assert.ok(pre.classList.contains('expanded'));
    assert.equal(btn.getAttribute('aria-expanded'), 'true');
    assert.equal(btn.textContent, '收合條文');
    btn.click();
    assert.ok(!pre.classList.contains('expanded'));
    assert.equal(btn.textContent, '展開全文');
  });
});
