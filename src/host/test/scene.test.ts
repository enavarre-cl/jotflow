import './vscodeStub'; // must come first: scene.ts and the providers pull in `vscode`
import { test } from 'node:test';
import assert from 'node:assert';
import type { Webview } from 'vscode';
import { makeScene } from '../scene';
import type { SceneDeps } from '../scene';
import { drawStyle } from '../drawStyles';
import { adaptRequest, PROMPT_WRITER, promptRequest, reviseRequest, sceneRequest } from '../sceneRequests';
import { ChatDoc, defaultDoc, parseDoc, serializeDoc } from '../chatDocument';
import { applyPatch } from '../applyPatch';
import { attachmentRefs } from '../chatHelpers';
import { toWireMessage } from '../inference';
import type { Attachment, ChatMessage, ChatResult, GeneratedImage, GenerationParams, ImageRequest, LLMProvider } from '../providers/types';

/**
 * Drawing mode's runner: the chat's model writes the scene and the image prompt, the image model
 * draws, and a correction makes the chat's model rewrite the prompt looking at the drawing. The
 * backends' image APIs and the wording of the requests are in imageApi.test.ts.
 */

const PNG = Buffer.alloc(6000, 7).toString('base64');
const DEFAULTS = { provider: 'venice' as const, temperature: 0.7, maxTokens: 2048 };
type Msg = Record<string, unknown>;
interface Chat { model: string; messages: ChatMessage[]; params: GenerationParams }
interface Fake {
  /** The chat model's answer to each request; default: one fitting what was asked. */
  answer?: (chat: Chat) => ChatResult | Promise<ChatResult>;
  draw?: (model: string, req: ImageRequest, signal: AbortSignal) => GeneratedImage | Promise<GeneratedImage>;
  canDraw?: boolean;
  canSee?: boolean;
  drawPrompt?: { text: string; failures: string[] };
  /** Like the real thing: every `getDoc` is a new reading of the file, so only what is written stays. */
  reread?: boolean;
}
const SCENE = 'A keeper in a grey coat opens the lighthouse door at dusk.';
const asked = (c: Chat): string => c.messages[c.messages.length - 1].content;
/** What the chat's model would write for each of the three requests. */
function written(c: Chat): string {
  const q = asked(c);
  if (q.startsWith('[Draw the scene]')) return SCENE;
  if (q.startsWith('An image generator drew')) return 'keeper, red coat, lighthouse door, dusk';
  return 'keeper, grey coat, lighthouse door, dusk';
}
function setup(doc: ChatDoc | null, fake: Fake = {}) {
  const posted: Msg[] = [];
  const chats: Chat[] = [];
  const draws: { model: string; req: ImageRequest }[] = [];
  const blobs: Record<string, Attachment> = {};
  let writes = 0;
  let file = doc ? serializeDoc(doc) : '';
  const provider: LLMProvider = {
    id: 'fake',
    async listModels() { return []; },
    async chat(model, messages, params) {
      const c = { model, messages, params };
      chats.push(c);
      return fake.answer ? fake.answer(c) : { answer: written(c), thinking: '' };
    },
  };
  if (fake.canDraw !== false) {
    provider.listImageModels = async () => [{ id: 'z-image-turbo', name: 'Z-Image Turbo', priceUsd: 0.01 }, { id: 'lustify-v8' }];
    provider.generateImage = async (model, req, signal) => {
      draws.push({ model, req });
      return fake.draw ? fake.draw(model, req, signal) : { mime: 'image/webp', data: PNG };
    };
  }
  const abortRef: SceneDeps['abortRef'] = { current: undefined };
  const deps: SceneDeps = {
    webview: { postMessage: (m: Msg) => { posted.push(m); return Promise.resolve(true); } } as unknown as Webview,
    getDoc: () => (fake.reread && doc ? parseDoc(file, DEFAULTS) : doc),
    writeDoc: async (d) => { writes++; file = serializeDoc(d); },
    sendHistory: () => { posted.push({ type: 'history' }); },
    modelContexts: () => ({}),
    modelVision: (): Record<string, boolean> => (fake.canSee === false ? { 'google-gemma-4-31b-it': false } : {}),
    resolveSystemPrompt: () => 'SYS',
    readDrawPrompt: () => fake.drawPrompt ?? { text: '', failures: [] },
    resolveAttachment: (a) => (a.ref && blobs[a.ref] ? { ...a, data: blobs[a.ref].data } : a),
    storeAttachments: async (atts) => atts.map((a, i) => {
      const ref = `att_${Object.keys(blobs).length + i}`;
      blobs[ref] = a;
      return { kind: a.kind, name: a.name, mime: a.mime, ref };
    }),
    abortRef,
    buildProvider: () => provider,
  };
  const stages = (): unknown[] => posted.filter((m) => m.type === 'drawStatus').map((m) => m.stage);
  const state = (): Msg | undefined => posted.filter((m) => m.type === 'drawState').pop();
  const shown = (): unknown => { const s = state(); return s && [s.scene, s.prompt]; };
  const said = (type: string): string => String(posted.find((m) => m.type === type)?.message);
  return { scene: makeScene(deps), posted, chats, draws, blobs, abortRef, writes: () => writes, saved: () => parseDoc(file, DEFAULTS), stages, state, shown, said };
}
function story(): ChatDoc {
  const d = defaultDoc(DEFAULTS);
  d.model = 'google-gemma-4-31b-it';
  d.draw = { models: { venice: ['z-image-turbo'] } };
  d.messages = [
    { role: 'user', content: 'We reach the lighthouse.', id: 'msg_1' },
    { role: 'assistant', content: 'The keeper opens the door.', id: 'msg_2' },
  ];
  return d;
}
const PROSE = drawStyle({ id: 'z-image-turbo' });
const FIRST = 'keeper, grey coat, lighthouse door, dusk';

