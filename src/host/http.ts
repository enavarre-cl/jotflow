import * as vscode from 'vscode';
import * as dns from 'dns';
import * as tls from 'tls';
import type { Dispatcher } from 'undici';
import { safeLookupResult, ResolvedAddr } from './net';
import { log } from './log';

type FetchInput = Parameters<typeof globalThis.fetch>[0];
type FetchInit = Parameters<typeof globalThis.fetch>[1];

// `fetch` that respects the configured proxy and cannot hang.
//
// Inside VS Code the global `fetch` is not Node's: the extension host replaces it with a wrapper that,
// BEFORE every request (even to localhost), asks the main process to resolve the proxy and to load
// the system certificates. If the main process does not answer (seen on a VS Code left open for
// days), that wrapper never starts the request and never looks at the AbortSignal, so every request
// hangs for good — no error, no timeout. Two defences:
//  1. `pickTransport` probes the wrapper once; if it does not settle, requests go through Jotflow's
//     own client (bundled undici, with the system certificates) instead.
//  2. `httpFetch` rejects when the caller's signal aborts, whatever the transport is doing.
let _fetch: typeof globalThis.fetch = globalThis.fetch;
let proxied = false;                        // an explicit proxy is configured (undici ProxyAgent)
let transport: Promise<void> | null = null; // the probe; requests wait for it (at most PROBE_MS, once)

const PROBE_MS = 2500;
// Nothing listens on TCP port 1: a healthy fetch is refused within milliseconds, never leaves the
// machine, and still goes through the wrapper's proxy + certificate steps (the ones that can stall).
const PROBE_URL = 'http://127.0.0.1:1/';

/** Resolves the proxy from `http.proxy` (VS Code) or standard environment variables. */
function resolveProxy(): string {
  const cfg = vscode.workspace.getConfiguration('http').get<string>('proxy') || '';
  return (
    cfg ||
    process.env.HTTPS_PROXY || process.env.https_proxy ||
    process.env.HTTP_PROXY || process.env.http_proxy ||
    ''
  );
}

/**
 * Pure: does `fetchImpl` answer at all? 'ok' if the probe settles (a refusal counts — it means the
 * request was attempted), 'stalled' if nothing comes back within `ms`.
 */
export async function pickTransport(fetchImpl: typeof globalThis.fetch, ms = PROBE_MS, url = PROBE_URL): Promise<'ok' | 'stalled'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<'stalled'>((res) => { timer = setTimeout(() => res('stalled'), ms); });
  const settled = (async (): Promise<'ok'> => {
    try { await fetchImpl(url, { signal: AbortSignal.timeout(ms) }); } catch { /* refused / aborted: it answered */ }
    return 'ok';
  })();
  try { return await Promise.race([settled, stalled]); } finally { clearTimeout(timer); }
}

/** Jotflow's own client: bundled undici, trusting Node's roots plus the system store where Node exposes it. */
function ownFetch(): typeof globalThis.fetch {
  const { fetch: undiciFetch, Agent } = require('undici');
  const getSystem = (tls as unknown as { getCACertificates?: (t: string) => string[] }).getCACertificates;
  let ca: string[] | undefined;
  try { if (getSystem) ca = [...tls.rootCertificates, ...getSystem('system')]; } catch { ca = undefined; }
  const agent = new Agent(ca ? { connect: { ca } } : {});
  return ((input: FetchInput, init?: FetchInit) => undiciFetch(input, { ...(init || {}), dispatcher: agent })) as typeof globalThis.fetch;
}

