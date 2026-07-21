import * as cheerio from 'cheerio';
import type { Element as DOMElement } from 'domhandler';
import { BaseScraper, type RunResult, type ScrapedEvent, type ScrapedVenue } from './base.js';
import { createStealthBrowser } from './camoufox.js';
import { saveEvents } from './save.js';

// Distinct from allevents-ph.ts (which covers Manila/Davao/CDO via rendered-card
// parsing): this scraper mirrors Django's allevents_cdo, targeting the same CDO
// listing but via AJAX-JSON interception with an HTML fallback.
const BASE_URL = 'https://allevents.in/cagayan-de-oro/all';

const parseDt = (raw: unknown): Date | null => {
  if (raw == null) return null;
  if (typeof raw === 'number') {
    // Unix timestamp — seconds if it looks pre-2286, otherwise milliseconds.
    const ms = raw < 1e12 ? raw * 1000 : raw;
    const d = new Date(ms);
    return isNaN(d.getTime()) ? null : d;
  }
  const s = String(raw).trim();
  if (!s) return null;
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
};

const extractId = (item: Record<string, unknown>, url: string): string => {
  const idVal = item.id ?? item.event_id ?? item.eid ?? item.eventid;
  if (idVal != null) return String(idVal);
  const m = url.match(/\/(\d+)(?:[/?#]|$)/);
  return m ? m[1] : '';
};

const extractVenue = (item: Record<string, unknown>): ScrapedVenue | null => {
  const venueData = item.venue;
  let name = '';
  let address = '';
  if (typeof venueData === 'string') {
    name = venueData;
  } else if (venueData && typeof venueData === 'object') {
    const v = venueData as Record<string, unknown>;
    name = String(v.name ?? item.venue_name ?? item.location_name ?? '');
    address = String(v.address ?? item.venue_address ?? item.address ?? '');
  } else {
    name = String(item.venue_name ?? item.location_name ?? '');
    address = String(item.venue_address ?? item.address ?? '');
  }
  if (!name) return null;
  return { name, address, city: 'Cagayan de Oro', country: 'Philippines' };
};

const itemToEvent = (item: Record<string, unknown>): ScrapedEvent | null => {
  const name = String(item.name ?? item.title ?? item.event_name ?? item.eventname ?? '').trim();
  if (!name) return null;

  const eventUrl = String(item.url ?? item.event_url ?? item.link ?? '');
  const externalId = extractId(item, eventUrl);
  const startsAt = parseDt(item.start_time ?? item.start_date ?? item.startDate ?? item.start);
  const endsAt = parseDt(item.end_time ?? item.end_date ?? item.endDate ?? item.end);
  const imageUrl = String(item.banner ?? item.image ?? item.thumbnail ?? item.pic ?? '');
  const price = String(item.ticket_price ?? item.price ?? item.cost ?? '');
  const category = String(item.category ?? item.type ?? item.cat ?? '');
  const description = String(item.description ?? item.desc ?? '');
  const venue = extractVenue(item);

  return {
    name,
    description,
    startsAt,
    endsAt,
    url: eventUrl,
    imageUrl,
    price,
    category,
    externalId,
    sourceUrl: BASE_URL,
    venue,
  };
};

const parseJsonPayloads = (payloads: unknown[]): ScrapedEvent[] => {
  const events: ScrapedEvent[] = [];
  for (const payload of payloads) {
    let items: unknown[] | null = null;
    if (Array.isArray(payload)) {
      items = payload;
    } else if (payload && typeof payload === 'object') {
      const p = payload as Record<string, unknown>;
      const candidate = p.data ?? p.events ?? p.items ?? p.results;
      if (Array.isArray(candidate)) items = candidate;
    }
    if (!items) continue;
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const ev = itemToEvent(item as Record<string, unknown>);
      if (ev) events.push(ev);
    }
  }
  return events;
};

const firstMatch = (
  $card: cheerio.Cheerio<DOMElement>,
  selectors: string[],
): cheerio.Cheerio<DOMElement> => {
  for (const sel of selectors) {
    const found = $card.find(sel).first();
    if (found.length) return found;
  }
  return $card.find(selectors[selectors.length - 1]).first();
};

const parseHtml = (html: string): ScrapedEvent[] => {
  const $ = cheerio.load(html);
  const events: ScrapedEvent[] = [];

  const cards = $('li.event-item, div.event-item, [class*="event-card"], article[class*="event"], [data-eid]');
  cards.each((_, card) => {
    const $card = $(card);

    const name = firstMatch($card, ['[class*="title"]', 'h2', 'h3']).text().trim();
    if (!name) return;

    const linkEl = firstMatch($card, ['a[href*="/e/"]', 'a[href]']);
    let eventUrl = linkEl.attr('href') ?? '';
    if (eventUrl.startsWith('/')) eventUrl = `https://allevents.in${eventUrl}`;

    let externalId = $card.attr('data-eid') ?? '';
    if (!externalId) {
      const m = eventUrl.match(/\/(\d+)(?:[/?#]|$)/);
      externalId = m ? m[1] : '';
    }

    const dateEl = firstMatch($card, ['time', '[class*="date"]', '[class*="time"]']);
    const rawDate = dateEl.attr('datetime') ?? dateEl.text().trim();
    const startsAt = parseDt(rawDate);

    const imgEl = $card.find('img').first();
    const imageUrl = imgEl.attr('src') ?? imgEl.attr('data-src') ?? '';

    const venueName = firstMatch($card, ['[class*="venue"]', '[class*="location"]']).text().trim();
    const venue: ScrapedVenue | null = venueName
      ? { name: venueName, city: 'Cagayan de Oro', country: 'Philippines' }
      : null;

    const price = firstMatch($card, ['[class*="price"]', '[class*="ticket"]']).text().trim();

    events.push({ name, startsAt, url: eventUrl, imageUrl, price, externalId, sourceUrl: BASE_URL, venue });
  });

  return events;
};

export class AllEventsCDOScraper extends BaseScraper {
  readonly source = 'allevents_cdo';

  async run(): Promise<RunResult> {
    const intercepted: unknown[] = [];
    let html = '';

    const browser = await createStealthBrowser();
    try {
      const context = await browser.newContext({ viewport: null });
      const page = await context.newPage();

      page.on('response', async (response) => {
        if (!response.url().includes('allevents.in')) return;
        if (response.status() !== 200) return;
        const ct = response.headers()['content-type'] ?? '';
        if (!ct.includes('json')) return;
        try {
          intercepted.push(await response.json());
        } catch { /* ignore non-JSON bodies */ }
      });

      // "load" not "networkidle" — Cloudflare's challenge script polls forever.
      await page.goto(BASE_URL, { waitUntil: 'load', timeout: 90_000 });
      await page.waitForTimeout(8000);

      for (let i = 0; i < 6; i++) {
        await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
        await page.waitForTimeout(2500);
        const btn = (await page.$('text=Load More')) ?? (await page.$('button:has-text("more")'));
        if (btn) {
          await btn.click();
          await page.waitForTimeout(2500);
        }
      }

      html = await page.content();
      await context.close();
    } finally {
      await browser.close();
    }

    let events = parseJsonPayloads(intercepted);
    if (!events.length) events = parseHtml(html);

    console.log(`allevents_cdo: ${events.length} events`);
    return saveEvents(this.source, events);
  }
}
