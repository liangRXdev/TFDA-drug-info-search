/**
 * 台灣仿單重點的前端測試（docs/plan-tw-label.md §3、§5）。Worker 回應以合成資料取代。
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makePage, helpers, root, tick } from './helpers/page.mjs';

const LICENSE = '衛部藥輸字第000001號';
const OFFICIAL = 'https://mcp.fda.gov.tw/im_detail_1/x';
const DRUG = { licenseNumber: LICENSE, chName: '測試錠', enName: 'TEST', fdaPackageUrl: OFFICIAL, usLabelStatus: 'noMatch' };
const ok = t => ({ st: 'ok', b: [['p', [t]]] });
const reply = (over = {}, sections = {}) => ({ v: 1, status: 'ok', license: LICENSE, version: '2', vdate: '2026-05-21',
  fetchedAt: '2026-12-29T02:00:00.000Z', ttl: 86400,
  sections: { usage: ok('每日一次'), preg: ok('孕婦文字'), lact: ok('哺乳文字'), ...sections }, ...over });

async function open(response, { drug = DRUG, url = 'http://localhost/', timers = [] } = {}) {
  const page = await makePage({ drugs: [drug], url });
  const h = helpers(page.win), calls = [];
  const orig = page.win.fetch;
  page.win.fetch = async (u, init) => {
    if (!String(u).includes('/label?')) return orig(u, init);
    calls.push(String(u));
    const r = typeof response === 'function' ? await response(calls.length, init) : response;
    return r.status && r.json ? r : { ok: true, status: 200, json: async () => structuredClone(r) };
  };
  // 長計時器（逾時、24 小時時效）收進 timers 由測試觸發；真的排下去會讓測試程序無法結束
  const realTimeout = page.win.setTimeout.bind(page.win);
  page.win.setTimeout = (fn, ms, ...a) => ms >= 1000 ? timers.push({ fn, ms }) : realTimeout(fn, ms, ...a);
  await h.search('測試');
  const box = page.doc.querySelector('details.tw-label');
  const click = async sel => { h.click(box.querySelector(sel)); await tick(30); };
  if (box) await click('.tw-label-summary');
  return { ...page, h, box, calls, click, text: box ? box.textContent.replace(/\s+/g, ' ') : '' };
}
const sec = (p, k) => p.box.querySelector(`[data-tw-section="${k}"]`);

describe('區塊是否出現', () => {
  test('預設收合，展開前不發查詢；排在美國仿單之前', async () => {
    const page = await makePage({ drugs: [DRUG], url: 'http://localhost/' });
    await helpers(page.win).search('測試');
    const all = [...page.doc.querySelectorAll('details.us-label')];
    assert.equal(all.length, 2);
    assert.ok(all[0].classList.contains('tw-label'));
    assert.equal(all[0].open, false);
  });

  test('正式網域未設定 API 時整塊不出現（授權確認前不可上線）', async () => {
    assert.equal((await open(reply(), { url: 'https://liangrxdev.github.io/TFDA-drug-info-search/' })).box, null);
  });

  test('原料藥、無法轉成代碼的許可證不出現', async () => {
    assert.equal((await open(reply(), { drug: { ...DRUG, isRawMaterial: true } })).box, null);
    assert.equal((await open(reply(), { drug: { ...DRUG, licenseNumber: '某某字第000001號' } })).box, null);
  });

  test('許可證字號轉代碼', async () => {
    const { win } = await makePage({ url: 'http://localhost/' });
    for (const [lic, code] of [['衛署藥製字第012345號', '01012345'], ['衛部菌疫輸字第000973號', '60000973'],
      ['內衛成製字第000154號', '14000154'], ['衛部藥陸輸字第000001號', '91000001'], ['衛部藥輸字第R00091號', '52R00091'],
      ['衛部藥輸字第123號', ''], ['', ''], ['constructor字第000001號', '']]) assert.equal(win.twLicenseCode(lic), code, lic);
  });
});

describe('顯示內容', () => {
  test('三節原文、版本日期、台灣時間查詢時間、官方連結', async () => {
    const p = await open(reply());
    assert.deepEqual(p.calls, ['/__tw_label/label?license=52000001']);
    assert.match(sec(p, 'usage').textContent, /每日一次/);
    assert.match(sec(p, 'preg').textContent, /孕婦文字/);
    assert.match(sec(p, 'lact').textContent, /哺乳文字/);
    assert.match(p.text, /仿單版本日期 2026-05-21；查詢時間 2026-12-29 10:00（台灣時間）/);
    assert.equal(p.box.querySelector('.us-label-disclaimer a').href, OFFICIAL);
  });

  test('劑量表：合併儲存格照原樣，外層可用鍵盤捲動', async () => {
    const p = await open(reply({}, { usage: { st: 'ok', b: [['table', [['tr', [['th', ['CrCl'], { cs: 2 }]]], ['tr', [['td', ['<30'], { rs: 1 }], ['td', ['5 mg']]]]]]] } }));
    const t = sec(p, 'usage').querySelector('table');
    assert.equal(t.rows[0].cells[0].colSpan, 2);
    assert.deepEqual([...t.rows[1].cells].map(c => c.textContent), ['<30', '5 mg']);
    assert.equal(t.parentElement.tabIndex, 0);
  });

  test('跳轉鈕捲到對應章節，不重查', async () => {
    const p = await open(reply()), seen = [];
    p.win.Element.prototype.scrollIntoView = function () { seen.push(this.dataset.twSection); };
    for (const k of ['usage', 'preg', 'lact']) await p.click(`[data-tw-jump="${k}"]`);
    assert.deepEqual(seen, ['usage', 'preg', 'lact']);
    assert.equal(p.calls.length, 1);
  });

  test('懷孕空白：明講不代表安全，並帶出上層文字', async () => {
    const p = await open(reply({}, { preg: { st: 'empty', parent: [['p', ['上層文字']]] }, lact: { st: 'empty' } }));
    assert.match(sec(p, 'preg').textContent, /未填載，不代表可安全使用/);
    assert.match(sec(p, 'preg').textContent, /第 6 節.*上層文字/);
    assert.match(sec(p, 'lact').textContent, /未填載，不代表可安全使用/);
    assert.ok(sec(p, 'lact').querySelector('a'));
  });

  test('image／long／format 各自改連官方仿單，不影響其他節', async () => {
    for (const [st, re] of [['image', /含圖片/], ['long', /過長/], ['format', /格式不同/]]) {
      const p = await open(reply({}, { usage: { st } }));
      assert.match(sec(p, 'usage').textContent, re);
      assert.equal(sec(p, 'usage').querySelector('a').href, OFFICIAL);
      assert.match(sec(p, 'preg').textContent, /孕婦文字/);
    }
  });

  test('三節都不符格式（指示藥）只顯示一則說明', async () => {
    const f = { st: 'format' }, p = await open(reply({}, { usage: f, preg: f, lact: f }));
    assert.equal(p.box.querySelectorAll('section').length, 0);
    assert.match(p.text, /格式不同（多為指示藥、成藥）/);
  });

  test('查無電子仿單：有說明與連結，不寫成沒有仿單', async () => {
    const p = await open({ v: 1, status: 'none', fetchedAt: '2026-12-29T02:00:00Z', ttl: 3600 });
    assert.match(p.text, /查無此許可證的電子仿單資料，不代表沒有仿單/);
    assert.ok(p.box.querySelector('.tw-label-body a'));
  });
});

describe('寧可不顯示', () => {
  const cases = {
    '許可證字號不符': reply({ license: '衛部藥輸字第000002號' }),
    '契約版本不符': reply({ v: 2 }),
    '已過期（ttl 0）': reply({ ttl: 0 }),
    '缺章節': reply({}, { lact: undefined }),
    '未知章節狀態': reply({}, { usage: { st: 'new' } }),
    '未知標籤': reply({}, { usage: { st: 'ok', b: [['script', ['alert(1)']]] } }),
    '原型鍵當標籤': reply({}, { usage: { st: 'ok', b: [['constructor', ['x']]] } }),
    '未知屬性': reply({}, { usage: { st: 'ok', b: [['p', ['x'], { onclick: 'alert(1)' }]] } }),
    '表格內游離文字': reply({}, { usage: { st: 'ok', b: [['table', ['5 mg']]] } }),
    '內容為空卻標 ok': reply({}, { preg: { st: 'ok', b: [] } }),
    'HTTP 502': { ok: false, status: 502, json: async () => ({}) },
  };
  for (const [name, resp] of Object.entries(cases)) {
    test(`${name} → 暫時無法取得，不留任何內文`, async () => {
      const p = await open(resp);
      assert.match(p.text, /暫時無法取得/);
      assert.doesNotMatch(p.text, /每日一次|孕婦文字|哺乳文字|alert/);
      assert.ok(p.box.querySelector('.tw-label-retry'));
      assert.equal(p.box.querySelector('.tw-label-body a').href, OFFICIAL);
    });
  }

  test('仿單文字中的 HTML 只當文字顯示', async () => {
    const p = await open(reply({}, { preg: ok('<img src=x onerror=alert(1)>') }));
    assert.equal(p.box.querySelector('img'), null);
    assert.match(sec(p, 'preg').textContent, /<img src=x/);
  });

  test('失敗後可重新查詢；成功後不重複查詢', async () => {
    const p = await open(n => n === 1 ? { ok: false, status: 502, json: async () => ({}) } : reply());
    await p.click('.tw-label-retry');
    assert.match(p.box.textContent, /每日一次/);
    await p.click('.tw-label-summary');
    assert.equal(p.calls.length, 2);
  });

  test('429 提示稍後再試', async () => {
    assert.match((await open({ ok: false, status: 429, json: async () => ({}) })).text, /一分鐘後再試/);
  });

  test('逾時會中止並顯示無法取得', async () => {
    const timers = [];
    const p = await open((n, init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted')))), { timers });
    timers.find(t => t.ms === 25000).fn();
    await tick(30);
    assert.match(p.box.textContent, /暫時無法取得/);
  });

  test('頁面開著滿時效：撤下內容並可重查', async () => {
    const timers = [];
    const p = await open(reply({ ttl: 100 }), { timers });
    assert.match(p.text, /每日一次/);
    timers.find(t => t.ms === 100_000).fn();
    assert.doesNotMatch(p.box.textContent, /每日一次/);
    assert.match(p.box.textContent, /逾時效/);
    await p.click('.tw-label-retry');
    assert.equal(p.calls.length, 2);
  });

  test('點區塊內文不會重查，也不會收合卡片；美國仿單區塊不受影響', async () => {
    const p = await open(reply());
    await p.click('.tw-label-text');
    assert.equal(p.calls.length, 1);
    assert.match(p.doc.querySelectorAll('details.us-label')[1].textContent, /查無可對應的美國處方藥仿單/);
  });
});

test('啟用正式 API 時，CSP connect-src 必須放行該網域', () => {
  const api = /const TW_LABEL_API = '([^']*)'/.exec(readFileSync(join(root, 'app.js'), 'utf-8'))[1];
  const csp = /connect-src ([^;]+);/.exec(readFileSync(join(root, 'index.html'), 'utf-8'))[1].split(' ');
  if (api) assert.ok(csp.includes(new URL(api).origin));
  else assert.deepEqual(csp, ["'self'"]);
});

test('回到頁首：捲過一個螢幕才出現，點擊捲回頂端', async () => {
  const { win, doc } = await makePage();
  const btn = doc.getElementById('backToTop'), calls = [];
  win.scrollTo = (...a) => calls.push(a);
  const scroll = y => { win.scrollY = y; win.dispatchEvent(new win.Event('scroll')); };
  assert.equal(btn.hidden, true);
  scroll(599);
  assert.equal(btn.hidden, true);
  scroll(600);
  assert.equal(btn.hidden, false);
  btn.click();
  assert.deepEqual(calls, [[0, 0]]);
  scroll(0);
  assert.equal(btn.hidden, true);
});