test('draw: the chat\'s model writes the scene, then the image prompt, and the image model draws it', async () => {
  const doc = story();
  const s = setup(doc);
  await s.scene.handleDraw();
  // 1) The scene, by the chat's own model, over the conversation.
  assert.equal(s.chats.length, 2);
  assert.equal(s.chats[0].model, 'google-gemma-4-31b-it');
  assert.equal(s.chats[0].messages[0].content, 'SYS');
  assert.ok(s.chats[0].messages.some((m) => m.content.includes('The keeper opens the door.')));
  assert.equal(asked(s.chats[0]), sceneRequest());
  // 2) The image prompt, from the scene alone — the conversation is not sent again.
  assert.deepEqual(s.chats[1].messages, [{ role: 'system', content: PROMPT_WRITER }, { role: 'user', content: promptRequest(SCENE, PROSE) }]);
  assert.notEqual(s.chats[1].params.thinking, true);
  // 3) Drawn by the model chosen for this backend, and kept on the last message with how it was made.
  assert.deepEqual(s.draws, [{ model: 'z-image-turbo', req: { prompt: FIRST } }]);
  assert.deepEqual(doc.messages[1].scenes, [{ kind: 'image', name: 'scene-1.webp', mime: 'image/webp', ref: 'att_0', prompt: FIRST, model: 'z-image-turbo' }]);
  assert.equal(s.blobs.att_0.data, PNG);
  assert.equal(doc.messages.length, 2, 'no message is added to the conversation');
  // Both texts stay in the chat and are shown in the drawing box.
  assert.equal(doc.draw?.scene, SCENE);
  assert.equal(doc.draw?.imagePrompt, FIRST);
  assert.deepEqual(s.shown(), [SCENE, FIRST]);
  assert.deepEqual(s.stages(), ['describe', 'prompt', 'draw', null]);
  assert.ok(s.posted.some((m) => m.type === 'history'));
  assert.equal(s.abortRef.current, undefined);
  // Drawing again draws the same prompt: nothing is written again.
  await s.scene.handleDraw({ step: 'draw' });
  assert.equal(s.chats.length, 2);
  assert.deepEqual(doc.messages[1].scenes?.map((x) => x.name), ['scene-1.webp', 'scene-2.webp']);
});

