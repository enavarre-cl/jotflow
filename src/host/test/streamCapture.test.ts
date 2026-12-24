import './vscodeStub'; // must come first: ../providers/request → ../http pulls in `vscode`
import { test } from 'node:test';
import assert from 'node:assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { setStreamCaptureDir, shortenForCapture, openCapture } from '../streamCapture';
import { OpenRouterProvider } from '../providers/openrouter';

/**
 * Raw stream capture (debug aid): off by default; when on, one file per request with the request
 * body and every response chunk exactly as received — and never the API key.
 */

test('shortenForCapture: base64 payloads and very long strings are shortened, structure kept', () => {
  const out = shortenForCapture({
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/webp;base64,' + 'A'.repeat(5000) } }, { type: 'text', text: 'hi' }] }],
    long: 'x'.repeat(3000), n: 3,
  }) as { messages: { content: { image_url?: { url: string }; text?: string }[] }[]; long: string; n: number };
  assert.match(out.messages[0].content[0].image_url!.url, /^<image\/webp base64, \d+ chars>$/);
  assert.equal(out.messages[0].content[1].text, 'hi');
  assert.ok(out.long.length < 2100 && out.long.endsWith('<3000 chars in all>'));
  assert.equal(out.n, 3);
});

test('off by default: no capture object, nothing written', () => {
  setStreamCaptureDir(null);
  assert.equal(openCapture('OpenRouter', 'https://x/y', '{}'), null);
});

test('captures the request and the raw stream of a real provider call, without the API key', async () => {
  // A backend that sends the WHOLE reply on the reasoning field — the case this was built to study.
  const sse = [
    'data: {"provider":"FakeUpstream","choices":[{"delta":{"reasoning":"Lote listo. "}}]}\n\n',
    'data: {"provider":"FakeUpstream","choices":[{"delta":{"reasoning":"¿Sigo?"}}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":4,"total_tokens":9}}\n\n',
    'data: [DONE]\n\n',
  ];
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    let i = 0;
    const tick = (): void => { if (i < sse.length) { res.write(sse[i++]); setTimeout(tick, 15); } else res.end(); };
    tick();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotflow-cap-'));
  setStreamCaptureDir(dir);
  try {
    const provider = new OpenRouterProvider(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'sk-SECRET-KEY', '');
    let reasoning = '';
    const res = await provider.chat('google/gemma', [{ role: 'user', content: 'dale' }], { thinking: true }, {
      onDelta: () => {}, onReasoning: (d) => { reasoning += d; }, signal: new AbortController().signal,
    });
    assert.deepEqual([res.answer, res.thinking, res.finishReason], ['', 'Lote listo. ¿Sigo?', 'stop']);
    assert.equal(reasoning, 'Lote listo. ¿Sigo?');
    assert.match(String(res.diag), /upstream=FakeUpstream fields: reasoning=18/);

    const files = fs.readdirSync(dir);
    assert.equal(files.length, 1);
    assert.match(files[0], /^stream-\d{8}T\d{6}-\d{3}-openrouter\.log$/);
    const text = fs.readFileSync(path.join(dir, files[0]), 'utf8');
    assert.ok(text.includes('"content": "dale"'), 'the request body is there');
    assert.ok(text.includes('HTTP 200 content-type=text/event-stream'));
    assert.ok(text.includes('{"delta":{"reasoning":"¿Sigo?"}}'), 'raw chunks, untouched');
    assert.ok(text.includes('data: [DONE]'));
    assert.match(text, /## end \+\d+ms: /);
    assert.ok(!text.includes('sk-SECRET-KEY'), 'the API key is never written');
  } finally {
    setStreamCaptureDir(null);
    fs.rmSync(dir, { recursive: true, force: true });
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('keeps only the newest captures', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotflow-cap-'));
  try {
    for (let i = 0; i < 45; i++) fs.writeFileSync(path.join(dir, `stream-20260101T0000${String(i).padStart(2, '0')}-001-x.log`), 'old');
    setStreamCaptureDir(dir);
    assert.ok(openCapture('X', 'http://h/p', '{"a":1}'));
    const left = fs.readdirSync(dir).sort();
    assert.equal(left.length, 40);
    assert.ok(!left.includes('stream-20260101T000000-001-x.log'), 'the oldest went first');
  } finally {
    setStreamCaptureDir(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
