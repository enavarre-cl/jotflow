import './vscodeStub'; // must come first: stubs `vscode` for inference.ts and its imports
import { test } from 'node:test';
import assert from 'node:assert';
import { runInference } from '../inference';
import type { InferenceDeps } from '../inference';
import { defaultDoc, ChatDoc } from '../chatDocument';
import type { Attachment, ChatMessage, ChatResult, StreamCallbacks, LLMProvider } from '../providers/types';
import type { ToolReturn } from '../toolImages';
import type { ToolHub } from '../tools';
import * as vscode from 'vscode';
import type { Webview } from 'vscode';

/**
 * Integration tests for the agentic turn (`runInference`): streaming, the tool loop, and the
 * failure/abort/cap branches. The provider is injected via the `buildProvider` seam, so a scripted
 * fake stands in for a real backend — no network, no vscode host. Covers what only `tsc` + manual F5
 * touched before: that a streamed answer accumulates, a tool call round-trips and is persisted, bad
 * tool args don't run the tool, the loop is bounded, and abort ≠ failure.
 */

const DEFAULTS = { provider: 'ollama' as const, temperature: 0.7, maxTokens: 2048 };
type Msg = Record<string, unknown>;
/** A scripted backend turn: drive the stream callbacks, then resolve a ChatResult. */
type ChatStep = (cb: StreamCallbacks) => ChatResult | Promise<ChatResult>;

function mkDoc(opts: { tools?: boolean } = {}): ChatDoc {
  const d = defaultDoc(DEFAULTS);
  d.model = 'm';
  if (opts.tools) d.params.tools = true;
  return d;
}

/** A provider whose `chat()` plays the next scripted step and records each call's wire/params. */
function fakeProvider(steps: ChatStep[]) {
  const calls: { model: string; messages: ChatMessage[] }[] = [];
  const provider: LLMProvider = {
    id: 'fake',
    async listModels() { return []; },
    async chat(model, messages, _params, cb) {
      calls.push({ model, messages: messages.map((m) => ({ ...m })) }); // snapshot the wire at call time
      return steps[Math.min(calls.length - 1, steps.length - 1)](cb);
    },
  };
  return { provider, calls };
}

interface DepsOpts {
  doc: ChatDoc;
  steps: ChatStep[];
  toolOut?: (name: string) => ToolReturn;
  modelVision?: Record<string, boolean>;
  abortRef?: { current: AbortController | undefined };
}
function makeDeps(opts: DepsOpts) {
  const messages: Msg[] = [];
  const wrote: ChatDoc[] = [];
  const stored: Attachment[] = []; // what the turn persisted to the (fake) .attach sidecar
  const toolCalls: { name: string; args: Record<string, unknown> }[] = [];
  const { provider, calls } = fakeProvider(opts.steps);
  const abortRef = opts.abortRef ?? { current: undefined as AbortController | undefined };
  const toolHub = {
    ensureStarted: async () => {},
    schemas: () => [{ name: 'fs_read', parameters: {} }],
    mcpErrors: () => [],
    call: async (name: string, args: Record<string, unknown>) => { toolCalls.push({ name, args }); return opts.toolOut ? opts.toolOut(name) : 'TOOL_OUT'; },
  };
  const deps: InferenceDeps = {
    webview: { postMessage: (m: Msg) => { messages.push(m); return Promise.resolve(true); } } as unknown as Webview,
    toolHub: toolHub as unknown as ToolHub,
    modelContexts: {},
    modelVision: opts.modelVision ?? {},
    storeAttachments: async (atts) => { stored.push(...atts); return atts.map((a, i) => ({ kind: a.kind, name: a.name, mime: a.mime, ref: `ref${stored.length - atts.length + i}` })); },
    resolveSystemPrompt: () => 'You are helpful.',
    ensureSummary: async () => '',
    resolveAttachment: (a) => a,
    getDoc: () => opts.doc,
    writeDoc: async (d) => { wrote.push(d); },
    sendHistory: () => {},
    abortRef,
    buildProvider: () => provider,
  };
  return { deps, messages, wrote, stored, toolCalls, providerCalls: calls, abortRef };
}