test('draw: what the drawing box shows is what is drawn', async () => {
  const doc = story();
  doc.draw = { ...doc.draw, scene: 'old scene', imagePrompt: 'old prompt' };
  const s = setup(doc);
  await s.scene.handleDraw({ step: 'draw', scene: 'A scene edited by hand.', prompt: '  a prompt edited by hand  ' });
  assert.equal(s.chats.length, 0, 'nothing to write');
  assert.equal(s.draws[0].req.prompt, 'a prompt edited by hand');
  assert.equal(doc.draw?.scene, 'A scene edited by hand.');
  assert.equal(doc.draw?.imagePrompt, 'a prompt edited by hand');
  assert.deepEqual(s.stages(), ['draw', null]);
  // A scene with no prompt: only the prompt is written — the scene is the user's.
  const s2 = setup(story());
  await s2.scene.handleDraw({ scene: 'A scene edited by hand.', prompt: '' });
  assert.equal(s2.chats.length, 1);
  assert.equal(asked(s2.chats[0]), promptRequest('A scene edited by hand.', PROSE));
});

test('draw: the scene and the prompt can each be written again, without drawing', async () => {
  const doc = story();
  doc.draw = { ...doc.draw, scene: 'old scene', imagePrompt: 'old prompt' };
  const s = setup(doc);
  // The scene again: read from the conversation, and its prompt with it (the old one was for another scene).
  await s.scene.handleDraw({ step: 'summary', scene: 'old scene', prompt: 'old prompt' });
  assert.deepEqual(s.chats.map(asked), [sceneRequest(), promptRequest(SCENE, PROSE)]);
  assert.deepEqual(s.shown(), [SCENE, FIRST]);
  assert.equal(s.draws.length, 0);
  assert.equal(doc.messages[1].scenes, undefined);
  assert.deepEqual(s.stages(), ['describe', 'prompt', null]);
  // The prompt again: from the scene as it stands in the box.
  await s.scene.handleDraw({ step: 'prompt', scene: 'The keeper waves from the gallery.', prompt: 'whatever' });
  assert.equal(asked(s.chats[2]), promptRequest('The keeper waves from the gallery.', PROSE));
  assert.equal(doc.draw?.scene, 'The keeper waves from the gallery.');
  assert.equal(s.draws.length, 0);
});

test('revise: the chat\'s model sees the last drawing, the scene, the prompt and the correction, and reasons', async () => {
  const doc = story();
  const s = setup(doc);
  await s.scene.handleDraw();
  await s.scene.handleDraw({ step: 'revise', scene: SCENE, prompt: FIRST, instruction: '  The coat should be red.  ' });
  const fix = s.chats[2];
  assert.equal(fix.params.thinking, true, 'reasoning is switched on for the correction');
  assert.equal(fix.messages.length, 2, 'not the conversation: only what the correction needs');
  assert.equal(fix.messages[0].content, PROMPT_WRITER);
  assert.equal(fix.messages[1].content, reviseRequest({ scene: SCENE, prompt: FIRST, instruction: 'The coat should be red.', style: PROSE, image: true }));
  assert.deepEqual(fix.messages[1].attachments, [{ kind: 'image', name: 'scene-1.webp', mime: 'image/webp', data: PNG }]);
  // The corrected prompt replaces the old one and is drawn next to the first drawing.
  assert.equal(s.draws[1].req.prompt, 'keeper, red coat, lighthouse door, dusk');
  assert.equal(doc.draw?.imagePrompt, 'keeper, red coat, lighthouse door, dusk');
  assert.deepEqual(doc.messages[1].scenes?.map((x) => x.prompt), [FIRST, 'keeper, red coat, lighthouse door, dusk']);
  assert.deepEqual(s.stages().slice(4), ['revise', 'draw', null]);
});

