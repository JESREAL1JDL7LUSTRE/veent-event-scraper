import * as cheerio from 'cheerio';
import { BaseScraper, type RunResult, type ScrapedEvent, type ScrapedOrganizer, type ScrapedVenue } from './base.js';
import { createStealthBrowser } from './camoufox.js';
import { saveEvents, saveOrganizers } from './save.js';

// Tessera (yourtessera.com) is a Singapore ticketing platform. All event data
// lives in schema.org/Event JSON-LD injected by Next.js, so every page needs a
// headless browser. No images are stored (imageUrl left blank, per Django parity).
const BASE_URL = 'https://www.yourtessera.com';
const DISCOVER_URL = `${BASE_URL}/discover/events-in-singapore`;
const DELAY_MS = 2000;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

type LdDoc = Record<string, unknown>;

const extractLdScripts = (html: string): LdDoc[] => {
  const $ = cheerio.load(html);
  const results: LdDoc[] = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      results.push(JSON.parse($(el).text()));
    } catch { /* skip invalid JSON */ }
  });
  return results;
};

const findByType = (ldList: LdDoc[], typename: string): LdDoc | null => {
  for (const doc of ldList) {
    if (doc['@type'] === typename) return doc;
    const graph = doc['@graph'];
    if (Array.isArray(graph)) {
      for (const node of graph as LdDoc[]) {
        if (node['@type'] === typename) return node;
      }
    }
  }
  return null;
};

const parseIso = (raw: string): Date | null => {
  if (!raw) return null;
  const d = new Date(raw);
  return isNaN(d.getTime()) ? null : d;
};

const toNumber = (v: unknown): number | null => {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v);
    return isNaN(n) ? null : n;
  }
  return null;
};

const formatPrice = (offersRaw: unknown): string => {
  if (!offersRaw) return '';
  const offers = Array.isArray(offersRaw) ? offersRaw : [offersRaw];
  const prices: number[] = [];
  let currency = 'SGD';
  for (const offer of offers) {
    if (!offer || typeof offer !== 'object') continue;
    const o = offer as Record<string, unknown>;
    if (o.priceCurrency) currency = String(o.priceCurrency);
    // AggregateOffer uses lowPrice; regular Offer uses price.
    const val = o.price != null ? toNumber(o.price) : toNumber(o.lowPrice);
    if (val != null && val > 0) prices.push(val);
  }
  if (!prices.length) return 'Free';
  const low = Math.min(...prices);
  const formatted = Number.isInteger(low) ? String(low) : low.toFixed(2);
  return `${currency} ${formatted}`;
};

const extractVenue = (location: unknown): ScrapedVenue | null => {
  if (!location || typeof location !== 'object') return null;
  const loc = location as Record<string, unknown>;
  if (loc['@type'] !== 'Place') return null;

  const name = String(loc.name ?? '').trim();
  const addr = (loc.address ?? {}) as Record<string, unknown>;
  const street = String(addr.streetAddress ?? '').trim();
  const city = String(addr.addressLocality ?? '').trim();
  const country = String(addr.addressCountry ?? '').trim();
  const postal = String(addr.postalCode ?? '').trim();
  const fullAddress = [street, postal].filter(Boolean).join(', ');
  if (!name && !fullAddress) return null;

  return { name, address: fullAddress, city, country, sourceUrl: BASE_URL };
};

const slugFromUrl = (url: string): string => {
  try {
    const parts = new URL(url).pathname.split('/').filter(Boolean);
    return parts[parts.length - 1] ?? '';
  } catch {
    return '';
  }
};

const collectEventUrls = (html: string): string[] => {
  const ldList = extractLdScripts(html);
  const itemList = findByType(ldList, 'ItemList');
  if (!itemList) {
    console.warn('tessera: no ItemList in discover page JSON-LD');
    return [];
  }
  const urls: string[] = [];
  const elements = (itemList.itemListElement ?? []) as Record<string, unknown>[];
  for (const listItem of elements) {
    const item = (listItem.item ?? {}) as Record<string, unknown>;
    // URL is either explicit or derived from @id by dropping the #fragment.
    const url = (item.url as string) || String(item['@id'] ?? '').split('#')[0];
    if (url && url.startsWith('http')) urls.push(url);
  }
  return urls;
};

const parseEventPage = (html: string, url: string): { event: ScrapedEvent | null; organizerUrl: string } => {
  const ldList = extractLdScripts(html);
  const ev = findByType(ldList, 'Event');
  if (!ev) {
    console.warn(`tessera: no Event JSON-LD at ${url}`);
    return { event: null, organizerUrl: '' };
  }

  const name = String(ev.name ?? '').trim();
  if (!name) return { event: null, organizerUrl: '' };

  const description = String(ev.description ?? '').trim();
  const startsAt = parseIso(String(ev.startDate ?? ''));
  const endsAt = parseIso(String(ev.endDate ?? ''));
  const price = formatPrice(ev.offers);
  const venue = extractVenue(ev.location);

  let orgData = ev.organizer;
  if (Array.isArray(orgData)) orgData = orgData[0];
  const org = (orgData ?? {}) as Record<string, unknown>;
  const organizerName = String(org.name ?? '').trim();
  const organizerUrl = String(org.url ?? '').trim();

  const event: ScrapedEvent = {
    name,
    description,
    startsAt,
    endsAt,
    url,
    imageUrl: '',
    registrationUrl: url,
    price,
    externalId: slugFromUrl(url),
    sourceUrl: DISCOVER_URL,
    organizer: organizerName,
    organizerUrl,
    venue,
  };
  return { event, organizerUrl };
};

