// Run in the FGC image to use the same Chromium and Patchright as production.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { chromium } from 'patchright';
import { hasCaptcha, waitForCaptcha } from '../src/epic-games-captcha.js';

const executablePath = chromium.executablePath();
const skip = !existsSync(executablePath) && 'Requires the Chromium installed in the FGC image';

const challenge = '<iframe style="width:520px;height:570px" src="https://newassets.hcaptcha.com/x.html#frame=challenge&id=1"></iframe>';
const checkPage = '<iframe id="check" style="width:900px;height:800px" src="https://check.example/"></iframe>';

test('only a captcha that is shown and stays counts', { skip }, async t => {
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('**/*', route => route.fulfill({
    contentType: 'text/html',
    body: route.request().url().includes('check.example') ? '<h1>One more step</h1><p>Please complete a security check to continue</p>' : '<p>challenge</p>',
  }));
  const show = async html => {
    await page.goto('https://store.example/');
    await page.setContent(html, { waitUntil: 'load' });
  };

  await show('<button>Get</button>');
  assert.equal(await hasCaptcha(page), false);
  await show(`<div style="visibility:hidden;opacity:0">${challenge}</div>`);
  assert.equal(await hasCaptcha(page), false);
  await show(challenge);
  assert.equal(await hasCaptcha(page), true);

  await show(checkPage);
  await waitForCaptcha(page, { timeout: 5000, stable: 500, interval: 100 });
  await page.evaluate(() => {
    setTimeout(() => document.querySelector('#check').remove(), 300);
  });
  await assert.rejects(waitForCaptcha(page, { timeout: 2000, stable: 1000, interval: 100 }), /no captcha/);
});