/** Configures the transport once on activation. Idempotent; re-callable if the config changes. */
export function initProxy(): void {
  const proxy = resolveProxy();
  proxied = false;
  _fetch = globalThis.fetch;
  if (proxy) {
    try {
      const { fetch: undiciFetch, ProxyAgent } = require('undici');
      const strictSSL = vscode.workspace.getConfiguration('http').get<boolean>('proxyStrictSSL', true);
      const agent = new ProxyAgent(strictSSL ? proxy : { uri: proxy, requestTls: { rejectUnauthorized: false } });
      _fetch = ((input: FetchInput, init?: FetchInit) =>
        undiciFetch(input, { ...(init || {}), dispatcher: agent })) as typeof globalThis.fetch;
      proxied = true;
      transport = Promise.resolve();
      return;
    } catch { /* undici unavailable or invalid proxy: fall through to the global fetch */ }
  }
  // No proxy: VS Code's fetch — unless it does not answer.
  transport = pickTransport(globalThis.fetch).then((state) => {
    if (state === 'ok' || proxied) return;
    try {
      _fetch = ownFetch();
      log(`http: VS Code's fetch did not answer within ${PROBE_MS} ms — using Jotflow's own HTTP client. Restarting VS Code should clear this.`);
    } catch (e) {
      log(`http: VS Code's fetch did not answer and the fallback client is unavailable — ${e instanceof Error ? e.message : String(e)}`);
    }
  });
}

/** Rejects as soon as `signal` aborts, even if `p` never settles. */
function settleWithSignal<T>(p: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return p;
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason ?? new Error('Request aborted'));
    if (signal.aborted) { onAbort(); return; }
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** `fetch` with proxy support that honours its signal. Use instead of the global `fetch`. */
export const httpFetch: typeof globalThis.fetch = async (input: FetchInput, init?: FetchInit) => {
  if (transport) await transport;
  return settleWithSignal(_fetch(input, init), init?.signal);
};

// ── SSRF-safe fetch (web_fetch) ───────────────────────────────────────────────────────────────
// An undici Agent whose DNS lookup validates the resolved IP AT CONNECT time and connects to that
// exact IP. This closes the DNS-rebinding (TOCTOU) window a separate pre-flight check leaves open:
// the address that is validated is the address that is connected to (no second, attacker-swappable
// resolution). Private/internal/metadata IPs are refused.
let _ssrfAgent: Dispatcher | null = null;
let _ssrfTried = false;
function ssrfSafeDispatcher(): Dispatcher | null {
  if (_ssrfTried) return _ssrfAgent;
  _ssrfTried = true;
  try {
    const { Agent } = require('undici');
    _ssrfAgent = new Agent({
      connect: {
        lookup(hostname: string, options: dns.LookupOptions, cb: (err: Error | null, address?: string | ResolvedAddr[], family?: number) => void) {
          dns.lookup(hostname, { ...(options || {}), all: true }, (err, addresses: dns.LookupAddress[]) => {
            if (err) return cb(err);
            const list: ResolvedAddr[] = Array.isArray(addresses) ? addresses : [addresses];
            const result = safeLookupResult(list, options?.all);
            if (!result) return cb(new Error('Internal/private host blocked (SSRF).'));
            // Array when Node asked for `all` (autoSelectFamily); a single address otherwise —
            // returning a bare string under `all:true` throws ERR_INVALID_IP_ADDRESS.
            if (Array.isArray(result)) return cb(null, result);
            cb(null, result.address, result.family);
          });
        },
      },
    });
  } catch {
    _ssrfAgent = null; // undici unavailable: fall back (the per-hop host check still applies)
  }
  return _ssrfAgent;
}

/**
 * Fetch for `web_fetch`: SSRF-hardened. With no proxy, routes through an undici dispatcher that
 * validates the resolved IP at connect time (anti DNS-rebinding). With a proxy, the proxy resolves
 * DNS (rebinding to the target IP doesn't apply), so the proxied fetch is used as-is.
 */
export function safeWebFetch(input: FetchInput, init?: FetchInit): Promise<Response> {
  if (proxied) return _fetch(input, init); // a proxy is configured
  const dispatcher = ssrfSafeDispatcher();
  if (!dispatcher) return _fetch(input, init);
  try {
    const { fetch: undiciFetch } = require('undici');
    return undiciFetch(input, { ...(init || {}), dispatcher });
  } catch {
    return _fetch(input, init);
  }
}
