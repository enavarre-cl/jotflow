import './vscodeStub'; // must come first: ../loadModels pulls in `vscode`
import { test } from 'node:test';
import assert from 'node:assert';
import type { Webview } from 'vscode';
import { makeLoadModels } from '../loadModels';
import { ChatDoc, defaultDoc } from '../chatDocument';
import { setApiKeyOverride, ModelInfo, ProviderId } from '../providers';

/**
 * Model listing is latest-wins: the list the view ends up with is always the one of the backend the
 * chat is on NOW, however slow an earlier listing was.
 */

type Msg = { type: string; provider?: string; models?: ModelInfo[]; current?: string; error?: string };

function setup(lists: Partial<Record<ProviderId, () => Promise<ModelInfo[]>>>, opts: { busy?: boolean } = {}) {
  const doc: ChatDoc = defaultDoc({ provider: 'ollama', temperature: 0.7, maxTokens: 2048 });
  const posted: Msg[] = [];
  const wrote: string[] = [];
  const modelContextsRef = { value: {} as Record<string, number> };
  const modelVisionRef = { value: {} as Record<string, boolean> };
  const loadModels = makeLoadModels({
    webview: { postMessage: (m: Msg) => { posted.push(m); return Promise.resolve(true); } } as unknown as Webview,
    getDoc: () => structuredClone(doc),
    writeDoc: async (d) => { wrote.push(d.model); doc.model = d.model; },
    sendStatus: () => {},
    modelContextsRef, modelVisionRef,
    isBusy: () => !!opts.busy,
    buildProvider: (id) => ({ listModels: lists[id] ?? (async () => []) }),
  });
  const models = () => posted.filter((m) => m.type === 'models');
  return { doc, loadModels, models, wrote, modelContextsRef, modelVisionRef };
}

test('lists the chat\'s backend, records context/vision, and falls back to the first model', async () => {
  const s = setup({ ollama: async () => [{ id: 'a', contextLength: 8000, vision: false }, { id: 'b', vision: true }, { id: 'c' }] });
  await s.loadModels();
  assert.deepEqual(s.models().map((m) => [m.provider, m.current, m.models?.length]), [['ollama', 'a', 3]]);
  assert.deepEqual(s.wrote, ['a'], 'the chat had no model: the first one is written');
  assert.deepEqual(s.modelContextsRef.value, { a: 8000 });
  assert.deepEqual(s.modelVisionRef.value, { a: false, b: true }, 'only KNOWN values: c stays unknown');
});

test('a slow listing that the user has moved away from is dropped', async () => {
  let releaseOllama!: (m: ModelInfo[]) => void;
  setApiKeyOverride('openrouter', 'test-key');
  const s = setup({
    ollama: () => new Promise<ModelInfo[]>((r) => { releaseOllama = r; }), // hangs
    openrouter: async () => [{ id: 'x/y' }],
  });
  const slow = s.loadModels();          // lists ollama…
  s.doc.provider = 'openrouter';        // …the user switches backend meanwhile
  await s.loadModels();
  assert.deepEqual(s.models().map((m) => m.provider), ['openrouter']);
  releaseOllama([{ id: 'late' }]);
  await slow;
  assert.deepEqual(s.models().map((m) => m.provider), ['openrouter'], 'the late ollama list never reaches the view');
  assert.deepEqual(s.wrote, ['x/y'], 'nor does it touch the chat\'s model');
  setApiKeyOverride('openrouter', undefined);
});

test('a superseded listing that then FAILS does not replace the newer list with an error', async () => {
  let n = 0;
  let failFirst!: (e: Error) => void;
  const s = setup({
    ollama: () => (++n === 1 ? new Promise<ModelInfo[]>((_r, rej) => { failFirst = rej; }) : Promise.resolve([{ id: 'a' }])),
  });
  const slow = s.loadModels(); // hangs
  await s.loadModels();        // the user presses ↻: this one answers
  failFirst(new Error('timeout'));
  await slow;
  assert.deepEqual(s.models().map((m) => m.error ?? 'ok'), ['ok']);
});

test('a current listing that fails is reported', async () => {
  const s = setup({ ollama: async () => { throw new Error('HTTP 500'); } });
  await s.loadModels();
  assert.equal(s.models()[0].error, 'HTTP 500');
});

test('the model fallback is not written while a turn is in flight', async () => {
  const s = setup({ ollama: async () => [{ id: 'a' }] }, { busy: true });
  await s.loadModels();
  assert.deepEqual(s.wrote, []);
  assert.equal(s.models()[0].current, '');
});

test('a backend that needs a key and has none reports it instead of listing', async () => {
  const s = setup({ openrouter: async () => { throw new Error('must not be called'); } });
  s.doc.provider = 'openrouter';
  await s.loadModels();
  assert.equal(s.models().length, 1);
  assert.match(String(s.models()[0].error), /API key/);
});
