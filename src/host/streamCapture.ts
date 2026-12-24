import * as fs from 'fs';
import * as path from 'path';

/**
 * Debug aid: writes each model request and the RAW bytes of its streamed response to a file, exactly
 * as they arrive (chunk boundaries and timings included), so a stream problem can be read instead of
 * guessed at. Off unless `jotflow.debug.captureStreams` is set. The files hold chat content and stay
 * on this machine; request HEADERS (the API key) are never written — only the URL and the body.
 */

const KEEP_FILES = 40;          // newest captures kept; older ones are deleted
const MAX_STRING = 2000;        // longer request strings are shortened (images, long prompts)

let dir: string | null = null;
let seq = 0;

/** Turns capture on (a folder to write to) or off (null). */
export function setStreamCaptureDir(d: string | null): void { dir = d; }

/** Shortens what would bloat the file without helping: base64 payloads and very long strings. */
export function shortenForCapture(v: unknown): unknown {
  if (typeof v === 'string') {
    const m = /^data:([^;,]+);base64,/.exec(v);
    if (m) return `<${m[1]} base64, ${v.length} chars>`;
    return v.length > MAX_STRING ? `${v.slice(0, MAX_STRING)}… <${v.length} chars in all>` : v;
  }
  if (Array.isArray(v)) return v.map(shortenForCapture);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, shortenForCapture(x)]));
  }
  return v;
}

export interface StreamCapture {
  /** Records the response status line. */
  status(code: number, contentType: string): void;
  /** Wraps the body reader so every chunk is written as it is read. */
  wrap(reader: ReadableStreamDefaultReader<Uint8Array>): ReadableStreamDefaultReader<Uint8Array>;
  /** Records a failure before/outside the stream. */
  fail(message: string): void;
}

/** Starts a capture file for one request, or returns null when capture is off (or the folder is unusable). */
export function openCapture(name: string, url: string, body: unknown): StreamCapture | null {
  if (!dir) return null;
  const t0 = Date.now();
  let file: string;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const old = fs.readdirSync(dir).filter((f) => f.startsWith('stream-')).sort();
    for (const f of old.slice(0, Math.max(0, old.length - KEEP_FILES + 1))) fs.rmSync(path.join(dir, f), { force: true });
    const stamp = new Date(t0).toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
    file = path.join(dir, `stream-${stamp}-${String(++seq).padStart(3, '0')}-${name.toLowerCase().replace(/[^a-z0-9]+/g, '')}.log`);
    let req: unknown = body;
    if (typeof body === 'string') { try { req = JSON.parse(body); } catch { req = body; } }
    fs.writeFileSync(file,
      `# Jotflow raw stream capture — contains chat content; local file, never sent anywhere.\n` +
      `# ${new Date(t0).toISOString()} POST ${url}\n` +
      `## request body (base64 and long strings shortened)\n${JSON.stringify(shortenForCapture(req), null, 1)}\n`);
  } catch {
    return null; // capture must never break a chat
  }
  const add = (text: string): void => { try { fs.appendFileSync(file, text); } catch { /* disk full / folder gone: drop it */ } };
  const at = (): string => `+${Date.now() - t0}ms`;
  return {
    status: (code, contentType) => add(`## response ${at()}: HTTP ${code} content-type=${contentType}\n## stream (each chunk exactly as received)\n`),
    fail: (message) => add(`## failed ${at()}: ${message}\n`),
    wrap: (reader) => {
      const decoder = new TextDecoder();
      let ended = false;
      const end = (how: string): void => { if (!ended) { ended = true; add(`\n## end ${at()}: ${how}\n`); } };
      const wrapped = {
        read: async () => {
          try {
            const r = await reader.read();
            if (r.done) end('stream closed by the server');
            else add(`\n--- chunk ${at()} (${r.value.byteLength} bytes)\n${decoder.decode(r.value, { stream: true })}`);
            return r;
          } catch (e) {
            end(`read error — ${e instanceof Error ? e.message : String(e)}`);
            throw e;
          }
        },
        cancel: async (reason?: unknown) => { end('reader cancelled (finished, stopped or aborted)'); return reader.cancel(reason); },
        releaseLock: () => reader.releaseLock(),
        get closed() { return reader.closed; },
      };
      return wrapped as unknown as ReadableStreamDefaultReader<Uint8Array>;
    },
  };
}