const of = (msgs: Msg[], type: string): Msg[] => msgs.filter((m) => m.type === type);
const user = (text: string): ChatMessage[] => [{ role: 'user', content: text }];

// ── Streaming ───────────────────────────────────────────────────────────────────────────────────
test('streams deltas and returns the accumulated answer + usage', async () => {
  const doc = mkDoc();
  const step: ChatStep = (cb) => {
    cb.onDelta('Hel'); cb.onDelta('lo');
    return { answer: 'Hello', thinking: '', usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 } };
  };
  const { deps, messages, providerCalls } = makeDeps({ doc, steps: [step] });

  const r = await runInference(doc, user('hi'), false, deps);

  assert.equal(r.answer, 'Hello');
  assert.equal(r.failed, false);
  assert.equal(r.usage?.totalTokens, 3);
  assert.equal(of(messages, 'streamStart').length, 1);
  assert.deepEqual(of(messages, 'streamDelta').map((m) => m.delta), ['Hel', 'lo']);
  assert.equal(of(messages, 'streamEnd').length, 1);
  // The wire carries the system prompt first and the user message last.
  const wire = providerCalls[0].messages;
  assert.equal(wire[0].role, 'system');
  assert.equal(wire[wire.length - 1].content, 'hi');
});

test('routes reasoning deltas to streamReasoning and returns thinking', async () => {
  const doc = mkDoc();
  const step: ChatStep = (cb) => { cb.onReasoning?.('pondering'); cb.onDelta('A'); return { answer: 'A', thinking: 'pondering' }; };
  const { deps, messages } = makeDeps({ doc, steps: [step] });

  const r = await runInference(doc, user('q'), false, deps);

  assert.equal(r.thinking, 'pondering');
  assert.equal(of(messages, 'streamReasoning')[0].delta, 'pondering');
});

// ── Agentic loop ──────────────────────────────────────────────────────────────────────────────
test('runs the tool loop: call → result fed back → final answer, persisted in order', async () => {
  const doc = mkDoc({ tools: true });
  const steps: ChatStep[] = [
    () => ({ answer: '', thinking: '', toolCalls: [{ id: 't1', name: 'fs_read', arguments: '{"path":"a.txt"}' }] }),
    (cb) => { cb.onDelta('Done'); return { answer: 'Done', thinking: '' }; },
  ];
  const { deps, messages, toolCalls, providerCalls, wrote } = makeDeps({ doc, steps, toolOut: () => 'file body' });

  const r = await runInference(doc, user('read a'), true, deps);

  assert.equal(r.answer, 'Done');
  assert.equal(r.usedTools, true);
  assert.equal(providerCalls.length, 2, 'looped exactly once');
  // The tool was executed with the parsed args.
  assert.equal(toolCalls.length, 1);
  assert.equal(toolCalls[0].name, 'fs_read');
  assert.deepEqual(toolCalls[0].args, { path: 'a.txt' });
  // The webview saw the live tool activity.
  assert.equal(of(messages, 'toolCall')[0].name, 'fs_read');
  assert.equal(of(messages, 'toolResult')[0].content, 'file body');
  // The exchange was persisted to the doc, in order, with the call id linked.
  assert.deepEqual(doc.messages.map((m) => m.role), ['assistant', 'tool']);
  assert.equal(doc.messages[1].toolCallId, 't1');
  assert.ok(wrote.length >= 1, 'an intermediate writeDoc happened in the loop');
  // The second backend call saw the tool result in its wire.
  assert.ok(providerCalls[1].messages.some((m) => m.role === 'tool' && m.content === 'file body'));
});

test('invalid tool-arg JSON is reported to the model, not executed', async () => {
  const doc = mkDoc({ tools: true });
  const steps: ChatStep[] = [
    () => ({ answer: '', thinking: '', toolCalls: [{ id: 't1', name: 'fs_read', arguments: '{not json' }] }),
    () => ({ answer: 'recovered', thinking: '' }),
  ];
  const { deps, messages, toolCalls } = makeDeps({ doc, steps });

  const r = await runInference(doc, user('x'), true, deps);

  assert.equal(toolCalls.length, 0, 'the tool must not run with bad arguments');
  assert.match(String(of(messages, 'toolResult')[0].content), /not valid JSON/i);
  assert.equal(r.answer, 'recovered');
});

