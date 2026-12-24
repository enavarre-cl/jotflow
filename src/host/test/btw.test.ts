import './vscodeStub'; // must come first: stubs `vscode` for btw.ts and its imports
import { test } from 'node:test';
import assert from 'node:assert';
import { buildBtwWire, btwPrompt, makeBtw } from '../btw';
import type { BtwDeps } from '../btw';
import { parseBtw } from '../../shared/slashCommand';
import { defaultDoc, ChatDoc } from '../chatDocument';
import type { ChatMessage, ChatResult, GenerationParams, StreamCallbacks, LLMProvider } from '../providers/types';
import type { Webview } from 'vscode';

/**
 * `/btw` side questions: the composer parser, the wire build (context selection, tool flattening,
 * role merging) and the runner (streams to its own message types, sends no tools, persists nothing,
 * and a dismissed question is not an error).
 */

const DEFAULTS = { provider: 'ollama' as const, temperature: 0.7, maxTokens: 2048 };
type Msg = Record<string, unknown>;
type ChatStep = (cb: StreamCallbacks) => ChatResult | Promise<ChatResult>;

function mkDoc(messages: ChatMessage[] = []): ChatDoc {
  const d = defaultDoc(DEFAULTS);
  d.model = 'm';
  d.messages = messages;
  return d;
}
const wireOf = (doc: ChatDoc, q = 'why?', modelCtx?: number): ChatMessage[] =>
  buildBtwWire(doc, q, { sysPrompt: 'SYS', modelCtx, resolveAttachment: (a) => a });

function makeDeps(doc: ChatDoc | null, step: ChatStep) {
  const messages: Msg[] = [];
  const calls: { messages: ChatMessage[]; params: GenerationParams }[] = [];
  const provider: LLMProvider = {
    id: 'fake',
    async listModels() { return []; },
    async chat(_model, wire, params, cb) { calls.push({ messages: wire, params }); return step(cb); },
  };
  const deps: BtwDeps = {
    webview: { postMessage: (m: Msg) => { messages.push(m); return Promise.resolve(true); } } as unknown as Webview,
    getDoc: () => doc,
    modelContexts: () => ({}),
    resolveSystemPrompt: () => 'SYS',
    resolveAttachment: (a) => a,
    buildProvider: () => provider,
  };
  return { deps, messages, calls };
}
const of = (msgs: Msg[], type: string): Msg[] => msgs.filter((m) => m.type === type);

// ── Composer parser ─────────────────────────────────────────────────────────────────────────────
test('parseBtw: recognises the command, its question, and ordinary text', () => {
  assert.equal(parseBtw('/btw what is a monad?'), 'what is a monad?');
  assert.equal(parseBtw('  /BTW   two\nlines  '), 'two\nlines');
  assert.equal(parseBtw('/btw'), '');           // bare command → empty question (the composer shows usage)
  assert.equal(parseBtw('/btwx hello'), null);  // not the command
  assert.equal(parseBtw('hello /btw there'), null);
  assert.equal(parseBtw('/path/to/file'), null);
});

// ── Wire build ──────────────────────────────────────────────────────────────────────────────────
test('the wire is system prompt + history + the wrapped question last', () => {
  const wire = wireOf(mkDoc([{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }]), 'why?');
  assert.deepEqual(wire.map((m) => m.role), ['system', 'user', 'assistant', 'user']);
  assert.equal(wire[0].content, 'SYS');
  assert.equal(wire[3].content, btwPrompt('why?'));
  assert.ok(wire[3].content.endsWith('Question: why?'));
});

test('a question asked mid-turn merges into the user message still being answered', () => {
  const wire = wireOf(mkDoc([{ role: 'user', content: 'do the big task' }]), 'eta?');
  assert.deepEqual(wire.map((m) => m.role), ['system', 'user']); // never two user messages in a row
  assert.ok(wire[1].content.startsWith('do the big task\n\n'));
  assert.ok(wire[1].content.endsWith('Question: eta?'));
});

test('tool exchanges are flattened to text (no tool role, no toolCalls on the wire)', () => {
  const wire = wireOf(mkDoc([
    { role: 'user', content: 'read it' },
    { role: 'assistant', content: 'reading', toolCalls: [{ id: 'c1', name: 'fs_read', arguments: '{"path":"a.txt"}' }] },
    { role: 'tool', content: 'FILE BODY', toolCallId: 'c1', toolName: 'fs_read' },
  ]));
  assert.ok(wire.every((m) => m.role !== 'tool' && !m.toolCalls && !m.toolCallId));
  assert.deepEqual(wire.map((m) => m.role), ['system', 'user', 'assistant', 'user']);
  assert.equal(wire[2].content, 'reading\n\n[Tool call: fs_read({"path":"a.txt"})]');
  assert.ok(wire[3].content.startsWith('[Tool result: fs_read]\nFILE BODY\n\n')); // result + the question
});

test('an image a tool returned travels with its flattened result (or a note, without image input)', () => {
  const doc = mkDoc([
    { role: 'user', content: 'look' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'fs_read', arguments: '{}' }] },
    { role: 'tool', content: 'Image: cat.webp', toolCallId: 'c1', toolName: 'fs_read', attachments: [{ kind: 'image', name: 'cat.webp', mime: 'image/webp', data: 'UklGRg==' }] },
    { role: 'assistant', content: 'A cat.' },
  ]);
  const seen = wireOf(doc);
  const flat = seen.find((m) => m.content.startsWith('[Tool result: fs_read]'));
  assert.equal(flat?.role, 'user');
  assert.equal(flat?.attachments?.[0].name, 'cat.webp');

  const blind = buildBtwWire(doc, 'why?', { sysPrompt: 'SYS', resolveAttachment: (a) => a, canSee: false });
  assert.ok(blind.every((m) => !m.attachments));
  assert.ok(blind.some((m) => /NOT shown to you/.test(m.content)));
});

