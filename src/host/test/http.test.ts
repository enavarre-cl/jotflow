import './vscodeStub'; // must come first: ../http pulls in `vscode`
import { test } from 'node:test';
import assert from 'node:assert';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { pickTransport, httpFetch } from '../http';

/**
 * Inside VS Code the global `fetch` is a wrapper that can stall before it ever starts the request
 * (and then ignores the AbortSignal). These pin the two defences: the probe that detects it, and
 * `httpFetch` honouring its signal no matter what.
 */

const never = (() => new Promise<Response>(() => {})) as unknown as typeof globalThis.fetch;

test('pickTransport: a fetch that never settles is reported as stalled, within the probe time', async () => {
  const t0 = Date.now();
  assert.equal(await pickTransport(never, 80), 'stalled');
  assert.ok(Date.now() - t0 < 1000);
});

test('pickTransport: a refused connection counts as an answer', async () => {
  const refused = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof globalThis.fetch;
  assert.equal(await pickTransport(refused, 500), 'ok');
  assert.equal(await pickTransport(globalThis.fetch, 2000), 'ok', 'the real fetch is refused on 127.0.0.1:1 at once');
});

test('httpFetch: reaches a server, and rejects when its signal aborts even if the server never answers', async () => {
  const sockets = new Set<import('net').Socket>();
  const server = http.createServer((req, res) => {
    if (req.url === '/hang') return; // accept and never answer
    res.setHeader('Content-Type', 'application/json');
    res.end('{"ok":true}');
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const res = await httpFetch(`${base}/ok`);
    assert.deepEqual(await res.json(), { ok: true });

    const t0 = Date.now();
    await assert.rejects(httpFetch(`${base}/hang`, { signal: AbortSignal.timeout(150) }));
    assert.ok(Date.now() - t0 < 2000, 'aborted by its signal, not left hanging');
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
