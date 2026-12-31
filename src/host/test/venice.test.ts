import './vscodeStub'; // must come first: ../providers/request → ../http pulls in `vscode`
import { test } from 'node:test';
import assert from 'node:assert';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { VeniceProvider } from '../providers/venice';
import { OpenRouterProvider } from '../providers/openrouter';
import type { ChatResult, GenerationParams, LLMProvider } from '../providers/types';

/**
 * The Venice backend, and the OpenAI-format stream reader it shares with OpenRouter. The stream
 * fixtures follow what Venice's API really sends (checked against the live service).
 */

interface Seen { method?: string; url?: string; auth?: string; body?: Record<string, unknown> }
/** A local server standing in for the backend: records the request, answers with `reply`. */
async function withServer<T>(
  reply: (res: http.ServerResponse, req: Seen) => void,
  run: (baseUrl: string, seen: Seen) => Promise<T>,
): Promise<T> {
  const seen: Seen = {};
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      seen.method = req.method; seen.url = req.url; seen.auth = req.headers.authorization;
      seen.body = raw ? JSON.parse(raw) as Record<string, unknown> : undefined;
      reply(res, seen);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    return await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`, seen);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}
const sse = (chunks: unknown[]) => (res: http.ServerResponse): void => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  for (const c of chunks) res.write('data: ' + JSON.stringify(c) + '\n\n');
  res.end('data: [DONE]\n\n');
};
/** One Venice chunk: every delta carries all four keys, and `usage` is null until the last one. */
const chunk = (delta: Record<string, unknown>, finish: string | null = null, extra: Record<string, unknown> = {}): unknown => ({
  id: 'chatcmpl-1', object: 'chat.completion.chunk', model: 'google-gemma-4-31b-it', usage: null,
  choices: [{ index: 0, delta: { role: 'assistant', content: '', reasoning_content: null, tool_calls: null, ...delta }, finish_reason: finish }],
  ...extra,
});
async function chat(p: LLMProvider, params: GenerationParams = {}): Promise<{ res: ChatResult; answer: string; reasoning: string }> {
  let answer = ''; let reasoning = '';
  const res = await p.chat('google-gemma-4-31b-it', [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'hola' }], params, {
    onDelta: (d) => { answer += d; }, onReasoning: (d) => { reasoning += d; }, signal: new AbortController().signal,
  });
  return { res, answer, reasoning };
}

test('lists the text models with their context window and capabilities, skipping offline ones', async () => {
  const models = {
    data: [
      { id: 'google-gemma-4-31b-it', type: 'text', context_length: 256000, model_spec: { availableContextTokens: 256000, capabilities: { supportsVision: true, supportsFunctionCalling: true, supportsReasoning: true, supportsAudioInput: false } } },
      { id: 'llama-3.3-70b', type: 'text', model_spec: { availableContextTokens: 128000, capabilities: { supportsVision: false, supportsFunctionCalling: true, supportsReasoning: false } } },
      { id: 'gone-model', type: 'text', model_spec: { offline: true, capabilities: {} } },
      { id: 'some-image-model', type: 'image', model_spec: {} },
      { type: 'text' },
    ],
  };
  await withServer((res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(models)); }, async (url, seen) => {
    const list = await new VeniceProvider(url, 'vk-SECRET').listModels();
    assert.deepEqual(list, [
      { id: 'google-gemma-4-31b-it', contextLength: 256000, vision: true, files: true, audio: undefined, tools: true, reasoning: true },
      { id: 'llama-3.3-70b', contextLength: 128000, vision: false, files: true, audio: undefined, tools: true, reasoning: undefined },
    ]);
    assert.equal(seen.url, '/api/v1/models?type=text');
    assert.equal(seen.auth, 'Bearer vk-SECRET');
  });
});

test('a failed listing says so with the HTTP status', async () => {
  await withServer((res) => { res.writeHead(503, 'Service Unavailable'); res.end(); }, async (url) => {
    await assert.rejects(new VeniceProvider(url, 'k').listModels(), /Could not list models \(503/);
  });
});

test('the request: Venice names for the output limit and the reasoning switch, and no Venice system prompt', async () => {
  await withServer(sse([chunk({ content: 'ok' }, 'stop')]), async (url, seen) => {
    await chat(new VeniceProvider(url, 'vk-SECRET'), {
      temperature: 0.4, maxTokens: 900, topP: 0.9, topK: 40, minP: 0.05, repeatPenalty: 1.1, presencePenalty: 0.2,
      frequencyPenalty: 0.3, seed: 7, stop: ['FIN'], topA: 0.5, thinking: true,
      tools: [{ name: 'fs_read', description: 'Read a file', parameters: { type: 'object' } }],
    });
    const b = seen.body ?? {};
    assert.equal(seen.url, '/api/v1/chat/completions');
    assert.equal(seen.auth, 'Bearer vk-SECRET');
    assert.deepEqual(
      [b.model, b.stream, b.stream_options, b.temperature, b.top_p, b.top_k, b.min_p, b.repetition_penalty, b.presence_penalty, b.frequency_penalty, b.seed, b.stop],
      ['google-gemma-4-31b-it', true, { include_usage: true }, 0.4, 0.9, 40, 0.05, 1.1, 0.2, 0.3, 7, ['FIN']],
    );
    assert.equal(b.max_completion_tokens, 900);
    assert.ok(!('max_tokens' in b), 'max_tokens is deprecated on Venice');
    assert.ok(!('top_a' in b), 'Venice has no top_a (it ignores it)');
    assert.ok(!('provider' in b));
    assert.deepEqual(b.reasoning, { enabled: true });
    assert.deepEqual(b.venice_parameters, { include_venice_system_prompt: false });
    assert.deepEqual(b.tools, [{ type: 'function', function: { name: 'fs_read', description: 'Read a file', parameters: { type: 'object' } } }]);
    assert.equal(b.tool_choice, 'auto');
    assert.deepEqual(b.messages, [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'hola' }]);
  });
});

test('reasoning off is sent explicitly (left out, a reasoning model reasons by default)', async () => {
  await withServer(sse([chunk({ content: 'ok' }, 'stop')]), async (url, seen) => {
    await chat(new VeniceProvider(url, 'k'), { thinking: false });
    assert.deepEqual(seen.body?.reasoning, { enabled: false });
    await chat(new VeniceProvider(url, 'k'), {});
    assert.deepEqual(seen.body?.reasoning, { enabled: false });
    assert.ok(!('max_completion_tokens' in (seen.body ?? {})), 'no output limit unless one is set');
  });
});

test('reads reasoning_content, the answer, the usage and the cost Venice puts next to it', async () => {
  const chunks = [
    chunk({ reasoning_content: '17*23 = ' }),
    chunk({ reasoning_content: '391' }),
    chunk({ content: '39' }),
    chunk({ content: '1' }),
    chunk({}, 'stop'),
    chunk({}, null, { choices: [], usage: { prompt_tokens: 32, completion_tokens: 113, total_tokens: 145, completion_tokens_details: { reasoning_tokens: 107 } }, cost: { usd: 0.0000445, diem: 0 } }),
  ];
  await withServer(sse(chunks), async (url) => {
    const { res, answer, reasoning } = await chat(new VeniceProvider(url, 'k'), { thinking: true });
    assert.deepEqual([res.answer, res.thinking, res.finishReason], ['391', '17*23 = 391', 'stop']);
    assert.deepEqual([answer, reasoning], ['391', '17*23 = 391'], 'both are streamed as they arrive');
    assert.deepEqual(res.usage, { promptTokens: 32, completionTokens: 113, totalTokens: 145, cost: 0.0000445 });
    assert.equal(res.diag, 'fields: content=3 reasoning_content=11');
    assert.equal(res.toolCalls, undefined);
  });
});

test('assembles a tool call that arrives in fragments', async () => {
  const chunks = [
    chunk({ reasoning_content: 'I should read it.' }),
    chunk({ tool_calls: [{ index: 0, id: 'chatcmpl-tool-92', type: 'function', function: { name: 'fs_read', arguments: '' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '{"path": "no' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: 'tes.txt"}' } }] }),
    chunk({}, 'tool_calls'),
  ];
  await withServer(sse(chunks), async (url) => {
    const { res } = await chat(new VeniceProvider(url, 'k'), { thinking: true });
    assert.deepEqual(res.toolCalls, [{ id: 'chatcmpl-tool-92', name: 'fs_read', arguments: '{"path": "notes.txt"}' }]);
    assert.deepEqual([res.answer, res.thinking, res.finishReason], ['', 'I should read it.', 'tool_calls']);
  });
});

test('errors: the message Venice sends, a hint for 402, and an error inside the stream', async () => {
  const json = (status: number, body: unknown) => (res: http.ServerResponse): void => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  await withServer(json(404, { error: 'Specified model not found: nope.', venice_request_id: 'r1' }), async (url) => {
    await assert.rejects(chat(new VeniceProvider(url, 'k')), /Venice \(404\): Specified model not found: nope\./);
  });
  // Venice answers 402 — not 401 — when the key is missing or wrong…
  await withServer(json(402, { x402Version: 2, error: 'Authentication required', accepts: [] }), async (url) => {
    await assert.rejects(chat(new VeniceProvider(url, '')), /Venice \(402\): Authentication required[\s\S]*did not accept the API key/);
  });
  // …and when there is no balance.
  await withServer(json(402, { error: 'Insufficient USD or Diem balance to complete request' }), async (url) => {
    await assert.rejects(chat(new VeniceProvider(url, 'k')), /Venice \(402\): Insufficient[\s\S]*no balance left/);
  });
  await withServer(sse([chunk({ content: 'par' }), { error: 'Upstream inference failed', venice_request_id: 'r2' }]), async (url) => {
    await assert.rejects(chat(new VeniceProvider(url, 'k')), /Venice \(stream\): Upstream inference failed/);
  });
});

test('OpenRouter still sends its own fields and reads its own stream shape (shared reader)', async () => {
  const chunks = [
    { provider: 'Modal', choices: [{ delta: { reasoning: 'Pienso. ', reasoning_details: [{ type: 'reasoning.text', text: 'Pienso. ' }] } }] },
    { provider: 'Modal', choices: [{ delta: { content: 'Hola' } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9, cost: 0.00012 } },
  ];
  await withServer(sse(chunks), async (url, seen) => {
    const { res } = await chat(new OpenRouterProvider(url, 'sk-or', 'throughput'), { maxTokens: 500, topA: 0.5, thinking: true, repeatPenalty: 1.1 });
    const b = seen.body ?? {};
    assert.deepEqual([b.max_tokens, b.top_a, b.reasoning, b.provider, b.repetition_penalty], [500, 0.5, { enabled: true }, { sort: 'throughput' }, 1.1]);
    assert.ok(!('max_completion_tokens' in b) && !('venice_parameters' in b));
    assert.deepEqual([res.answer, res.thinking, res.finishReason], ['Hola', 'Pienso. ', 'stop']);
    assert.deepEqual(res.usage, { promptTokens: 5, completionTokens: 4, totalTokens: 9, cost: 0.00012 });
    assert.equal(res.diag, 'upstream=Modal fields: content=4 reasoning=8');
    await chat(new OpenRouterProvider(url, 'sk-or', ''), { thinking: false });
    assert.ok(!('reasoning' in (seen.body ?? {})) && !('provider' in (seen.body ?? {})), 'unchanged: nothing is sent when reasoning is off');
  });
  // An error object inside the stream keeps its OpenRouter details.
  await withServer(sse([{ error: { message: 'Provider returned error', code: '502', metadata: { raw: 'tools not supported', provider_name: 'Modal' } } }]), async (url) => {
    await assert.rejects(chat(new OpenRouterProvider(url, 'sk-or', '')), /OpenRouter \(stream\): Provider returned error — tools not supported \(provider: Modal\) \[502\]/);
  });
});