test('the tool loop is bounded (a model that always asks for tools stops at the cap)', async () => {
  const doc = mkDoc({ tools: true });
  const alwaysTool: ChatStep = () => ({ answer: '', thinking: '', toolCalls: [{ id: 't', name: 'fs_read', arguments: '{}' }] });
  const { deps, providerCalls } = makeDeps({ doc, steps: [alwaysTool], toolOut: () => 'out' });

  await runInference(doc, user('loop'), true, deps);

  assert.equal(providerCalls.length, 8, 'stops at the default maxIterations, no runaway');
});

// ── Failure / abort ─────────────────────────────────────────────────────────────────────────────
test('a provider error posts an error and fails the turn', async () => {
  const doc = mkDoc();
  const { deps, messages } = makeDeps({ doc, steps: [() => { throw new Error('boom'); }] });

  const r = await runInference(doc, user('x'), false, deps);

  assert.equal(r.failed, true);
  assert.match(String(of(messages, 'error')[0].message), /boom/);
});

test('abort is not a failure: no error toast, no "no content" notice', async () => {
  const doc = mkDoc();
  const abortRef = { current: undefined as AbortController | undefined };
  const step: ChatStep = (cb) => { cb.onDelta('partial'); abortRef.current?.abort(); throw new Error('aborted'); };
  const { deps, messages } = makeDeps({ doc, steps: [step], abortRef });

  const r = await runInference(doc, user('x'), false, deps);

  assert.equal(r.failed, false, 'a user Stop is not a failure');
  assert.equal(of(messages, 'error').length, 0, 'no error toast on abort');
});

test('an empty completion (no answer/thinking/tools) surfaces the "no content" error', async () => {
  const doc = mkDoc();
  const { deps, messages } = makeDeps({ doc, steps: [() => ({ answer: '', thinking: '' })] });

  const r = await runInference(doc, user('x'), false, deps);

  assert.equal(r.answer, '');
  assert.equal(r.failed, false);
  assert.match(String(of(messages, 'error')[0].message), /no content/i);
});

// ── Stop keeps the partial response ─────────────────────────────────────────────────────────────
test('Stop keeps the text streamed so far as the answer (and the thinking)', async () => {
  const doc = mkDoc();
  const abortRef = { current: undefined as AbortController | undefined };
  const step: ChatStep = (cb) => {
    cb.onReasoning?.('thought'); cb.onDelta('partial '); cb.onDelta('answer');
    abortRef.current?.abort();
    throw new Error('aborted');
  };
  const { deps, messages } = makeDeps({ doc, steps: [step], abortRef });

  const r = await runInference(doc, user('x'), false, deps);

  assert.equal(r.answer, 'partial answer', 'the partial text is returned so the caller persists it');
  assert.equal(r.thinking, 'thought');
  assert.equal(r.failed, false);
  assert.equal(of(messages, 'error').length, 0);
});

test('Stop mid tool-loop keeps only the current call\'s partial text (no duplicate of the tool-call text)', async () => {
  const doc = mkDoc({ tools: true });
  const abortRef = { current: undefined as AbortController | undefined };
  const steps: ChatStep[] = [
    (cb) => { cb.onDelta('Let me look.'); return { answer: 'Let me look.', thinking: '', toolCalls: [{ id: 't1', name: 'fs_read', arguments: '{}' }] }; },
    (cb) => { cb.onDelta('The file says'); abortRef.current?.abort(); throw new Error('aborted'); },
  ];
  const { deps } = makeDeps({ doc, steps, abortRef });

  const r = await runInference(doc, user('read'), true, deps);

  assert.equal(r.answer, 'The file says');
  assert.equal(r.usedTools, true);
  // The completed tool exchange stays on the doc (its text lives there, not in the final answer).
  assert.deepEqual(doc.messages.map((m) => m.role), ['assistant', 'tool']);
  assert.equal(doc.messages[0].content, 'Let me look.');
});

