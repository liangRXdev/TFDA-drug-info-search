/**
 * 搜尋框清空鈕：清掉文字、收起建議清單、游標回搜尋框，保留目前結果。全部為合成資料。
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { makePage, tick } from './helpers/page.mjs';

const drug = (n, name) => ({
  licenseNumber: `衛署藥製字第${String(n).padStart(6, '0')}號`, chName: name, enName: name,
  ingredients: 'SOMETHING', isNhi: true, isRawMaterial: false, nhiAtcCode: '',
  nhiMatches: [{ code: `AA0000000${n}`, enName: name, atcCode: '', price: '1.00' }],
});
const DRUGS = [drug(1, 'Zeta Alpha Tab'), drug(2, 'Zeta Beta Tab')];

describe('搜尋框清空鈕', () => {
  test('點擊 → 清空、收起建議、聚焦搜尋框，結果保留', async () => {
    const { win, doc, errors } = await makePage({ drugs: DRUGS, formulary: false });
    const input = doc.getElementById('searchInput');
    const clear = doc.getElementById('searchClear');
    const suggest = doc.getElementById('suggestBox');

    input.value = 'zeta';
    doc.getElementById('searchBtn').click();
    await tick();
    const cardsBefore = doc.querySelectorAll('.drug-card').length;
    assert.ok(cardsBefore > 0, '應有搜尋結果');

    input.value = 'zeta a';
    input.dispatchEvent(new win.Event('input'));
    await tick(250);
    assert.ok(suggest.classList.contains('active'), '前置：建議清單應已開啟');

    input.blur();
    clear.click();
    assert.equal(input.value, '');
    assert.equal(suggest.classList.contains('active'), false, '建議清單應收起');
    assert.equal(doc.activeElement, input, '游標應回到搜尋框');
    await tick(250);
    assert.equal(suggest.classList.contains('active'), false, '清空後延遲的建議不得再跳出');
    assert.equal(doc.querySelectorAll('.drug-card').length, cardsBefore, '結果不得被清掉');
    assert.deepEqual(errors, []);
  });

  test('鈕不是 submit、有可讀名稱', async () => {
    const { doc } = await makePage({ drugs: DRUGS, formulary: false });
    const clear = doc.getElementById('searchClear');
    assert.equal(clear.type, 'button');
    assert.ok(clear.getAttribute('aria-label'));
  });

  test('CSS：框內無字或停用時隱藏', () => {
    // 程式寫入的值（分享連結、建議點選）不觸發 input 事件，所以顯示與否交給 :placeholder-shown，不靠 JS 同步
    return makePage({ drugs: DRUGS, formulary: false }).then(({ doc }) => {
      const css = [...doc.querySelectorAll('style')].map(s => s.textContent).join('\n');
      assert.match(css, /#searchInput:placeholder-shown\s*~\s*#searchClear\s*,\s*#searchInput:disabled\s*~\s*#searchClear\s*\{\s*display:\s*none/);
    });
  });
});
