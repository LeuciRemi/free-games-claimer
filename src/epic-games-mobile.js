// following https://github.com/vogler/free-games-claimer/issues/474

const discover = async (page, platform, country) => {
  try {
    const response = await page.goto(`https://egs-platform-service.store.epicgames.com/api/v2/public/discover/home?count=10&country=${country}&locale=en&platform=${platform}&start=0&store=EGS`);
    const status = response?.status();
    if (status >= 400) throw new Error(`HTTP ${status}`);
    return JSON.parse(await page.innerText('body'));
  } catch (error) {
    // JSON.parse errors can include the contents of an HTML error page.
    const reason = error instanceof SyntaxError ? 'non-JSON response' : error.message;
    throw new Error(`Epic mobile (${platform}): ${reason} from discover/home.`);
  }
};

// $ jq '.data[].topicId' -r
// $ jq '.data[] | {topicId,type} | flatten | @tsv' -r
// mobile-android-carousel          featured
// mobile-android-featured-breaker  featured
// mobile-android-genre-must-play   interactiveIconList
// mobile-android-1pp               featured
// mobile-android-fn-exp            imageOnly
// android-mega-sale                interactiveIconList
// mobile-android-free-game         freeGame
// mobile-android-genre-action      featured
// mobile-android-genre-free        interactiveIconList
// mobile-android-genre-paid        interactiveIconList
// $ jq '.data[].offers[].content | {slug: .mapping.slug, price: (.purchase[] | {decimal: .price.decimalPrice, type: .purchaseType})}'
// {
//   "slug": "dc-heroes-united-android-de4bc2",
//   "price": {
//     "decimal": 0,
//     "type": "Claim"
//   }
// }
// {
//   "slug": "ashworld-android-abd8de",
//   "price": {
//     "decimal": 4.79,
//     "type": "Purchase"
//   }
// }

const isFreeClaim = option => option?.purchaseType === 'Claim' && option.price?.decimalPrice === 0;

export const getPlatformGames = async (page, platform = 'android', country = 'DE') => {
  const json = await discover(page, platform, country);
  const topics = Array.isArray(json?.data) ? json.data.filter(topic => topic?.type === 'freeGame') : [];
  if (!topics.length) {
    console.log(`Epic mobile (${platform}): no freeGame topic found.`);
    return [];
  }

  const games = [];
  for (const { offers } of topics) {
    if (!Array.isArray(offers)) {
      console.warn(`Epic mobile (${platform}): freeGame topic has no offers array.`);
      continue;
    }
    for (const offer of offers) {
      const content = offer?.content;
      const slug = typeof content?.mapping?.slug === 'string' ? content.mapping.slug.trim() : '';
      if (!slug || !Array.isArray(content.purchase)) {
        console.warn(`Epic mobile (${platform}): skipping offer with invalid slug or purchase options.`);
        continue;
      }
      if (content.purchase.some(isFreeClaim)) {
        const title = typeof content.title === 'string' ? content.title.trim() : '';
        games.push({ title: title || slug, url: `https://store.epicgames.com/en-US/p/${slug}` });
      }
    }
  }
  if (!games.length) console.log(`Epic mobile (${platform}): no zero-price Claim offers in freeGame topics.`);
  return games;
};

export const getMobileGames = async (context, onError = console.error, country) => {
  const page = await context.newPage();
  const games = [];
  try {
    for (const platform of ['android', 'ios']) {
      try {
        games.push(...await getPlatformGames(page, platform, country));
      } catch (error) {
        onError(error.message);
      }
    }
    return games;
  } finally {
    await page.close();
  }
};

// A promotion can expire between discovery and visiting the product page.
const mobileClaimText = /^\s*(get|claim|add\s+to\s+library)\s*$/i;

export const getMobileButton = async buttons => {
  // Patchright's .first() throws when the button is still loading.
  const button = buttons.filter({ visible: true, hasText: /\S/, hasNotText: /^\s*loading\b/i });
  const btnText = (await button.innerText()).trim().replace(/\s+/g, ' ').toLowerCase();
  if (btnText !== 'in library' && !mobileClaimText.test(btnText)) {
    throw new Error(`Unexpected mobile purchase button "${btnText}"`);
  }
  // Keep the text check on the locator in case the button changes before the click.
  return { btnText, purchaseBtn: button.filter({ hasText: mobileClaimText }) };
};