test('revise: without a drawing to look at, or a model that sees, it works from the text', async () => {
  const blind = setup(story(), { canSee: false });
  await blind.scene.handleDraw();
  await blind.scene.handleDraw({ step: 'revise', instruction: 'The coat should be red.' }); // the box's texts as saved
  const fix = blind.chats[2].messages[1];
  assert.equal(fix.attachments, undefined);
  assert.equal(fix.content, reviseRequest({ scene: SCENE, prompt: FIRST, instruction: 'The coat should be red.', style: PROSE, image: false }));
  // No drawing in the chat (it was blocked, or deleted).
  const doc = story();
  doc.draw = { ...doc.draw, imagePrompt: 'keeper, door' };
  const none = setup(doc);
  await none.scene.handleDraw({ step: 'revise', instruction: 'Closer.' });
  assert.equal(none.chats[0].messages[1].attachments, undefined);
  assert.match(none.chats[0].messages[1].content, /^An image generator drew a scene from the prompt below\. /);
});

test('revise: reasoning is not taken for the prompt; with nothing drawn yet the text is a wish', async () => {
  const doc = story();
  doc.draw = { ...doc.draw, scene: SCENE, imagePrompt: 'keeper, door' };
  const s = setup(doc, { answer: () => ({ answer: '', thinking: 'The coat is grey because…' }) });
  await s.scene.handleDraw({ step: 'revise', instruction: 'Red coat.' });
  assert.match(s.said('error'), /did not write the image prompt/);
  assert.equal(s.draws.length, 0);
  assert.equal(doc.draw?.imagePrompt, 'keeper, door', 'the prompt is left as it was');
  // No prompt yet: there is nothing to correct, so what was typed shapes the first prompt.
  const s2 = setup(story());
  await s2.scene.handleDraw({ step: 'revise', instruction: 'Seen from behind.' });
  assert.deepEqual(s2.chats.map(asked), [sceneRequest(), promptRequest(SCENE, PROSE, 'Seen from behind.')]);
  assert.equal(s2.draws.length, 1);
});

test('draw: the prompt is written for the family of the image model, with what that family takes', async () => {
  const doc = story();
  doc.draw = { models: { venice: ['lustify-v8', 'z-image-turbo'], openrouter: ['black-forest-labs/flux.2-pro'] }, unblurred: true };
  const tags = drawStyle({ id: 'lustify-v8' });
  const s = setup(doc, { drawPrompt: { text: 'Oil painting.', failures: ['style/gone.md'] }, draw: () => ({ mime: 'image/png', data: PNG, blurred: true }) });
  await s.scene.handleDraw();
  assert.deepEqual(s.chats.map(asked), [sceneRequest('Oil painting.'), promptRequest(SCENE, tags, 'Oil painting.')]);
  // One model draws — the first chosen for this backend — with the family's negative prompt.
  assert.deepEqual(s.draws, [{ model: 'lustify-v8', req: { prompt: FIRST, negativePrompt: tags.negative, unblurred: true } }]);
  assert.equal(doc.messages[1].scenes?.[0].name, 'scene-1.png');
  const notices = s.posted.filter((m) => m.type === 'notice').map((m) => String(m.message));
  assert.ok(notices.some((n) => /style\/gone\.md/.test(n)), 'unread instruction files are named');
  assert.ok(notices.some((n) => /blurred a drawing/.test(n)), 'a blurred drawing is kept and explained');
});

