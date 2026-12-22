import assert from 'node:assert/strict';
import test from 'node:test';
import { getMobileGames, getPlatformGames } from '../src/epic-games-mobile.js';

const pageWith = (body, status = 200) => ({
  goto: async () => ({ status: () => status }),
  innerText: async () => typeof body === 'string' ? body : JSON.stringify(body),
});
const freeGame = (...offers) => ({ type: 'freeGame', offers });
const offer = (slug, ...purchase) => ({ content: { title: slug, mapping: { slug }, purchase } });
const claim = { purchaseType: 'Claim', price: { decimalPrice: 0 } };
const purchase = { purchaseType: 'Purchase', price: { decimalPrice: 0 } };

test('only returns offers with a zero price and Claim on the same purchase option', async () => {
  const game = offer('free', purchase, claim);
  game.content.title = 'Free Game';
  const page = pageWith({ data: [
    { type: 'featured', offers: [offer('featured', claim)] },
    freeGame(
      game,
      offer('purchase', purchase),
      offer('paid', { purchaseType: 'Claim', price: { decimalPrice: 4.79 } }, purchase),
      offer('missing-price', { purchaseType: 'Claim' }),
    ),
  ] });

  assert.deepEqual(await getPlatformGames(page, 'android'), [
    { title: 'Free Game', url: 'https://store.epicgames.com/en-US/p/free' },
  ]);
});

test('keeps valid games across all freeGame topics despite malformed entries', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const page = pageWith({ data: [
    null,
    freeGame(offer('first', claim)),
    { type: 'freeGame', offers: {} },
    freeGame(
      null, {}, { content: { purchase: [claim] } }, offer('  ', claim),
      { content: { mapping: { slug: 'invalid' }, purchase: {} } },
      offer('second', null, claim),
      { content: { title: {}, mapping: { slug: 'untitled' }, purchase: [claim] } },
    ),
  ] });

  assert.deepEqual(await getPlatformGames(page, 'ios'), [
    { title: 'first', url: 'https://store.epicgames.com/en-US/p/first' },
    { title: 'second', url: 'https://store.epicgames.com/en-US/p/second' },
    { title: 'untitled', url: 'https://store.epicgames.com/en-US/p/untitled' },
  ]);
  assert.match(warn.mock.calls[0].arguments.join(' '), /ios.*offer/);
});

test('logs the affected platform and returns [] when there is no freeGame topic', async t => {
  const log = t.mock.method(console, 'log', () => {});
  const featured = { type: 'featured', offers: [offer('featured', claim)] };
  for (const body of [{ data: [featured] }, { data: [] }, { data: {} }, {}, null]) {
    log.mock.resetCalls();
    assert.deepEqual(await getPlatformGames(pageWith(body), 'ios'), []);
    assert.match(log.mock.calls[0].arguments.join(' '), /ios.*freeGame/);
  }
});

test('does not silently treat missing or unverified prices as free', async t => {
  const log = t.mock.method(console, 'log', () => {});
  const offers = [null, false, '', '0', 0.01].map(decimalPrice => offer('unknown', { purchaseType: 'Claim', price: { decimalPrice } }));
  const page = pageWith({ data: [freeGame(...offers)] });
  assert.deepEqual(await getPlatformGames(page, 'android'), []);
  assert.match(log.mock.calls[0].arguments.join(' '), /android.*no.*Claim/);
});

test('reports non-JSON discovery responses without including the page body', async () => {
  const page = pageWith('<html>unexpected page</html>');
  await assert.rejects(getPlatformGames(page, 'android'), error => {
    assert.match(error.message, /android.*non-JSON.*discover/);
    assert.doesNotMatch(error.message, /unexpected page/);
    return true;
  });
});

test('reports the HTTP status when discovery fails', async () => {
  const page = pageWith('<html>service unavailable</html>', 503);
  await assert.rejects(getPlatformGames(page, 'ios'), /ios.*HTTP 503/);
});

test('a failed Android request does not lose iOS games or leave the page open', async t => {
  const error = t.mock.method(console, 'error', () => {});
  let platform;
  let closed = false;
  const page = {
    async goto(url) {
      platform = new URL(url).searchParams.get('platform');
    },
    async innerText() {
      return platform === 'android' ? '<html>try again</html>' : JSON.stringify({ data: [freeGame(offer('ios-game', claim))] });
    },
    async close() {
      closed = true;
    },
  };
  const games = await getMobileGames({ newPage: async () => page });
  assert.deepEqual(games, [{ title: 'ios-game', url: 'https://store.epicgames.com/en-US/p/ios-game' }]);
  assert.match(error.mock.calls[0].arguments.join(' '), /android.*non-JSON/);
  assert.equal(closed, true);
});

test('a navigation error identifies the platform and preserves earlier results', async () => {
  const page = pageWith({ data: [freeGame(offer('android-game', claim))] });
  page.goto = async url => {
    if (new URL(url).searchParams.get('platform') === 'ios') throw new Error('request timed out');
  };
  page.close = async () => {};
  const errors = [];
  const games = await getMobileGames({ newPage: async () => page }, message => errors.push(message));
  assert.deepEqual(games, [{ title: 'android-game', url: 'https://store.epicgames.com/en-US/p/android-game' }]);
  assert.match(errors[0], /ios.*timed out/);
});

test('discovers mobile offers for the account country, DE when unknown', async t => {
  t.mock.method(console, 'log', () => {});
  const countries = [];
  const page = {
    ...pageWith({ data: [] }),
    goto: async url => {
      countries.push(new URL(url).searchParams.get('country'));
    },
    close: async () => {},
  };
  await getMobileGames({ newPage: async () => page }, undefined, 'FR');
  await getMobileGames({ newPage: async () => page });
  assert.deepEqual(countries, ['FR', 'FR', 'DE', 'DE']);
});
