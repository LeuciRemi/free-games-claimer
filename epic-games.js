// import { chromium } from 'playwright-chromium';
import { chromium } from 'patchright';
import { authenticator } from 'otplib';
import chalk from 'chalk';
import path from 'path';
import { existsSync, writeFileSync } from 'fs';
import { resolve, dataDir, jsonDb, datetime, dateFromStr, filenamify, prompt, confirm, notify, html_game_list, handleSIGINT } from './src/util.js';
import { cfg } from './src/config.js';
import { getMobileButton, getMobileGames } from './src/epic-games-mobile.js';
import { hasCaptcha, waitForCaptcha } from './src/epic-games-captcha.js';

const getGameUrls = async (country, body) => {
  if (!body) {
    const params = country ? `?${new URLSearchParams({ locale: 'en-US', country, allowCountries: country })}` : '';
    body = await (await fetch(`https://store-site-backend-static-ipv4.ak.epicgames.com/freeGamesPromotions${params}`)).json();
  }
  const now = new Date();
  const slug = ({ catalogNs, offerMappings, productSlug, urlSlug }) => catalogNs?.mappings?.find(m => m.pageType === 'productHome')?.pageSlug
    ?? catalogNs?.mappings?.[0]?.pageSlug
    ?? offerMappings?.find(m => m.pageType === 'productHome')?.pageSlug
    ?? offerMappings?.[0]?.pageSlug
    ?? productSlug?.replace(/\/home$/, '')
    ?? urlSlug;
  return (body.data?.Catalog?.searchStore?.elements ?? [])
    .filter(e => e.promotions?.promotionalOffers?.some(
      ({ promotionalOffers }) => promotionalOffers?.some(
        ({ startDate, endDate, discountSetting }) => discountSetting?.discountPercentage === 0
          && new Date(startDate) <= now && now <= new Date(endDate),
      ),
    ))
    .map(slug)
    .filter(Boolean)
    .map(s => `https://store.epicgames.com/en-US/p/${s}`);
};

const screenshot = (...a) => resolve(cfg.dir.screenshots, 'epic-games', ...a);

const URL_CLAIM = 'https://store.epicgames.com/en-US/free-games';
const URL_LOGIN = 'https://www.epicgames.com/id/login?lang=en-US&noHostRedirect=true&redirectUrl=' + URL_CLAIM;
const BUY_BUTTON_SELECTOR = 'button[data-testid="purchase-cta-button"], button[class*="_sidebarBuyButton"]';
const CHECKOUT_IFRAME_SELECTOR = 'iframe[title="Checkout"], iframe[src*="checkout"], #webPurchaseContainer iframe';
const LOGIN_REDIRECT = /epicgames\.com\/id\/login/;
// Unattended runs (NOWAIT=1) stop claiming at the first captcha: the games left to claim by hand are written
// to this file and the exit code tells the caller not to try again.
const CAPTCHA_FILE = dataDir('epic-games-captcha.json');
const CAPTCHA_EXIT_CODE = 10;

const getPurchaseButton = async (page, mobile) => {
  if (mobile) return getMobileButton(page.locator(BUY_BUTTON_SELECTOR));
  // Wait for the desktop button to finish loading before using .first() (issue #375).
  await page.waitForFunction(
    sel => {
      const btn = document.querySelector(sel);
      return btn && (/[ei]/i).test(btn.textContent) && btn.textContent != 'Loading';
    },
    BUY_BUTTON_SELECTOR,
  );
  const purchaseBtn = page.locator(BUY_BUTTON_SELECTOR).first();
  return { purchaseBtn, btnText: (await purchaseBtn.innerText()).toLowerCase() };
};

console.log(datetime(), 'started checking epic-games');

const db = await jsonDb('epic-games.json', {});

if (cfg.time) console.time('startup');