test('negative prompt: written, kept and corrected for a model that takes one; never sent to one that does not', async () => {
  const doc = story();
  doc.draw = { models: { venice: ['lustify-v8'] } };
  const tags = drawStyle({ id: 'lustify-v8' });
  const answer = (c: Chat): ChatResult => ({ thinking: '', answer: asked(c).startsWith('[Draw') ? SCENE
    : asked(c).startsWith('An image') ? 'PROMPT: keeper, red coat\nNEGATIVE: text, lettering, grey coat' : 'PROMPT: keeper, grey coat\nNEGATIVE: text, extra fingers' });
  const s = setup(doc, { answer });
  await s.scene.handleDraw();
  assert.deepEqual(s.draws[0].req, { prompt: 'keeper, grey coat', negativePrompt: 'text, extra fingers' });
  assert.equal(doc.draw?.negativePrompt, 'text, extra fingers');
  assert.deepEqual([s.state()?.prompt, s.state()?.negative, s.state()?.takesNegative], ['keeper, grey coat', 'text, extra fingers', true]);
  // The box's negative prompt (edited by hand) is what is drawn, and what a correction starts from.
  await s.scene.handleDraw({ step: 'revise', prompt: 'keeper, grey coat', negative: 'text, lettering', instruction: 'Red coat.' });
  assert.equal(asked(s.chats[2]), reviseRequest({ scene: SCENE, prompt: 'keeper, grey coat', negative: 'text, lettering', instruction: 'Red coat.', style: tags, image: true }));
  assert.deepEqual(s.draws[1].req, { prompt: 'keeper, red coat', negativePrompt: 'text, lettering, grey coat' });
  // Emptied in the box: the family's usual one is sent.
  await s.scene.handleDraw({ step: 'draw', prompt: 'keeper', negative: '' });
  assert.deepEqual(s.draws[2].req, { prompt: 'keeper', negativePrompt: tags.negative });
  assert.equal(doc.draw?.negativePrompt, undefined);
  // A model that ignores negative prompts is not sent one, whatever the box or the model's answer hold.
  const plain = story();
  const s2 = setup(plain, { answer });
  await s2.scene.handleDraw({ negative: 'text' });
  assert.deepEqual(s2.draws[0].req, { prompt: 'keeper, grey coat' });
  assert.equal(s2.state()?.takesNegative, false);
});

test('adapt: changing to a drawing model that reads differently rewrites the prompt for it', async () => {
  const doc = story();
  const s = setup(doc);
  await s.scene.handleDraw({ step: 'prompt' }); // written for z-image-turbo: prose
  assert.equal(doc.draw?.imagePromptStyle, 'prose');
  const tags = drawStyle({ id: 'lustify-v8' });
  const answered = s.chats.length;
  // The view chose lustify-v8: one request chooses it and rewrites the prompt the box shows.
  await s.scene.handleDraw({ step: 'adapt', model: 'lustify-v8', scene: SCENE, prompt: 'A keeper in a red coat.', negative: '' });
  assert.deepEqual(doc.draw?.models, { venice: ['lustify-v8'] });
  assert.equal(s.chats.length, answered + 1);
  assert.deepEqual(s.chats[answered].messages, [{ role: 'system', content: PROMPT_WRITER }, { role: 'user', content: adaptRequest({ scene: SCENE, prompt: 'A keeper in a red coat.', style: tags }) }]);
  assert.equal(doc.draw?.imagePromptStyle, 'tags');
  assert.deepEqual([s.state()?.prompt, s.state()?.takesNegative], [FIRST, true]);
  assert.equal(s.draws.length, 0, 'rewritten to be read, not drawn');
  assert.deepEqual(s.stages().slice(-2), ['adapt', null]);
  // Another model of the same family: chosen, nothing rewritten.
  await s.scene.handleDraw({ step: 'adapt', model: 'lustify-sdxl' });
  assert.deepEqual(doc.draw?.models, { venice: ['lustify-sdxl'] });
  assert.equal(s.chats.length, answered + 1);
  // With no prompt at all there is nothing to rewrite — and nothing is described either.
  const empty = story();
  const s2 = setup(empty);
  await s2.scene.handleDraw({ step: 'adapt', model: 'lustify-v8' });
  assert.deepEqual([empty.draw?.models, s2.chats.length, s2.draws.length], [{ venice: ['lustify-v8'] }, 0, 0]);
});

