// Draws static/og.png, the picture a shared link to the explorer shows, from
// scripts/og-card.html. Needs Playwright installed globally; the typefaces are the site's
// own files in static/fonts:
//
//   NODE_PATH=$(npm root -g) node scripts/build-og-card.mjs
//
// Then run "python3 build.py", which publishes the picture as /og.png. The picture is
// written only when both typefaces really loaded and the page is exactly 1200 by 630, so a
// font that failed to load can never leave a card in a fallback font.
import {createRequire} from 'node:module';
import {readFileSync, renameSync, writeFileSync, mkdirSync} from 'node:fs';
import {fileURLToPath, pathToFileURL} from 'node:url';
import path from 'node:path';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SOURCE = path.join(ROOT, 'scripts/og-card.html'), TARGET = path.join(ROOT, 'static/og.png');
const WIDTH = 1200, HEIGHT = 630;

const require = createRequire(import.meta.url);
let playwright;
try { playwright = require('playwright'); } catch {
  console.error('Playwright was not found. Run: NODE_PATH=$(npm root -g) node scripts/build-og-card.mjs');
  process.exit(1);
}

const browser = await playwright.chromium.launch();
try {
  const page = await browser.newPage({viewport: {width: WIDTH, height: HEIGHT}, deviceScaleFactor: 1});
  await page.goto(pathToFileURL(SOURCE).href, {waitUntil: 'networkidle'});
  const check = await page.evaluate(async () => {
    await document.fonts.ready;
    const image = document.querySelector('.wordmark img');
    const overflow = [...document.querySelectorAll('.card *')].some(node => {
      const box = node.getBoundingClientRect();
      return box.left < 0 || box.top < 0 || box.right > innerWidth || box.bottom > innerHeight;
    });
    // check() alone also says yes for a family that was never declared, so the loaded faces are looked at too.
    // Each file is a variable font, so a face covers a range of weights ("100 900").
    const covers = (face, weight) => { const [low, high = low] = String(face.weight).split(' ').map(Number); return low <= Number(weight) && Number(weight) <= high; };
    const loaded = (family, weight) => [...document.fonts].some(face => face.family.replace(/["']/g, '') === family && covers(face, weight) && face.status === 'loaded');
    return {fonts: loaded('Plus Jakarta Sans', '800') && loaded('Plus Jakarta Sans', '600') && loaded('Inter', '600') && loaded('Inter', '500'),
      logo: !!image && image.complete && image.naturalWidth > 0, width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight, overflow};
  });
  if (!check.fonts) throw new Error('The site fonts did not load; the card was not written');
  if (!check.logo) throw new Error('The logo did not load; the card was not written');
  if (check.width !== WIDTH || check.height !== HEIGHT || check.overflow) throw new Error('Something on the card falls outside 1200 by 630; the card was not written');
  const png = await page.screenshot({type: 'png', clip: {x: 0, y: 0, width: WIDTH, height: HEIGHT}});
  // PNG width and height sit at bytes 16 to 23 of the header.
  if (png.readUInt32BE(16) !== WIDTH || png.readUInt32BE(20) !== HEIGHT) throw new Error('The capture is not 1200 by 630');
  mkdirSync(path.dirname(TARGET), {recursive: true});
  const temporary = TARGET + '.tmp';
  writeFileSync(temporary, png);
  renameSync(temporary, TARGET);
  console.log(`Wrote static/og.png (${readFileSync(TARGET).length} bytes). Run "python3 build.py" to publish it.`);
} finally {
  await browser.close();
}
