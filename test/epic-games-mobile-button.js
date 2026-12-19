// Run in the FGC image to use the same Chromium and Patchright as production.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { chromium } from 'patchright';
import { getMobileButton } from '../src/epic-games-mobile.js';

const executablePath = chromium.executablePath();
const skip = !existsSync(executablePath) && 'Requires the Chromium installed in the FGC image';

test('mobile claims use the visible, loaded button and reject paid actions', { skip }, async t => {
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true });
  page.setDefaultTimeout(3000);
  const buttons = page.locator('button');

  await page.setContent('<button hidden>Buy Now</button><button>IN<br>LIBRARY</button>');
  assert.equal((await getMobileButton(buttons)).btnText, 'in library');

  await page.setContent('<button>Loading...</button>');
  await page.evaluate(() => {
    setTimeout(() => document.querySelector('button').textContent = ' Get ', 100);
  });
  const { btnText, purchaseBtn } = await getMobileButton(buttons);
  assert.equal(btnText, 'get');
  assert.equal(await purchaseBtn.count(), 1);

  await page.setContent('<button>Purchase</button>');
  assert.equal(await purchaseBtn.count(), 0);
  await assert.rejects(getMobileButton(buttons), /unexpected.*purchase/i);
});
