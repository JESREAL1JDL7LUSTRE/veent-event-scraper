import { chromium } from 'patchright';
import type { Browser, BrowserContext } from 'patchright';
import { anonymizeProxy } from 'proxy-chain';

const PROXY_HOST = process.env.DATAIMPULSE_HOST ?? 'gw.dataimpulse.com';
const PROXY_PORT = process.env.DATAIMPULSE_PORT ?? '823';
const PROXY_USER = process.env.DATAIMPULSE_USER ?? '';
const PROXY_PASS = process.env.DATAIMPULSE_PASS ?? '';

let _anonymizedProxy: string | undefined;

const getProxyUrl = async (): Promise<string | undefined> => {
  if (!PROXY_USER) return undefined;
  if (!_anonymizedProxy) {
    const upstream = `http://${PROXY_USER}:${PROXY_PASS}@${PROXY_HOST}:${PROXY_PORT}`;
    _anonymizedProxy = await anonymizeProxy(upstream);
    console.log(`[patchright] Local proxy bridge: ${_anonymizedProxy} → DataImpulse`);
  }
  return _anonymizedProxy;
};

export const createPatchrightBrowser = async (headless = true): Promise<Browser> => {
  const proxyUrl = await getProxyUrl();
  if (!proxyUrl) console.warn('[patchright] No DataImpulse proxy — Cloudflare bypass may be unreliable');
  return chromium.launch({
    headless,
    ...(proxyUrl ? { proxy: { server: proxyUrl } } : {}),
  });
};

export const createPatchrightContext = async (browser: Browser): Promise<BrowserContext> => {
  const proxyUrl = await getProxyUrl();
  return browser.newContext({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
    locale: 'en-PH',
    timezoneId: 'Asia/Manila',
    viewport: { width: 1280, height: 800 },
    ...(proxyUrl ? { proxy: { server: proxyUrl } } : {}),
  });
};
