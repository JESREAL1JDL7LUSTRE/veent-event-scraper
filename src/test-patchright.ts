import 'dotenv/config';
import { createPatchrightBrowser, createPatchrightContext } from './scrapers/patchright.js';

const TEST_URL = process.argv[2] ?? 'https://allevents.in/manila/all';

(async () => {
  console.log(`Testing patchright on: ${TEST_URL}`);
  const browser = await createPatchrightBrowser();
  try {
    const context = await createPatchrightContext(browser);
    const page = await context.newPage();
    await page.goto(TEST_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForTimeout(3000);
    const html = await page.content();
    const title = await page.title();
    if (html.includes('Just a moment') || html.includes('cf-browser-verification')) {
      console.log('❌ CLOUDFLARE BLOCKED — "Just a moment" detected');
    } else if (html.length < 1000) {
      console.log('❌ Short response:', html.substring(0, 200));
    } else {
      console.log(`✅ PASSED — title: "${title}", html: ${html.length} chars`);
    }
    await context.close();
  } finally {
    await browser.close();
  }
})();