const parseOrganizerPage = (html: string, sourceUrl: string): ScrapedOrganizer | null => {
  const ldList = extractLdScripts(html);
  const profile = findByType(ldList, 'ProfilePage');
  if (!profile) return null;

  const orgData = (profile.mainEntity ?? {}) as Record<string, unknown>;
  const name = String(orgData.name ?? '').trim();
  if (!name) return null;

  const description = String(orgData.description ?? '').trim();
  let website = '';
  let facebookUrl = '';
  let instagramUrl = '';

  const sameAs = (orgData.sameAs ?? []) as unknown[];
  for (const raw of sameAs) {
    const same = String(raw);
    if (!same.startsWith('http')) continue;
    let netloc = '';
    try {
      netloc = new URL(same).hostname.toLowerCase().replace(/^www\./, '');
    } catch {
      continue;
    }
    if (netloc.includes('facebook.com') || netloc.includes('fb.com')) {
      if (!facebookUrl) facebookUrl = same;
    } else if (netloc.includes('instagram.com')) {
      if (!instagramUrl) instagramUrl = same;
    } else if (!netloc.includes('yourtessera.com') && !website) {
      website = same;
    }
  }

  return {
    name,
    description,
    website,
    facebookUrl,
    instagramUrl,
    externalId: slugFromUrl(sourceUrl),
    sourceUrl,
  };
};

export class TesseraScraper extends BaseScraper {
  readonly source = 'tessera';

  private async collect(): Promise<{ events: ScrapedEvent[]; organizers: ScrapedOrganizer[] }> {
    const browser = await createStealthBrowser();
    const events: ScrapedEvent[] = [];
    // Keyed by organizer name — always create a row, even without a profile URL.
    const orgByName = new Map<string, ScrapedOrganizer>();
    // Organizer profile pages to fetch for enrichment: slug → full URL.
    const orgProfileBySlug = new Map<string, string>();

    try {
      const context = await browser.newContext({ viewport: null });
      const page = await context.newPage();

      const fetchHtml = async (url: string): Promise<string> => {
        try {
          await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
          await page.waitForTimeout(1500);
          return await page.content();
        } catch (err) {
          console.warn(`tessera: fetch failed ${url}:`, err instanceof Error ? err.message : String(err));
          return '';
        }
      };

      console.log('tessera: fetching discover page');
      const discoverHtml = await fetchHtml(DISCOVER_URL);
      if (!discoverHtml) {
        console.error('tessera: could not fetch discover page');
        return { events: [], organizers: [] };
      }

      const eventUrls = collectEventUrls(discoverHtml);
      console.log(`tessera: ${eventUrls.length} event URLs found`);

      for (const eventUrl of eventUrls) {
        console.log(`tessera: event ${eventUrl}`);
        const html = await fetchHtml(eventUrl);
        if (!html) continue;

        const { event, organizerUrl } = parseEventPage(html, eventUrl);
        if (event) {
          events.push(event);

          const orgName = event.organizer;
          if (orgName && !orgByName.has(orgName)) {
            // Build a minimal organizer row from whatever the event gives us.
            // Profile pages may upgrade this below.
            const extId = organizerUrl
              ? slugFromUrl(organizerUrl)
              : orgName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
            orgByName.set(orgName, {
              name: orgName,
              // Only store as website if it's not a Tessera internal URL.
              website: !organizerUrl || organizerUrl.includes('/o/') ? '' : organizerUrl,
              externalId: extId,
              sourceUrl: organizerUrl || DISCOVER_URL,
            });
          }

          if (organizerUrl && organizerUrl.includes('/o/')) {
            const slug = slugFromUrl(organizerUrl);
            if (!orgProfileBySlug.has(slug)) orgProfileBySlug.set(slug, organizerUrl);
          }
        }

        await sleep(DELAY_MS);
      }

      // Enrich organizers that have Tessera profile pages.
      for (const [, orgUrl] of orgProfileBySlug) {
        console.log(`tessera: organizer profile ${orgUrl}`);
        const html = await fetchHtml(orgUrl);
        if (!html) continue;
        const org = parseOrganizerPage(html, orgUrl);
        if (org) orgByName.set(org.name, org);
        await sleep(DELAY_MS);
      }

      await context.close();
    } finally {
      await browser.close();
    }

    const organizers = [...orgByName.values()];
    console.log(`tessera: collected ${events.length} events, ${organizers.length} organizers`);
    return { events, organizers };
  }

  async run(): Promise<RunResult> {
    const { events, organizers } = await this.collect();
    // Save organizers first so resolveOrganizer() can link the FK when
    // saveEvents() runs immediately after.
    const organizersResult = await saveOrganizers(this.source, organizers);
    const eventsResult = await saveEvents(this.source, events);
    return {
      ...eventsResult,
      organizers_created: organizersResult.created,
      organizers_updated: organizersResult.updated,
    };
  }
}
