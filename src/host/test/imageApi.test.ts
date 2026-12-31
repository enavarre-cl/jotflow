import './vscodeStub'; // must come first: the providers pull in `vscode`
import { test } from 'node:test';
import assert from 'node:assert';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { VeniceProvider } from '../providers/venice';
import { OpenRouterProvider } from '../providers/openrouter';
import { drawStyle, promptStyleOf, SCENE_PROMPT_CHARS, TAG_PROMPT_CHARS } from '../drawStyles';
import { adaptRequest, cleanScenePrompt, NEGATIVE_CHARS, promptRequest, reviseRequest, SCENE_SUMMARY_CHARS, sceneRequest, splitPrompt } from '../sceneRequests';

/**
 * Drawing mode, the parts that need no chat: the two backends' image APIs (listing and generating,
 * against a local server that answers like the real ones), how each family of image models is
 * written for, and the three requests made to the chat's model.
 */

interface Seen { method?: string; url?: string; auth?: string; body?: Record<string, unknown> }
async function withServer<T>(
  reply: (res: http.ServerResponse, seen: Seen, base: string) => void,
  run: (baseUrl: string, seen: Seen[]) => Promise<T>,
): Promise<T> {
  const all: Seen[] = [];
  let base = '';
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const seen: Seen = { method: req.method, url: req.url, auth: req.headers.authorization };
      if (raw) seen.body = JSON.parse(raw) as Record<string, unknown>;
      all.push(seen);
      reply(res, seen, base);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    return await run(base + '/api/v1', all);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => (res: http.ServerResponse): void => {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};
const PNG = Buffer.alloc(6000, 7).toString('base64'); // any image: big enough not to pass for a blank one
const never = new AbortController().signal;

// ── Venice ──────────────────────────────────────────────────────────────────────────────────────
test('Venice: lists its image models with price and labels, skipping the offline ones', async () => {
  await withServer(json({ data: [
    { id: 'z-image-turbo', type: 'image', model_spec: { name: 'Z-Image Turbo', description: 'Fast.', privacy: 'private', traits: ['default', 'fastest'], pricing: { generation: { usd: 0.01, diem: 0.01 } }, constraints: { promptCharacterLimit: 7500 } } },
    { id: 'nano', type: 'image', model_spec: { name: 'Nano', pricing: { resolutions: { '1K': { usd: 0.18 }, '2K': { usd: 0.24 } } } } },
    { id: 'gone', type: 'image', model_spec: { offline: true } },
    { id: 'bare', type: 'image' },
  ] }), async (base, seen) => {
    const models = await new VeniceProvider(base, 'k').listImageModels();
    assert.equal(seen[0].url, '/api/v1/models?type=image');
    assert.deepEqual(models.map((m) => m.id), ['z-image-turbo', 'nano', 'bare']);
    assert.deepEqual(models[0], { id: 'z-image-turbo', name: 'Z-Image Turbo', description: 'Fast.', priceUsd: 0.01, tags: ['default', 'fastest', 'private'], promptLimit: 7500 });
    assert.equal(models[1].promptLimit, undefined);
    assert.equal(models[1].priceUsd, 0.18); // priced by size: the lowest
    assert.equal(models[2].priceUsd, undefined);
  });
});

test('Venice: draws through /image/generate and leaves safe_mode to the account', async () => {
  await withServer(json({ id: 'generate-image-1', images: [PNG], timing: {} }), async (base, seen) => {
    const img = await new VeniceProvider(base, 'key-1').generateImage('z-image-turbo', { prompt: 'a red door' }, never);
    assert.deepEqual(img, { mime: 'image/webp', data: PNG });
    assert.equal(seen[0].method, 'POST');
    assert.equal(seen[0].url, '/api/v1/image/generate');
    assert.equal(seen[0].auth, 'Bearer key-1');
    assert.deepEqual(seen[0].body, { model: 'z-image-turbo', prompt: 'a red door', format: 'webp', hide_watermark: true });
  });
});

test('Venice: a refused prompt, an empty reply and a 402 are explained', async () => {
  await withServer(json({ images: [], content_policy_violation_count: 1 }), async (base) => {
    await assert.rejects(new VeniceProvider(base, 'k').generateImage('m', { prompt: 'p' }, never), /refused this prompt/);
  });
  await withServer(json({ images: [] }), async (base) => {
    await assert.rejects(new VeniceProvider(base, 'k').generateImage('m', { prompt: 'p' }, never), /returned no image/);
  });
  await withServer(json({ error: 'Insufficient USD or Diem balance to complete request' }, 402), async (base) => {
    await assert.rejects(new VeniceProvider(base, 'k').generateImage('m', { prompt: 'p' }, never), /402[\s\S]*balance/i);
  });
});

test('Venice: a negative prompt and the blur switch are sent only when asked for; a blurred image is flagged', async () => {
  await withServer(json({ images: [PNG] }, 200, { 'x-venice-is-blurred': 'true', 'x-venice-is-content-violation': 'false' }), async (base, seen) => {
    const img = await new VeniceProvider(base, 'k').generateImage('lustify-sdxl', { prompt: 'a red door', negativePrompt: 'blurry', unblurred: true }, never);
    assert.deepEqual(img, { mime: 'image/webp', data: PNG, blurred: true });
    assert.deepEqual(seen[0].body, { model: 'lustify-sdxl', prompt: 'a red door', format: 'webp', hide_watermark: true, negative_prompt: 'blurry', safe_mode: false });
  });
});

test('Venice: an image its moderation blacked out is an error, not a drawing', async () => {
  // Flagged in the header (the image is there, and black)…
  await withServer(json({ images: [PNG] }, 200, { 'x-venice-is-content-violation': 'true' }), async (base) => {
    await assert.rejects(new VeniceProvider(base, 'k').generateImage('m', { prompt: 'p' }, never), /Venice blocked this drawing/);
  });
  // …or not flagged at all, but too small to be anything but a blank image.
  await withServer(json({ images: [Buffer.alloc(1926, 0).toString('base64')] }), async (base) => {
    await assert.rejects(new VeniceProvider(base, 'k').generateImage('m', { prompt: 'p' }, never), /Venice blocked this drawing/);
  });
});

// ── OpenRouter ──────────────────────────────────────────────────────────────────────────────────
test('OpenRouter: lists the models of its Images API', async () => {
  await withServer(json({ data: [
    { id: 'google/gemini-3-pro-image', name: 'Nano Banana Pro', description: 'Detailed.', supported_parameters: { resolution: {} } },
    { name: 'no id' },
  ] }), async (base, seen) => {
    const models = await new OpenRouterProvider(base, 'k', 'price').listImageModels();
    assert.equal(seen[0].url, '/api/v1/images/models');
    assert.deepEqual(models, [{ id: 'google/gemini-3-pro-image', name: 'Nano Banana Pro', description: 'Detailed.' }]);
  });
});

test('OpenRouter: draws through /images, with the cost it reports', async () => {
  await withServer(json({ data: [{ b64_json: PNG, media_type: 'image/jpeg' }], usage: { cost: 0.04 } }), async (base, seen) => {
    const img = await new OpenRouterProvider(base, 'key-2', 'price').generateImage('black-forest-labs/flux.2-pro', { prompt: 'a red door', negativePrompt: 'blurry', unblurred: true }, never);
    assert.deepEqual(img, { mime: 'image/jpeg', data: PNG, cost: 0.04 });
    assert.equal(seen[0].url, '/api/v1/images');
    assert.equal(seen[0].auth, 'Bearer key-2');
    assert.deepEqual(seen[0].body, { model: 'black-forest-labs/flux.2-pro', prompt: 'a red door', response_format: 'b64_json' });
  });
});

test('OpenRouter: an image answered as a URL is downloaded; no image is an error', async () => {
  await withServer((res, seen, base) => {
    if (seen.url === '/files/x.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(Buffer.from(PNG, 'base64'));
    } else json({ data: [{ url: base + '/files/x.png' }] })(res);
  }, async (base) => {
    const img = await new OpenRouterProvider(base, 'k', 'price').generateImage('m', { prompt: 'p' }, never);
    assert.deepEqual(img, { mime: 'image/png', data: PNG });
  });
  await withServer(json({ data: [] }), async (base) => {
    await assert.rejects(new OpenRouterProvider(base, 'k', 'price').generateImage('m', { prompt: 'p' }, never), /returned no image/);
  });
  await withServer(json({ error: { message: 'Model not found', code: 404 } }, 404), async (base) => {
    await assert.rejects(new OpenRouterProvider(base, 'k', 'price').generateImage('m', { prompt: 'p' }, never), /404[\s\S]*Model not found/);
  });
});

// ── The description ─────────────────────────────────────────────────────────────────────────────
// ── How each image model is written for, and what the chat's model is asked ─────────────────────
test('drawStyles: each family of image models gets its own way of writing, within the model\'s limit', () => {
  assert.equal(promptStyleOf('z-image-turbo'), 'prose');
  assert.equal(promptStyleOf('black-forest-labs/flux.2-pro'), 'prose');
  assert.equal(promptStyleOf('venice-sd35', 'Venice SD35'), 'prose'); // SD 3.5 reads sentences
  assert.equal(promptStyleOf('lustify-v8', 'Lustify v8'), 'tags');
  assert.equal(promptStyleOf('stability/sdxl'), 'tags');
  assert.equal(promptStyleOf('wai-Illustrious', 'Anime (WAI)'), 'booru');
  assert.equal(promptStyleOf('some-model', 'Pony Diffusion'), 'booru');
  assert.equal(drawStyle({ id: 'z-image-turbo', promptLimit: 7500 }).limit, SCENE_PROMPT_CHARS);
  assert.equal(drawStyle({ id: 'tiny', promptLimit: 300 }).limit, 300); // never more than the model takes
  const tags = drawStyle({ id: 'lustify-sdxl', promptLimit: 1500 });
  assert.equal(tags.limit, TAG_PROMPT_CHARS);
  assert.match(tags.negative ?? '', /bad anatomy/);
  // A negative prompt only where the model honours one: SD 3.5 reads prose but is Stable Diffusion.
  assert.equal(drawStyle({ id: 'z-image-turbo' }).negative, undefined);
  assert.equal(drawStyle({ id: 'chroma' }).negative, undefined);
  const sd35 = drawStyle({ id: 'venice-sd35', name: 'Venice SD35' });
  assert.equal(sd35.key, 'prose');
  assert.match(sd35.negative ?? '', /watermark/);
});

test('requests: the scene is asked over the conversation, with the chat\'s standing instructions', () => {
  const plain = sceneRequest();
  assert.match(plain, /^\[Draw the scene\]\nDescribe the scene this conversation is in right now/);
  assert.match(plain, /Describe only what can be seen/);
  assert.match(plain, new RegExp(`at most ${SCENE_SUMMARY_CHARS} characters`));
  assert.match(plain, /Do not continue the story/);
  assert.ok(!plain.includes('Instructions for the drawing'));
  const own = sceneRequest('  Oil painting, dark palette.\n');
  assert.match(own, /Unless the instructions below say otherwise, describe only what can be seen/);
  assert.match(own, /Instructions for the drawing:\nOil painting, dark palette\.\n\nOutput only that description/);
});

test('requests: the image prompt is asked from the scene alone, the way the image model reads', () => {
  const tags = drawStyle({ id: 'lustify-sdxl' });
  const ask = promptRequest('  A keeper opens a door.  ', tags, 'No text.');
  assert.match(ask, /^Write the prompt for an image generator that will draw the scene below\.\n\nScene:\nA keeper opens a door\.\n\nHow this image generator reads a prompt:\nIt is a Stable Diffusion XL model/);
  assert.match(ask, /Instructions for the drawing:\nNo text\.\n/);
  // This model takes a negative prompt: both are asked for, each on its labelled line.
  assert.match(ask, new RegExp(`Write it in English[^\\n]*Output exactly two lines and nothing else:\\nPROMPT: the prompt, at most ${TAG_PROMPT_CHARS} characters\\nNEGATIVE: what must not appear in the image[^\\n]*at most ${NEGATIVE_CHARS} characters[^\\n]*bad anatomy`));
  assert.match(promptRequest('x', drawStyle({ id: 'wai-Illustrious' })), /Danbooru tags/);
  const prose = promptRequest('x', drawStyle({ id: 'z-image-turbo' }));
  assert.match(prose, new RegExp(`Output only the prompt, at most ${SCENE_PROMPT_CHARS} characters`));
  assert.ok(!prose.includes('NEGATIVE'), 'not asked of a model that ignores it');
});

test('requests: a correction carries the scene, the prompt that was used and what to change', () => {
  const style = drawStyle({ id: 'z-image-turbo' });
  const seen = reviseRequest({ scene: 'A keeper opens a door.', prompt: 'keeper, door', instruction: 'The coat is red.', style, instructions: 'No text.', image: true });
  assert.match(seen, /^An image generator drew the scene below from the prompt below, and the attached image is what it drew\./);
  assert.match(seen, /\nScene:\nA keeper opens a door\.\n\nPrompt that was used:\nkeeper, door\n\nChanges asked for:\nThe coat is red\.\n\nHow this image generator reads a prompt:/);
  assert.match(seen, /Instructions for the drawing:\nNo text\.\n\nLook at the image first/);
  assert.match(seen, /Output only the new prompt, at most 1400 characters/);
  // No drawing to look at (blocked, deleted, or a model that cannot see), and a prompt written by hand.
  const blind = reviseRequest({ scene: '', prompt: 'keeper, door', instruction: 'The coat is red.', style, image: false });
  assert.match(blind, /^An image generator drew a scene from the prompt below\. The result needs/);
  assert.ok(!blind.includes('Scene:') && !blind.includes('attached image') && !blind.includes('Look at the image'));
  // A model with a negative prompt is shown the one that was used, and asked for both again.
  const sdxl = reviseRequest({ scene: '', prompt: 'keeper, door', negative: 'text, blurry', instruction: 'No lettering.', style: drawStyle({ id: 'lustify-sdxl' }), image: false });
  assert.match(sdxl, /Prompt that was used:\nkeeper, door\n\nNegative prompt that was used:\ntext, blurry\n\nChanges asked for:/);
  assert.match(sdxl, /\nPROMPT: the new prompt, at most 480 characters\nNEGATIVE: /);
  assert.ok(!reviseRequest({ scene: '', prompt: 'p', negative: 'text', instruction: 'x', style, image: false }).includes('Negative prompt that was used'));
});

test('requests: a prompt is rewritten for a model that reads differently, keeping what it depicts', () => {
  const tags = drawStyle({ id: 'lustify-sdxl' });
  const ask = adaptRequest({ scene: 'A keeper opens a door.', prompt: 'A keeper in a red coat opens a door at dusk.', style: tags, instructions: 'No text.' });
  assert.match(ask, /^The prompt below was written for a different image generator\. Rewrite it for the one described here: keep everything it depicts/);
  assert.match(ask, /\nScene:\nA keeper opens a door\.\n\nPrompt to rewrite:\nA keeper in a red coat opens a door at dusk\.\n\nHow this image generator reads a prompt:\nIt is a Stable Diffusion XL model/);
  assert.match(ask, /Instructions for the drawing:\nNo text\.\n/);
  assert.match(ask, /\nPROMPT: the new prompt, at most 480 characters\nNEGATIVE: /);
  const back = adaptRequest({ scene: '', prompt: 'keeper, red coat', negative: 'text, blurry', style: drawStyle({ id: 'z-image-turbo' }) });
  assert.match(back, /Prompt to rewrite:\nkeeper, red coat\n\nNegative prompt that went with it:\ntext, blurry\n/);
  assert.ok(!back.includes('Scene:') && !back.includes('NEGATIVE:'));
});

test('splitPrompt: the model\'s answer is taken apart into the prompt and the negative prompt', () => {
  assert.deepEqual(splitPrompt('PROMPT: keeper, red coat, door\nNEGATIVE: text, watermark, extra fingers'), { prompt: 'keeper, red coat, door', negative: 'text, watermark, extra fingers' });
  assert.deepEqual(splitPrompt('**Prompt:** a keeper at a door.\n\n**Negative prompt:** "blurry, text"'), { prompt: 'a keeper at a door.', negative: 'blurry, text' });
  assert.deepEqual(splitPrompt('keeper, door. Negative: blurry'), { prompt: 'keeper, door.', negative: 'blurry' });
  assert.deepEqual(splitPrompt('```\na keeper at a door\n```'), { prompt: 'a keeper at a door' }); // none written
  assert.deepEqual(splitPrompt('NEGATIVE: blurry'), { prompt: '', negative: 'blurry' });
  assert.equal(splitPrompt('PROMPT: ' + 'red door, '.repeat(20) + '\nNEGATIVE: x', 30).prompt, 'red door, red door, red door');
  assert.ok((splitPrompt('p\nNEGATIVE: ' + 'blurry, '.repeat(200)).negative ?? '').length <= NEGATIVE_CHARS);
});

test('cleanScenePrompt: strips labels, fences and quotes, and fits the limit', () => {
  assert.equal(cleanScenePrompt('  "A tall woman\nby a window."  '), 'A tall woman by a window.');
  assert.equal(cleanScenePrompt('**Prompt:** a lighthouse at dusk'), 'a lighthouse at dusk');
  assert.equal(cleanScenePrompt('Image prompt: a lighthouse'), 'a lighthouse');
  assert.equal(cleanScenePrompt('New prompt: a lighthouse'), 'a lighthouse');
  assert.equal(cleanScenePrompt('```\na cat\n```'), 'a cat');
  assert.equal(cleanScenePrompt(''), '');
  const long = 'A wide shot of a harbour. ' + 'Boats rock on grey water under heavy clouds. '.repeat(60);
  const cut = cleanScenePrompt(long);
  assert.ok(cut.length <= SCENE_PROMPT_CHARS);
  assert.ok(cut.endsWith('.'), 'cut at the end of a sentence');
  assert.equal(cleanScenePrompt('word '.repeat(50), 23), 'word word word word');
  // A keyword list that runs over is cut at a comma; a negative prompt the model added is dropped.
  assert.equal(cleanScenePrompt('photo, ' + 'red door, '.repeat(20), 60), 'photo, red door, red door, red door, red door, red door');
  assert.equal(cleanScenePrompt('photo, red door. Negative prompt: blurry, text'), 'photo, red door.');
});
