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

describe('官方來源與三種日期（issue #36）', () => {
  const text = html => { const d = win.document.createElement('div'); d.innerHTML = html; return d; };

  test('並列條文版本日、資料建置日、條款生效日，並附官方來源', () => {
    const el = text(win.rulesVersionNote('2026-10-22', NOW(), '2026-11-10T03:00:00.123456'));
    const rows = [...el.querySelectorAll('.rules-dates > div')].map(r => [r.querySelector('dt').textContent, r.querySelector('dd').textContent]);
    assert.deepEqual(rows.map(r => r[0]), ['條文版本日', '資料建置日', '條款生效日']);
    assert.match(rows[0][1], /^115\.10\.22/);
    assert.match(rows[1][1], /^115\.11\.10/);
    assert.match(rows[2][1], /括號日期/);
    assert.equal(el.querySelector('a').href, 'https://www.nhi.gov.tw/ch/np-2508-1.html');
  });

  test('過期與版本不明時仍附來源與日期；缺建置時間顯示未知', () => {
    for (const iso of ['2026-09-22', null]) {
      const el = text(win.rulesVersionNote(iso, NOW(), undefined));
      assert.ok(el.querySelector('.rules-version-stale a'));
      assert.match(el.textContent, /資料建置日\s*未知/);
    }
    assert.match(text(win.rulesVersionNote(null, NOW())).textContent, /條文版本日\s*不明/);
  });

  for (const [iso, want] of [
    ['2026-12-14T16:22:10.123456', '2026/12/15'],   // UTC 16:22 = 台灣隔日 00:22（實際發生過）
    ['2026-12-14T15:59:59', '2026/12/14'],
    ['2026-12-31T16:00:00Z', '2027/1/1'],
    ['2026-12-15T00:22:10+08:00', '2026/12/15'],
    ['2026-12-15', '未知'], ['x', '未知'], [null, '未知'], [undefined, '未知'], ['2026-99-99T00:00:00', '未知'],
  ]) {
    test(`建置時間轉台灣日期：${iso} → ${want}`, () => assert.equal(win.buildDateText(iso), want));
  }
});

describe('尚未生效的條款（issue #36）', () => {
  const at = (y, m, d) => new win.Date(y, m - 1, d, 23, 30);
  const pend = (s, now = at(2026, 12, 28)) => [...win.pendingEffectiveDates(s, now)];

  test('取出未生效日期：去重、由近到遠、跨行與全形括號', () => {
    assert.deepEqual(pend('甲（115/12/1、116/2/1）乙(109/12/1、\n   116/1/1) 丙(116/1/1)'), ['116/1/1', '116/2/1']);
  });

  test('生效當日起不再警示', () => {
    assert.deepEqual(pend('(116/1/1)', at(2026, 12, 31)), ['116/1/1']);
    assert.deepEqual(pend('(116/1/1)', at(2027, 1, 1)), []);
  });

  for (const s of ['Trelegy Ellipta 184/55/22 mcg', '(184/55/22)', '(限用 Trimbow 184/5/12 mcg)', '惟於116/5/1前已使用',
    '(116/2/30)', '(116/13/1)', '(1161/1/1)', '(99/1/1)', '', null]) {
    test(`不是未生效的條款日期：${JSON.stringify(s)}`, () => assert.deepEqual(pend(s), []));
  }

  test('卡片：警示在條文之前，只標示該章；已生效者不警示', () => {
    const y = new Date().getFullYear() - 1911;
    win.__setMeta({ nhiRulesVersion: daysAgo(10) });
    win.__setChapters({
      '9.1': { title: 'a', content: `甲(${y + 1}/12/31)` }, '9.2': { title: 'b', content: '乙(100/1/1)' } });
    const el = win.document.createElement('div');
    el.innerHTML = win.buildCard({ ...chapterDrug, nhiChapter: '9.1,9.2', chapterDetails: [{ chapter: '9.1' }, { chapter: '9.2' }] });
    const [a, b] = el.querySelectorAll('.chapter-details');
    assert.match(a.textContent, new RegExp(`尚未生效的修訂：標示 ${y + 1}/12/31 者`));
    assert.ok(a.innerHTML.indexOf('尚未生效') < a.innerHTML.indexOf('chapter-content'));
    assert.doesNotMatch(b.textContent, /尚未生效/);
  });
});