test('adapt: the chosen model and the rewritten prompt are what the chat file ends up with', async () => {
  const doc = story();
  doc.draw = { models: { venice: ['z-image-turbo'], openrouter: ['flux'] }, scene: SCENE, imagePrompt: 'A keeper in a red coat.', imagePromptStyle: 'prose' };
  const s = setup(doc, { reread: true });
  await s.scene.handleDraw({ step: 'adapt', model: 'lustify-v8' });
  assert.deepEqual(s.saved().draw, { models: { venice: ['lustify-v8'], openrouter: ['flux'] }, scene: SCENE, imagePrompt: FIRST, imagePromptStyle: 'tags' });
  await s.scene.handleDraw({ step: 'adapt', model: 'lustify-sdxl' }); // same family: only the choice is written
  assert.deepEqual(s.saved().draw?.models, { venice: ['lustify-sdxl'], openrouter: ['flux'] });
  assert.equal(s.chats.length, 1);
  // …and a drawing made after it lands in that file too, on the message it was drawn for.
  await s.scene.handleDraw({ step: 'draw' });
  assert.equal(s.draws[0].model, 'lustify-sdxl');
  assert.deepEqual(s.saved().messages[1].scenes?.map((x) => [x.model, x.prompt]), [['lustify-sdxl', FIRST]]);
});

test('adapt: a prompt left written for another kind of model is rewritten before it is drawn', async () => {
  const doc = story();
  doc.draw = { models: { venice: ['lustify-v8'] }, scene: SCENE, imagePrompt: 'A keeper in a red coat opens a door.', imagePromptStyle: 'prose' };
  const s = setup(doc);
  await s.scene.handleDraw({ step: 'draw' });
  assert.equal(asked(s.chats[0]), adaptRequest({ scene: SCENE, prompt: 'A keeper in a red coat opens a door.', style: drawStyle({ id: 'lustify-v8' }) }));
  assert.equal(s.draws[0].req.prompt, FIRST);
  assert.deepEqual(s.stages(), ['adapt', 'draw', null]);
  // A prompt written by hand has no known kind: it is drawn as it is.
  const hand = story();
  hand.draw = { models: { venice: ['lustify-v8'] }, imagePrompt: 'my own words' };
  const s2 = setup(hand);
  await s2.scene.handleDraw({ step: 'draw' });
  assert.equal(s2.chats.length, 0);
  assert.equal(s2.draws[0].req.prompt, 'my own words');
});

test('draw: a drawing never reaches the model, and its blob counts as in use', () => {
  const m: ChatMessage = {
    role: 'assistant', content: 'The keeper opens the door.',
    scenes: [{ kind: 'image', name: 'scene-1.webp', mime: 'image/webp', ref: 'att_9', prompt: 'p', model: 'z' }],
  };
  assert.deepEqual(toWireMessage(m, (a) => ({ ...a, data: PNG })), { role: 'assistant', content: 'The keeper opens the door.' });
  assert.deepEqual([...attachmentRefs([m, { role: 'user', content: 'x', attachments: [{ kind: 'image', name: 'a', mime: 'image/png', ref: 'att_1' }] }])].sort(), ['att_1', 'att_9']);
});

test('draw: no drawing model, a backend that cannot draw, or an empty chat only say so', async () => {
  const doc = story();
  doc.draw = { models: { openrouter: ['black-forest-labs/flux.2-pro'] } }; // another backend's choice
  const s = setup(doc);
  await s.scene.handleDraw();
  assert.match(s.said('notice'), /Choose a drawing model/);
  assert.ok(s.posted.some((m) => m.type === 'openDraw'));
  assert.equal(s.chats.length + s.draws.length, 0);
  const s2 = setup(story(), { canDraw: false });
  await s2.scene.handleDraw();
  assert.match(s2.said('notice'), /Venice or OpenRouter/);
  const empty = story();
  empty.messages = [];
  const s3 = setup(empty);
  await s3.scene.handleDraw();
  assert.match(s3.said('notice'), /nothing to draw/);
  assert.equal(s2.chats.length + s3.chats.length, 0);
});