// https://playwright.dev/docs/auth#multi-factor-authentication
const context = await chromium.launchPersistentContext(cfg.dir.browser, {
  // channel: 'chrome', // recommended, but `npx patchright install chrome` clashes with system Chrome - https://github.com/Kaliiiiiiiiii-Vinyzu/patchright-nodejs#best-practice----use-chrome-without-fingerprint-injection
  headless: false, // don't use cfg.headless headless here since SHOW=0 will lead to captcha
  viewport: { width: cfg.width, height: cfg.height },
  locale: 'en-US', // ignore OS locale to be sure to have english text for locators
  recordVideo: cfg.record ? { dir: 'data/record/', size: { width: cfg.width, height: cfg.height } } : undefined, // will record a .webm video for each page navigated; without size, video would be scaled down to fit 800x800
  recordHar: cfg.record ? { path: `data/record/eg-${filenamify(datetime())}.har` } : undefined, // will record a HAR file with network requests and responses; can be imported in Chrome devtools
  handleSIGINT: false, // have to handle ourselves and call context.close(), otherwise recordings from above won't be saved
  // https://peter.sh/experiments/chromium-command-line-switches/
  args: [
    '--hide-crash-restore-bubble',
    '--ignore-gpu-blocklist', // required for OpenGL: Disabled -> Enabled & WebGL: Software only -> Hardware accelerated
    '--enable-unsafe-webgpu', // required for WebGPU: Disabled -> Hardware accelerated
  ],
  // The following makes the browser crash in docker with 'Chromium sandboxing failed!':
  // chromiumSandbox: true, // https://github.com/Kaliiiiiiiiii-Vinyzu/patchright/issues/52
});

// console.log(context.browser().browserType()); // browser is null...
if (cfg.debug) console.log(chromium.executablePath());

handleSIGINT(context);

if (!cfg.debug) context.setDefaultTimeout(cfg.timeout);

const page = context.pages().length ? context.pages()[0] : await context.newPage(); // should always exist
// await page.setViewportSize({ width: cfg.width, height: cfg.height }); // TODO workaround for https://github.com/vogler/free-games-claimer/issues/277 until Playwright fixes it

// some debug info about the page (screen dimensions, user agent, platform)
if (cfg.debug) console.debug(await page.evaluate(() => [(({ width, height, availWidth, availHeight }) => ({ width, height, availWidth, availHeight }))(window.screen), navigator.userAgent, navigator.platform, navigator.vendor])); // deconstruct screen needed since `window.screen` prints {}, `window.screen.toString()` '[object Screen]', and can't use some pick function without defining it on `page`
if (cfg.debug_network) {
  // const filter = _ => true;
  const filter = r => r.url().includes('store.epicgames.com');
  page.on('request', request => filter(request) && console.log('>>', request.method(), request.url()));
  page.on('response', response => filter(response) && console.log('<<', response.status(), response.url()));
}

const notify_games = [];
let user;
let captchaSeen = false;
const captchaGames = [];
const leaveToUser = (title, url) => {
  const platform = url.match(/-(android|ios)-/)?.[1];
  captchaGames.push({ title: platform ? `${title} (${platform == 'ios' ? 'iOS' : 'Android'})` : title, url });
};