// ── Loop guard ──────────────────────────────────────────────────────────────────────────────────
/** A backend that streams `good` and then loops `la la la…` until its signal fires (as readLines would). */
const loopingStep = (good: string, channel: 'answer' | 'thinking' | 'tool'): ChatStep => (cb) => {
  cb.onDelta(good);
  const emit = channel === 'answer' ? cb.onDelta : channel === 'thinking' ? cb.onReasoning! : cb.onToolDelta!;
  for (let i = 0; i < 1000 && !cb.signal.aborted; i++) emit('la ');
  if (cb.signal.aborted) throw new Error('aborted');
  return { answer: good + 'la '.repeat(1000), thinking: '', toolCalls: [{ id: 't', name: 'fs_read', arguments: '{}' }] };
};

test('a model stuck repeating itself is cut: the run is dropped, the text before it kept, no failure', async () => {
  const doc = mkDoc();
  const { deps, messages } = makeDeps({ doc, steps: [loopingStep('The capital is Paris.\n', 'answer')] });

  const r = await runInference(doc, user('capital?'), false, deps);

  assert.equal(r.answer, 'The capital is Paris.', 'kept the good part, dropped the loop');
  assert.equal(r.failed, false, 'a guard cut is not a failure: the partial answer gets persisted');
  assert.equal(r.thinking, '');
  assert.match(String(of(messages, 'error')[0].message), /repeating itself/);
  assert.equal(of(messages, 'streamEnd').length, 1);
  // Forwarding to the webview stopped at the cut instead of relaying the whole runaway stream.
  const streamed = of(messages, 'streamDelta').map((m) => String(m.delta)).join('');
  assert.ok(streamed.length < 2000, `only ${streamed.length} chars reached the webview`);
});

test('a loop in the thinking channel cuts the turn, trims the thinking and keeps the answer text', async () => {
  const doc = mkDoc();
  const step: ChatStep = (cb) => {
    cb.onReasoning?.('Let me think.\n');
    cb.onDelta('Partial answer');
    for (let i = 0; i < 1000 && !cb.signal.aborted; i++) cb.onReasoning?.('la ');
    throw new Error('aborted');
  };
  const { deps, messages } = makeDeps({ doc, steps: [step] });

  const r = await runInference(doc, user('x'), false, deps);

  assert.equal(r.thinking, 'Let me think.');
  assert.equal(r.answer, 'Partial answer');
  assert.match(String(of(messages, 'error')[0].message), /while thinking/);
});

test('a loop in tool-call arguments ends the turn without running the tool', async () => {
  const doc = mkDoc({ tools: true });
  const { deps, toolCalls, messages, providerCalls } = makeDeps({ doc, steps: [loopingStep('Reading…', 'tool')] });

  const r = await runInference(doc, user('x'), true, deps);

  assert.equal(toolCalls.length, 0, 'the runaway call is never executed');
  assert.equal(providerCalls.length, 1, 'no further iterations');
  assert.equal(r.answer, 'Reading…');
  assert.equal(r.usedTools, false);
  assert.match(String(of(messages, 'error')[0].message), /tool call/);
});

test('a guard cut with nothing salvageable posts the loop banner only (no "no content" error)', async () => {
  const doc = mkDoc();
  const { deps, messages } = makeDeps({ doc, steps: [loopingStep('', 'answer')] });

  const r = await runInference(doc, user('x'), false, deps);

  assert.equal(r.answer, '');
  assert.equal(of(messages, 'error').length, 1);
  assert.match(String(of(messages, 'error')[0].message), /repeating itself/);
});

