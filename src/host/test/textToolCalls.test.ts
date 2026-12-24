import test from 'node:test';
import assert from 'node:assert/strict';
import { extractTextToolCalls, adoptTextToolCalls } from '../textToolCalls';

const offered = new Set(['fs_read', 'fs_write', 'web_fetch']);
const args = (r: ReturnType<typeof extractTextToolCalls>, i = 0): unknown => JSON.parse(r?.calls[i].arguments ?? 'null');

test('reads a Gemma call exactly as a backend leaked it', () => {
  const r = extractTextToolCalls('<|tool_call>call:fs_read{path:<|"|>pics/104.webp<|"|>}<tool_call|>', offered);
  assert.equal(r?.calls.length, 1);
  assert.equal(r?.calls[0].name, 'fs_read');
  assert.deepEqual(args(r), { path: 'pics/104.webp' });
  assert.equal(r?.rest, '');
});

test('Gemma arguments: several keys, numbers, booleans, nesting, and text that looks like syntax', () => {
  const text = 'Voy a escribir.\n<|tool_call>call:fs_write{path:<|"|>a b/c.md<|"|>,content:<|"|># T\n\n{"x": [1, 2]}, ok: "sí"<|"|>,'
    + 'offset:0,limit:-2.5,overwrite:true,opts:{deep:false,tags:[<|"|>a<|"|>,<|"|>b<|"|>],none:null}}<tool_call|>';
  const r = extractTextToolCalls(text, offered);
  assert.deepEqual(args(r), {
    path: 'a b/c.md', content: '# T\n\n{"x": [1, 2]}, ok: "sí"', offset: 0, limit: -2.5, overwrite: true,
    opts: { deep: false, tags: ['a', 'b'], none: null },
  });
  assert.equal(r?.rest, 'Voy a escribir.');
});

test('several Gemma calls in a row, and a call whose closing token never came', () => {
  const two = extractTextToolCalls('<|tool_call>call:fs_read{path:<|"|>a<|"|>}<tool_call|><|tool_call>call:fs_read{path:<|"|>b<|"|>}<tool_call|>', offered);
  assert.deepEqual(two?.calls.map((c) => JSON.parse(c.arguments)), [{ path: 'a' }, { path: 'b' }]);
  const open = extractTextToolCalls('<|tool_call>call:web_fetch{url:<|"|>https://example.com<|"|>}', offered);
  assert.deepEqual(args(open), { url: 'https://example.com' });
  const noArgs = extractTextToolCalls('<|tool_call>call:fs_read{}<tool_call|>', offered);
  assert.deepEqual(args(noArgs), {});
});

test('reads the Hermes/Qwen JSON shape, with arguments as an object or as a string', () => {
  const r = extractTextToolCalls('ok\n<tool_call>\n{"name": "fs_read", "arguments": {"path": "x.txt"}}\n</tool_call>\n'
    + '<tool_call>{"name":"fs_write","arguments":"{\\"path\\":\\"y\\"}"}</tool_call>', offered);
  assert.deepEqual(r?.calls, [{ name: 'fs_read', arguments: '{"path":"x.txt"}' }, { name: 'fs_write', arguments: '{"path":"y"}' }]);
  assert.equal(r?.rest, 'ok');
});

test('leaves alone what it cannot run: unknown tools, broken arguments, ordinary text', () => {
  assert.equal(extractTextToolCalls('<|tool_call>call:delete_all{x:1}<tool_call|>', offered), null);
  assert.equal(extractTextToolCalls('<|tool_call>call:fs_read{path:<|"|>never closed}<tool_call|>', offered), null);
  assert.equal(extractTextToolCalls('<|tool_call>call:fs_read{path:some bare words}<tool_call|>', offered), null);
  assert.equal(extractTextToolCalls('<tool_call>{"name":"fs_read","arguments":[1]}</tool_call>', offered), null);
  assert.equal(extractTextToolCalls('<tool_call>not json</tool_call>', offered), null);
  assert.equal(extractTextToolCalls('Use fs_read{path} to read a file.', offered), null);
  assert.equal(extractTextToolCalls('', offered), null);
  // One good call next to a bad one: the good one runs, the bad one stays visible.
  const mixed = extractTextToolCalls('<|tool_call>call:nope{}<tool_call|><|tool_call>call:fs_read{path:<|"|>a<|"|>}<tool_call|>', offered);
  assert.deepEqual([mixed?.calls.length, mixed?.rest], [1, '<|tool_call>call:nope{}<tool_call|>']);
});

test('adoptTextToolCalls: only when there are no real calls and tools were offered; answer before reasoning', () => {
  const leaked = '<|tool_call>call:fs_read{path:<|"|>a<|"|>}<tool_call|>';
  const tools = [{ name: 'fs_read' }];
  const fromReasoning = { answer: '', thinking: 'Pienso. ' + leaked };
  assert.equal(adoptTextToolCalls(fromReasoning, tools, 'm1'), 1);
  assert.deepEqual(fromReasoning, { answer: '', thinking: 'Pienso.', toolCalls: [{ id: 'call_m1_0', name: 'fs_read', arguments: '{"path":"a"}' }] });

  const fromAnswer = { answer: leaked, thinking: 'razonamiento' };
  assert.equal(adoptTextToolCalls(fromAnswer, tools, 'm2'), 1);
  assert.deepEqual([fromAnswer.answer, fromAnswer.thinking], ['', 'razonamiento']);

  // The model answered: markup that only appears in its reasoning is not a request.
  const answered = { answer: 'Listo.', thinking: leaked };
  assert.equal(adoptTextToolCalls(answered, tools, 'm3'), 0);
  assert.equal(answered.thinking, leaked);

  const real = { answer: leaked, thinking: '', toolCalls: [{ id: 'x', name: 'fs_read', arguments: '{}' }] };
  assert.equal(adoptTextToolCalls(real, tools, 'm4'), 0);
  assert.equal(adoptTextToolCalls({ answer: leaked, thinking: '' }, undefined, 'm5'), 0, 'tools off: nothing is run');
});