test('an existing summary replaces the messages it covers (auto-summary on)', () => {
  const doc = mkDoc([
    { role: 'user', content: 'old q' }, { role: 'assistant', content: 'old a' },
    { role: 'user', content: 'new q' }, { role: 'assistant', content: 'new a' },
  ]);
  doc.params.autoSummary = true;
  doc.summary = { text: 'SUMMARY', upTo: 2 };
  const wire = wireOf(doc);
  assert.ok(wire[1].role === 'system' && wire[1].content.includes('SUMMARY'));
  assert.ok(!wire.some((m) => m.content.includes('old q')));
  assert.ok(wire.some((m) => m.content === 'new q'));
});

test('"last N messages" caps the history, and the wire never starts with an assistant message', () => {
  const doc = mkDoc([
    { role: 'user', content: 'q1' }, { role: 'assistant', content: 'a1' },
    { role: 'user', content: 'q2' }, { role: 'assistant', content: 'a2' },
  ]);
  doc.params.autoSummary = false;
  doc.params.contextMessages = { enabled: true, value: 3 }; // a1, q2, a2 → the leading a1 is dropped
  const wire = wireOf(doc);
  assert.deepEqual(wire.map((m) => m.content).slice(1, 3), ['q2', 'a2']);
});

test('over budget, the oldest messages are dropped instead of summarizing', () => {
  const big = 'x'.repeat(4000); // ~1000 tokens each
  const doc = mkDoc([
    { role: 'user', content: 'FIRST ' + big }, { role: 'assistant', content: big },
    { role: 'user', content: 'LAST ' + big }, { role: 'assistant', content: 'tail' },
  ]);
  doc.params.autoSummary = true;
  const wire = wireOf(doc, 'why?', 2400); // budget = 1800 tokens
  assert.ok(!wire.some((m) => m.content.startsWith('FIRST')));
  assert.ok(wire.some((m) => m.content.startsWith('LAST')));
});

// ── Runner ──────────────────────────────────────────────────────────────────────────────────────
test('streams btwDelta, closes with btwEnd, and sends no tools', async () => {
  const doc = mkDoc([{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }]);
  doc.params.tools = true; // even with tools on for the chat, a side question gets none
  const { deps, messages, calls } = makeDeps(doc, (cb) => { cb.onDelta('It '); cb.onDelta('is.'); return { answer: 'It is.', thinking: '' }; });

  await makeBtw(deps).handleBtw('  what?  ', 3);

  assert.deepEqual(of(messages, 'btwDelta').map((m) => m.delta), ['It ', 'is.']);
  assert.deepEqual(of(messages, 'btwEnd'), [{ type: 'btwEnd', text: 'It is.', id: 3 }]);
  assert.ok(messages.every((m) => m.id === 3 && String(m.type).startsWith('btw')), 'only btw* messages, tagged with the id');
  assert.equal(calls[0].params.tools, undefined);
  assert.ok(calls[0].messages[calls[0].messages.length - 1].content.endsWith('Question: what?'));
  assert.equal(doc.messages.length, 2, 'the conversation is untouched');
});

test('a reasoning-only reply falls back to the thinking text', async () => {
  const { deps, messages } = makeDeps(mkDoc(), (cb) => { cb.onReasoning?.('because'); return { answer: '', thinking: 'because' }; });
  await makeBtw(deps).handleBtw('why?', 1);
  assert.equal(of(messages, 'btwEnd')[0].text, 'because');
});

test('no model, a provider error and an empty reply each surface as btwError', async () => {
  const noModel = mkDoc(); noModel.model = '';
  const a = makeDeps(noModel, () => ({ answer: 'x', thinking: '' }));
  await makeBtw(a.deps).handleBtw('q', 1);
  assert.equal(of(a.messages, 'btwError').length, 1);
  assert.equal(a.calls.length, 0);

  const b = makeDeps(mkDoc(), () => { throw new Error('boom'); });
  await makeBtw(b.deps).handleBtw('q', 2);
  assert.equal(of(b.messages, 'btwError')[0].message, 'boom');

  const c = makeDeps(mkDoc(), () => ({ answer: '', thinking: '' }));
  await makeBtw(c.deps).handleBtw('q', 3);
  assert.equal(of(c.messages, 'btwError').length, 1);
});

test('dismissing (stopBtw) aborts the stream without posting an error', async () => {
  let started!: () => void;
  const running = new Promise<void>((r) => { started = r; });
  const { deps, messages } = makeDeps(mkDoc(), (cb) => new Promise<ChatResult>((_res, rej) => {
    cb.signal.addEventListener('abort', () => rej(new Error('aborted')));
    started();
  }));
  const btw = makeBtw(deps);
  const p = btw.handleBtw('q', 1);
  await running;
  btw.stopBtw();
  await p;
  assert.equal(messages.length, 0);
});

test('a runaway repetition is cut and the text before it kept', async () => {
  const { deps, messages } = makeDeps(mkDoc(), (cb) => {
    cb.onDelta('The answer is 42. ');
    for (let i = 0; i < 1000 && !cb.signal.aborted; i++) cb.onDelta('la ');
    throw new Error('aborted');
  });
  await makeBtw(deps).handleBtw('q', 1);
  const end = of(messages, 'btwEnd');
  assert.equal(end.length, 1);
  assert.equal(end[0].text, 'The answer is 42.');
  assert.ok(typeof end[0].notice === 'string' && end[0].notice.length > 0);
  assert.equal(of(messages, 'btwError').length, 0);
});