test('the guard can be switched off (jotflow.stopOnRepetition = false)', async () => {
  const doc = mkDoc();
  const ws = vscode.workspace as unknown as { getConfiguration: (s: string) => { get: (k: string, d?: unknown) => unknown } };
  const orig = ws.getConfiguration;
  ws.getConfiguration = () => ({ get: (k, d) => (k === 'stopOnRepetition' ? false : d) });
  try {
    const step: ChatStep = (cb) => {
      for (let i = 0; i < 1000; i++) cb.onDelta('la ');
      assert.equal(cb.signal.aborted, false, 'the stream is never cut');
      return { answer: 'la '.repeat(1000), thinking: '' };
    };
    const { deps, messages } = makeDeps({ doc, steps: [step] });

    const r = await runInference(doc, user('x'), false, deps);

    assert.equal(r.answer.length, 3000);
    assert.equal(of(messages, 'error').length, 0);
  } finally {
    ws.getConfiguration = orig;
  }
});

// ── Images returned by tools ────────────────────────────────────────────────────────────────────
const IMG = { mime: 'image/webp', data: 'UklGRg==', name: 'cat.webp' };
const callsImage: ChatStep = () => ({ answer: '', thinking: '', toolCalls: [{ id: 'c1', name: 'fs_read', arguments: '{"path":"cat.webp"}' }] });
const describes: ChatStep = () => ({ answer: 'A cat.', thinking: '' });

test('an image returned by a tool reaches the model as an image and is persisted as an .attach ref', async () => {
  const doc = mkDoc({ tools: true });
  const { deps, stored, providerCalls } = makeDeps({ doc, steps: [callsImage, describes], toolOut: () => ({ text: 'Image: cat.webp', images: [IMG] }) });

  const r = await runInference(doc, user('what is in cat.webp?'), true, deps);

  assert.equal(r.answer, 'A cat.');
  // What the model saw on its second call: tool result (text only), then the image in a user message.
  const wire = providerCalls[1].messages;
  assert.deepEqual(wire.slice(-3).map((m) => m.role), ['assistant', 'tool', 'user']);
  assert.equal(wire[wire.length - 2].attachments, undefined);
  assert.deepEqual(wire[wire.length - 1].attachments, [{ kind: 'image', name: 'cat.webp', mime: 'image/webp', data: 'UklGRg==' }]);
  // What was saved: the blob once, and the tool message holding only its ref.
  assert.equal(stored.length, 1);
  const saved = doc.messages.find((m) => m.role === 'tool');
  assert.deepEqual(saved?.attachments, [{ kind: 'image', name: 'cat.webp', mime: 'image/webp', ref: 'ref0' }]);
});

test('a tool image from an earlier turn is delivered again when the history is replayed', async () => {
  const doc = mkDoc({ tools: true });
  const history: ChatMessage[] = [
    { role: 'user', content: 'what is in cat.webp?' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'fs_read', arguments: '{}' }] },
    { role: 'tool', content: 'Image: cat.webp', toolCallId: 'c1', toolName: 'fs_read', attachments: [{ kind: 'image', name: 'cat.webp', mime: 'image/webp', data: 'UklGRg==' }] },
    { role: 'assistant', content: 'A cat.' },
    { role: 'user', content: 'what colour?' },
  ];
  const { deps, providerCalls } = makeDeps({ doc, steps: [() => ({ answer: 'Grey.', thinking: '' })] });

  await runInference(doc, history, true, deps);

  const wire = providerCalls[0].messages;
  assert.deepEqual(wire.map((m) => m.role), ['system', 'user', 'assistant', 'tool', 'user', 'assistant', 'user']);
  assert.equal(wire[3].attachments, undefined);
  assert.equal(wire[4].attachments?.[0].name, 'cat.webp');
});

test('a model known to have no image input gets a note, and nothing is stored or sent as an image', async () => {
  const doc = mkDoc({ tools: true });
  const { deps, stored, providerCalls, messages } = makeDeps({
    doc, steps: [callsImage, () => ({ answer: 'I cannot see images.', thinking: '' })],
    toolOut: () => ({ text: 'Image: cat.webp', images: [IMG] }), modelVision: { m: false },
  });

  await runInference(doc, user('what is in cat.webp?'), true, deps);

  assert.equal(stored.length, 0);
  const wire = providerCalls[1].messages;
  assert.ok(wire.every((m) => !m.attachments));
  assert.match(wire[wire.length - 1].content, /NOT shown to you/);
  assert.match(String(of(messages, 'toolResult')[0].content), /NOT shown to you/); // the Tools panel says so too
  assert.equal(doc.messages.find((m) => m.role === 'tool')?.attachments, undefined);
});