test('draw: a scene that came only as reasoning is still used; none at all is an error', async () => {
  const s = setup(story(), { answer: (c) => (asked(c).startsWith('[Draw') ? { answer: '', thinking: 'Scene: "A keeper at a door."' } : { answer: 'keeper, door', thinking: '' }) });
  await s.scene.handleDraw();
  assert.deepEqual(s.shown(), ['A keeper at a door.', 'keeper, door']);
  const s2 = setup(story(), { answer: () => ({ answer: '', thinking: '' }) });
  await s2.scene.handleDraw();
  assert.equal(s2.draws.length, 0);
  assert.match(s2.said('error'), /did not describe the scene/);
  assert.deepEqual(s2.stages(), ['describe', null]);
});

test('draw: a failed or blocked drawing is reported, its prompt stays to be corrected; Stop is quiet', async () => {
  const doc = story();
  const s = setup(doc, { draw: () => { throw new Error('Venice blocked this drawing: its content filter flagged the image'); } });
  await s.scene.handleDraw();
  assert.match(s.said('error'), /Venice blocked this drawing/);
  assert.equal(doc.messages[1].scenes, undefined);
  assert.equal(doc.draw?.imagePrompt, FIRST);
  assert.deepEqual(s.stages(), ['describe', 'prompt', 'draw', null]);

  const doc2 = story();
  let s2!: ReturnType<typeof setup>;
  s2 = setup(doc2, {
    draw: (_m, _r, signal) => new Promise<GeneratedImage>((_res, rej) => {
      signal.addEventListener('abort', () => rej(new Error('aborted')));
      setImmediate(() => s2.abortRef.current?.abort()); // the user presses Stop
    }),
  });
  await s2.scene.handleDraw();
  assert.equal(s2.posted.filter((m) => m.type === 'error').length, 0);
  assert.equal(doc2.messages[1].scenes, undefined);
  assert.deepEqual(s2.stages(), ['describe', 'prompt', 'draw', null]);
});

// ── The Drawing panel and the .chat file ────────────────────────────────────────────────────────
test('panel: the model list of the backend, or why there is none', async () => {
  const s = setup(story());
  await s.scene.loadDrawModels();
  const sent = s.posted.find((m) => m.type === 'drawModels');
  assert.equal(sent?.provider, 'venice');
  assert.equal(sent?.label, 'Venice');
  assert.deepEqual((sent?.models as { id: string; promptStyle: string; takesNegative: boolean }[]).map((m) => [m.id, m.promptStyle, m.takesNegative]), [['z-image-turbo', 'prose', false], ['lustify-v8', 'tags', true]]);
  await s.scene.loadDrawModels('openrouter'); // the view's backend, even before the chat is rewritten
  assert.deepEqual(s.posted.filter((m) => m.type === 'drawModels').map((m) => m.label), ['Venice', 'OpenRouter']);
  await s.scene.loadDrawModels('gemini');     // not a backend: the chat's own
  assert.equal(s.posted.filter((m) => m.type === 'drawModels')[2].provider, 'venice');
  const s2 = setup(story(), { canDraw: false });
  await s2.scene.loadDrawModels();
  assert.equal(s2.posted.find((m) => m.type === 'drawModels')?.unsupported, true);
});

