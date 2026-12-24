/**
 * The `web_fetch` tool: downloads an http(s) URL for the model — HTML reduced to readable text, an
 * image handed back as an image. SSRF-hardened: every redirect hop's host is validated, on top of the
 * connect-time IP check in `safeWebFetch` (which closes the DNS-rebinding window).
 */
import * as dns from 'dns';
import { ipIsPrivate } from './net';
import { safeWebFetch } from './http';
import { ToolReturn, imageToolOutput, MAX_TOOL_IMAGE_BYTES } from './toolImages';

/** Rejects a host that resolves to an internal/private IP (anti-SSRF). Checks ALL its IPs. */
async function assertSafeHost(hostname: string): Promise<void> {
  let addrs: { address: string }[];
  try { addrs = await dns.promises.lookup(hostname, { all: true }); }
  catch { throw new Error('Could not resolve host.'); }
  for (const a of addrs) if (ipIsPrivate(a.address)) throw new Error('Internal/private host blocked (SSRF).');
}

/** Converts HTML to readable text (strips scripts/styles/tags and decodes basic entities). */
function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script[^>]*>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style[^>]*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|br|li|h[1-6]|tr|article|section)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&') // decode last so "&amp;lt;" → "&lt;" (literal), not "<" (double-unescape)
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim();
}

/** Runs `web_fetch`. `limit` caps the returned text (characters); `signal` is the turn's Stop. */
export async function runWebFetch(a: Record<string, unknown>, signal: AbortSignal | undefined, limit: number): Promise<ToolReturn> {
  let url = String(a?.url ?? '');
  if (!/^https?:\/\//i.test(url)) throw new Error('Only http/https URLs are allowed.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  // Wire the turn's Stop signal into this fetch so pressing Stop cancels it (not just the 20s timer).
  const onAbort = () => controller.abort();
  if (signal) { if (signal.aborted) controller.abort(); else signal.addEventListener('abort', onAbort); }
  try {
    // Follows redirects manually, validating the host at EACH hop (defense in depth on top of the
    // connect-time IP check in safeWebFetch, which closes the DNS-rebinding window).
    let res: Response | null = null;
    for (let hop = 0; hop < 6; hop++) {
      const u = new URL(url);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Only http/https URLs are allowed.');
      await assertSafeHost(u.hostname);
      res = await safeWebFetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Jotflow)', Accept: '*/*' },
        signal: controller.signal,
        redirect: 'manual',
      });
      const loc = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
      if (!loc) break;
      url = new URL(loc, url).toString(); // validates the next hop on the next iteration
    }
    if (!res) throw new Error('No response.');
    if (!res.ok) return `HTTP error ${res.status} ${res.statusText} fetching ${url}`;
    const ctype = res.headers.get('content-type') || '';
    if (/^image\//i.test(ctype)) {
      // A picture: hand it to the model as an image (decoding it as text would only yield garbage).
      const declared = Number(res.headers.get('content-length') || 0);
      if (declared > MAX_TOOL_IMAGE_BYTES) throw new Error(`Image too large to show to the model (${declared} bytes).`);
      let name = new URL(url).pathname.split('/').pop() || 'image';
      try { name = decodeURIComponent(name); } catch { /* malformed escape: keep the raw segment */ }
      return imageToolOutput(Buffer.from(await res.arrayBuffer()), name);
    }
    let text = await res.text();
    if (!a?.raw && /html/i.test(ctype)) text = htmlToText(text);
    if (text.length > limit) text = text.slice(0, limit) + `\n… (truncated, ${text.length} characters)`;
    return text || '(empty)';
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}
