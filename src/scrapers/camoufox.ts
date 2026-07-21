import { Camoufox } from 'camoufox-js';
import type { Browser } from 'playwright-core';
import { anonymizeProxy } from 'proxy-chain';

const PROXY_HOST = process.env.DATAIMPULSE_HOST ?? 'gw.dataimpulse.com';
const PROXY_PORT = process.env.DATAIMPULSE_PORT ?? '823';
const PROXY_USER = process.env.DATAIMPULSE_USER ?? '';
const PROXY_PASS = process.env.DATAIMPULSE_PASS ?? '';

// Lazily-created anonymized local proxy URL (no credentials needed by Firefox).
// proxy-chain bridges localhost → DataImpulse with embedded credentials.
let _anonymizedProxy: string | undefined;

const getProxyUrl = async (): Promise<string | undefined> => {
  if (!PROXY_USER) return undefined;
  if (!_anonymizedProxy) {
    const upstream = `http://${PROXY_USER}:${PROXY_PASS}@${PROXY_HOST}:${PROXY_PORT}`;
    _anonymizedProxy = await anonymizeProxy(upstream);
    console.log(`[camoufox] Local proxy bridge: ${_anonymizedProxy} → DataImpulse`);
  }
  return _anonymizedProxy;
};

export const createStealthBrowser = async (headless = true): Promise<Browser> => {
  const proxyUrl = await getProxyUrl();
  if (!proxyUrl) console.warn('[camoufox] No DataImpulse proxy — Cloudflare bypass may be unreliable');

  return Camoufox({
    headless,
    humanize: true,
    locale: ['en-PH', 'en-US'],
    os: 'windows',
    ...(proxyUrl ? { proxy: proxyUrl } : {}),
  }) as Promise<Browser>;
};
