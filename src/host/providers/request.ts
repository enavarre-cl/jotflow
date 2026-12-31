import { httpFetch } from '../http';
import { formatHttpError } from './httpError';
import { openCapture } from '../streamCapture';

/** Time to wait for response HEADERS before giving up. The streamed body afterwards is unbounded. */
const HEADERS_TIMEOUT_MS = 60_000;

/**
 * Fetch that fails if the server doesn't send response headers within `timeoutMs`. Honours the
 * caller's `init.signal` (Stop) too. The timer is cleared once headers arrive, so a long streamed
 * body is never cut by it — only a backend that accepts the connection and then goes silent.
 */
async function fetchWithHeadersTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const ctl = new AbortController();
  const userSignal = init.signal ?? undefined;
  const onUserAbort = (): void => ctl.abort((userSignal as AbortSignal | undefined)?.reason);
  if (userSignal) {
    if (userSignal.aborted) ctl.abort((userSignal as AbortSignal).reason);
    else userSignal.addEventListener('abort', onUserAbort, { once: true });
  }
  const timer = setTimeout(() => ctl.abort(new Error('No response from the server (timed out).')), timeoutMs);
  try {
    // ctl.signal stays linked to the user signal, so a later Stop still aborts the streamed body.
    return await httpFetch(url, { ...init, signal: ctl.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * POSTs a streaming chat request and returns the response body reader, throwing a formatted error on
 * a non-OK or body-less response. Shared by every provider so the request/error shell lives in one
 * place. `name` labels the backend in errors; `hint` appends extra context (e.g. Ollama crash hints).
 */
export async function postStream(
  url: string,
  init: RequestInit,
  name: string,
  hint?: (detail: string) => string,
): Promise<ReadableStreamDefaultReader<Uint8Array>> {
  const capture = openCapture(name, url, init.body); // debug aid, off by default (streamCapture.ts)
  let res: Response;
  try {
    res = await fetchWithHeadersTimeout(url, init, HEADERS_TIMEOUT_MS);
  } catch (e) {
    capture?.fail(e instanceof Error ? e.message : String(e));
    throw e;
  }
  capture?.status(res.status, res.headers.get('content-type') ?? '?');
  if (!res.ok || !res.body) {
    const detail = await res.text().catch(() => '');
    capture?.fail(detail.slice(0, 4000));
    throw new Error(formatHttpError(name, res.status, res.statusText, detail) + (hint ? hint(detail) : ''));
  }
  const reader = res.body.getReader();
  return capture ? capture.wrap(reader) : reader;
}

/** Image generation answers only when the picture is done: allow it far longer than a chat's headers. */
const JSON_TIMEOUT_MS = 300_000;

/**
 * POSTs JSON and returns the parsed JSON reply, with the same error formatting as `postStream`.
 * For the non-streaming endpoints (image generation).
 */
export async function postJson<T>(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal: AbortSignal,
  name: string,
  hint?: (detail: string) => string,
): Promise<T> {
  return (await postJsonReply<T>(url, headers, body, signal, name, hint)).json;
}

/** `postJson` that also hands back the response headers (some backends report outcomes there). */
export async function postJsonReply<T>(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal: AbortSignal,
  name: string,
  hint?: (detail: string) => string,
): Promise<{ json: T; headers: Headers }> {
  const res = await fetchWithHeadersTimeout(url, { method: 'POST', headers, body: JSON.stringify(body), signal }, JSON_TIMEOUT_MS);
  const text = await res.text().catch(() => '');
  if (!res.ok) throw new Error(formatHttpError(name, res.status, res.statusText, text) + (hint ? hint(text) : ''));
  try {
    return { json: JSON.parse(text) as T, headers: res.headers };
  } catch {
    throw new Error(`${name}: the reply was not valid JSON.`);
  }
}
