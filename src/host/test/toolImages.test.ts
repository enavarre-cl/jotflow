import { test } from 'node:test';
import assert from 'node:assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  sniffImageMime, imageToolOutput, readImageFile, expandToolImages, normalizeToolReturn,
  mcpContentToOutput, MAX_TOOL_IMAGE_BYTES, MAX_TOOL_IMAGES, NO_VISION_NOTE,
} from '../toolImages';
import type { ChatMessage } from '../providers/types';

/**
 * Images returned by tools: format detection by magic bytes, the size cap, reading a picture from
 * disk, MCP `image` blocks, and the wire shaping that hands them to the model in a `user` message
 * after the tool results (or withholds them from a model without image input).
 */

const pad = (head: number[], len = 64): Buffer => Buffer.concat([Buffer.from(head), Buffer.alloc(len)]);
const JPEG = pad([0xff, 0xd8, 0xff, 0xe0]);
const PNG = pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(32)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WEBP'), Buffer.alloc(32)]);

test('sniffImageMime: JPEG, PNG, GIF and WebP by magic bytes; anything else is not an image', () => {
  assert.equal(sniffImageMime(JPEG), 'image/jpeg');
  assert.equal(sniffImageMime(PNG), 'image/png');
  assert.equal(sniffImageMime(GIF), 'image/gif');
  assert.equal(sniffImageMime(WEBP), 'image/webp');
  assert.equal(sniffImageMime(Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ')), null); // RIFF but not WebP
  assert.equal(sniffImageMime(Buffer.from('hello world, plain text')), null);
  assert.equal(sniffImageMime(Buffer.from([0xff, 0xd8])), null); // too short
  assert.equal(sniffImageMime(Buffer.alloc(0)), null);
});

test('imageToolOutput: wraps the bytes as base64 with the sniffed mime; rejects non-images and oversize', () => {
  const out = imageToolOutput(WEBP, 'photo.webp');
  assert.equal(out.images?.length, 1);
  assert.deepEqual({ mime: out.images![0].mime, name: out.images![0].name }, { mime: 'image/webp', name: 'photo.webp' });
  assert.equal(Buffer.from(out.images![0].data, 'base64').equals(WEBP), true);
  assert.match(out.text, /photo\.webp \(image\/webp/);

  assert.throws(() => imageToolOutput(Buffer.from('not an image'), 'x.jpg'), /Not a supported image/);
  const huge = Buffer.concat([JPEG, Buffer.alloc(MAX_TOOL_IMAGE_BYTES)]);
  assert.throws(() => imageToolOutput(huge, 'big.jpg'), /too large/);
});

test('readImageFile: a picture comes back as an image (whatever its extension); a text file is left to the text reader', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotflow-img-'));
  try {
    const jpg = path.join(dir, 'a.jpg'); fs.writeFileSync(jpg, JPEG);
    const liar = path.join(dir, 'really-a-webp.png'); fs.writeFileSync(liar, WEBP); // wrong extension
    const txt = path.join(dir, 'notes.jpg'); fs.writeFileSync(txt, 'just text in a .jpg'); // not an image at all
    const empty = path.join(dir, 'empty.png'); fs.writeFileSync(empty, '');

    assert.equal(readImageFile(jpg, 'a.jpg')?.images?.[0].mime, 'image/jpeg');
    assert.equal(readImageFile(liar, 'really-a-webp.png')?.images?.[0].mime, 'image/webp'); // bytes win over the name
    assert.equal(readImageFile(txt, 'notes.jpg'), null);
    assert.equal(readImageFile(empty, 'empty.png'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('normalizeToolReturn: a bare string has no images; an image list is capped', () => {
  assert.deepEqual(normalizeToolReturn('plain'), { text: 'plain', images: [] });
  const many = Array.from({ length: MAX_TOOL_IMAGES + 3 }, (_, i) => ({ mime: 'image/png', data: 'AA==', name: `i${i}` }));
  assert.equal(normalizeToolReturn({ text: 't', images: many }).images.length, MAX_TOOL_IMAGES);
});

// ── MCP ─────────────────────────────────────────────────────────────────────────────────────────
test('mcpContentToOutput: image blocks become images (mime sniffed, not trusted); the rest stays text', () => {
  const out = mcpContentToOutput([
    { type: 'text', text: 'here you go' },
    { type: 'image', data: JPEG.toString('base64'), mimeType: 'image/png' }, // the server mislabels it
    { type: 'image', data: Buffer.from('garbage').toString('base64'), mimeType: 'image/png' },
    { type: 'resource', text: 'r' },
  ]);
  assert.equal(out.images.length, 1);
  assert.equal(out.images[0].mime, 'image/jpeg');
  assert.match(out.text, /^here you go\n\[Image image-1 \(image\/jpeg\)/);
  assert.match(out.text, /\[Image omitted: Not a supported image/);
  assert.ok(out.text.includes('"type":"resource"'));
  assert.ok(!out.text.includes(JPEG.toString('base64')), 'the base64 is never dumped into the text');
  assert.equal(mcpContentToOutput([]).text, '(no output)');
});

// ── Wire shaping ────────────────────────────────────────────────────────────────────────────────
const img = (name: string) => ({ kind: 'image' as const, name, mime: 'image/jpeg', data: 'QUJD' });
const call: ChatMessage = { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'fs_read', arguments: '{}' }, { id: 'c2', name: 'fs_read', arguments: '{}' }] };
const run: ChatMessage[] = [
  { role: 'user', content: 'look at both' },
  call,
  { role: 'tool', content: 'Image: a.jpg', toolCallId: 'c1', toolName: 'fs_read', attachments: [img('a.jpg')] },
  { role: 'tool', content: 'Image: b.jpg', toolCallId: 'c2', toolName: 'fs_read', attachments: [img('b.jpg')] },
  { role: 'assistant', content: 'two cats' },
];

test('expandToolImages: one user message with every image, placed AFTER the whole run of tool results', () => {
  const wire = expandToolImages(run, true);
  assert.deepEqual(wire.map((m) => m.role), ['user', 'assistant', 'tool', 'tool', 'user', 'assistant']);
  assert.ok(wire.filter((m) => m.role === 'tool').every((m) => !m.attachments), 'tool messages carry no media on the wire');
  assert.deepEqual(wire[4].attachments?.map((a) => a.name), ['a.jpg', 'b.jpg']);
  assert.match(wire[4].content, /a\.jpg, b\.jpg/);
  assert.match(wire[4].content, /not a new request from the user/);
  assert.equal(run[2].attachments?.length, 1, 'the input messages are not mutated');
});

test('expandToolImages: a model without image input gets a note instead of the image', () => {
  const wire = expandToolImages(run, false);
  assert.deepEqual(wire.map((m) => m.role), ['user', 'assistant', 'tool', 'tool', 'assistant']);
  assert.ok(wire.every((m) => !m.attachments));
  assert.ok(wire[2].content.endsWith(NO_VISION_NOTE));
});

test('expandToolImages: messages without tool images pass through untouched', () => {
  const plain: ChatMessage[] = [
    { role: 'user', content: 'hi', attachments: [img('mine.jpg')] }, // a user attachment is not ours to move
    { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'fs_list', arguments: '{}' }] },
    { role: 'tool', content: 'a\nb', toolCallId: 'c1', toolName: 'fs_list' },
  ];
  assert.deepEqual(expandToolImages(plain, true), plain);
});