// ── A reply that arrives whole on the reasoning channel ─────────────────────────────────────────
test('a reply that came only as reasoning becomes the answer (no empty bubble)', async () => {
  const doc = mkDoc();
  const { deps } = makeDeps({ doc, steps: [(cb) => { cb.onReasoning?.('Listo. ¿Sigo?'); return { answer: '', thinking: 'Listo. ¿Sigo?' }; }] });
  const r = await runInference(doc, user('dale'), false, deps);
  assert.equal(r.answer, 'Listo. ¿Sigo?');
  assert.equal(r.thinking, '');
});

test('reasoning stays reasoning when there is an answer, and on a tool-call step', async () => {
  const doc = mkDoc({ tools: true });
  const { deps } = makeDeps({
    doc,
    steps: [
      () => ({ answer: '', thinking: 'I should read the file.', toolCalls: [{ id: 'c1', name: 'fs_read', arguments: '{}' }] }),
      () => ({ answer: 'Done.', thinking: 'All good.' }),
    ],
  });
  const r = await runInference(doc, user('go'), true, deps);
  assert.deepEqual([r.answer, r.thinking], ['Done.', 'All good.']);
  const step = doc.messages.find((m) => m.toolCalls?.length);
  assert.deepEqual([step?.content, step?.thinking], ['', 'I should read the file.'], 'the tool step keeps its reasoning as reasoning');
});

test("a reply cut by the model's output limit says so", async () => {
  const doc = mkDoc();
  const { deps, messages } = makeDeps({ doc, steps: [() => ({ answer: 'Half an ans', thinking: '', finishReason: 'length' })] });
  await runInference(doc, user('hi'), false, deps);
  assert.match(String(of(messages, 'error')[0]?.message), /cut off/);
  const fine = makeDeps({ doc: mkDoc(), steps: [() => ({ answer: 'ok', thinking: '', finishReason: 'stop' })] });
  await runInference(fine.deps.getDoc()!, user('hi'), false, fine.deps);
  assert.equal(of(fine.messages, 'error').length, 0);
});

test('a tool call the backend sent as text is run instead of ending the turn as the reply', async () => {
  // Exactly what a capture showed: Gemma's own markup on the reasoning field, no tool_calls, finish=stop.
  const leaked = '<|tool_call>call:fs_read{path:<|"|>pics/104.webp<|"|>}<tool_call|>';
  const doc = mkDoc({ tools: true });
  const { deps, toolCalls, providerCalls: calls } = makeDeps({
    doc,
    steps: [
      (cb) => { cb.onReasoning?.(leaked); return { answer: '', thinking: leaked, finishReason: 'stop' }; },
      () => ({ answer: 'Listo.', thinking: '' }),
    ],
  });
  const r = await runInference(doc, user('dale'), true, deps);
  assert.deepEqual(toolCalls, [{ name: 'fs_read', args: { path: 'pics/104.webp' } }], 'the tool really ran');
  assert.equal(r.answer, 'Listo.');
  const step = doc.messages.find((m) => m.toolCalls?.length);
  assert.deepEqual([step?.content, step?.thinking, step?.toolCalls?.[0].name], ['', undefined, 'fs_read'], 'the markup is not kept as text');
  const sent = calls[1].messages;
  assert.deepEqual(sent.slice(-2).map((m) => m.role), ['assistant', 'tool'], 'the next request carries the call and its result');
  assert.equal(sent[sent.length - 1].toolCallId, sent[sent.length - 2].toolCalls?.[0].id);
});

test('markup for a tool that was not offered stays as text', async () => {
  const leaked = '<|tool_call>call:rm_rf{path:<|"|>/<|"|>}<tool_call|>';
  const doc = mkDoc({ tools: true });
  const { deps, toolCalls } = makeDeps({ doc, steps: [() => ({ answer: leaked, thinking: '' })] });
  const r = await runInference(doc, user('dale'), true, deps);
  assert.equal(toolCalls.length, 0);
  assert.equal(r.answer, leaked);
});
