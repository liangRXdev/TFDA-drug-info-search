import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makePage } from './helpers/page.mjs';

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
