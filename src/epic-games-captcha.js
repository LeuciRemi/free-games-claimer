// Recognizes the hCaptcha page Epic may show after Get ("One more step"). It is never answered here:
// the run stops claiming and leaves the games to the user.

// Epic keeps a full-size hCaptcha frame on its pages, hidden by style until needed.
// A frame does not know that its parents are hidden, so check every frame element up to the page.
const isShown = async frame => {
  for (let f = frame; f.parentFrame(); f = f.parentFrame()) {
    const element = await f.frameElement();
    const shown = await element.evaluate(el => {
      const { width, height } = el.getBoundingClientRect();
      return width > 100 && height > 100 && el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    });
    if (!shown) return false;
  }
  return true;
};

const isChallenge = async frame => {
  const url = new URL(frame.url(), 'about:blank');
  if ((/(^|\.)hcaptcha\.com$/).test(url.hostname) && url.hash.includes('frame=challenge')) return true;
  return frame.evaluate(() => (/complete a security check to continue/i).test(document.body?.innerText ?? ''));
};

export const hasCaptcha = async page => {
  for (const frame of page.frames()) {
    try {
      if (await isChallenge(frame) && await isShown(frame)) return true;
    } catch { /* the frame was detached or is still loading */ }
  }
  return false;
};

// Resolves once a captcha stays on screen for `stable` ms: some checks pass by themselves.
// Rejects after `timeout` ms or once `signal` is aborted.
export const waitForCaptcha = async (page, { timeout, signal, stable = 5000, interval = 1000 }) => {
  const end = Date.now() + timeout;
  let since;
  while (Date.now() < end && !signal?.aborted) {
    if (await hasCaptcha(page)) {
      since ??= Date.now();
      if (Date.now() - since >= stable) return;
    } else since = undefined;
    await new Promise(resolve => setTimeout(resolve, interval));
  }
  throw new Error('no captcha');
};