try {
  await context.addCookies([
    { name: 'OptanonAlertBoxClosed', value: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString(), domain: '.epicgames.com', path: '/' }, // Accept cookies to get rid of banner to save space on screen. Set accept time to 5 days ago.
    { name: 'HasAcceptedAgeGates', value: 'USK:9007199254740991,general:18,EPIC SUGGESTED RATING:18', domain: 'store.epicgames.com', path: '/' }, // gets rid of 'To continue, please provide your date of birth', https://github.com/vogler/free-games-claimer/issues/275, USK number doesn't seem to matter, cookie from 'Fallout 3: Game of the Year Edition'
  ]);

  // The page requests the promotions for the account's country; keep the response to reuse both.
  const isPromotions = r => r.url().includes('/freeGamesPromotions') && r.ok();
  let promotions;
  page.on('response', r => {
    if (isPromotions(r)) promotions = r;
  });

  await page.goto(URL_CLAIM, { waitUntil: 'domcontentloaded' }); // 'domcontentloaded' faster than default 'load' https://playwright.dev/docs/api/class-page#page-goto

  if (cfg.time) console.timeEnd('startup');
  if (cfg.time) console.time('login');

  // page.click('button:has-text("Accept All Cookies")').catch(_ => { }); // Not needed anymore since we set the cookie above. Clicking this did not always work since the message was animated in too slowly.
  page.locator('button:has-text("Continue")').click().catch(_ => { }); // already logged in, but need to accept updated "Epic Games Privacy Policy"

  while (await page.locator('egs-navigation').getAttribute('isloggedin') != 'true') {
    console.error('Not signed in anymore. Please login in the browser or here in the terminal.');
    if (cfg.nowait) process.exit(1);
    if (cfg.novnc_port) console.info(`Open http://localhost:${cfg.novnc_port} to login inside the docker container.`);
    if (!cfg.debug) context.setDefaultTimeout(cfg.login_timeout); // give user some extra time to log in
    console.info(`Login timeout is ${cfg.login_timeout / 1000} seconds!`);
    promotions = null; // discard pre-login response
    await page.goto(URL_LOGIN, { waitUntil: 'domcontentloaded' });
    if (cfg.eg_email && cfg.eg_password) console.info('Using email and password from environment.');
    else console.info('Press ESC to skip the prompts if you want to login in the browser (not possible in headless mode).');
    const notifyBrowserLogin = async () => {
      console.log('Waiting for you to login in the browser.');
      await notify('epic-games: no longer signed in and not enough options set for automatic login.');
      if (cfg.headless) {
        console.log('Run `SHOW=1 node epic-games` to login in the opened browser.');
        await context.close(); // finishes potential recording
        process.exit(1);
      }
    };
    const email = cfg.eg_email || await prompt({ message: 'Enter email' });
    if (!email) await notifyBrowserLogin();
    else {
      // await page.click('text=Sign in with Epic Games');
      page.waitForSelector('.h_captcha_challenge iframe').then(async () => {
        console.error('Got a captcha during login (likely due to too many attempts)! You may solve it in the browser, get a new IP or try again in a few hours.');
        await notify('epic-games: got captcha during login. Please check.');
      }).catch(_ => { });
      page.waitForSelector('p:has-text("Incorrect response.")').then(async () => {
        console.error('Incorrect response for captcha!');
      }).catch(_ => { });
      await page.fill('#email', email);
      await page.click('button#continue'); // login was split in two steps for some time, then email and password on the same form, now two steps again...
      const password = email && (cfg.eg_password || await prompt({ type: 'password', message: 'Enter password' }));
      if (!password) await notifyBrowserLogin();
      else {
        await page.fill('#password', password);
        await page.click('button#sign-in');
      }
      const error = page.locator('#form-error-message');
      error.waitFor().then(async () => {
        console.error('Login error:', await error.innerText());
        console.log('Please login in the browser!');
      }).catch(_ => { });
      // handle MFA, but don't await it
      page.waitForURL('**/id/login/mfa**').then(async () => {
        console.log('Enter the security code to continue - This appears to be a new device, browser or location. A security code has been sent to your email address at ...');
        // TODO locator for text (email or app?)
        const otp = cfg.eg_otpkey && authenticator.generate(cfg.eg_otpkey) || await prompt({ type: 'text', message: 'Enter two-factor sign in code', validate: n => n.toString().length == 6 || 'The code must be 6 digits!' }); // can't use type: 'number' since it strips away leading zeros and codes sometimes have them
        await page.locator('input[name="code-input-0"]').pressSequentially(otp.toString());
        await page.click('button[type="submit"]');
      }).catch(_ => { });
    }
    await page.waitForURL(URL_CLAIM);
    if (!cfg.debug) context.setDefaultTimeout(cfg.timeout);
  }
  promotions ??= await page.waitForResponse(isPromotions, { timeout: 5000 }).catch(() => null);
  const country = promotions && new URL(promotions.url()).searchParams.get('country') || undefined;
  user = await page.locator('egs-navigation').getAttribute('displayname'); // 'null' if !isloggedin
  console.log(`Signed in as ${user}${country ? ` (${country})` : ''}`);
  db.data[user] ||= {};
  if (cfg.time) console.timeEnd('login');
  if (cfg.time) console.time('claim all games');

  const urls = await getGameUrls(country, await promotions?.json().catch(() => null));
  if (!urls.length) console.error('Seems like currently there are no free games available in your region...'); // see https://github.com/vogler/free-games-claimer/issues/210#issuecomment-1727420943

  // Free mobile games - https://github.com/vogler/free-games-claimer/issues/474
  // https://egs-platform-service.store.epicgames.com/api/v2/public/discover/home?count=10&country=DE&locale=en&platform=android&start=0&store=EGS
  const mobileTitles = new Map();
  if (cfg.eg_mobile) {
    console.log('Including mobile games...');
    const mobileGames = await getMobileGames(context, message => {
      console.error(message);
      process.exitCode ||= 1; // still claim games from the other platform and desktop
    }, country);
    for (const { url, title } of mobileGames) {
      if (urls.includes(url)) continue;
      mobileTitles.set(url, title);
      urls.push(url);
    }
  }

  console.log('Free games:', urls);

  const claimGame = async (url, mobile) => {
    if (cfg.time) console.time('claim game');
    const game_id = url.split('/').pop();
    let game = db.data[user][game_id]; // undefined for new game, updated below

    // If game already existed in db and the date is more than a week in the past, add current datetime to existed list
    if (game?.time) {
      // Use the last entry in existed array if it exists, otherwise fall back to game.time
      const timeToCheck = game.existed?.slice(-1)[0] ?? game.time;
      const storedDate = dateFromStr(timeToCheck);
      const oneWeekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      if (storedDate < oneWeekAgo) {
        game.existed ??= [];
        game.existed.push(datetime());
      }
    }
    if (['claimed', 'existed', 'manual'].includes(game?.status)) {
      console.log('Already claimed, skipping:', url);
      if (cfg.time) console.timeEnd('claim game');
      return;
    }
    await page.goto(url); // , { waitUntil: 'domcontentloaded' });
    // The mobile age gate can hide the product controls until Continue is clicked.
    // A page that is unavailable in the account's region never shows them.
    const state = await Promise.race([
      page.waitForFunction(() => (/currently unavailable in your platform or region/i).test(document.body?.innerText ?? ''))
        .then(() => ({ unavailable: true })),
      mobile
        ? page.waitForSelector(`:is(${BUY_BUTTON_SELECTOR}, button:has-text("Continue")):visible`).then(() => ({}))
        : getPurchaseButton(page, mobile).then(button => ({ button })),
    ]);
    if (state.unavailable) {
      console.error('  This content is currently unavailable in your platform or region:', url);
      const title = mobileTitles.get(url) || game_id;
      game = db.data[user][game_id] ??= { title, time: datetime(), url: page.url() };
      game.status = 'unavailable-in-region';
      notify_games.push({ title: game.title, url, status: game.status });
      if (cfg.time) console.timeEnd('claim game');
      return;
    }

    // click Continue if 'This game contains mature content recommended only for ages 18+'
    if (await page.locator('button:has-text("Continue")').count() > 0) {
      console.log('  This game contains mature content recommended only for ages 18+');
      if (await page.locator('[role="combobox"][aria-label="Month"]').count()) { // new age gate (10/2026): MM/DD/YYYY comboboxes (PR #598)
        for (const [label, value] of [['Month', '01'], ['Day', '01'], ['Year', '1987']]) {
          await page.locator(`[role="combobox"][aria-label="${label}"]`).click();
          await page.getByRole('option', { name: value, exact: true }).click();
        }
      } else if (await page.locator('[data-testid="AgeSelect"]').count()) {
        console.error('  Got "To continue, please provide your date of birth" - This shouldn\'t happen due to cookie set above. Please report to https://github.com/vogler/free-games-claimer/issues/275');
        await page.locator('#month_toggle').click();
        await page.locator('#month_menu li:has-text("01")').click();
        await page.locator('#day_toggle').click();
        await page.locator('#day_menu li:has-text("01")').click();
        await page.locator('#year_toggle').click();
        await page.locator('#year_menu li:has-text("1987")').click();
      }
      await page.click('button:has-text("Continue"):not([disabled])', { delay: 111, timeout: 10000 }).catch(_ => { }); // PR #598: the gate may close by itself
      await page.locator('[role="combobox"][aria-label="Month"]').waitFor({ state: 'detached', timeout: 15000 }).catch(_ => { });
      await page.waitForTimeout(2000);
    }

    const { purchaseBtn, btnText } = state.button ?? await getPurchaseButton(page, mobile);
    let title;
    let bundle_includes;
    if (await page.locator('span:text-is("About Bundle")').count()) {
      title = (await page.locator(`span:has-text("Buy"):left-of(${BUY_BUTTON_SELECTOR})`).first().innerText()).replace('Buy ', '');
      // h1 first didn't exist for bundles but now it does... However h1 would e.g. be 'Fallout® Classic Collection' instead of 'Fallout Classic Collection'
      try {
        bundle_includes = await Promise.all((await page.locator('.product-card-top-row h5').all()).map(b => b.innerText()));
      } catch (e) {
        console.error('Failed to get "Bundle Includes":', e);
      }
    } else if (mobile && !await page.locator('h1').count()) {
      title = mobileTitles.get(url) || game_id;
    } else {
      title = await page.locator('h1').first().innerText();
    }
    game = db.data[user][game_id] ??= { title, time: datetime(), url: page.url() }; // this will be set on the initial run only!

    console.log('Current free game:', chalk.blue(title));
    if (bundle_includes) console.log('  This bundle includes:', bundle_includes);
    const notify_game = { title, url, status: 'failed' };
    notify_games.push(notify_game); // status is updated below

    if (btnText == 'in library') {
      console.log('  Already in library! Nothing to claim.');
      if (!game) await notify(`Game already in library: ${url}`);
      notify_game.status = 'existed';
      game.status ??= 'existed'; // does not overwrite claimed or failed
      if (game.status.startsWith('failed')) game.status = 'manual'; // was failed but now it's claimed
    } else if (captchaSeen) {
      console.log('  Not in library yet! Left to you because of the captcha.');
      leaveToUser(title, url);
      notify_game.status = 'skipped';
    } else if (btnText == 'requires base game') {
      console.log('  Requires base game! Nothing to claim.');
      notify_game.status = 'requires base game';
      game.status ??= 'failed:requires-base-game';
      // TODO claim base game if it is free
      const baseUrl = 'https://store.epicgames.com' + await page.locator('a:has-text("Overview")').getAttribute('href');
      console.log('  Base game:', baseUrl);
      // await page.click('a:has-text("Overview")');
      // TODO handle this via function call for base game above since this will never terminate if DRYRUN=1
      urls.push(baseUrl); // add base game to the list of games to claim
      urls.push(url); // add add-on itself again
    } else { // GET
      // Get itself can add the game without a checkout confirmation, so ask before clicking it.
      if (cfg.dryrun || cfg.interactive && !await confirm()) {
        console.log(cfg.dryrun ? '  DRYRUN=1 -> Skip order!' : '  Skipping claim before Get.');
        notify_game.status = 'skipped';
        if (cfg.time) console.timeEnd('claim game');
        return;
      }
      console.log('  Not in library yet! Click', btnText);
      await purchaseBtn.click({ delay: 11 }); // got stuck here without delay (or mouse move), see #75, 1ms was also enough

      // click Continue if 'Device not supported. This product is not compatible with your current device.' - avoided by Windows userAgent?
      page.click('button:has-text("Continue")').catch(_ => { }); // needed since change from Chromium to Firefox?

      // click 'Yes, buy now' if 'This edition contains something you already have. Still interested?'
      page.click('button:has-text("Yes, buy now")').catch(_ => { });

      // Accept End User License Agreement (only needed once)
      page.locator(':has-text("end user license agreement")').waitFor().then(async () => {
        console.log('  Accept End User License Agreement (only needed once)');
        console.log(page.innerHTML);
        console.log('Please report the HTML above here: https://github.com/vogler/free-games-claimer/issues/371');
        await page.locator('input#agree').check(); // TODO Bundle: got stuck here; likely unrelated to bundle and locator just changed: https://github.com/vogler/free-games-claimer/issues/371
        await page.locator('button:has-text("Accept")').click();
      }).catch(_ => { });

      const libraryButton = mobile ? { visible: true, hasText: /^\s*in\s*library\s*$/i } : { hasText: /in library/i };
      // Shown once the game is in the library, with or without a checkout.
      const claimedSignals = state => [
        page.locator('#launcher-onboard-install-prompt-title').waitFor({ state }),
        page.locator('button:has-text("Yes, it\'s installed")').waitFor({ state }),
        page.locator('text=Is Epic Games Launcher installed?').waitFor({ state }),
        page.locator(BUY_BUTTON_SELECTOR).filter(libraryButton).waitFor({ state }),
      ];

      // it then creates an iframe for the purchase, or adds free games directly without checkout
      // PR #598: a cached display name may make Epic redirect to its login page instead
      // Promise.any: the losing waiter times out later without an unhandled rejection
      const waiting = new AbortController();
      const outcome = await Promise.any([
        ...cfg.nowait ? [waitForCaptcha(page, { timeout: cfg.timeout, signal: waiting.signal }).then(() => 'captcha')] : [],
        page.waitForSelector(CHECKOUT_IFRAME_SELECTOR).then(() => 'checkout'),
        page.waitForURL(LOGIN_REDIRECT).then(() => 'login'),
        ...claimedSignals('visible').map(signal => signal.then(() => 'direct')),
      ]).catch(() => 'timeout');
      waiting.abort();
      const stopAtCaptcha = async () => {
        console.error('  Got a captcha: no more claims in this run.');
        const p = screenshot('captcha', `${game_id}_${filenamify(datetime())}.png`);
        if (p) await page.screenshot({ path: p, timeout: 10000 }).catch(e => console.error('  Screenshot failed:', e.message));
        captchaSeen = true;
        leaveToUser(title, url);
        game.status = notify_game.status = 'failed:captcha'; // becomes 'manual' once it is in the library
        if (cfg.time) console.timeEnd('claim game');
      };
      if (outcome == 'captcha') return stopAtCaptcha();
      if (outcome == 'login') {
        console.error('  Session expired: Epic asks to sign in again before claiming.');
        throw new Error('epic-games session expired (redirected to /id/login on Get)');
      }
      if (outcome == 'timeout') {
        // The reload below discards what Epic showed (captcha, error, ignored click), so capture it first.
        const p = screenshot('no-checkout', `${game_id}_${filenamify(datetime())}.png`);
        if (p) await page.screenshot({ path: p, timeout: 10000 })
          .then(() => console.log('  No checkout page, saved a screenshot to', p))
          .catch(e => console.error('  No checkout page, screenshot failed:', e.message));
      }
      if (outcome != 'checkout') {
        // 2026-12: Epic adds some games (Horn Android/iOS) on Get without any checkout page.
        // The reload confirms the ownership, whether or not a signal was seen.
        await page.reload();
        const { btnText: textAfter } = await getPurchaseButton(page, mobile);
        if (textAfter != 'in library') throw new Error(`epic-games: no checkout page after clicking ${btnText}, button now reads "${textAfter}"`);
        game.status = notify_game.status = 'claimed';
        game.time = datetime();
        console.log('  Added to library without checkout page. Claimed successfully!');
        const p = screenshot(`${game_id}.png`);
        if (!existsSync(p)) await page.screenshot({ path: p, fullPage: false });
        if (cfg.time) console.timeEnd('claim game');
        return;
      }
      const iframe = page.frameLocator(CHECKOUT_IFRAME_SELECTOR).first();
      // skip game if unavailable in region, https://github.com/vogler/free-games-claimer/issues/46 TODO check games for account's region
      if (await iframe.locator(':has-text("unavailable in your region")').count() > 0) {
        console.error('  This product is unavailable in your region!');
        game.status = notify_game.status = 'unavailable-in-region';
        if (cfg.time) console.timeEnd('claim game');
        return;
      }

      iframe.locator('.payment-pin-code').waitFor().then(async () => {
        if (!cfg.eg_parentalpin) {
          console.error('  EG_PARENTALPIN not set. Need to enter Parental Control PIN manually.');
          notify('epic-games: EG_PARENTALPIN not set. Need to enter Parental Control PIN manually.');
        }
        await iframe.locator('input.payment-pin-code__input').first().pressSequentially(cfg.eg_parentalpin);
        await iframe.locator('button:has-text("Continue")').click({ delay: 11 });
      }).catch(_ => { });

      if (cfg.debug) await page.pause();
      // Playwright clicked before button was ready to handle event, https://github.com/vogler/free-games-claimer/issues/84#issuecomment-1474346591
      await iframe.locator('button:has-text("Add to library"):not(:has(.payment-loading--loading)), button:has-text("Place Order"):not(:has(.payment-loading--loading))').click({ delay: 11 });

      // I Agree button is only shown for EU accounts! https://github.com/vogler/free-games-claimer/pull/7#issuecomment-1038964872
      const btnAgree = iframe.locator('button:has-text("I Accept")');
      btnAgree.waitFor().then(() => btnAgree.click()).catch(_ => { }); // EU: wait for and click 'I Agree'
      try {
        // context.setDefaultTimeout(100 * 1000); // give time to solve captcha, iframe goes blank after 60s?
        const captcha = iframe.locator('#h_captcha_challenge_checkout_free_prod iframe');
        captcha.waitFor().then(async () => { // don't await, since element may not be shown
          // console.info('  Got hcaptcha challenge! NopeCHA extension will likely solve it.')
          console.error('  Got hcaptcha challenge! Lost trust due to too many login attempts? You can solve the captcha in the browser or get a new IP address.');
          // await notify(`epic-games: got captcha challenge right before claim of <a href="${url}">${title}</a>. Use VNC to solve it manually.`); // TODO not all apprise services understand HTML: https://github.com/vogler/free-games-claimer/pull/417
          await notify(`epic-games: got captcha challenge for.\nGame link: ${url}`);
          // TODO could even create purchase URL, see https://github.com/vogler/free-games-claimer/pull/130
          // await page.waitForTimeout(2000);
          // const p = path.resolve(cfg.dir.screenshots, 'epic-games', 'captcha', `${filenamify(datetime())}.png`);
          // await captcha.screenshot({ path: p });
          // console.info('  Saved a screenshot of hcaptcha challenge to', p);
          // console.error('  Got hcaptcha challenge. To avoid it, get a link from https://www.hcaptcha.com/accessibility'); // TODO save this link in config and visit it daily to set accessibility cookie to avoid captcha challenge?
        }).catch(_ => { }); // may time out if not shown
        iframe.locator('.payment__errors:has-text("Failed to challenge captcha, please try again later.")').waitFor().then(async () => {
          console.error('  Failed to challenge captcha, please try again later.');
          await notify('epic-games: failed to challenge captcha. Please check.');
        }).catch(_ => { });
        await Promise.any([
          ...claimedSignals('attached'),
          page.locator('text=It\'s all yours').waitFor({ state: 'attached' }), // TODO Bundle: got stuck here, but normal game now as well
          page.locator('text=Download the Epic Games Launcher to play').waitFor({ state: 'attached' }),
          page.locator('text=Thank you').waitFor({ state: 'attached' }),
        ]);
        game.status = 'claimed';
        game.time = datetime(); // claimed time overwrites failed/dryrun time
        console.log('  Claimed successfully!');
        // context.setDefaultTimeout(cfg.timeout);
      } catch (e) {
        if (cfg.nowait && await hasCaptcha(page)) return stopAtCaptcha();
        if (mobile) process.exitCode ||= 1;
        console.log(e);
        // console.error('  Failed to claim! Try again if NopeCHA timed out. Click the extension to see if you ran out of credits (refill after 24h). To avoid captchas try to get a new IP or set a cookie from https://www.hcaptcha.com/accessibility');
        console.error('  Failed to claim! To avoid captchas try to get a new IP address.');
        const p = screenshot('failed', `${game_id}_${filenamify(datetime())}.png`);
        await page.screenshot({ path: p, fullPage: true });
        game.status = 'failed';
      }
      notify_game.status = game.status; // claimed or failed

      const p = screenshot(`${game_id}.png`);
      if (!existsSync(p)) await page.screenshot({ path: p, fullPage: false }); // fullPage is quite long...
    }
    if (cfg.time) console.timeEnd('claim game');
  };

  for (const url of urls) {
    const mobile = mobileTitles.has(url);
    try {
      await claimGame(url, mobile);
    } catch (error) {
      if (!mobile && !captchaSeen || page.isClosed() || LOGIN_REDIRECT.test(page.url())) throw error;
      console.error(`Epic ${mobile ? 'mobile ' : ''}failed for ${url}:`, error.message);
      if (captchaSeen) leaveToUser(mobileTitles.get(url) || url.split('/').pop(), url);
      process.exitCode ||= 1;
      if (cfg.time) console.timeEnd('claim game');
    }
  }
} catch (error) {
  process.exitCode ||= 1;
  console.error('--- Exception:');
  console.error(error); // .toString()?
  if (error.message && process.exitCode != 130) notify(`epic-games failed: ${error.message.split('\n')[0]}`);
} finally {
  if (cfg.time) console.timeEnd('claim all games');
  await db.write(); // write out json db
  if (captchaSeen && process.exitCode != 130) {
    writeFileSync(CAPTCHA_FILE, JSON.stringify(captchaGames, null, 2));
    process.exitCode = CAPTCHA_EXIT_CODE;
  }
  if (notify_games.filter(g => g.status == 'claimed' || g.status == 'failed').length) { // don't notify if all have status 'existed', 'manual', 'requires base game', 'unavailable-in-region', 'skipped'
    notify(`epic-games (${user}):<br>${html_game_list(notify_games)}`);
  }
}
if (cfg.debug) writeFileSync(path.resolve(cfg.dir.browser, 'cookies.json'), JSON.stringify(await context.cookies()));
if (page.video()) console.log('Recorded video:', await page.video().path());
await context.close();