test('panel and box: their settings and texts are patched into the chat', () => {
  const doc = story();
  applyPatch(doc, { drawModels: ['a', 'b', 'a', ''], drawPrompt: 'Watercolor.' });
  assert.deepEqual(doc.draw, { models: { venice: ['a'] }, prompt: 'Watercolor.' }); // one model draws
  applyPatch(doc, { provider: 'openrouter', drawModels: ['flux'] }); // for the backend in effect after the patch
  assert.deepEqual(doc.draw?.models, { venice: ['a'], openrouter: ['flux'] });
  applyPatch(doc, { drawModels: [], drawPrompt: '  ' });
  assert.deepEqual(doc.draw?.models, { venice: ['a'] });
  assert.equal(doc.draw?.prompt, undefined);
  applyPatch(doc, { drawUnblurred: true, drawSceneText: 'A door.', drawImagePrompt: 'door', drawNegativePrompt: 'text' });
  assert.deepEqual([doc.draw?.unblurred, doc.draw?.scene, doc.draw?.imagePrompt, doc.draw?.negativePrompt], [true, 'A door.', 'door', 'text']);
  applyPatch(doc, { drawUnblurred: false, drawSceneText: ' ', drawImagePrompt: '', drawNegativePrompt: ' ' });
  assert.deepEqual([doc.draw?.unblurred, doc.draw?.scene, doc.draw?.imagePrompt, doc.draw?.negativePrompt], [undefined, undefined, undefined, undefined]);
});

test('removeScene: deletes one drawing of a message', async () => {
  const doc = story();
  doc.messages[1].scenes = [
    { kind: 'image', name: 'scene-1.webp', mime: 'image/webp', ref: 'a' },
    { kind: 'image', name: 'scene-2.webp', mime: 'image/webp', ref: 'b' },
  ];
  const s = setup(doc);
  await s.scene.removeScene(1, 0);
  assert.deepEqual(doc.messages[1].scenes?.map((x) => x.ref), ['b']);
  await s.scene.removeScene(1, 5); // out of range: ignored
  assert.equal(s.writes(), 1);
  await s.scene.removeScene(1, 0);
  assert.equal('scenes' in doc.messages[1], false);
});

test('chat file: drawings, the drawing settings and the box\'s texts survive a save and load', () => {
  const doc = story();
  doc.draw = {
    models: { venice: ['z-image-turbo'] }, prompt: 'Watercolor.', promptFiles: [{ path: 'style/draw.md' }, { path: 'style/off.md', enabled: false }],
    unblurred: true, scene: 'A keeper opens a door.', imagePrompt: 'keeper, door', imagePromptStyle: 'tags', negativePrompt: 'text, blurry',
  };
  doc.messages[1].scenes = [{ kind: 'image', name: 'scene-1.webp', mime: 'image/webp', ref: 'att_1', bytes: 10, prompt: 'A lighthouse.', model: 'z-image-turbo' }];
  const back = parseDoc(serializeDoc(doc), DEFAULTS);
  assert.deepEqual(back.draw, doc.draw);
  assert.deepEqual(back.messages[1].scenes, doc.messages[1].scenes);
  assert.equal(back._extra, undefined, 'draw is a schema field, not an unknown key');
  // Hand-edited junk is dropped, not loaded; emptied settings are not written at all.
  const raw = JSON.parse(serializeDoc(doc)) as { draw: unknown; messages: { scenes?: unknown }[] };
  raw.draw = { models: { venice: 'x', gemini: ['x'], openrouter: ['flux', 5, 'flux'] }, prompt: 7, promptFiles: 'nope', unblurred: 'yes', scene: 4, imagePrompt: ' ', imagePromptStyle: 'tags', negativePrompt: [] };
  raw.messages[1].scenes = [{ kind: 'text', name: 'n', mime: 'text/plain', data: 'x' }, 'nope', { kind: 'image', name: 's', mime: 'image/png', ref: 'r' }];
  const junk = parseDoc(JSON.stringify(raw), DEFAULTS);
  assert.deepEqual(junk.draw, { models: { openrouter: ['flux'] } });
  assert.deepEqual(junk.messages[1].scenes, [{ kind: 'image', name: 's', mime: 'image/png', ref: 'r' }]);
  doc.draw = { models: {}, prompt: undefined, promptFiles: undefined };
  assert.equal('draw' in (JSON.parse(serializeDoc(doc)) as object), false);
});
