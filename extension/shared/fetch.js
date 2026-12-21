/**
 * 经后台代理发请求。内容脚本受页面跨域与 CSP 限制，词典、发音这类请求交给后台去发。
 * 后台只允许白名单里的域名（见 background/index.js）。
 */

import { MSG, send } from './messages.js';
import { DICTIONARIES } from './dict/index.js';

export const PROXY_HOSTS = new Set(DICTIONARIES.flatMap((d) => d.hosts));

export function isProxyUrlAllowed(url) {
  try {
    const parsed = new URL(String(url));
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && PROXY_HOSTS.has(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * @param {string} url
 * @param {{ timeoutMs?: number, binary?: boolean, force?: boolean }} [options]
 * @returns {Promise<{ status: number, contentType: string, body: string | ArrayBuffer }>}
 */
export function proxyFetch(url, options = {}) {
  return send(MSG.PROXY_FETCH, {
    url,
    timeoutMs: options.timeoutMs ?? 8000,
    binary: Boolean(options.binary),
    force: Boolean(options.force),
  });
}

/** 取文本响应，HTTP 非 2xx 抛错。 */
export async function proxyFetchText(url, options = {}) {
  const res = await proxyFetch(url, options);
  if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
  return typeof res.body === 'string' ? res.body : new TextDecoder().decode(res.body);
}

/** 取二进制响应（发音音频）。 */
export async function proxyFetchBuffer(url, options = {}) {
  const res = await proxyFetch(url, { ...options, binary: true });
  if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
  return res.body instanceof ArrayBuffer ? res.body : new TextEncoder().encode(String(res.body)).buffer;
}
